const fs = require("node:fs");
const net = require("node:net");
const path = require("node:path");
const tls = require("node:tls");
const crypto = require("node:crypto");

const DAY_MS = 86400e3;
// Apple devices reject certificates valid for more than 825 days.
const VALID_DAYS = 820;
// Replaced at startup from this long before it expires.
const RENEW_DAYS = 30;

function lengthBytes(len) {
  if (len < 0x80) return Buffer.from([len]);
  const bytes = [];
  let value = len;
  while (value > 0) {
    bytes.unshift(value & 0xff);
    value = Math.floor(value / 256);
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function tlv(tag, content) {
  const body = Buffer.isBuffer(content) ? content : Buffer.concat(content);
  return Buffer.concat([Buffer.from([tag]), lengthBytes(body.length), body]);
}

const seq = (...items) => tlv(0x30, Buffer.concat(items));
const set = (...items) => tlv(0x31, Buffer.concat(items));

function positiveInt(bytes) {
  let b = Buffer.from(bytes);
  while (b.length > 1 && b[0] === 0) b = b.subarray(1);
  if (b[0] & 0x80) b = Buffer.concat([Buffer.from([0]), b]);
  return tlv(0x02, b);
}

function oid(text) {
  const parts = text.split(".").map((part) => Number(part));
  const bytes = [parts[0] * 40 + parts[1]];
  for (const part of parts.slice(2)) {
    const stack = [part & 0x7f];
    let rest = Math.floor(part / 128);
    while (rest > 0) {
      stack.unshift((rest & 0x7f) | 0x80);
      rest = Math.floor(rest / 128);
    }
    bytes.push(...stack);
  }
  return tlv(0x06, Buffer.from(bytes));
}

function utcTime(date) {
  const iso = date.toISOString();
  const value = iso.slice(2, 4) + iso.slice(5, 7) + iso.slice(8, 10) + iso.slice(11, 13) + iso.slice(14, 16) + iso.slice(17, 19) + "Z";
  return tlv(0x17, Buffer.from(value, "ascii"));
}

function ipv6Bytes(ip) {
  const halves = ip.toLowerCase().split("::");
  if (halves.length > 2) throw new Error(`Invalid IPv6 address: ${ip}`);
  const toGroups = (text) => {
    if (!text) return [];
    const out = [];
    for (const part of text.split(":")) {
      if (part.includes(".")) {
        const v4 = part.split(".").map(Number);
        out.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]);
      } else out.push(parseInt(part, 16));
    }
    return out;
  };
  const left = toGroups(halves[0]);
  const right = halves.length === 2 ? toGroups(halves[1]) : [];
  const missing = 8 - left.length - right.length;
  const groups = [...left, ...Array(Math.max(0, missing)).fill(0), ...right];
  const buf = Buffer.alloc(16);
  groups.forEach((g, i) => buf.writeUInt16BE(g, i * 2));
  return buf;
}

function generalName(host) {
  const ip = net.isIP(host);
  if (ip === 4) return tlv(0x87, Buffer.from(host.split(".").map(Number)));
  if (ip === 6) return tlv(0x87, ipv6Bytes(host));
  return tlv(0x82, Buffer.from(host.toLowerCase(), "ascii"));
}

function toPem(label, der) {
  const base64 = Buffer.from(der).toString("base64");
  return `-----BEGIN ${label}-----\n${(base64.match(/.{1,64}/g) || []).join("\n")}\n-----END ${label}-----\n`;
}

function createSelfSignedPair(hosts = [], commonName = "Streambert") {
  const { privateKey, publicKey } = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
  const algId = seq(oid("1.2.840.10045.4.3.2"));
  const name = seq(set(seq(oid("2.5.4.3"), tlv(0x0c, Buffer.from(commonName, "utf8")))));
  const sans = ["localhost", "127.0.0.1", "::1", ...hosts.map((h) => String(h).trim()).filter(Boolean)];
  const uniqueSans = [...new Set(sans)];
  const extensions = [
    seq(oid("2.5.29.17"), tlv(0x04, seq(...uniqueSans.map(generalName)))),
    seq(oid("2.5.29.37"), tlv(0x04, seq(oid("1.3.6.1.5.5.7.3.1")))),
  ];
  const now = Date.now();
  const tbs = seq(
    tlv(0xa0, tlv(0x02, Buffer.from([2]))),
    positiveInt(crypto.randomBytes(16)),
    algId,
    name,
    seq(utcTime(new Date(now - DAY_MS)), utcTime(new Date(now + VALID_DAYS * DAY_MS))),
    name,
    publicKey.export({ type: "spki", format: "der" }),
    tlv(0xa3, seq(...extensions)),
  );
  const signature = crypto.sign("sha256", tbs, privateKey);
  const certDer = seq(tbs, algId, tlv(0x03, Buffer.concat([Buffer.from([0]), signature])));
  const cert = toPem("CERTIFICATE", certDer);
  const key = privateKey.export({ type: "pkcs8", format: "pem" });
  tls.createSecureContext({ key, cert });
  return { key, cert };
}

function assertUsablePair(key, cert) {
  try {
    tls.createSecureContext({ key, cert });
    return { key, cert };
  } catch (error) {
    throw new Error(`Invalid TLS key/certificate pair: ${error.message}`);
  }
}

// Whether a saved certificate names every wanted host and won't expire soon.
function isReusable(cert, hosts) {
  const x509 = new crypto.X509Certificate(cert);
  if (Date.parse(x509.validTo) - Date.now() < RENEW_DAYS * DAY_MS) return false;
  const names = (x509.subjectAltName || "").split(", ");
  return hosts.every((host) => net.isIP(host)
    ? Boolean(x509.checkIP(host))
    : names.includes(`DNS:${host.toLowerCase()}`));
}

function loadOrCreateTlsOptions({ userData, certFile = "", keyFile = "", hosts = [] }) {
  if (certFile || keyFile) {
    if (!certFile || !keyFile) {
      throw new Error("Set both STREAMBERT_TLS_CERT and STREAMBERT_TLS_KEY, or leave both unset for a self-signed certificate");
    }
    try {
      const cert = fs.readFileSync(certFile, "utf8");
      const key = fs.readFileSync(keyFile, "utf8");
      return assertUsablePair(key, cert);
    } catch (error) {
      if (error.message.startsWith("Invalid TLS key")) throw error;
      throw new Error(`Could not read STREAMBERT_TLS_CERT or STREAMBERT_TLS_KEY: ${error.message}`);
    }
  }
  const dir = path.join(userData, "tls");
  const certPath = path.join(dir, "cert.pem");
  const keyPath = path.join(dir, "key.pem");
  try {
    const cert = fs.readFileSync(certPath, "utf8");
    const key = fs.readFileSync(keyPath, "utf8");
    if (isReusable(cert, hosts)) return assertUsablePair(key, cert);
  } catch {}
  const pair = createSelfSignedPair(hosts);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(keyPath, pair.key, { mode: 0o600 });
  try { fs.chmodSync(keyPath, 0o600); } catch {}
  fs.writeFileSync(certPath, pair.cert, { mode: 0o644 });
  return pair;
}

module.exports = { createSelfSignedPair, loadOrCreateTlsOptions };
