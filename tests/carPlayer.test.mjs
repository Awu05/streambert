import { test, afterEach, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { CarPlayer, carPlayerAvailable } from "../src/web/carPlayer.js";

const sample = readFileSync(fileURLToPath(new URL("./fixtures/car-sample.mp4", import.meta.url)));
const original = {
  fetch: globalThis.fetch, VideoDecoder: globalThis.VideoDecoder, AudioDecoder: globalThis.AudioDecoder,
  EncodedVideoChunk: globalThis.EncodedVideoChunk, EncodedAudioChunk: globalThis.EncodedAudioChunk,
  AudioContext: globalThis.AudioContext, requestAnimationFrame: globalThis.requestAnimationFrame,
  cancelAnimationFrame: globalThis.cancelAnimationFrame,
};

class FakeVideoDecoder {
  static instances = [];
  constructor(init) {
    this.output = init.output;
    this.error = init.error;
    this.state = "unconfigured";
    this.decodeQueueSize = 0;
    this.chunks = [];
    FakeVideoDecoder.instances.push(this);
  }
  configure(config) { this.config = config; this.state = "configured"; }
  decode(chunk) {
    this.chunks.push(chunk);
    this.decodeQueueSize += 1;
    const frame = {
      timestamp: chunk.timestamp,
      displayWidth: 160, displayHeight: 90,
      closed: false,
      close() { this.closed = true; },
    };
    this.output(frame);
    this.decodeQueueSize -= 1;
  }
  async flush() {}
  close() { this.state = "closed"; }
}

class FakeAudioDecoder {
  static instances = [];
  constructor(init) {
    this.output = init.output;
    this.error = init.error;
    this.state = "unconfigured";
    this.decodeQueueSize = 0;
    this.chunks = [];
    FakeAudioDecoder.instances.push(this);
  }
  configure(config) { this.config = config; this.state = "configured"; }
  decode(chunk) {
    this.chunks.push(chunk);
    this.decodeQueueSize += 1;
    const sampleRate = this.config.sampleRate;
    const data = {
      numberOfFrames: Math.max(1, Math.round((sampleRate * (chunk.duration || 20000)) / 1e6)),
      numberOfChannels: this.config.numberOfChannels,
      sampleRate,
      timestamp: chunk.timestamp,
      closed: false,
      copyTo(plane) { plane.fill(0); },
      close() { this.closed = true; },
    };
    this.output(data);
    this.decodeQueueSize -= 1;
  }
  async flush() {}
  close() { this.state = "closed"; }
}

class FakeChunk {
  constructor(init) { Object.assign(this, init); }
}

const sources = [];
function audioNode(props = {}) {
  return {
    outputs: new Set(), ...props,
    connect(target) { this.outputs.add(target); },
    disconnect() { this.outputs.clear(); },
  };
}
// Every node the sound passes through, in order; fails if the path splits.
function soundPath(source) {
  const path = [];
  for (let node = source; node.outputs; [node] = node.outputs) {
    assert.equal(node.outputs.size, 1);
    path.push(node);
  }
  return path.slice(1);
}
class FakeAudioContext {
  static instances = [];
  constructor() {
    this.state = "suspended";
    this.currentTime = 0;
    this.destination = {};
    this.sources = 0;
    FakeAudioContext.instances.push(this);
  }
  async resume() { this.state = "running"; }
  async suspend() { this.state = "suspended"; }
  async close() { this.state = "closed"; }
  createGain() { return audioNode({ gain: { value: 1 } }); }
  createDynamicsCompressor() {
    const [threshold, knee, ratio, attack, release] = [-24, 30, 12, 0.003, 0.25].map((value) => ({ value }));
    return audioNode({ threshold, knee, ratio, attack, release });
  }
  createBuffer(channels, length, sampleRate) {
    return { numberOfChannels: channels, length, sampleRate, copyToChannel() {} };
  }
  createBufferSource() {
    const source = {
      ...audioNode(), buffer: null, startAt: null, stopped: false,
      addEventListener() {}, stop() { this.stopped = true; },
      start(when) { this.startAt = when; this.started = true; },
    };
    sources.push(source);
    return source;
  }
}

let rafId = 0;
const frames = new Map();
let players = [];

function setupGlobals({ fetchImpl } = {}) {
  FakeVideoDecoder.instances = [];
  FakeAudioDecoder.instances = [];
  FakeAudioContext.instances = [];
  sources.length = 0;
  frames.clear();
  globalThis.VideoDecoder = FakeVideoDecoder;
  globalThis.AudioDecoder = FakeAudioDecoder;
  globalThis.EncodedVideoChunk = FakeChunk;
  globalThis.EncodedAudioChunk = FakeChunk;
  globalThis.AudioContext = FakeAudioContext;
  globalThis.requestAnimationFrame = (callback) => {
    const id = ++rafId;
    frames.set(id, callback);
    return id;
  };
  globalThis.cancelAnimationFrame = (id) => { frames.delete(id); };
  globalThis.fetch = fetchImpl || (async () => new Response(sample, {
    status: 200, headers: { "X-Streambert-Duration": "1.200" },
  }));
}

function canvas() {
  const calls = { drawImage: [], fillRect: [] };
  return {
    width: 0, height: 0, clientWidth: 640, clientHeight: 360,
    getBoundingClientRect: () => ({ width: 640, height: 360 }),
    getContext() {
      return {
        fillStyle: "",
        fillRect: (...args) => calls.fillRect.push(args),
        drawImage: (...args) => calls.drawImage.push(args),
      };
    },
    calls,
  };
}

function runFrame() {
  const [id, callback] = frames.entries().next().value || [];
  if (!callback) return;
  frames.delete(id);
  callback();
}

async function settle() {
  for (let index = 0; index < 8; index += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

function createPlayer(canvasObj, hooks = {}) {
  const player = new CarPlayer({ canvas: canvasObj, hooks });
  players.push(player);
  return player;
}

afterEach(() => {
  for (const player of players) player.destroy();
  players = [];
  frames.clear();
});
after(() => {
  Object.assign(globalThis, original);
});

test("carPlayerAvailable requires WebCodecs and Web Audio", () => {
  assert.equal(carPlayerAvailable({ VideoDecoder: class {}, AudioContext: class {} }), true);
  assert.equal(carPlayerAvailable({ AudioContext: class {} }), false);
  assert.equal(carPlayerAvailable({ VideoDecoder: class {} }), false);
});

test("CarPlayer demuxes fMP4, decodes with WebCodecs, draws and reports progress", async () => {
  setupGlobals();
  const canvasObj = canvas();
  const events = { time: [], duration: [], state: [], dimensions: [], frames: 0, ended: 0, errors: [] };
  const player = createPlayer(canvasObj, {
    onTime: (value) => events.time.push(value),
    onDuration: (value) => events.duration.push(value),
    onState: (value) => events.state.push(value),
    onDimensions: (w, h) => events.dimensions.push([w, h]),
    onFrame: () => { events.frames += 1; },
    onEnded: () => { events.ended += 1; },
    onError: (error) => events.errors.push(error),
  });

  await player.load({ url: "/s/test/car.mp4?exp=1&sig=x", start: 0, duration: 0, autoplay: true });
  await settle();
  assert.equal(FakeVideoDecoder.instances.length, 1);
  const videoDecoder = FakeVideoDecoder.instances[0];
  assert.match(videoDecoder.config.codec, /^avc1\./);
  assert.ok(videoDecoder.config.description instanceof Uint8Array);
  assert.equal(videoDecoder.config.codedWidth, 160);
  assert.equal(videoDecoder.config.codedHeight, 90);
  assert.ok(videoDecoder.chunks.length > 0);
  assert.equal(videoDecoder.chunks[0].type, "key");
  assert.equal(FakeAudioDecoder.instances.length, 1);
  const audioDecoder = FakeAudioDecoder.instances[0];
  assert.equal(audioDecoder.config.codec, "mp4a.40.2");
  assert.ok(audioDecoder.config.description instanceof Uint8Array);
  assert.deepEqual(events.duration, [1.2]);
  assert.deepEqual(events.dimensions, [[160, 90]]);
  assert.equal(FakeAudioContext.instances[0].state, "running");
  assert.ok(sources.length > 0);
  assert.ok(sources[0].started);

  const audioCtx = FakeAudioContext.instances[0];
  audioCtx.currentTime = 0.5;
  for (let index = 0; index < 8; index += 1) runFrame();
  assert.ok(canvasObj.calls.drawImage.length > 0);
  assert.equal(canvasObj.calls.drawImage[0][0].displayWidth, 160);
  assert.equal(canvasObj.width, 640);
  assert.equal(canvasObj.height, 360);
  assert.ok(events.frames > 0);
  assert.ok(events.time.some((value) => value >= 0.2));

  // Advance to the end: it drains and reports ended once.
  audioCtx.currentTime = 1.8;
  for (let index = 0; index < 20 && events.ended === 0; index += 1) runFrame();
  assert.equal(events.ended, 1);
  assert.equal(events.state.at(-1), true);
  assert.equal(events.errors.length, 0);
});

test("volume boost puts a compressor before the volume, and turning it off removes it", async () => {
  setupGlobals();
  const player = createPlayer(canvas());
  player.setVolume(0.5);
  await player.load({ url: "/car.mp4", start: 0, duration: 0, autoplay: true });
  await settle();
  const levels = () => soundPath(sources[0]).map((node) => node.gain?.value ?? "compressor");
  assert.deepEqual(levels(), [1, 0.5]);

  player.setBoost(true);
  assert.deepEqual(levels(), [2, "compressor", 0.5]);
  const compressor = soundPath(sources[0])[1];
  assert.equal(compressor.threshold.value, -20);
  assert.equal(compressor.ratio.value, 6);
  player.setVolume(0.25);
  assert.deepEqual(levels(), [2, "compressor", 0.25]);
  await player.setMuted(true);
  assert.deepEqual(levels(), [2, "compressor", 0]);
  await player.setMuted(false);

  player.setBoost(false);
  assert.deepEqual(levels(), [1, 0.25]);
});

test("volume boost chosen before loading applies from the first sound and survives a seek", async () => {
  setupGlobals();
  const player = createPlayer(canvas());
  player.setBoost(true);
  await player.load({ url: "/car.mp4", start: 0, duration: 0, autoplay: true });
  await settle();
  assert.equal(soundPath(sources[0]).length, 3);
  const before = sources.length;
  await player.seek(0.5);
  await settle();
  assert.ok(sources.length > before);
  assert.equal(soundPath(sources.at(-1)).length, 3);
});

test("CarPlayer replays from the beginning when started at the end", async () => {
  const calls = [];
  setupGlobals({
    fetchImpl: async (url) => {
      calls.push(String(url));
      return new Response(sample, { status: 200, headers: { "X-Streambert-Duration": "1.200" } });
    },
  });
  const errors = [];
  const player = createPlayer(canvas(), { onError: (error) => errors.push(error) });
  await player.load({ url: "/s/test/car.mp4?exp=1&sig=x", start: 1.2, autoplay: true, resumeFromSaved: true });
  await settle();
  assert.equal(calls.length, 2);
  assert.match(calls[0], /start=1\.200/);
  assert.match(calls[1], /start=0\.000/);
  assert.equal(errors.length, 0);
  assert.equal(FakeVideoDecoder.instances.length, 1);
});

test("CarPlayer seeks by fetching a new stream at the requested start and stops old audio", async () => {
  const calls = [];
  setupGlobals({
    fetchImpl: async (url) => {
      calls.push(String(url));
      return new Response(sample, { status: 200, headers: { "X-Streambert-Duration": "1.200" } });
    },
  });
  const canvasObj = canvas();
  const errors = [];
  const player = createPlayer(canvasObj, { onError: (error) => errors.push(error) });
  await player.load({ url: "/s/test/car.mp4?exp=1&sig=x&height=360", start: 0, autoplay: true });
  await settle();
  assert.equal(calls.length, 1);
  assert.match(calls[0], /start=0\.000/);
  assert.match(calls[0], /height=360/);
  const firstAudio = sources.slice();

  const seekPromise = player.seek(0.5);
  await seekPromise;
  await settle();
  assert.equal(calls.length, 2);
  assert.match(calls[1], /start=0\.500/);
  assert.ok(firstAudio.every((source) => source.stopped));
  assert.equal(FakeVideoDecoder.instances.length, 2);
  assert.equal(FakeVideoDecoder.instances[0].state, "closed");
  assert.equal(errors.length, 0);
});

test("CarPlayer pause closes the pipeline, and play reloads from the paused position", async () => {
  const calls = [];
  setupGlobals({
    fetchImpl: async (url) => {
      calls.push(String(url));
      return new Response(sample, { status: 200, headers: { "X-Streambert-Duration": "1.200" } });
    },
  });
  const canvasObj = canvas();
  const states = [];
  const player = createPlayer(canvasObj, { onState: (value) => states.push(value) });
  await player.load({ url: "/s/test/car.mp4?exp=1&sig=x", start: 0, autoplay: true });
  await settle();
  const audioCtx = FakeAudioContext.instances[0];
  audioCtx.currentTime = 1;
  runFrame();
  player.pause();
  assert.equal(player.paused, true);
  assert.equal(audioCtx.state, "suspended");
  assert.equal(states.at(-1), true);
  assert.equal(player.abort, null, "network stream aborted on pause");
  assert.equal(player.vDecoder, null, "decoders released on pause");
  const held = player.currentTime;
  assert.ok(held > 0 && held < 1.2, `held position ${held}`);
  await player.play();
  assert.equal(player.paused, false);
  assert.equal(audioCtx.state, "running");
  assert.equal(states.at(-1), false);
  assert.equal(calls.length, 2);
  const start = Number(new URL(calls[1]).searchParams.get("start"));
  assert.ok(Math.abs(start - held) < 0.1, `reloaded from ${start} near ${held}`);
});

test("explicit seek to the very end ends playback instead of replaying from 0", async () => {
  const calls = [];
  setupGlobals({
    fetchImpl: async (url) => {
      calls.push(String(url));
      return new Response(sample, { status: 200, headers: { "X-Streambert-Duration": "1.200" } });
    },
  });
  let ended = 0;
  const player = createPlayer(canvas(), { onEnded: () => { ended += 1; } });
  await player.load({ url: "/s/test/car.mp4?exp=1&sig=x", start: 0, autoplay: true });
  await settle();
  await player.seek(1.2);
  await settle();
  assert.equal(ended, 1);
  assert.equal(player.paused, true);
  assert.equal(player.currentTime, 1.2);
  assert.equal(calls.length, 1, "seek to end does not reload from 0");
});

test("CarPlayer reports an HTTP failure", async () => {
  setupGlobals({
    fetchImpl: async () => new Response(JSON.stringify({ error: "Could not start in-car playback", detail: "ffmpeg failed" }), {
      status: 502, headers: { "Content-Type": "application/json" },
    }),
  });
  const errors = [];
  const player = createPlayer(canvas(), { onError: (error) => errors.push(error) });
  await player.load({ url: "/s/test/car.mp4?exp=1&sig=x", start: 0, autoplay: true });
  await settle();
  assert.equal(errors.length, 1);
  assert.match(errors[0].message, /ffmpeg failed/);
});

test("MP4Box sample buffers are released after extraction", async () => {
  setupGlobals();
  const player = createPlayer(canvas());
  await player.load({ url: "/s/test/car.mp4?exp=1&sig=x", start: 0, autoplay: true });
  const mp4 = player.mp4;
  let releases = 0;
  const release = mp4.releaseUsedSamples.bind(mp4);
  mp4.releaseUsedSamples = (...args) => { releases += 1; return release(...args); };
  await settle();
  assert.ok(releases > 0, "releaseUsedSamples was called");
  assert.ok(mp4.getAllocatedSampleDataSize() < 4096,
    `retained ${mp4.getAllocatedSampleDataSize()} bytes of sample data`);
});

test("a stale flush rejection after seek cannot fail the new load", async () => {
  setupGlobals();
  const errors = [];
  const player = createPlayer(canvas(), { onError: (error) => errors.push(error) });
  await player.load({ url: "/s/old", start: 0, autoplay: false });
  // An in-flight decoder flush on the real _pumpDecode path that rejects on close.
  let rejectFlush;
  const staleDecoder = {
    state: "configured", decodeQueueSize: 0,
    flush: () => new Promise((_, reject) => { rejectFlush = reject; }),
    close() { this.state = "closed"; rejectFlush?.(new DOMException("Aborted due to close()", "AbortError")); },
  };
  player.vDecoder = staleDecoder;
  player.vFlushed = false;
  player.fetchDone = true;
  player.pendingVideo = [];
  player._pumpDecode();
  assert.equal(typeof rejectFlush, "function");
  await player.load({ url: "/s/new", start: 0.5, autoplay: false });
  await settle();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(player.failed, false);
  assert.equal(errors.length, 0);
  assert.equal(player.url, "/s/new");
  assert.equal(player.generation > 1, true);
});

test("a slow old HTTP error body cannot fail a newer load", async () => {
  let releaseJson;
  let fetches = 0;
  setupGlobals({
    fetchImpl: async (url) => {
      fetches += 1;
      if (String(url).includes("old")) {
        return { ok: false, status: 503, json: () => new Promise((resolve) => { releaseJson = resolve; }) };
      }
      return new Response(sample, { status: 200, headers: { "X-Streambert-Duration": "1.200" } });
    },
  });
  const errors = [];
  const player = createPlayer(canvas(), { onError: (error) => errors.push(error) });
  const first = player.load({ url: "/s/old", start: 0, autoplay: false });
  while (!releaseJson) await new Promise((resolve) => setTimeout(resolve, 1));
  await player.load({ url: "/s/new", start: 0.4, autoplay: false });
  releaseJson({ detail: "old server 503" });
  await first;
  await settle();
  assert.equal(fetches >= 2, true);
  assert.equal(player.failed, false);
  assert.equal(errors.length, 0);
  assert.equal(player.url, "/s/new");
});

test("a slow audio resume followed by pause does not emit stale playing state", async () => {
  setupGlobals();
  const states = [];
  const player = createPlayer(canvas(), { onState: (value) => states.push(value) });
  await player.load({ url: "/s/test/car.mp4?exp=1&sig=x", start: 0, autoplay: false });
  const ctx = FakeAudioContext.instances[0];
  ctx.state = "suspended";
  ctx.resume = () => new Promise((resolve) => { setTimeout(() => { ctx.state = "running"; resolve(); }, 60); });
  const playing = player.play();
  await new Promise((resolve) => setTimeout(resolve, 10));
  player.pause();
  await playing;
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(player.paused, true);
  assert.equal(states.at(-1), true);
  assert.equal(player.abort, null);
});

test("failed unmute stays muted and never rejects if destroyed mid-resume", async () => {
  setupGlobals();
  let blocked = 0;
  const player = createPlayer(canvas(), { onAudioBlocked: () => { blocked += 1; } });
  await player.load({ url: "/s/test/car.mp4?exp=1&sig=x", start: 0, autoplay: true });
  await settle();
  player.audioBlocked = true;
  player.muted = true;
  player.audioCtx.state = "suspended";
  player.audioCtx.resume = async () => {}; // stays suspended
  const beforeBlocked = blocked;
  await player.setMuted(false);
  assert.equal(player.muted, true);
  assert.equal(player.audioBlocked, true);
  assert.equal(blocked, beforeBlocked + 1, "audioBlocked hook re-fired on failed unmute");

  let resolveSlow;
  player.audioBlocked = true;
  player.audioCtx.state = "suspended";
  player.audioCtx.resume = () => new Promise((resolve) => { resolveSlow = resolve; });
  const pending = player.setMuted(false);
  player.destroy();
  resolveSlow?.();
  await pending; // must not reject on null audioCtx
  assert.equal(player.destroyed, true);
});

test("fetch read-ahead throttle has a maximum wait time even under queue pressure", async () => {
  setupGlobals();
  const half = Math.floor(sample.length / 2);
  let index = 0;
  let reads = 0;
  const stream = new ReadableStream({
    pull(controller) {
      if (index >= sample.length) { controller.close(); return; }
      const next = sample.subarray(index, index === 0 ? half : sample.length);
      index += next.length;
      reads += 1;
      controller.enqueue(new Uint8Array(next));
    },
  });
  globalThis.fetch = async () => new Response(stream, {
    status: 200, headers: { "X-Streambert-Duration": "1.200" },
  });
  const player = new CarPlayer({ canvas: canvas(), hooks: {}, fetchThrottleMaxMs: 20 });
  players.push(player);
  const origAppend = player._append.bind(player);
  let appendedBytes = 0;
  player._append = (value) => {
    appendedBytes += value.byteLength;
    player.fetchPaused = true; // queue pressure that never clears
    return origAppend(value);
  };
  await player.load({ url: "/s/test/car.mp4", start: 0, autoplay: true });
  for (let i = 0; i < 50 && appendedBytes < sample.length; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.ok(reads >= 2, "reader.read resumed after max throttle window");
  assert.equal(appendedBytes, sample.length, "stream kept reading despite fetchPaused stuck true");
});

test("canvas redraws the last frame when resized or fullscreened while paused", async () => {
  setupGlobals();
  const drawn = [];
  const canvasObj = {
    width: 0, height: 0, clientWidth: 640, clientHeight: 360,
    getBoundingClientRect: () => ({ width: canvasObj.clientWidth, height: canvasObj.clientHeight }),
    getContext: () => ({ fillStyle: "", fillRect() {}, drawImage: (f) => drawn.push(f) }),
  };
  const player = createPlayer(canvasObj, {});
  await player.load({ url: "/s/test/car.mp4", start: 0, autoplay: true });
  await settle();
  const ctx = FakeAudioContext.instances[0];
  ctx.currentTime = 0.6;
  for (let i = 0; i < 5 && !drawn.length; i += 1) runFrame();
  assert.ok(drawn.length > 0, "a frame was drawn before pause");
  player.pause();
  const before = drawn.length;
  canvasObj.clientWidth = 800;
  canvasObj.clientHeight = 450;
  player._onViewportChange();
  assert.equal(canvasObj.width, 800);
  assert.equal(drawn.length, before + 1, "last frame redrawn after resize while paused");
});

test("MP4Box onError reports the message argument, not just the module name", async () => {
  setupGlobals();
  const errors = [];
  const player = createPlayer(canvas(), { onError: (error) => errors.push(error) });
  await player.load({ url: "/s/test/car.mp4", start: 0, autoplay: true });
  player.mp4.onError("ISOFile", "Invalid trun atom");
  assert.equal(errors.length, 1);
  assert.equal(errors[0].message, "Invalid trun atom");
});

test("startup watchdog fails a hung start with an error instead of an endless black screen", async () => {
  let capturedSignal = null;
  setupGlobals({
    fetchImpl: (_url, options) => {
      capturedSignal = options.signal;
      return new Promise(() => {}); // hangs forever without watchdog
    },
  });
  const errors = [];
  const player = new CarPlayer({ canvas: canvas(), hooks: { onError: (e) => errors.push(e) }, startTimeoutMs: 50 });
  players.push(player);
  await player.load({ url: "/s/test/car.mp4?exp=1&sig=x", start: 0, autoplay: true });
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.equal(errors.length, 1);
  assert.match(errors[0].message, /Timed out starting in-car playback/);
  assert.equal(player.failed, true);
  assert.equal(capturedSignal?.aborted, true, "watchdog aborts the hung fetch");

  // A normal load that draws a frame before the timeout never trips it.
  setupGlobals();
  const healthyErrors = [];
  const healthy = new CarPlayer({ canvas: canvas(), hooks: { onError: (e) => healthyErrors.push(e) }, startTimeoutMs: 50 });
  players.push(healthy);
  await healthy.load({ url: "/s/test/car.mp4?exp=1&sig=x", start: 0, autoplay: true });
  await settle();
  FakeAudioContext.instances.at(-1).currentTime = 0.6;
  for (let i = 0; i < 10 && !healthy.previewDrawn; i++) runFrame();
  assert.ok(healthy.previewDrawn);
  await new Promise((resolve) => setTimeout(resolve, 350));
  assert.deepEqual(healthyErrors, []);
});

test("startup watchdog ignores a stopped player and a decoded but undrawn picture", async () => {
  const start = async (act) => {
    const errors = [];
    const player = new CarPlayer({ canvas: canvas(), hooks: { onError: (e) => errors.push(e.message) }, startTimeoutMs: 50 });
    players.push(player);
    await player.load({ url: "/s/test/car.mp4?exp=1&sig=x", start: 0, duration: 100, autoplay: true });
    await act(player);
    return errors;
  };
  const hang = () => setupGlobals({ fetchImpl: () => new Promise(() => {}) });
  hang();
  const paused = await start((player) => player.pause());
  const ended = await start((player) => player.seek(100));
  setupGlobals();
  // A hidden tab: frames are decoded, but requestAnimationFrame never runs.
  const hidden = await start(async (player) => {
    await settle();
    assert.ok(player.frames.length > 0);
    assert.equal(player.previewDrawn, false);
  });
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.deepEqual({ paused, ended, hidden }, { paused: [], ended: [], hidden: [] });
});

test("startup watchdog waits while data keeps arriving, then fails once it stops", async () => {
  let body;
  setupGlobals({
    fetchImpl: async () => new Response(new ReadableStream({ start(controller) { body = controller; } })),
  });
  const errors = [];
  const player = new CarPlayer({ canvas: canvas(), hooks: { onError: (e) => errors.push(e.message) }, startTimeoutMs: 600 });
  players.push(player);
  await player.load({ url: "/s/test/car.mp4?exp=1&sig=x", start: 0, autoplay: true });
  for (let i = 0; i < 12; i++) {
    body.enqueue(new Uint8Array([0, 0, 0, 8, 0x66, 0x72, 0x65, 0x65])); // an empty "free" box
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.deepEqual(errors, []);
  await new Promise((resolve) => setTimeout(resolve, 1100));
  assert.deepEqual(errors, ["Timed out starting in-car playback"]);
});
