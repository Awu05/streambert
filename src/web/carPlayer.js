// A canvas-only player for the browser in a moving Tesla. Tesla limits a
// <video> element to audio outside Park; this player never uses one. The
// server transcodes the stream to fragmented H.264/AAC MP4, MP4Box demuxes
// it, WebCodecs decodes it, and the picture is painted on a canvas while
// Web Audio plays the sound.
import { createFile, DataStream, Endianness } from "mp4box";

const AUDIO_START_DELAY = 0.15;
const VIDEO_START_BUFFER = 6;
const AUDIO_DECODE_QUEUE = 12;
const FETCH_VIDEO_HIGH = 180;
const FETCH_VIDEO_LOW = 60;
const FETCH_AUDIO_HIGH = 300;
const FETCH_AUDIO_LOW = 120;
const FIT_INTERVAL_MS = 500;
const TIME_EVENT_MS = 200;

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
  constructor({ canvas, hooks = {} }) {
    this.canvas = canvas;
    this.ctx = canvas.getContext("2d", { alpha: false });
    this.hooks = hooks;
    this.generation = 0;
    this.audioCtx = null;
    this.gain = null;
    this.sources = new Set();
    this.volume = 1;
    this.muted = false;
    this.url = "";
    this.base = 0;
    this.duration = 0;
    this.paused = true;
    this.pausedAt = null;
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
    this.previewDrawn = false;
    this.restartedFromStart = false;
    this.raf = 0;
    this.lastFit = 0;
    this.lastTimeEvent = 0;
    this.frames = [];
    this.pendingVideo = [];
    this.pendingAudio = [];
    this.vDecoder = null;
    this.aDecoder = null;
    this.mp4 = null;
    this.abort = null;
    this.offset = 0;
    this._tick = this._tick.bind(this);
  }

  async load({ url, start = 0, duration = 0, autoplay = true }) {
    this._cleanup();
    this.failed = false;
    this.url = url;
    this.base = Math.max(0, Number(start) || 0);
    if (this.base === 0) this.restartedFromStart = false;
    this.duration = Math.max(0, Number(duration) || 0);
    this.paused = !autoplay;
    this.pausedAt = autoplay ? null : 0;
    this.started = false;
    this.wallTick = null;
    this.wallAccum = 0;
    this.lastTime = this.base;
    this.lastTimeEvent = -Infinity;
    this.audioOrigin = null;
    this.audioBlocked = false;
    this.ended = false;
    this.fetchDone = false;
    this.fetchPaused = false;
    this.sawMedia = false;
    this.ready = false;
    this.previewDrawn = false;
    this.frames = [];
    this.pendingVideo = [];
    this.pendingAudio = [];
    this.vDecoder = null;
    this.aDecoder = null;
    this.vFlushed = false;
    this.aFlushed = false;
    this.offset = 0;
    this.fit();
    if (!this.raf) this.raf = requestAnimationFrame(this._tick);
    const gen = this.generation;
    await this._ensureAudio(autoplay);
    if (gen !== this.generation) return;
    this.hooks.onState?.(this.paused);
    this._startFetch(gen);
  }

  async _ensureAudio(autoplay) {
    const AudioContextCtor = globalThis.AudioContext || globalThis.webkitAudioContext;
    if (!this.audioCtx && AudioContextCtor) {
      this.audioCtx = new AudioContextCtor();
      this.gain = this.audioCtx.createGain();
      this.gain.connect(this.audioCtx.destination);
      this.gain.gain.value = this.muted ? 0 : this.volume;
    }
    if (!this.audioCtx) return;
    if (autoplay) {
      const running = await this._tryResumeAudio();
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
    if (!this.audioCtx) return false;
    if (this.audioCtx.state === "running") return true;
    try {
      await Promise.race([this.audioCtx.resume(), wait(250)]);
    } catch {}
    return this.audioCtx.state === "running";
  }

  _cleanup() {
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
    this.pendingVideo = [];
    this.pendingAudio = [];
    for (const source of this.sources) {
      try { source.stop(); } catch {}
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

  destroy() {
    this._cleanup();
    if (this.raf) cancelAnimationFrame(this.raf);
    this.raf = 0;
    if (this.audioCtx) {
      try { this.audioCtx.close(); } catch {}
      this.audioCtx = null;
      this.gain = null;
    }
  }

  fit() {
    const dpr = Math.min(globalThis.devicePixelRatio || 1, 1.5);
    const rect = this.canvas.getBoundingClientRect?.() || { width: 0, height: 0 };
    const width = Math.max(2, Math.round((rect.width || this.canvas.clientWidth || 640) * dpr));
    const height = Math.max(2, Math.round((rect.height || this.canvas.clientHeight || 360) * dpr));
    if (this.canvas.width !== width || this.canvas.height !== height) {
      this.canvas.width = width;
      this.canvas.height = height;
    }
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
    if (this.ended) {
      return this.load({ url: this.url, start: 0, duration: this.duration, autoplay: true });
    }
    if (this.audioCtx && this.audioBlocked) {
      const running = await this._tryResumeAudio();
      if (running) {
        this.audioBlocked = false;
        this.muted = false;
        if (this.gain) this.gain.gain.value = this.volume;
        return this.load({ url: this.url, start: this.currentTime, duration: this.duration, autoplay: true });
      }
    }
    if (!this.paused) return;
    this.paused = false;
    this.wallAccum = this.pausedAt ?? Math.max(0, this.lastTime - this.base);
    this.pausedAt = null;
    this.wallTick = performance.now();
    if (this.audioCtx && !this.audioBlocked) {
      try { await Promise.race([this.audioCtx.resume(), wait(250)]); } catch {}
    }
    this.hooks.onState?.(false);
  }

  async pause() {
    if (this.paused) return;
    this.paused = true;
    this.pausedAt = this._mediaTime();
    this.lastTime = this.base + this.pausedAt;
    if (this.audioCtx && !this.audioBlocked) {
      try { await this.audioCtx.suspend(); } catch {}
    }
    this.hooks.onState?.(true);
  }

  seek(seconds) {
    const target = Math.max(0, Number(seconds) || 0);
    const start = this.duration > 0 ? Math.min(target, this.duration) : target;
    return this.load({ url: this.url, start, duration: this.duration, autoplay: !this.paused });
  }

  setVolume(value) {
    this.volume = Math.max(0, Math.min(1, Number(value) || 0));
    if (this.gain) this.gain.gain.value = this.muted ? 0 : this.volume;
  }

  setMuted(value) {
    const next = !!value;
    this.muted = next;
    if (this.gain) this.gain.gain.value = next ? 0 : this.volume;
    if (!next && this.audioBlocked && this.audioCtx) {
      return this._tryResumeAudio().then(async (running) => {
        if (!running) return;
        this.audioBlocked = false;
        if (this.gain) this.gain.gain.value = this.volume;
        await this.load({
          url: this.url, start: this.currentTime, duration: this.duration, autoplay: !this.paused,
        });
      });
    }
    return Promise.resolve();
  }

  _startFetch(gen) {
    const mp4 = createFile();
    this.mp4 = mp4;
    mp4.onError = (error) => {
      if (gen === this.generation) this._fail(new Error(error || "Could not read the stream"));
    };
    mp4.onReady = (info) => {
      if (gen === this.generation) this._onReady(info, gen);
    };
    mp4.onSamples = (_id, user, samples) => {
      if (gen === this.generation) this._onSamples(user, samples);
    };
    const controller = new AbortController();
    this.abort = controller;
    void this._openFetch(gen, controller.signal);
  }

  async _openFetch(gen, signal) {
    let response;
    try {
      const requestUrl = new URL(this.url, globalThis.location?.href || "http://localhost/");
      requestUrl.searchParams.set("start", this.base.toFixed(3));
      response = await fetch(requestUrl, { signal, credentials: "same-origin" });
    } catch (error) {
      if (!signal.aborted && gen === this.generation) this._fail(error);
      return;
    }
    if (gen !== this.generation) {
      try { void response.body?.cancel?.(); } catch {}
      return;
    }
    if (!response.ok) {
      let detail = `Stream failed (${response.status})`;
      try {
        const body = await response.json();
        if (body?.detail || body?.error) detail = body.detail || body.error;
      } catch {}
      this._fail(new Error(detail));
      return;
    }
    const durationHeader = Number(response.headers.get("X-Streambert-Duration"));
    if (Number.isFinite(durationHeader) && durationHeader > 0) {
      if (this.base >= durationHeader - 0.05 && !this.restartedFromStart) {
        // The saved position is at the very end: replay from the start, as a
        // normal video does, instead of asking for a stream past its end.
        this.restartedFromStart = true;
        try { void response.body?.cancel?.(); } catch {}
        await this.load({ url: this.url, start: 0, duration: durationHeader, autoplay: !this.paused });
        return;
      }
      this.duration = durationHeader;
      this.hooks.onDuration?.(durationHeader);
    }
    const reader = response.body.getReader();
    try {
      while (gen === this.generation) {
        while (this.fetchPaused && gen === this.generation) await wait(60);
        const { done, value } = await reader.read();
        if (done) break;
        if (gen !== this.generation) return;
        this.sawMedia = true;
        this._append(value);
      }
    } catch (error) {
      if (error?.name !== "AbortError" && gen === this.generation) {
        this._fail(error);
        return;
      }
    }
    if (gen !== this.generation) return;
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
    if (this.ready) return;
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
    this.vDecoder = new VideoDecoder({
      output: (frame) => {
        if (gen !== this.generation) {
          frame.close();
          return;
        }
        const entry = { frame, ts: frame.timestamp / 1e6 };
        let index = this.frames.length;
        while (index > 0 && this.frames[index - 1].ts > entry.ts) index -= 1;
        this.frames.splice(index, 0, entry);
        this._pumpDecode();
      },
      error: (error) => {
        if (gen === this.generation) this._fail(error);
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
      this.aDecoder = new AudioDecoder({
        output: (data) => {
          if (gen !== this.generation) {
            data.close();
            return;
          }
          this._scheduleAudio(data);
        },
        error: () => {
          if (gen !== this.generation) return;
          // Picture still works without sound; drop audio if it cannot decode.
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
    const width = video.video?.width || 0;
    const height = video.video?.height || 0;
    if (width > 0 && height > 0) this.hooks.onDimensions?.(width, height);
  }

  _onSamples(user, samples) {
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
    this._pumpDecode();
  }

  _pumpDecode() {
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
      if (this.vDecoder && this.vDecoder.state === "configured" && !this.vFlushed &&
        !this.pendingVideo.length) {
        this.vFlushed = true;
        this.vDecoder.flush().catch((error) => {
          if (!this.failed) this._fail(error);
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

  _scheduleAudio(data) {
    try {
      if (this.audioBlocked || !this.audioCtx || !this.gain) return;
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
        source.connect(this.gain);
        this.sources.add(source);
        source.addEventListener?.("ended", () => this.sources.delete(source), { once: true });
        source.start(Math.max(when, this.audioCtx.currentTime));
      }
    } catch {
      // A dropped audio buffer should not stop the picture.
    } finally {
      try { data.close(); } catch {}
    }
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

  _tick() {
    if (!this.canvas || this.canvas.width === 0 && this.canvas.height === 0) {
      this.raf = requestAnimationFrame(this._tick);
      return;
    }
    const now = performance.now();
    if (now - this.lastFit >= FIT_INTERVAL_MS) {
      this.fit();
      this.lastFit = now;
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
        try { chosen.frame.close(); } catch {}
      }
      chosen = this.frames.shift();
    }
    if (chosen) {
      try {
        this._drawFrame(chosen.frame);
        this.previewDrawn = true;
        this.hooks.onFrame?.();
      } catch (error) {
        this._fail(error);
        return;
      } finally {
        try { chosen.frame.close(); } catch {}
      }
    } else if (this.paused && !this.previewDrawn && this.frames.length) {
      // Seeking while paused still shows the frame at the new position.
      try {
        this._drawFrame(this.frames[0].frame);
        this.previewDrawn = true;
        this.hooks.onFrame?.();
      } catch (error) {
        this._fail(error);
        return;
      }
    }
    if (now - this.lastTimeEvent >= TIME_EVENT_MS) {
      this.lastTimeEvent = now;
      this.hooks.onTime?.(absolute);
    }
    if (!this.ended && !this.paused) {
      const drained = this.fetchDone && !this.pendingVideo.length && !this.frames.length &&
        !this.pendingAudio.length &&
        (!this.vDecoder || this.vDecoder.decodeQueueSize === 0) &&
        (!this.aDecoder || this.aDecoder.decodeQueueSize === 0);
      if (drained) {
        if (this.duration > 0 && absolute < this.duration - 1.5) {
          this._fail(new Error("The in-car stream ended early"));
          return;
        }
        this.ended = true;
        const end = this.duration > 0 ? this.duration : absolute;
        this.paused = true;
        this.pausedAt = this.duration > 0 ? Math.max(0, this.duration - this.base) : time;
        this.hooks.onTime?.(end);
        this.hooks.onState?.(true);
        this.raf = 0;
        this.hooks.onEnded?.();
        return;
      }
    }
    this.raf = requestAnimationFrame(this._tick);
  }

  _fail(error) {
    if (this.failed) return;
    this.failed = true;
    this._cleanup();
    if (this.raf) cancelAnimationFrame(this.raf);
    this.raf = 0;
    this.hooks.onError?.(error instanceof Error ? error : new Error(String(error || "Playback failed")));
  }
}
