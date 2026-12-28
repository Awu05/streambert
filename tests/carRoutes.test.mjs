import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import http from "node:http";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { once } from "node:events";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const require = createRequire(import.meta.url);
const { createCarHandler, createFfmpegResponder, carFfmpegArgs, carHeight, carStart, parseFfmpegDuration } = require("../src/server/carRoutes");
const { createStreamRegistry, signedCarPath } = require("../src/server/streams");
const { createAuth } = require("../src/server/auth");

class FakeChild extends EventEmitter {
  constructor() {
    super();
    this.stdout = new PassThrough();
    this.stderr = new PassThrough();
    this.killed = false;
    this.killSignals = [];
  }
  kill(signal) {
    this.killed = true;
    this.killSignals.push(signal);
  }
}

const servers = [];
const looseChildren = [];
afterEach(async () => {
  for (const child of looseChildren.splice(0)) child.emit("close", 1);
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

async function startCarServer({ activeLimit = 4 } = {}) {
  const auth = createAuth({ password: "secret", secret: Buffer.alloc(32) });
  const streams = createStreamRegistry();
  const entry = streams.add({ url: "https://media.example/video.m3u8", headers: {}, kind: "hls" });
  const children = [];
  const spawnCalls = [];
  const handler = createCarHandler({
    streams, auth, streamOrigin: () => "http://127.0.0.1:45678", activeLimit, findCut: async () => null,
    spawnProcess: (path, args, options) => {
      spawnCalls.push({ path, args, options });
      const child = new FakeChild();
      children.push(child);
      return child;
    },
  });
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://localhost");
    if (!handler(req, res, { url, signedIn: false })) res.writeHead(404).end();
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  servers.push(server);
  return {
    origin: `http://127.0.0.1:${server.address().port}`,
    auth, entry, children, spawnCalls,
    path: signedCarPath(entry, auth),
  };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
async function waitFor(predicate) {
  for (let index = 0; index < 100; index += 1) {
    if (predicate()) return;
    await tick();
  }
  throw new Error("condition not met");
}

test("car stream clamps start and height and builds the transcode command", () => {
  assert.equal(carStart("12.5"), 12.5);
  assert.equal(carStart("999999"), 12 * 3600);
  assert.equal(carStart("-4"), 0);
  assert.equal(carStart("nope"), 0);
  assert.equal(carHeight("480"), 480);
  assert.equal(carHeight("1"), 360);
  assert.equal(carHeight("9999"), 1080);
  assert.equal(carHeight("nope"), 720);
  assert.equal(parseFfmpegDuration("Duration: 00:04:05.50, start: 0"), 245.5);
  assert.equal(parseFfmpegDuration("Duration: N/A, bitrate: N/A"), 0);
  const args = carFfmpegArgs({ input: "http://127.0.0.1/s/test/index.m3u8?exp=1&sig=x", start: 12.5, height: 480 });
  assert.deepEqual(args.slice(0, 8), ["-nostdin", "-hide_banner", "-rw_timeout", "20000000", "-ss", "12.500", "-i", "http://127.0.0.1/s/test/index.m3u8?exp=1&sig=x"]);
  assert.ok(args.includes("frag_keyframe+empty_moov+default_base_moof"));
  assert.ok(args.join(" ").includes("scale=-2:'min(480,ih)',format=yuv420p"));
  assert.ok(!args.includes("-level"), "does not force an H.264 level onto high-fps streams");
  assert.deepEqual(args.slice(-3), ["-f", "mp4", "pipe:1"]);
});

const noFfmpeg = spawnSync("ffmpeg", ["-version"]).error ? "ffmpeg is not installed" : false;

test("ffmpeg keeps mono at full level and follows a stream that turns stereo", { skip: noFfmpeg }, () => {
  const dir = mkdtempSync(join(tmpdir(), "streambert-car-"));
  const ffmpeg = (args) => {
    const result = spawnSync("ffmpeg", ["-v", "error", "-y", ...args], { maxBuffer: 1 << 26 });
    assert.equal(result.status, 0, String(result.stderr));
    return result.stdout;
  };
  const levels = (samples, from, to) => [0, 1].map((channel) => {
    let sum = 0;
    for (let frame = from * 48000; frame < to * 48000; frame += 1) sum += samples[frame * 2 + channel] ** 2;
    return 10 * Math.log10(sum / ((to - from) * 48000) + 1e-12);
  });
  const near = (actual, expected) => assert.ok(Math.abs(actual - expected) < 0.7, `${actual} dB, not ${expected} dB`);
  try {
    // A tone at -9 dB: mono for 3 s, then on the left speaker only.
    const parts = ["mono|c0=c0", "stereo|c0=c0|c1=0*c0"].map((pan, index) => ffmpeg([
      "-f", "lavfi", "-i", "color=s=64x64:r=10:d=3",
      "-f", "lavfi", "-i", `sine=440:r=48000:d=3,volume=4,pan=${pan}`,
      "-c:v", "libx264", "-c:a", "aac", "-output_ts_offset", String(index * 3), "-f", "mpegts", "pipe:1",
    ]));
    const input = join(dir, "in.ts");
    const output = join(dir, "out.mp4");
    writeFileSync(input, Buffer.concat(parts));
    writeFileSync(output, ffmpeg(carFfmpegArgs({ input })));
    const wav = ffmpeg(["-i", output, "-map", "0:a", "-c:a", "pcm_f32le", "-bitexact", "-f", "wav", "pipe:1"]);
    assert.equal(wav.readUInt16LE(22), 2, "stereo from the start");
    const data = wav.subarray(wav.indexOf("data") + 8);
    const samples = new Float32Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.length - data.length % 8));

    const mono = levels(samples, 1, 2);
    near(mono[0], -9.1);
    near(mono[1], -9.1);
    const [left, right] = levels(samples, 4, 5);
    near(left, -9.1);
    assert.ok(right < -50, `the right speaker is silent, not ${right} dB`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("car stream requires a valid signature and an existing stream", async () => {
  const { origin, path, spawnCalls, entry, auth } = await startCarServer();
  const bad = await fetch(origin + path.replace(/sig=[^&]+/, "sig=" + "0".repeat(64)));
  assert.equal(bad.status, 403);
  assert.equal((await fetch(origin + path.replace(entry.id, "f".repeat(32)))).status, 403);
  // A valid signature for an id that is not playing is 404.
  const missingId = "a".repeat(32);
  const missing = await fetch(`${origin}/s/${missingId}/car.mp4?${auth.signUrl(`/s/${missingId}`, 60)}`);
  assert.equal(missing.status, 404);
  assert.equal(spawnCalls.length, 0);
});

test("car stream reports duration, pipes ffmpeg output and forwards start/height", async () => {
  const { origin, path, spawnCalls, children, entry } = await startCarServer();
  const responsePromise = fetch(`${origin}${path}&start=12.5&height=480`);
  await waitFor(() => children.length === 1);
  const [call] = spawnCalls;
  assert.equal(call.path, "ffmpeg");
  assert.ok(call.args.includes("-ss"));
  assert.ok(call.args.includes("12.500"));
  const input = call.args[call.args.indexOf("-i") + 1];
  assert.ok(input.startsWith(`http://127.0.0.1:45678/s/${entry.id}/index.m3u8?`), input);
  assert.ok(call.args.join(" ").includes("min(480,ih)"));
  const child = children[0];
  child.stderr.write("Input #0, hls\n  Duration: 00:04:05.50, start: 0.000000\n");
  const response = await responsePromise;
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "video/mp4");
  assert.equal(response.headers.get("x-streambert-duration"), "245.500");
  assert.equal(response.headers.get("cache-control"), "no-store");
  child.stdout.write(Buffer.from("moovdata"));
  const bodyPromise = response.arrayBuffer();
  child.stdout.end();
  child.stderr.end();
  child.emit("close", 0);
  assert.equal(Buffer.from(await bodyPromise).toString(), "moovdata");
  assert.equal(child.killed, false);
});

test("car stream starts when ffmpeg outputs before its stderr duration", async () => {
  const { origin, path, children } = await startCarServer();
  const responsePromise = fetch(origin + path);
  await waitFor(() => children.length === 1);
  const child = children[0];
  child.stdout.write(Buffer.from("first"));
  child.stderr.write("Input #0\n  Duration: 00:00:10.00, start: 0\n");
  const response = await responsePromise;
  assert.equal(response.headers.get("x-streambert-duration"), "10.000");
  const bodyPromise = response.arrayBuffer();
  child.stdout.end();
  child.emit("close", 0);
  assert.equal(Buffer.from(await bodyPromise).toString(), "first");
});

test("car stream sends a JSON error when ffmpeg exits before producing output", async () => {
  const { origin, path, children } = await startCarServer();
  const responsePromise = fetch(origin + path);
  await waitFor(() => children.length === 1);
  children[0].stderr.write("Invalid data found when processing input\n");
  children[0].emit("close", 1);
  const response = await responsePromise;
  assert.equal(response.status, 502);
  const body = await response.json();
  assert.equal(body.error, "Could not start in-car playback");
  assert.match(body.detail, /ffmpeg exited with code 1/);
});

test("car stream kills ffmpeg on disconnect and holds the slot until the child closes", async () => {
  const { origin, path, children } = await startCarServer({ activeLimit: 1 });
  const controller = new AbortController();
  const first = fetch(origin + path, { signal: controller.signal }).catch(() => {});
  await waitFor(() => children.length === 1);
  const limited = await fetch(origin + path);
  assert.equal(limited.status, 503);
  assert.match((await limited.json()).error, /Too many/);
  controller.abort();
  await first;
  await waitFor(() => children[0].killed);
  assert.deepEqual(children[0].killSignals, ["SIGTERM"]);
  // Child has not emitted close yet: it is still occupying the slot.
  const stillLimited = await fetch(origin + path);
  assert.equal(stillLimited.status, 503);
  await stillLimited.arrayBuffer();

  children[0].emit("close", 1, "SIGTERM");
  const second = fetch(origin + path);
  await waitFor(() => children.length === 2);
  children[1].stderr.write("  Duration: N/A\n");
  children[1].stdout.end();
  children[1].emit("close", 0);
  const response = await second;
  assert.equal(response.status, 200);
  await response.arrayBuffer();
});

function fakePair(writeResult = true) {
  const req = new EventEmitter();
  req.destroyed = false;
  const res = new EventEmitter();
  Object.assign(res, {
    statusCode: null, headers: {}, chunks: [], writableEnded: false, destroyed: false, writeResult,
    writeHead(status, headers = {}) {
      this.statusCode = status; this.headers = headers; this.headersSent = true; return this;
    },
    flushHeaders() {},
    write(chunk) { this.chunks.push(Buffer.from(chunk)); return this.writeResult; },
    end(body) {
      if (body) this.chunks.push(Buffer.from(body));
      this.writableEnded = true;
      this.emit("close");
      return this;
    },
  });
  return { req, res };
}

function makeResponder(options = {}) {
  const children = [];
  const responder = createFfmpegResponder({
    spawnProcess: () => { const child = new FakeChild(); children.push(child); looseChildren.push(child); return child; },
    ...options,
  });
  return { responder, children };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test("slot is held after client disconnect until child close, and SIGKILL escalation runs", async () => {
  const { responder, children } = makeResponder({ activeLimit: 1, killGraceMs: 20 });
  const a = fakePair();
  responder(a.req, a.res, { input: "http://127.0.0.1/a.mp4" });
  assert.equal(children.length, 1);
  // Client disconnects; child does not exit on SIGTERM.
  a.res.destroyed = true;
  a.res.emit("close");
  assert.deepEqual(children[0].killSignals, ["SIGTERM"]);
  const b = fakePair();
  responder(b.req, b.res, { input: "http://127.0.0.1/b.mp4" });
  assert.equal(b.res.statusCode, 503);
  assert.equal(children.length, 1);
  await sleep(50);
  assert.ok(children[0].killSignals.includes("SIGKILL"), "SIGKILL sent after grace period");
  children[0].emit("close", 1, "SIGKILL");

  const c = fakePair();
  responder(c.req, c.res, { input: "http://127.0.0.1/c.mp4" });
  assert.equal(children.length, 2);
});

test("post-header stalled consumer is stopped quickly, while drain resumes cleanly", async () => {
  const { responder, children } = makeResponder({ stallTimeoutMs: 25 });
  const stalled = fakePair(false); // res.write returns false -> backpressure
  responder(stalled.req, stalled.res, { input: "http://127.0.0.1/a.mp4" });
  children[0].stderr.write("  Duration: 00:00:10.00\n");
  assert.equal(stalled.res.headersSent, true);
  children[0].stdout.write(Buffer.from("chunk1"));
  await sleep(65);
  assert.equal(stalled.res.writableEnded, true, "stalled response ended");
  assert.ok(children[0].killed, "ffmpeg killed on stalled consumer");
  children[0].emit("close", 1);

  const healthy = fakePair(false);
  responder(healthy.req, healthy.res, { input: "http://127.0.0.1/b.mp4" });
  children[1].stderr.write("  Duration: 00:00:10.00\n");
  children[1].stdout.write(Buffer.from("chunk1"));
  healthy.res.emit("drain");
  await sleep(60);
  assert.equal(healthy.res.writableEnded, false, "not killed when client keeps draining");
  assert.equal(children[1].killed, false);
  children[1].stdout.end();
  children[1].emit("close", 0);
});

test("startup timeout and stdio stream errors are handled without crashing or writing twice", async () => {
  const { responder, children } = makeResponder({ startupTimeoutMs: 25 });
  const pair = fakePair();
  responder(pair.req, pair.res, { input: "http://127.0.0.1/a.mp4" });
  children[0].stdout.emit("error", new Error("pipe error"));
  children[0].stderr.emit("error", new Error("stderr error"));
  await sleep(60);
  assert.equal(pair.res.statusCode, 502);
  assert.equal(pair.res.writableEnded, true);
  assert.ok(children[0].killed);
  children[0].emit("close", -15);

  // Spawn error ENOENT produces a 502 and releases the slot on close.
  const { responder: spawnErrorResponder, children: errChildren } = makeResponder();
  const errPair = fakePair();
  spawnErrorResponder(errPair.req, errPair.res, { input: "http://127.0.0.1/e.mp4" });
  const spawnError = new Error("not found"); spawnError.code = "ENOENT";
  errChildren[0].emit("error", spawnError);
  assert.equal(errPair.res.statusCode, 502);
  assert.equal(errPair.res.writableEnded, true);
  errChildren[0].emit("close", -4058);
});

test("pre-header output cap stops runaway buffered output before headers", async () => {
  const { responder, children } = makeResponder({ maxPendingBytes: 16 });
  const pair = fakePair();
  responder(pair.req, pair.res, { input: "http://127.0.0.1/a.mp4" });
  children[0].stdout.write(Buffer.alloc(64, 1));
  assert.equal(pair.res.statusCode, 502);
  assert.equal(pair.res.writableEnded, true);
  assert.ok(children[0].killed);
  children[0].emit("close", 1);
});

test("a cut stream is not seeked by ffmpeg and reports the whole duration", async () => {
  const options = { input: "in", hls: true, start: 100, cut: { offset: 96, total: 180 } };
  const args = carFfmpegArgs(options);
  assert.equal(args.filter((arg) => arg === "-ss").length, 1);
  assert.ok(args.indexOf("-ss") > args.indexOf("-i"));
  assert.equal(args[args.indexOf("-ss") + 1], "4.000");
  assert.ok(!carFfmpegArgs({ ...options, start: 96 }).includes("-ss"));

  const child = new FakeChild();
  looseChildren.push(child);
  const respond = createFfmpegResponder({ spawnProcess: () => child });
  const server = http.createServer((req, res) => respond(req, res, options)).listen(0, "127.0.0.1");
  await once(server, "listening");
  servers.push(server);
  child.stderr.write("Duration: 00:01:24.00, start");
  const response = await fetch(`http://127.0.0.1:${server.address().port}/`);
  assert.equal(response.headers.get("x-streambert-duration"), "180.000");
  await response.body.cancel();
});
