// A canvas-only player for the browser in a moving Tesla. Tesla limits a
// <video> element to audio outside Park; this player never plays a <video>. The
// server transcodes the stream to fragmented H.264/AAC MP4, MP4Box demuxes it,
// WebCodecs decodes it, and frames are painted on a canvas while Web Audio
// plays the sound. Pausing closes the network/ffmpeg pipeline so no server
// process is held open; resuming starts a fresh stream at the paused position.
import { createFile, DataStream, Endianness } from "mp4box";

const AUDIO_START_DELAY = 0.15;
const VIDEO_START_BUFFER = 6;
const AUDIO_DECODE_QUEUE = 12;
const FETCH_VIDEO_HIGH = 180;
const FETCH_VIDEO_LOW = 60;
const FETCH_AUDIO_HIGH = 300;
const FETCH_AUDIO_LOW = 120;
// Never hold reader.read() longer than this, even under queue pressure: must
// stay well below the stream proxy's 20 s upstream inactivity timeout.
const FETCH_THROTTLE_MAX_MS = 8000;
const FIT_INTERVAL_MS = 500;
const TIME_EVENT_MS = 200;
// Longer than the server may take to answer: 10 s for playlists, 15 s for ffmpeg.
const START_TIMEOUT_MS = 30000;
// Lifts quiet sound by about 14 dB, counting the make-up gain browsers add to a
// DynamicsCompressorNode. Loud sound stays below clipping, except for clicks
// shorter than the attack time.
const BOOST_GAIN = 2;
const BOOST_COMPRESSOR = { threshold: -20, knee: 10, ratio: 6, attack: 0.003, release: 0.25 };

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function carPlayerAvailable(scope = globalThis) {
  const AudioContextCtor = scope.AudioContext || scope.webkitAudioContext;
  return typeof scope.VideoDecoder === "function" && typeof AudioContextCtor === "function";
}

function trackEntry(mp4, track) {
  const trak = mp4.getTrackById(track.id);
  return trak?.mdia?.minf?.stbl?.stsd?.entries?.[0] || null;
}

function videoDescription(mp4, track) {
  const entry = trackEntry(mp4, track);
  if (!entry?.avcC) return null;
  const stream = new DataStream(undefined, 0, Endianness.BIG_ENDIAN);
  entry.avcC.write(stream);
  return new Uint8Array(stream.buffer, 8);
}

function audioDescription(mp4, track) {
  const entry = trackEntry(mp4, track);
  const specific = entry?.esds?.esd?.descs?.[0]?.descs?.[0];
  return specific?.data ? new Uint8Array(specific.data) : null;
}

export class CarPlayer {
  constructor({ canvas, hooks = {}, fetchThrottleMaxMs = FETCH_THROTTLE_MAX_MS, startTimeoutMs = START_TIMEOUT_MS }) {
    this.canvas = canvas;
    this.canvas.style && (this.canvas.style.visibility = "visible");
    this.ctx = canvas.getContext("2d", { alpha: false });
    this.hooks = hooks;
    this.fetchThrottleMaxMs = fetchThrottleMaxMs;
    this.startTimeoutMs = startTimeoutMs;
    this.generation = 0;
    this.destroyed = false;
    this.audioCtx = null;
    this.gain = null;
    this.input = null;
    this.compressor = null;
    this.sources = new Set();
    this.volume = 1;
    this.boost = false;
    this.muted = false;
    this.url = "";
    this.base = 0;
    this.duration = 0;
    this.initialResume = false;
    this.paused = true;
    this.pausedAt = null;
    this.pausedPipelineStopped = true;
    this.previewDrawn = false;
    this.lastFrame = null;
    this.started = false;
    this.wallTick = null;
    this.wallAccum = 0;
    this.lastTime = 0;
    this.audioOrigin = null;
    this.audioBlocked = false;
    this.ended = false;
    this.fetchDone = false;
    this.fetchPaused = false;
    this.failed = false;
    this.sawMedia = false;
    this.ready = false;
    this.lastFit = 0;
    this.lastTimeEvent = -Infinity;
    this.frames = [];
    this.pendingVideo = [];
    this.pendingAudio = [];
    this.releasedNumbers = new Map();
    this.vDecoder = null;
    this.aDecoder = null;
    this.vFlushed = false;
    this.aFlushed = false;
    this.mp4 = null;
    this.abort = null;
    this.offset = 0;
    this.raf = 0;
    this.lastProgress = 0;
    this.frameDecoded = false;
    this._tick = this._tick.bind(this);
    this._onViewportChange = this._onViewportChange.bind(this);
    this.pumpTimer = setInterval(() => {
      if (this.destroyed) return;
      // A decoded frame counts as started: a hidden tab doesn't draw it.
      if (!this.pausedPipelineStopped && !this.frameDecoded &&
        performance.now() - this.lastProgress >= this.startTimeoutMs) {
        this._fail(new Error("Timed out starting in-car playback"));
        return;
      }
      if (this.paused) return;
      this._pumpBackground();
    }, 250);
    this.pumpTimer.unref?.();
    globalThis.window?.addEventListener?.("resize", this._onViewportChange);
    globalThis.document?.addEventListener?.("fullscreenchange", this._onViewportChange);
  }

  async load({ url, start = 0, duration = 0, autoplay = true, resumeFromSaved = false }) {
    if (this.destroyed) return;
    this._cleanup();
    this.failed = false;
    this.lastProgress = performance.now();
    this.frameDecoded = false;
    this.url = url;
    this.base = Math.max(0, Number(start) || 0);
    this.initialResume = !!resumeFromSaved;
    this.duration = Math.max(0, Number(duration) || 0);
    this.paused = !autoplay;
    this.pausedAt = autoplay ? null : 0;
    this.pausedPipelineStopped = false;
    this.previewDrawn = false;
    this.started = false;
    this.wallTick = null;
    this.wallAccum = 0;
    this.lastTime = this.base;
    this.lastTimeEvent = -Infinity;
    this.offset = 0;
    this.audioOrigin = null;
    this.audioBlocked = false;
    this.ended = false;
    this.hooks.onLoading?.(true);
    this.fit();
    this._scheduleTick();
    const gen = this.generation;
    await this._ensureAudio(autoplay, gen);
    if (this.destroyed || gen !== this.generation) return;
    this.hooks.onState?.(this.paused);
    this._startFetch(gen);
  }

  async _ensureAudio(autoplay, gen) {
    const AudioContextCtor = globalThis.AudioContext || globalThis.webkitAudioContext;
    if (!this.audioCtx && AudioContextCtor) {
      this.audioCtx = new AudioContextCtor();
      this.gain = this.audioCtx.createGain();
      this.gain.connect(this.audioCtx.destination);
      this.gain.gain.value = this.muted ? 0 : this.volume;
      this.input = this.audioCtx.createGain();
      this.compressor = this.audioCtx.createDynamicsCompressor();
      for (const [name, value] of Object.entries(BOOST_COMPRESSOR)) this.compressor[name].value = value;
      this.compressor.connect(this.gain);
      this._routeInput();
    }
    if (!this.audioCtx || this.destroyed || gen !== this.generation) return;
    if (autoplay) {
      const running = await this._tryResumeAudio();
      if (this.destroyed || gen !== this.generation) return;
      if (!running) {
        this.audioBlocked = true;
        this.muted = true;
        if (this.gain) this.gain.gain.value = 0;
        this.hooks.onAudioBlocked?.();
      }
    } else if (this.audioCtx.state === "running") {
      try { await this.audioCtx.suspend(); } catch {}
    }
  }

  async _tryResumeAudio() {
    const ctx = this.audioCtx;
    if (!ctx || this.destroyed) return false;
    try {
      if (ctx.state === "running") return true;
      await Promise.race([ctx.resume(), wait(250)]);
    } catch {
      return false;
    }
    return !this.destroyed && this.audioCtx === ctx && ctx.state === "running";
  }

  _cleanup({ keepLastFrame = false } = {}) {
    this.generation += 1;
    if (this.abort) {
      this.abort.abort();
      this.abort = null;
    }
    const oldFrames = this.frames;
    this.frames = [];
    for (const frame of oldFrames) {
      try { frame.frame?.close?.(); } catch {}
    }
    if (!keepLastFrame && this.lastFrame) {
      try { this.lastFrame.close?.(); } catch {}
      this.lastFrame = null;
    }
    this.pendingVideo = [];
    this.pendingAudio = [];
    this.releasedNumbers.clear();
    for (const source of this.sources) {
      try { source.stop(); } catch {}
      try { source.disconnect?.(); } catch {}
    }
    this.sources.clear();
    if (this.vDecoder && this.vDecoder.state !== "closed") {
      try { this.vDecoder.close(); } catch {}
    }
    if (this.aDecoder && this.aDecoder.state !== "closed") {
      try { this.aDecoder.close(); } catch {}
    }
    this.vDecoder = null;
    this.aDecoder = null;
    this.mp4 = null;
    this.vFlushed = false;
    this.aFlushed = false;
    this.fetchDone = false;
    this.fetchPaused = false;
    this.sawMedia = false;
    this.ready = false;
  }

  // Stops network decoding and audio while keeping the current canvas picture.
  _stopPipeline({ keepLastFrame = true } = {}) {
    this.hooks.onLoading?.(false);
    this._cleanup({ keepLastFrame });
    this.audioOrigin = null;
    if (this.audioCtx && this.audioCtx.state === "running") {
      try { void this.audioCtx.suspend()?.catch?.(() => {}); } catch {}
    }
    if (this.raf) cancelAnimationFrame(this.raf);
    this.raf = 0;
    this.pausedPipelineStopped = true;
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this._cleanup({ keepLastFrame: false });
    if (this.raf) cancelAnimationFrame(this.raf);
    this.raf = 0;
    if (this.pumpTimer) clearInterval(this.pumpTimer);
    this.pumpTimer = null;
    globalThis.window?.removeEventListener?.("resize", this._onViewportChange);
    globalThis.document?.removeEventListener?.("fullscreenchange", this._onViewportChange);
    const ctx = this.audioCtx;
    this.audioCtx = null;
    this.gain = null;
    this.input = null;
    this.compressor = null;
    if (ctx) {
      try { void ctx.close()?.catch?.(() => {}); } catch {}
    }
  }

  fit() {
    const dpr = Math.min(globalThis.devicePixelRatio || 1, 1.5);
    const rect = this.canvas.getBoundingClientRect?.() || { width: 0, height: 0 };
    const width = Math.max(2, Math.round((rect.width || this.canvas.clientWidth || 640) * dpr));
    const height = Math.max(2, Math.round((rect.height || this.canvas.clientHeight || 360) * dpr));
    if (this.canvas.width === width && this.canvas.height === height) return false;
    this.canvas.width = width;
    this.canvas.height = height;
    return true;
  }

  _onViewportChange() {
    if (this.destroyed) return;
    if (this.fit() && this.lastFrame) this._redrawLastFrame();
  }

  _redrawLastFrame() {
    if (!this.lastFrame || this.destroyed) return;
    try { this._drawFrame(this.lastFrame); } catch {}
  }

  _mediaTime() {
    if (this.paused && this.pausedAt != null) return Math.max(0, this.pausedAt);
    if (!this.started) return 0;
    if (this.audioCtx && this.audioOrigin != null && this.audioCtx.state === "running") {
      return Math.max(0, this.audioCtx.currentTime - this.audioOrigin);
    }
    if (this.wallTick == null) return Math.max(0, this.wallAccum);
    return Math.max(0, this.wallAccum + (performance.now() - this.wallTick) / 1000);
  }

  get currentTime() {
    const value = this.base + this._mediaTime();
    return this.duration > 0 ? Math.min(value, this.duration) : value;
  }

  async play() {
    if (this.destroyed) return;
    if (!this.paused && !this.ended) return;
    const target = this.ended ? 0 : this.currentTime;
    return this.load({ url: this.url, start: target, duration: this.duration, autoplay: true, resumeFromSaved: false });
  }

  pause() {
    if (this.destroyed || this.paused) return;
    const position = this._mediaTime();
    this.paused = true;
    this.pausedAt = position;
    this.lastTime = this.base + position;
    this._stopPipeline({ keepLastFrame: true });
    this.hooks.onState?.(true);
  }

  seek(seconds) {
    if (this.destroyed) return;
    const target = Math.max(0, Number(seconds) || 0);
    if (this.duration > 0 && target >= this.duration - 0.05) {
      this._endPlayback();
      return;
    }
    const start = this.duration > 0 ? Math.min(target, this.duration) : target;
    return this.load({
      url: this.url, start, duration: this.duration, autoplay: !this.paused, resumeFromSaved: false,
    });
  }

  _endPlayback() {
    if (this.ended || this.destroyed) return;
    const end = this.duration > 0 ? this.duration : this.base + this._mediaTime();
    this.ended = true;
    this.paused = true;
    this.pausedAt = this.duration > 0 ? Math.max(0, this.duration - this.base) : this._mediaTime();
    this._stopPipeline({ keepLastFrame: true });
    this.lastTime = end;
    this.hooks.onTime?.(end);
    this.hooks.onState?.(true);
    this.hooks.onEnded?.();
  }

  setVolume(value) {
    if (this.destroyed) return;
    this.volume = Math.max(0, Math.min(1, Number(value) || 0));
    if (this.gain) this.gain.gain.value = this.muted ? 0 : this.volume;
  }

  setBoost(on) {
    if (this.destroyed || this.boost === !!on) return;
    this.boost = !!on;
    if (this.input) this._routeInput();
  }

  // The volume comes after the boost, so the slider still sets the loudness.
  _routeInput() {
    this.input.disconnect();
    this.input.gain.value = this.boost ? BOOST_GAIN : 1;
    this.input.connect(this.boost ? this.compressor : this.gain);
  }

  async setMuted(value) {
    if (this.destroyed) return;
    const next = !!value;
    if (next) {
      this.muted = true;
      if (this.gain) this.gain.gain.value = 0;
      return;
    }
    if (this.audioBlocked && this.audioCtx) {
      const gen = this.generation;
      const running = await this._tryResumeAudio();
      if (this.destroyed) return;
      if (!running) {
        this.muted = true;
        if (this.gain) this.gain.gain.value = 0;
        this.hooks.onAudioBlocked?.();
        return;
      }
      if (gen !== this.generation) return;
      this.audioBlocked = false;
      this.muted = false;
      if (this.gain) this.gain.gain.value = this.volume;
      await this.load({
        url: this.url, start: this.currentTime, duration: this.duration, autoplay: !this.paused, resumeFromSaved: false,
      });
      return;
    }
    this.muted = false;
    if (this.gain) this.gain.gain.value = this.volume;
  }

  _startFetch(gen) {
    if (this.destroyed || gen !== this.generation) return;
    const mp4 = createFile();
    this.mp4 = mp4;
    mp4.onError = (_module, message) => {
      if (!this.destroyed && gen === this.generation) this._fail(new Error(message || "Could not read the stream"));
    };
    mp4.onReady = (info) => {
      if (!this.destroyed && gen === this.generation) this._onReady(info, gen);
    };
    mp4.onSamples = (id, user, samples) => {
      if (!this.destroyed && gen === this.generation) this._onSamples(id, user, samples);
    };
    const controller = new AbortController();
    this.abort = controller;
    void this._openFetch(gen, controller);
  }

  async _openFetch(gen, controller) {
    const { signal } = controller;
    let response;
    try {
      const requestUrl = new URL(this.url, globalThis.location?.href || "http://localhost/");
      requestUrl.searchParams.set("start", this.base.toFixed(3));
      response = await fetch(requestUrl, { signal, credentials: "same-origin" });
    } catch (error) {
      if (!this.destroyed && !signal.aborted && gen === this.generation) this._fail(error);
      return;
    }
    if (this.destroyed || signal.aborted || gen !== this.generation) {
      try { void response.body?.cancel?.(); } catch {}
      return;
    }
    this.lastProgress = performance.now();
    if (!response.ok) {
      let detail = `Stream failed (${response.status})`;
      try {
        const body = await response.json();
        if (body?.detail || body?.error) detail = body.detail || body.error;
      } catch {}
      if (this.destroyed || signal.aborted || gen !== this.generation) return;
      this._fail(new Error(detail));
      return;
    }
    const durationHeader = Number(response.headers.get("X-Streambert-Duration"));
    if (Number.isFinite(durationHeader) && durationHeader > 0) {
      if (this.initialResume && this.base >= durationHeader - 0.05) {
        // Saved resume position is at the very end: start over instead of
        // requesting a transcode past the end. Explicit seeks never do this.
        try { void response.body?.cancel?.(); } catch {}
        await this.load({
          url: this.url, start: 0, duration: durationHeader, autoplay: !this.paused, resumeFromSaved: false,
        });
        return;
      }
      this.duration = durationHeader;
      this.hooks.onDuration?.(durationHeader);
    }
    if (!response.body?.getReader) {
      this._fail(new Error("The stream response cannot be read"));
      return;
    }
    const reader = response.body.getReader();
    try {
      while (!this.destroyed && !signal.aborted && gen === this.generation) {
        const waitStart = performance.now();
        while (this.fetchPaused && !this.destroyed && !signal.aborted &&
          gen === this.generation && performance.now() - waitStart < this.fetchThrottleMaxMs) {
          await wait(50);
        }
        if (this.destroyed || signal.aborted || gen !== this.generation) return;
        const { done, value } = await reader.read();
        if (done) break;
        if (this.destroyed || signal.aborted || gen !== this.generation) return;
        this.sawMedia = true;
        this.lastProgress = performance.now();
        this._append(value);
      }
    } catch (error) {
      if (!this.destroyed && error?.name !== "AbortError" && !signal.aborted && gen === this.generation) {
        this._fail(error);
        return;
      }
    }
    if (this.destroyed || signal.aborted || gen !== this.generation) return;
    if (!this.sawMedia) {
      this._fail(new Error("The stream ended before playback started"));
      return;
    }
    this._finishDemux();
    this.fetchDone = true;
    this._pumpDecode();
  }

  _append(value) {
    const copy = value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength);
    copy.fileStart = this.offset;
    this.offset += copy.byteLength;
    this.mp4.appendBuffer(copy);
  }

  _onReady(info, gen) {
    if (this.ready || this.destroyed || gen !== this.generation) return;
    const video = info.videoTracks?.[0];
    const audio = info.audioTracks?.[0];
    if (!video) {
      this._fail(new Error("No video track in the stream"));
      return;
    }
    if (!this.ctx) {
      this._fail(new Error("Canvas drawing is unavailable"));
      return;
    }
    const vDesc = videoDescription(this.mp4, video);
    this.vDecoder = new globalThis.VideoDecoder({
      output: (frame) => {
        if (gen !== this.generation || this.destroyed) {
          try { frame.close(); } catch {}
          return;
        }
        this.frameDecoded = true;
        const entry = { frame, ts: frame.timestamp / 1e6 };
        let index = this.frames.length;
        while (index > 0 && this.frames[index - 1].ts > entry.ts) index -= 1;
        this.frames.splice(index, 0, entry);
        this._pumpDecode();
      },
      error: (error) => {
        if (gen === this.generation && !this.destroyed) this._fail(error);
      },
    });
    const videoConfig = {
      codec: video.codec,
      codedWidth: video.video?.width || undefined,
      codedHeight: video.video?.height || undefined,
      description: vDesc || undefined,
      optimizeForLatency: false,
    };
    try {
      this.vDecoder.configure({ ...videoConfig, hardwareAcceleration: "prefer-hardware" });
    } catch {
      try {
        this.vDecoder.configure({ ...videoConfig, hardwareAcceleration: "no-preference" });
      } catch (error) {
        this._fail(error);
        return;
      }
    }

    if (audio && typeof globalThis.AudioDecoder === "function" && this.audioCtx) {
      const aDesc = audioDescription(this.mp4, audio);
      this.aDecoder = new globalThis.AudioDecoder({
        output: (data) => {
          if (gen !== this.generation || this.destroyed) {
            try { data.close(); } catch {}
            return;
          }
          this._scheduleAudio(data);
        },
        error: () => {
          if (gen !== this.generation || this.destroyed) return;
          if (this.aDecoder) {
            try { this.aDecoder.close(); } catch {}
          }
          this.aDecoder = null;
          this.pendingAudio = [];
        },
      });
      try {
        this.aDecoder.configure({
          codec: audio.codec,
          sampleRate: audio.audio?.sample_rate || 48000,
          numberOfChannels: audio.audio?.channel_count || 2,
          description: aDesc || undefined,
        });
        this.mp4.setExtractionOptions(audio.id, "audio", { nbSamples: 60 });
      } catch {
        try { this.aDecoder.close(); } catch {}
        this.aDecoder = null;
      }
    }

    this.mp4.setExtractionOptions(video.id, "video", { nbSamples: 60 });
    this.mp4.start();
    this.ready = true;
    if (!this.duration && info.duration > 0 && info.timescale > 0) {
      this.duration = info.duration / info.timescale;
      this.hooks.onDuration?.(this.duration);
    }
    const width = video.video?.width || 0;
    const height = video.video?.height || 0;
    if (width > 0 && height > 0) this.hooks.onDimensions?.(width, height);
  }

  _releaseSamples(trackId, samples) {
    if (!this.mp4 || !samples.length || typeof this.mp4.releaseUsedSamples !== "function") return;
    let lastNumber = -1;
    for (const sample of samples) {
      if (typeof sample.number === "number" && sample.number > lastNumber) lastNumber = sample.number;
    }
    if (lastNumber < 0) return;
    const already = this.releasedNumbers.get(trackId) ?? -1;
    if (lastNumber + 1 <= already) return;
    this.releasedNumbers.set(trackId, lastNumber + 1);
    try { this.mp4.releaseUsedSamples(trackId, lastNumber + 1); } catch {}
  }

  _onSamples(trackId, user, samples) {
    try {
      if (user === "audio" && !this.aDecoder) return;
      const bucket = user === "video" ? this.pendingVideo : this.pendingAudio;
      const Ctor = user === "video" ? globalThis.EncodedVideoChunk : globalThis.EncodedAudioChunk;
      if (typeof Ctor !== "function") {
        if (user === "video") this._fail(new Error("WebCodecs is unavailable"));
        return;
      }
      for (const sample of samples) {
        bucket.push(new Ctor({
          type: sample.is_sync ? "key" : "delta",
          timestamp: Math.round((sample.cts * 1e6) / sample.timescale),
          duration: Math.round((sample.duration * 1e6) / sample.timescale),
          data: sample.data.slice(),
        }));
      }
      if (this.pendingVideo.length > FETCH_VIDEO_HIGH || this.pendingAudio.length > FETCH_AUDIO_HIGH) {
        this.fetchPaused = true;
      }
    } finally {
      // Free MP4Box's retained sample buffers once chunks own their bytes.
      this._releaseSamples(trackId, samples);
    }
    this._pumpDecode();
  }

  _pumpDecode() {
    if (this.destroyed) return;
    if (this.vDecoder && this.vDecoder.state === "configured") {
      try {
        while (this.frames.length < VIDEO_START_BUFFER &&
          this.vDecoder.decodeQueueSize < 8 && this.pendingVideo.length) {
          this.vDecoder.decode(this.pendingVideo.shift());
        }
      } catch (error) {
        this._fail(error);
        return;
      }
    }
    if (this.aDecoder && this.aDecoder.state === "configured") {
      try {
        while (this.aDecoder.decodeQueueSize < AUDIO_DECODE_QUEUE && this.pendingAudio.length) {
          this.aDecoder.decode(this.pendingAudio.shift());
        }
      } catch (error) {
        this._fail(error);
        return;
      }
    }
    if (this.fetchDone) {
      const gen = this.generation;
      if (this.vDecoder && this.vDecoder.state === "configured" && !this.vFlushed &&
        !this.pendingVideo.length) {
        this.vFlushed = true;
        this.vDecoder.flush().catch((error) => {
          if (gen === this.generation && !this.destroyed && !this.failed) this._fail(error);
        });
      }
      if (this.aDecoder && this.aDecoder.state === "configured" && !this.aFlushed &&
        !this.pendingAudio.length) {
        this.aFlushed = true;
        this.aDecoder.flush().catch(() => {});
      }
    }
    if (this.fetchPaused &&
      this.pendingVideo.length < FETCH_VIDEO_LOW && this.pendingAudio.length < FETCH_AUDIO_LOW) {
      this.fetchPaused = false;
    }
  }

  _pumpBackground() {
    // Keep queues flowing when requestAnimationFrame is throttled or paused in
    // a hidden tab: drop frames the clock has already passed and decode more.
    this._pumpDecode();
    if (this.started) {
      const time = this._mediaTime();
      while (this.frames.length && this.frames[0].ts < time - 0.5) {
        const entry = this.frames.shift();
        try { entry.frame.close?.(); } catch {}
      }
      this._pumpDecode();
    }
  }

  _scheduleAudio(data) {
    try {
      if (this.audioBlocked || !this.audioCtx || !this.input) return;
      const frames = data.numberOfFrames;
      const channels = data.numberOfChannels;
      const buffer = this.audioCtx.createBuffer(channels, frames, data.sampleRate);
      for (let channel = 0; channel < channels; channel += 1) {
        const plane = new Float32Array(frames);
        data.copyTo(plane, { planeIndex: channel, format: "f32-planar" });
        buffer.copyToChannel(plane, channel);
      }
      const ts = data.timestamp / 1e6;
      if (this.audioOrigin == null) {
        this.audioOrigin = this.audioCtx.currentTime - ts + AUDIO_START_DELAY;
      }
      const when = this.audioOrigin + ts;
      if (when >= this.audioCtx.currentTime - 0.05) {
        const source = this.audioCtx.createBufferSource();
        source.buffer = buffer;
        source.connect(this.input);
        this.sources.add(source);
        source.addEventListener?.("ended", () => this.sources.delete(source), { once: true });
        source.start(Math.max(when, this.audioCtx.currentTime));
      }
    } catch {
      // A dropped audio buffer should not stop the picture.
    } finally {
      try { data.close(); } catch {}
    }
    this._pumpDecode();
  }

  _finishDemux() {
    try { this.mp4?.flush(); } catch {}
  }

  _drawFrame(frame) {
    const width = this.canvas.width;
    const height = this.canvas.height;
    const frameWidth = frame.displayWidth || frame.codedWidth || width;
    const frameHeight = frame.displayHeight || frame.codedHeight || height;
    const scale = Math.min(width / frameWidth, height / frameHeight);
    const drawWidth = frameWidth * scale;
    const drawHeight = frameHeight * scale;
    this.ctx.fillStyle = "#000";
    this.ctx.fillRect(0, 0, width, height);
    this.ctx.drawImage(frame, (width - drawWidth) / 2, (height - drawHeight) / 2, drawWidth, drawHeight);
  }

  _presentFrame(frame) {
    this._drawFrame(frame);
    if (this.lastFrame && this.lastFrame !== frame) {
      try { this.lastFrame.close?.(); } catch {}
    }
    this.lastFrame = frame;
    if (!this.previewDrawn) this.hooks.onLoading?.(false);
    this.previewDrawn = true;
    this.hooks.onFrame?.();
  }

  _scheduleTick() {
    if (this.raf || this.destroyed) return;
    if (this.paused && (this.previewDrawn || this.pausedPipelineStopped)) return;
    this.raf = requestAnimationFrame(() => {
      this.raf = 0;
      this._tick();
    });
  }

  _tick() {
    if (this.destroyed) return;
    if (!this.canvas) return;
    const now = performance.now();
    if (now - this.lastFit >= FIT_INTERVAL_MS || this.canvas.width === 0 || this.canvas.height === 0) {
      if (this.fit() && this.lastFrame) this._redrawLastFrame();
      this.lastFit = now;
    }
    if (this.paused) {
      this._pumpDecode();
      if (!this.previewDrawn && this.frames.length) {
        const entry = this.frames.shift();
        try {
          this._presentFrame(entry.frame);
        } catch (error) {
          try { entry.frame.close?.(); } catch {}
          this._fail(error);
          return;
        }
        this.hooks.onTime?.(this.currentTime);
      }
      if (this.previewDrawn || this.failed || (this.fetchDone && !this.vDecoder)) {
        if (!this.pausedPipelineStopped) this._stopPipeline({ keepLastFrame: true });
        this.raf = 0;
        return;
      }
      this._scheduleTick();
      return;
    }
    this._pumpDecode();
    if (!this.started && (this.frames.length > 0 || this.audioOrigin != null)) {
      this.started = true;
      if (this.wallTick == null) this.wallTick = now;
    }
    const time = this._mediaTime();
    const absolute = this.base + time;
    this.lastTime = absolute;
    let chosen = null;
    while (this.frames.length && this.frames[0].ts <= time + 0.02) {
      if (chosen) {
        try { chosen.frame.close?.(); } catch {}
      }
      chosen = this.frames.shift();
    }
    if (chosen) {
      try {
        this._presentFrame(chosen.frame);
      } catch (error) {
        try { chosen.frame.close?.(); } catch {}
        this._fail(error);
        return;
      }
    }
    if (now - this.lastTimeEvent >= TIME_EVENT_MS) {
      this.lastTimeEvent = now;
      this.hooks.onTime?.(absolute);
    }
    if (!this.ended) {
      const drained = this.fetchDone && !this.pendingVideo.length && !this.frames.length &&
        !this.pendingAudio.length &&
        (!this.vDecoder || this.vDecoder.decodeQueueSize === 0) &&
        (!this.aDecoder || this.aDecoder.decodeQueueSize === 0);
      if (drained) {
        if (this.duration > 0 && absolute < this.duration - 1.5) {
          this._fail(new Error("The in-car stream ended early"));
          return;
        }
        this._endPlayback();
        return;
      }
    }
    this._scheduleTick();
  }

  _fail(error) {
    if (this.failed || this.destroyed) return;
    this.failed = true;
    this._stopPipeline({ keepLastFrame: true });
    this.hooks.onError?.(error instanceof Error ? error : new Error(String(error || "Playback failed")));
  }
}
