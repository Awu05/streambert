import assert from "node:assert/strict";
import fs from "node:fs";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import { X509Certificate } from "node:crypto";
import { createRequire } from "node:module";
import { test } from "node:test";

const require = createRequire(import.meta.url);
const { createSelfSignedPair, loadOrCreateTlsOptions } = require("../src/server/tlsCert");
const { parseServerConfig } = require("../src/server/config");
const { startHttpServer } = require("../src/server/httpServer");
const { createAuth } = require("../src/server/auth");
const { createEventHub } = require("../src/server/events");
const { createProfileStore } = require("../src/server/profileStore");
const { createProfiles } = require("../src/server/profiles");

function temp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sb-tls-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function tlsGet(url, { method = "GET", headers = {}, body, ca } = {}) {
  return new Promise((resolve, reject) => {
    const req = https.request(url, { method, headers, ca }, (res) => {
      const chunks = [];
      const encrypted = res.socket?.encrypted === true;
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks).toString("utf8"),
        encrypted,
      }));
    });
    req.on("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

test("self-signed TLS certificates are valid, include SANs, and persist on disk", (t) => {
  const pair = createSelfSignedPair(["192.168.1.50", "streambert.lan"]);
  const cert = new X509Certificate(pair.cert);
  assert.equal(cert.verify(cert.publicKey), true);
  assert.equal(cert.checkIP("127.0.0.1"), "127.0.0.1");
  assert.equal(cert.checkIP("192.168.1.50"), "192.168.1.50");
  assert.equal(cert.checkHost("localhost"), "localhost");
  assert.equal(cert.checkHost("streambert.lan"), "streambert.lan");

  const userData = path.join(temp(t), "config");
  const first = loadOrCreateTlsOptions({ userData, hosts: ["192.168.1.50"] });
  assert.ok(first.cert.includes("BEGIN CERTIFICATE"));
  const second = loadOrCreateTlsOptions({ userData });
  assert.equal(second.cert, first.cert, "reuses saved certificate on restart");
  assert.equal(second.key, first.key);
  if (process.platform !== "win32") {
    const mode = fs.statSync(path.join(userData, "tls", "key.pem")).mode & 0o777;
    assert.equal(mode, 0o600);
  }

  // Corrupted files regenerate instead of failing startup permanently.
  fs.writeFileSync(path.join(userData, "tls", "key.pem"), "broken");
  const third = loadOrCreateTlsOptions({ userData });
  assert.notEqual(third.key, first.key);

  // Explicit cert/key paths are used as given, and bad paths give a clear error.
  fs.writeFileSync(path.join(userData, "custom-cert.pem"), third.cert);
  fs.writeFileSync(path.join(userData, "custom-key.pem"), third.key);
  const custom = loadOrCreateTlsOptions({
    userData, certFile: path.join(userData, "custom-cert.pem"), keyFile: path.join(userData, "custom-key.pem"),
  });
  assert.equal(custom.cert, third.cert);
  assert.throws(() => loadOrCreateTlsOptions({
    userData, certFile: path.join(userData, "missing.pem"), keyFile: path.join(userData, "custom-key.pem"),
  }), /Could not read STREAMBERT_TLS_CERT/);
});

test("config validates HTTPS port and certificate settings", () => {
  const base = { STREAMBERT_SERVER: "1", STREAMBERT_PASSWORD: "pw" };
  assert.equal(parseServerConfig(base, "/config").httpsPort, 0);
  const cfg = parseServerConfig({
    ...base, STREAMBERT_HTTPS_PORT: "8443", STREAMBERT_TLS_HOSTS: "a.lan, 10.0.0.2",
  }, "/config");
  assert.equal(cfg.httpsPort, 8443);
  assert.deepEqual(cfg.tlsHosts, ["a.lan", "10.0.0.2"]);
  assert.throws(() => parseServerConfig({ ...base, STREAMBERT_HTTPS_PORT: "8080" }, "/config"), /differ/);
  assert.throws(() => parseServerConfig({ ...base, STREAMBERT_HTTPS_PORT: "99999" }, "/config"), /1 and 65535/);
  assert.throws(() => parseServerConfig({ ...base, STREAMBERT_TLS_CERT: "/config/a.crt" }, "/config"), /both/);
});

test("HTTP and built-in HTTPS servers share routes with secure cookies and HTTPS origin checks", async (t) => {
  const dir = temp(t);
  const ui = path.join(dir, "dist-web");
  fs.mkdirSync(ui);
  const loginHtml = path.join(dir, "login.html");
  fs.writeFileSync(loginHtml, "login page");
  fs.writeFileSync(path.join(ui, "index.html"), "Streambert");
  const auth = createAuth({ password: "secret", secret: Buffer.alloc(32) });
  const hub = createEventHub();
  const store = createProfileStore(dir);
  const profiles = createProfiles({ file: path.join(dir, "profiles.json") });
  const pair = createSelfSignedPair(["127.0.0.1", "localhost"]);
  const server = await startHttpServer({
    port: 0, host: "127.0.0.1", staticDir: ui, auth, store, profiles, hub,
    registry: { invoke() {} },
    loginHtmlPath: loginHtml, bootstrap: () => ({}),
    httpsOptions: pair, httpsPort: 0,
  });
  t.after(async () => {
    hub.close();
    server.closeAllConnections();
    server.httpsServer.closeAllConnections();
    await Promise.all([
      new Promise((resolve) => server.close(resolve)),
      new Promise((resolve) => server.httpsServer.close(resolve)),
    ]);
  });

  const httpPort = server.address().port;
  const httpsPort = server.httpsServer.address().port;
  assert.ok(httpsPort > 0);

  const page = await tlsGet(`https://127.0.0.1:${httpsPort}/login`, { ca: pair.cert });
  assert.equal(page.status, 200);
  assert.equal(page.encrypted, true);

  const httpsOrigin = `https://127.0.0.1:${httpsPort}`;
  const login = await tlsGet(`${httpsOrigin}/api/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: httpsOrigin },
    body: JSON.stringify({ password: "secret" }),
    ca: pair.cert,
  });
  assert.equal(login.status, 204);
  const cookies = Array.isArray(login.headers["set-cookie"]) ? login.headers["set-cookie"] : [login.headers["set-cookie"]];
  assert.ok(cookies.some((c) => c.includes("sb_session=") && c.includes("Secure")), cookies.join("; "));

  const badOrigin = await tlsGet(`${httpsOrigin}/api/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: `http://127.0.0.1:${httpPort}` },
    body: JSON.stringify({ password: "secret" }),
    ca: pair.cert,
  });
  assert.equal(badOrigin.status, 403);
});
