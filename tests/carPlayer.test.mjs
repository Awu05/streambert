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
  createGain() { return { gain: { value: 1 }, connect() {} }; }
  createBuffer(channels, length, sampleRate) {
    return { numberOfChannels: channels, length, sampleRate, copyToChannel() {} };
  }
  createBufferSource() {
    const source = {
      buffer: null, startAt: null, stopped: false,
      connect() {}, addEventListener() {}, stop() { this.stopped = true; },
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
  await player.load({ url: "/s/test/car.mp4?exp=1&sig=x", start: 1.2, autoplay: true });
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

test("CarPlayer pause/resume suspends audio and reports state", async () => {
  setupGlobals();
  const canvasObj = canvas();
  const states = [];
  const player = createPlayer(canvasObj, { onState: (value) => states.push(value) });
  await player.load({ url: "/s/test/car.mp4?exp=1&sig=x", start: 0, autoplay: true });
  await settle();
  const audioCtx = FakeAudioContext.instances[0];
  audioCtx.currentTime = 1;
  runFrame();
  const before = player.currentTime;
  await player.pause();
  assert.equal(player.paused, true);
  assert.equal(audioCtx.state, "suspended");
  assert.ok(states.includes(true));
  const held = player.currentTime;
  assert.equal(held, before);
  await player.play();
  assert.equal(player.paused, false);
  assert.equal(audioCtx.state, "running");
  assert.equal(states.at(-1), false);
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
