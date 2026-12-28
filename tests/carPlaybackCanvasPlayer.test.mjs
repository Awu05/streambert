// Play while driving with a real stream: the canvas WebCodecs engine takes
// over from <video>, without ever loading a source into the video element.
import { window } from "./dom.mjs";
import { test, afterEach, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const { createElement: h, useState: useReactState } = await import("react");
const { render, screen, fireEvent, cleanup, waitFor } = await import("@testing-library/react");
await import("../src/i18n.js");
const { default: WebPlayer } = await import("../src/components/WebPlayer.jsx");
const { isCarPlaybackOn, isCarVolumeBoostOn, saveCarPlayback, saveCarVolumeBoost } = await import("../src/web/carPlayback.js");

const sample = readFileSync(fileURLToPath(new URL("./fixtures/car-sample.mp4", import.meta.url)));
const HINT = "For passengers only. Keeps the picture visible in a moving Tesla.";

class FakeVideoDecoder {
  static instances = [];
  constructor(init) {
    this.output = init.output;
    this.state = "unconfigured";
    this.decodeQueueSize = 0;
    FakeVideoDecoder.instances.push(this);
  }
  configure(config) { this.config = config; this.state = "configured"; }
  decode(chunk) {
    this.decodeQueueSize += 1;
    this.output({
      timestamp: chunk.timestamp, displayWidth: 160, displayHeight: 90, closed: false,
      close() { this.closed = true; },
    });
    this.decodeQueueSize -= 1;
  }
  async flush() {}
  close() { this.state = "closed"; }
}
class FakeAudioDecoder {
  constructor(init) { this.output = init.output; this.state = "unconfigured"; this.decodeQueueSize = 0; }
  configure(config) { this.config = config; this.state = "configured"; }
  decode(chunk) {
    const rate = this.config.sampleRate;
    this.output({
      numberOfFrames: Math.max(1, Math.round(rate * (chunk.duration || 20000) / 1e6)),
      numberOfChannels: this.config.numberOfChannels, sampleRate: rate, timestamp: chunk.timestamp,
      copyTo(plane) { plane.fill(0); }, close() {},
    });
  }
  async flush() {}
  close() { this.state = "closed"; }
}
class FakeChunk { constructor(init) { Object.assign(this, init); } }
function audioNode(props = {}) {
  return {
    outputs: new Set(), ...props,
    connect(target) { this.outputs.add(target); },
    disconnect() { this.outputs.clear(); },
  };
}
class FakeAudioContext {
  static instances = [];
  constructor() {
    this.state = "suspended";
    this.currentTime = 0;
    this.destination = {};
    this.sources = [];
    this.compressor = null;
    FakeAudioContext.instances.push(this);
  }
  async resume() { this.state = "running"; }
  async suspend() { this.state = "suspended"; }
  async close() { this.state = "closed"; }
  createGain() { return audioNode({ gain: { value: 1 } }); }
  createDynamicsCompressor() {
    const [threshold, knee, ratio, attack, release] = [-24, 30, 12, 0.003, 0.25].map((value) => ({ value }));
    this.compressor = audioNode({ threshold, knee, ratio, attack, release });
    return this.compressor;
  }
  get boosted() {
    const [input] = this.sources[0].outputs;
    return input.outputs.has(this.compressor);
  }
  createBuffer(channels, length, sampleRate) {
    return { numberOfChannels: channels, length, sampleRate, copyToChannel() {} };
  }
  createBufferSource() {
    const source = { ...audioNode(), addEventListener() {}, stop() {}, start() {} };
    this.sources.push(source);
    return source;
  }
}

const originals = {};
const FAKE_GLOBALS = {
  VideoDecoder: FakeVideoDecoder, AudioDecoder: FakeAudioDecoder,
  EncodedVideoChunk: FakeChunk, EncodedAudioChunk: FakeChunk, AudioContext: FakeAudioContext,
};
const originalGetContext = window.HTMLCanvasElement.prototype.getContext;
const draws = [];
window.HTMLCanvasElement.prototype.getContext = function getContext() {
  return {
    fillStyle: "",
    fillRect() {},
    drawImage: (...args) => draws.push(args),
  };
};
let fetchCalls = [];
const originalFetch = globalThis.fetch;

function installFakes() {
  for (const [name, value] of Object.entries(FAKE_GLOBALS)) {
    originals[name] = globalThis[name];
    globalThis[name] = value;
  }
  FakeVideoDecoder.instances = [];
  FakeAudioContext.instances = [];
  draws.length = 0;
  fetchCalls = [];
  globalThis.fetch = async (url) => {
    const value = String(url);
    fetchCalls.push(value);
    if (value.includes("car.mp4")) {
      return new Response(sample, { status: 200, headers: { "X-Streambert-Duration": "1.200" } });
    }
    if (value.includes("subtitles.vtt")) {
      return new Response("WEBVTT\n\n00:00:00.500 --> 00:00:03.000\nHello from the car\n", { status: 200 });
    }
    return new Response("", { status: 404 });
  };
}

afterEach(() => {
  cleanup();
  saveCarPlayback(false);
  saveCarVolumeBoost(false);
  for (const [name, value] of Object.entries(originals)) {
    if (value === undefined) delete globalThis[name];
    else globalThis[name] = value;
  }
  globalThis.fetch = originalFetch;
});
after(() => {
  window.HTMLCanvasElement.prototype.getContext = originalGetContext;
});

const carSource = "/s/car000000000000000000000000000001/car.mp4?exp=1&sig=x";
const normalSource = "/s/car000000000000000000000000000001/index.mp4?exp=1&sig=x";

function renderPlayer(props = {}) {
  return render(h(WebPlayer, {
    src: normalSource, carSrc: carSource, kind: "mp4", streamId: "car-stream",
    startAt: 0, title: "Movie", onClose() {}, ...props,
  }));
}

test("Play while driving switches to the canvas engine and leaves the video empty", async () => {
  installFakes();
  const { container } = renderPlayer();
  const video = container.querySelector("video");
  assert.equal(video.getAttribute("src"), normalSource);
  Object.defineProperty(video, "paused", { configurable: true, get: () => false });
  fireEvent.play(video);

  fireEvent.click(screen.getByRole("button", { name: "Options" }));
  fireEvent.click(screen.getByRole("menuitem", { name: /Play while driving/ }));
  await waitFor(() => assert.equal(FakeVideoDecoder.instances.length, 1));

  assert.equal(video.getAttribute("src"), null);
  assert.equal(video.paused, false);
  await waitFor(() => assert.ok(screen.getByText(HINT)));
  assert.ok(fetchCalls.some((url) => url.includes("car.mp4?exp=1&sig=x&height=720&start=0.000")), fetchCalls.join("\n"));
  assert.match(FakeVideoDecoder.instances[0].config.codec, /^avc1\./);

  const audio = FakeAudioContext.instances[0];
  audio.currentTime = 0.5;
  await waitFor(() => assert.ok(draws.length > 0));
  assert.equal(draws[0][0].displayWidth, 160);
  await waitFor(() => {
    const seek = container.querySelector("input[data-seek]");
    assert.equal(seek.getAttribute("max"), "1.2");
  });

  // Turning it off tears the engine down and gives the stream back to <video>.
  fireEvent.click(screen.getByRole("button", { name: "Options" }));
  fireEvent.click(screen.getByRole("menuitem", { name: /Play while driving/ }));
  await waitFor(() => assert.equal(video.getAttribute("src"), normalSource));
  assert.equal(FakeAudioContext.instances[0].state, "closed");
  assert.equal(container.querySelector("canvas.web-player-mirror"), null);
});

test("car mode controls pause, resume and seek through the canvas player", async () => {
  installFakes();
  saveCarPlayback(true);
  const { container } = renderPlayer();
  await waitFor(() => assert.equal(FakeVideoDecoder.instances.length, 1));
  const audio = FakeAudioContext.instances[0];
  await waitFor(() => assert.ok(screen.getByRole("button", { name: "Pause" })));

  fireEvent.click(screen.getByRole("button", { name: "Pause" }));
  await waitFor(() => assert.equal(audio.state, "suspended"));
  await waitFor(() => assert.ok(screen.getByRole("button", { name: "Play" })));
  fireEvent.click(screen.getByRole("button", { name: "Play" }));
  await waitFor(() => assert.equal(audio.state, "running"));
  await waitFor(() => assert.ok(screen.getByRole("button", { name: "Pause" })));

  const beforeSeekDecoders = FakeVideoDecoder.instances.length;
  const seek = container.querySelector("input[data-seek]");
  fireEvent.change(seek, { target: { value: "0.5" } });
  await waitFor(() => assert.ok(fetchCalls.some((url) => url.includes("start=0.500")), fetchCalls.join("\n")));
  await waitFor(() => assert.ok(FakeVideoDecoder.instances.length > beforeSeekDecoders));
});

test("the remembered car setting starts the canvas engine without loading <video>", async () => {
  installFakes();
  saveCarPlayback(true);
  const { container } = renderPlayer();
  const video = container.querySelector("video");
  await waitFor(() => assert.equal(FakeVideoDecoder.instances.length, 1));
  assert.equal(video.getAttribute("src"), null);
  assert.ok(fetchCalls.some((url) => url.includes("car.mp4")));
  assert.ok(!fetchCalls.some((url) => url.includes("index.mp4")));
});

test("Volume boost is offered in car mode only, applies at once and is remembered", async () => {
  installFakes();
  renderPlayer();
  fireEvent.click(screen.getByRole("button", { name: "Options" }));
  assert.equal(screen.queryAllByRole("menuitem", { name: /Volume boost/ }).length, 0);
  fireEvent.click(screen.getByRole("menuitem", { name: /Play while driving/ }));
  await waitFor(() => assert.ok(FakeAudioContext.instances[0]?.sources.length));
  assert.equal(FakeAudioContext.instances[0].boosted, false);

  const loads = fetchCalls.length;
  fireEvent.click(screen.getByRole("button", { name: "Options" }));
  fireEvent.click(screen.getByRole("menuitem", { name: /Volume boost.*Off/ }));
  assert.equal(FakeAudioContext.instances[0].boosted, true);
  assert.equal(isCarVolumeBoostOn(), true);
  assert.equal(fetchCalls.length, loads);

  cleanup();
  saveCarPlayback(true);
  renderPlayer();
  await waitFor(() => assert.ok(FakeAudioContext.instances[1]?.sources.length));
  assert.equal(FakeAudioContext.instances[1].boosted, true);
  fireEvent.click(screen.getByRole("button", { name: "Options" }));
  fireEvent.click(screen.getByRole("menuitem", { name: /Volume boost.*On/ }));
  assert.equal(FakeAudioContext.instances[1].boosted, false);
  assert.equal(isCarVolumeBoostOn(), false);
  assert.equal(isCarPlaybackOn(), true);
});

test("car mode shows WebVTT subtitles from the canvas clock", async () => {
  installFakes();
  saveCarPlayback(true);
  const { container } = renderPlayer({
    subtitles: [{ src: "/subtitles.vtt", lang: "en", label: "English", default: true }],
    subtitleLanguage: "en",
  });
  await waitFor(() => assert.equal(FakeVideoDecoder.instances.length, 1));
  await waitFor(() => assert.ok(fetchCalls.some((url) => url.includes("subtitles.vtt"))));
  const audio = FakeAudioContext.instances[0];
  audio.currentTime = 2;
  await waitFor(() => assert.ok(screen.getByText("Hello from the car")), { timeout: 1500 });
  assert.ok(container.querySelector(".web-player-caption"));
});

// A parent that behaves like BrowserMediaPlayer/DownloadedWebPlayer on fatal errors.
function FatalParentProbe({ ...props }) {
  const [failed, setFailed] = useReactState(false);
  if (failed) return h("div", { "data-testid": "parent-fatal" }, "fatal parent screen");
  return h(WebPlayer, {
    src: normalSource, carSrc: carSource, kind: "mp4", streamId: "car-stream",
    startAt: 0, title: "Movie", onClose() {},
    onError: (message) => { errors.push(message); setFailed(true); }, ...props,
  });
}
const errors = [];

test("missing WebCodecs never ejects to a fatal parent screen and can be turned off in place", async () => {
  installFakes();
  errors.length = 0;
  globalThis.VideoDecoder = undefined;
  saveCarPlayback(true);
  const { container } = render(h(FatalParentProbe, {}));
  await waitFor(() => assert.ok(screen.getByText(/Play while driving needs a browser with WebCodecs/)));
  assert.equal(errors.length, 0, "parent onError was not called");
  assert.equal(screen.queryByTestId("parent-fatal"), null);
  assert.equal(isCarPlaybackOn(), true, "setting stays on until user turns it off");
  assert.equal(container.querySelector("video").getAttribute("src"), null);
  assert.equal(fetchCalls.length, 0);

  fireEvent.click(screen.getByRole("button", { name: "Turn off Play while driving" }));
  await waitFor(() => assert.equal(container.querySelector("video").getAttribute("src"), normalSource));
  assert.equal(isCarPlaybackOn(), false);
  assert.equal(screen.queryByText(/Play while driving needs a browser with WebCodecs/), null);
});

test("an HTTP 502 from the car stream offers Retry inside the player and Retry succeeds", async () => {
  installFakes();
  errors.length = 0;
  let failCar = true;
  globalThis.fetch = async (url) => {
    const value = String(url);
    fetchCalls.push(value);
    if (value.includes("car.mp4") && failCar) {
      return new Response(JSON.stringify({ error: "Could not start in-car playback", detail: "ffmpeg missing" }), {
        status: 502, headers: { "Content-Type": "application/json" },
      });
    }
    if (value.includes("car.mp4")) {
      return new Response(sample, { status: 200, headers: { "X-Streambert-Duration": "1.200" } });
    }
    return new Response("", { status: 404 });
  };
  saveCarPlayback(true);
  const { container } = render(h(FatalParentProbe, {}));
  await waitFor(() => assert.ok(screen.getByText(/in-car player: ffmpeg missing/)));
  assert.equal(errors.length, 0);
  assert.equal(screen.queryByTestId("parent-fatal"), null);

  failCar = false;
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  await waitFor(() => assert.equal(FakeVideoDecoder.instances.length, 1));
  await waitFor(() => assert.equal(screen.queryByText(/in-car player: ffmpeg missing/), null));
  assert.ok(container.querySelector("canvas.web-player-mirror"));
  assert.equal(isCarPlaybackOn(), true);
});

test("changing quality in car mode reloads the car stream at that height from the current position", async () => {
  installFakes();
  saveCarPlayback(true);
  renderPlayer({ kind: "hls" });
  await waitFor(() => assert.equal(FakeVideoDecoder.instances.length, 1));
  await waitFor(() => assert.ok(fetchCalls.some((url) => url.includes("height=720"))));

  const seekInput = document.querySelector("input[data-seek]");
  fireEvent.change(seekInput, { target: { value: "0.5" } });
  await waitFor(() => assert.ok(fetchCalls.some((url) => url.includes("start=0.500"))));

  fireEvent.click(screen.getByRole("button", { name: "Options" }));
  fireEvent.click(screen.getByRole("menuitem", { name: /Quality/ }));
  fireEvent.click(screen.getByRole("menuitemradio", { name: "480p" }));
  await waitFor(() => {
    const urls = fetchCalls.filter((url) => url.includes("car.mp4")).map((url) => new URL(url));
    assert.ok(urls.some((url) => url.searchParams.get("height") === "480" &&
      Number(url.searchParams.get("start")) > 0.2), fetchCalls.join("\n"));
  });
});

test("car mode reports progress on pause", async () => {
  installFakes();
  saveCarPlayback(true);
  const progress = [];
  const { container } = renderPlayer({ onProgress: (p) => progress.push(p) });
  const video = container.querySelector("video");
  await waitFor(() => assert.equal(video.paused, false));
  progress.length = 0;
  fireEvent.click(screen.getByRole("button", { name: "Pause" }));
  await waitFor(() => assert.equal(progress.length, 1));
  assert.equal(typeof progress[0].currentTime, "number");
  assert.equal(video.paused, true);
});

test("toggling car mode keeps pause state in both directions", async () => {
  installFakes();
  const playSpy = window.HTMLMediaElement.prototype.play;
  let nativePlays = 0;
  window.HTMLMediaElement.prototype.play = function play() { nativePlays += 1; return playSpy.call(this); };
  try {
    // Start native and paused, then toggle car mode on: stays paused.
    const { container } = renderPlayer({ carSrc: carSource, startAt: 0 });
    const video = container.querySelector("video");
    fireEvent.click(screen.getByRole("button", { name: "Options" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /Play while driving/ }));
    await waitFor(() => assert.equal(FakeVideoDecoder.instances.length, 1));
    assert.equal(video.paused, true, "paused car mode stays paused");

    // Toggle back off while paused: native player must not autoplay.
    const beforeNative = nativePlays;
    fireEvent.click(screen.getByRole("button", { name: "Options" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /Play while driving/ }));
    await waitFor(() => assert.equal(video.getAttribute("src"), normalSource));
    assert.equal(nativePlays, beforeNative, "native player did not autoplay after toggle");
  } finally {
    window.HTMLMediaElement.prototype.play = playSpy;
  }
});

test("plain HTTP without WebCodecs explains HTTPS/localhost instead of blaming the browser", async () => {
  installFakes();
  const savedSecure = Object.getOwnPropertyDescriptor(globalThis, "isSecureContext");
  const savedDecoder = globalThis.VideoDecoder;
  try {
    globalThis.VideoDecoder = undefined;
    Object.defineProperty(globalThis, "isSecureContext", { configurable: true, value: false });
    const first = renderPlayer({ carSrc: carSource });
    fireEvent.click(screen.getByRole("button", { name: "Options" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /Play while driving/ }));
    await screen.findByText(/only allow Play while driving over HTTPS or localhost/);
    assert.equal(FakeVideoDecoder.instances.length, 0);
    first.unmount();
    saveCarPlayback(false);

    Object.defineProperty(globalThis, "isSecureContext", { configurable: true, value: true });
    renderPlayer({ carSrc: carSource });
    fireEvent.click(screen.getByRole("button", { name: "Options" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /Play while driving/ }));
    await screen.findByText(/needs a browser with WebCodecs/);
  } finally {
    globalThis.VideoDecoder = savedDecoder;
    if (savedSecure) Object.defineProperty(globalThis, "isSecureContext", savedSecure);
    else delete globalThis.isSecureContext;
  }
});

test("car mode shows that it is loading until the first picture or an error", async () => {
  installFakes();
  const withSample = globalThis.fetch;
  let release;
  globalThis.fetch = async (url) => {
    await new Promise((resolve) => { release = resolve; });
    return withSample(url);
  };
  saveCarPlayback(true);
  const first = renderPlayer({ carSrc: carSource });
  await waitFor(() => assert.ok(release));
  assert.ok(screen.getByText("Preparing the video…"));
  release();
  await waitFor(() => assert.ok(FakeVideoDecoder.instances.length > 0));
  FakeAudioContext.instances.at(-1).currentTime = 0.6;
  await waitFor(() => assert.ok(draws.length > 0));
  await waitFor(() => assert.equal(screen.queryByText("Preparing the video…"), null));
  first.unmount();

  globalThis.fetch = async () => new Response("{}", { status: 502 });
  renderPlayer({ carSrc: carSource });
  await screen.findByRole("alert");
  assert.equal(screen.queryByText("Preparing the video…"), null);
});

test("the loading message goes away on pause and in an unsupported browser", async () => {
  installFakes();
  const loading = () => screen.queryByText("Preparing the video…");
  let requested = false;
  globalThis.fetch = () => { requested = true; return new Promise(() => {}); };
  saveCarPlayback(true);
  const first = renderPlayer({ carSrc: carSource });
  await waitFor(() => assert.ok(requested && loading()));
  fireEvent.click(screen.getByRole("button", { name: "Pause" }));
  await waitFor(() => assert.equal(loading(), null));
  first.unmount();

  globalThis.VideoDecoder = undefined;
  renderPlayer({ carSrc: carSource });
  await screen.findByRole("alert");
  assert.equal(loading(), null);
});

test("the big Play button isn't drawn over the loading message", async () => {
  installFakes();
  globalThis.fetch = () => new Promise(() => {});
  const { container } = renderPlayer({ carSrc: carSource });
  assert.ok(container.querySelector(".web-player-bigplay"), "shown before starting");
  fireEvent.click(screen.getByRole("button", { name: "Options" }));
  fireEvent.click(screen.getByRole("menuitem", { name: /Play while driving/ }));
  await screen.findByText("Preparing the video…");
  assert.equal(container.querySelector("[role=menu]"), null);
  assert.equal(container.querySelector(".web-player-bigplay"), null);
});
