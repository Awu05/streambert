import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import http from "node:http";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { once } from "node:events";

const require = createRequire(import.meta.url);
const { createCarHandler, carFfmpegArgs, carHeight, carStart, parseFfmpegDuration } = require("../src/server/carRoutes");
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
afterEach(async () => {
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
    streams, auth, streamOrigin: () => "http://127.0.0.1:45678", activeLimit,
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
  assert.deepEqual(args.slice(-3), ["-f", "mp4", "pipe:1"]);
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

test("car stream kills ffmpeg on disconnect and enforces the active limit", async () => {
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
  // The slot is released after the aborted stream closes.
  const second = fetch(origin + path);
  await waitFor(() => children.length === 2);
  children[1].stderr.write("  Duration: N/A\n");
  children[1].stdout.end();
  children[1].emit("close", 0);
  const response = await second;
  assert.equal(response.status, 200);
  await response.arrayBuffer();
});
