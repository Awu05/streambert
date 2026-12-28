const { spawn } = require("node:child_process");
const { json } = require("./httpServer");
const { streamLink } = require("./streams");
const { loadCut } = require("./carPlaylist");

const MAX_CAR_STREAMS = 4;
const MAX_START_SECONDS = 12 * 3600;
const DEFAULT_HEIGHT = 720;
const MIN_HEIGHT = 360;
const MAX_HEIGHT = 1080;
const DURATION_TIMEOUT_MS = 15000;
// Must stay well below streamProxy's 20 s upstream socket inactivity timeout.
const STALL_TIMEOUT_MS = 10000;
const PLAYLIST_TIMEOUT_MS = 10000;
const KILL_GRACE_MS = 2000;
const MAX_PENDING_OUTPUT = 4 * 1024 * 1024;

function carStart(value) {
  const start = Number(value);
  return Number.isFinite(start) && start > 0 ? Math.min(MAX_START_SECONDS, start) : 0;
}

function carHeight(value) {
  const height = Number(value);
  if (!Number.isFinite(height) || height <= 0) return DEFAULT_HEIGHT;
  return Math.max(MIN_HEIGHT, Math.min(MAX_HEIGHT, Math.round(height / 2) * 2));
}

// H.264 + AAC in fragmented MP4, so the browser can demux and decode frames
// itself instead of handing them to a <video> (which Tesla limits to audio
// while the car is out of Park). libx264 picks a level matching the output's
// resolution and frame rate.
// With `cut` ({ offset }), the input already starts `offset` seconds in, and the
// rest up to `start` is decoded and dropped: ffmpeg can't seek in fMP4 segments.
// Always stereo, with mono copied to both speakers: "-ac 2" plays it 3 dB too
// quiet. val(1) is the last channel there is, so for mono it is val(0). The
// output stays stereo when a stream changes between mono and stereo.
const AUDIO_FILTER = [
  "aformat=channel_layouts=mono|stereo", "aeval=val(0)|val(1)", "aformat=channel_layouts=stereo",
].join(",");

function carFfmpegArgs({ input, start = 0, height = DEFAULT_HEIGHT, hls = false, cut = null }) {
  const args = ["-nostdin", "-hide_banner", "-rw_timeout", "20000000"];
  if (hls) {
    args.push(
      "-protocol_whitelist", "file,http,https,tcp,tls,crypto,data,httpproxy",
      "-allowed_extensions", "ALL",
    );
  }
  if (start > 0 && !cut) args.push("-ss", start.toFixed(3));
  args.push("-i", input);
  if (cut && start > cut.offset) args.push("-ss", (start - cut.offset).toFixed(3));
  args.push(
    "-map", "0:v:0", "-map", "0:a:0?",
    "-vf", `scale=-2:'min(${height},ih)',format=yuv420p`,
    "-c:v", "libx264", "-preset", "veryfast", "-crf", "23",
    "-profile:v", "high", "-g", "60", "-keyint_min", "30",
    "-af", AUDIO_FILTER,
    "-c:a", "aac", "-b:a", "160k", "-ar", "48000",
    "-avoid_negative_ts", "make_zero",
    "-max_muxing_queue_size", "1024",
    "-movflags", "frag_keyframe+empty_moov+default_base_moof",
    "-frag_duration", "1000000",
    "-f", "mp4", "pipe:1",
  );
  return args;
}

function parseFfmpegDuration(text) {
  const match = /Duration:\s*(?:(\d+):(\d+):([\d.]+)|N\/A)/.exec(text);
  if (!match) return null;
  if (match[1] === undefined) return 0;
  return Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]);
}

// Runs ffmpeg for one in-car stream and answers with progressive fragmented MP4.
// Concurrency slots belong to live child processes: they are released on the
// child's 'close' event, not when an HTTP response closes.
function createFfmpegResponder({
  spawnProcess = spawn, ffmpegPath = "ffmpeg", activeLimit = MAX_CAR_STREAMS,
  startupTimeoutMs = DURATION_TIMEOUT_MS, stallTimeoutMs = STALL_TIMEOUT_MS, killGraceMs = KILL_GRACE_MS,
  maxPendingBytes = MAX_PENDING_OUTPUT,
} = {}) {
  const active = new Set();

  return function respondFfmpeg(req, res, { input, start = 0, height = DEFAULT_HEIGHT, hls = false, cut = null }) {
    if (active.size >= activeLimit) {
      json(res, 503, { error: "Too many in-car streams are playing. Try again shortly." });
      return;
    }
    const args = carFfmpegArgs({ input, start, height, hls, cut });
    let child;
    try {
      child = spawnProcess(ffmpegPath, args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    } catch (error) {
      json(res, 502, { error: "Could not start in-car playback", detail: error.message });
      return;
    }

    const slot = {};
    active.add(slot);
    let slotReleased = false;
    let clientGone = false;
    let stopped = false;
    let killing = false;
    let headersSent = false;
    let responseEnded = false;
    let duration = 0;
    let durationKnown = false;
    let pending = [];
    let pendingBytes = 0;
    let stderrTail = "";
    let stderrProbe = "";
    let sawOutput = false;
    let stdoutEnded = false;
    let startupTimer = null;
    let outputTimer = null;
    let stallTimer = null;
    let killTimer = null;
    let errorSlotTimer = null;

    function clearTimer(timer) {
      if (timer) clearTimeout(timer);
      return null;
    }

    function releaseSlot() {
      if (slotReleased) return;
      slotReleased = true;
      active.delete(slot);
      clearTimer(killTimer);
      clearTimer(errorSlotTimer);
    }

    function kill() {
      if (killing || slotReleased) return;
      killing = true;
      try { child.kill("SIGTERM"); } catch {}
      killTimer = setTimeout(() => {
        if (slotReleased) return;
        try { child.kill("SIGKILL"); } catch {}
      }, killGraceMs);
      killTimer.unref?.();
    }

    function endResponse() {
      if (responseEnded || clientGone || res.destroyed || res.writableEnded) return;
      responseEnded = true;
      res.end();
    }

    function stop(message) {
      if (stopped) return;
      stopped = true;
      startupTimer = clearTimer(startupTimer);
      outputTimer = clearTimer(outputTimer);
      stallTimer = clearTimer(stallTimer);
      res.off("drain", onDrain);
      kill();
      if (headersSent) {
        endResponse();
      } else if (!clientGone && !responseEnded && !res.destroyed && !res.writableEnded) {
        responseEnded = true;
        json(res, 502, { error: "Could not start in-car playback", detail: message });
      }
    }

    function sendHeaders() {
      if (headersSent || stopped || clientGone || res.destroyed || res.writableEnded) return;
      headersSent = true;
      startupTimer = clearTimer(startupTimer);
      outputTimer = clearTimer(outputTimer);
      res.writeHead(200, {
        "Content-Type": "video/mp4",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "X-Streambert-Duration": duration > 0 ? duration.toFixed(3) : "0",
        "Content-Encoding": "identity",
        "X-Accel-Buffering": "no",
      });
      res.flushHeaders?.();
      const chunks = pending;
      pending = [];
      pendingBytes = 0;
      for (const chunk of chunks) writeChunk(chunk);
      if (stdoutEnded) endResponse();
    }

    function writeChunk(chunk) {
      if (stopped || responseEnded || res.destroyed || res.writableEnded) return;
      if (!res.write(chunk)) {
        child.stdout?.pause?.();
        if (!stallTimer) {
          stallTimer = setTimeout(() => {
            if (!responseEnded && !stdoutEnded) stop("Client stopped reading the in-car stream");
          }, stallTimeoutMs);
          stallTimer.unref?.();
        }
      }
    }

    function onDrain() {
      stallTimer = clearTimer(stallTimer);
      if (!stopped && !stdoutEnded) child.stdout?.resume?.();
    }

    function onResponseClose() {
      clientGone = true;
      startupTimer = clearTimer(startupTimer);
      outputTimer = clearTimer(outputTimer);
      stallTimer = clearTimer(stallTimer);
      res.off("drain", onDrain);
      if (!responseEnded) kill();
      else endResponse();
    }

    res.on("drain", onDrain);
    res.on("close", onResponseClose);
    child.stdout?.on("error", () => {});
    child.stderr?.on("error", () => {});

    child.stdout?.on("data", (chunk) => {
      if (stopped || responseEnded || res.destroyed || res.writableEnded) return;
      sawOutput = true;
      if (!headersSent) {
        pending.push(chunk);
        pendingBytes += chunk.length;
        if (pendingBytes > maxPendingBytes) {
          stop("The stream produced too much data before starting");
          return;
        }
        if (durationKnown) sendHeaders();
        else if (!outputTimer) {
          // Normally ffmpeg prints the input Duration before writing video;
          // if the pipe delivers output first, give it a moment to arrive.
          outputTimer = setTimeout(() => {
            if (durationKnown || stopped) return;
            durationKnown = true;
            sendHeaders();
          }, 100);
          outputTimer.unref?.();
        }
        return;
      }
      writeChunk(chunk);
    });

    child.stdout?.on("end", () => {
      stdoutEnded = true;
      stallTimer = clearTimer(stallTimer);
      if (headersSent) endResponse();
    });

    child.stderr?.on("data", (chunk) => {
      const text = chunk.toString();
      stderrTail = (stderrTail + text).slice(-2000);
      if (durationKnown) return;
      stderrProbe = (stderrProbe + text).slice(-4000);
      const parsed = parseFfmpegDuration(stderrProbe);
      if (parsed === null) return;
      // ffmpeg only sees what is left of a cut stream
      duration = cut?.total || parsed;
      durationKnown = true;
      sendHeaders();
    });

    child.on("error", (error) => {
      stop(error?.code === "ENOENT" ? "ffmpeg is not installed on the server" : error.message);
      // Node emits 'close' after 'error', but release eventually even if a
      // broken child wrapper never does.
      errorSlotTimer = setTimeout(releaseSlot, killGraceMs + 1000);
      errorSlotTimer.unref?.();
    });

    child.on("close", (code) => {
      releaseSlot();
      startupTimer = clearTimer(startupTimer);
      outputTimer = clearTimer(outputTimer);
      stallTimer = clearTimer(stallTimer);
      res.off("drain", onDrain);
      if (stopped) return;
      if (!headersSent) {
        if (clientGone || res.destroyed || res.writableEnded || responseEnded) {
          stopped = true;
          return;
        }
        if (sawOutput) {
          sendHeaders();
          stopped = true;
          endResponse();
          return;
        }
        stopped = true;
        if (code !== 0 && stderrTail.trim()) {
          console.error("In-car stream failed:", stderrTail.trim().split(/\r?\n/).slice(-3).join(" "));
        }
        if (!responseEnded && !res.destroyed && !res.writableEnded) {
          responseEnded = true;
          json(res, 502, {
            error: "Could not start in-car playback",
            detail: code === 0 ? "The stream ended without video" : `ffmpeg exited with code ${code}`,
          });
        }
        return;
      }
      stopped = true;
      endResponse();
    });

    startupTimer = setTimeout(() => {
      if (durationKnown || stopped) return;
      if (!sawOutput) {
        stop("Timed out waiting for the stream");
        return;
      }
      durationKnown = true;
      sendHeaders();
    }, startupTimeoutMs);
    startupTimer.unref?.();

    if (res.destroyed || req.destroyed) onResponseClose();
  };
}

function createCarHandler({
  streams, auth, streamOrigin, responder,
  spawnProcess = spawn, ffmpegPath = "ffmpeg", activeLimit = MAX_CAR_STREAMS, findCut = loadCut,
}) {
  const respond = responder || createFfmpegResponder({ spawnProcess, ffmpegPath, activeLimit });

  async function respondHls(req, res, { link, start, height }) {
    const input = `${link}&car=${height}&from=${start}`;
    const closed = new AbortController();
    const onClose = () => closed.abort();
    res.once("close", onClose);
    let cut = null;
    let source = link;
    try {
      cut = await findCut(input, AbortSignal.any([closed.signal, AbortSignal.timeout(PLAYLIST_TIMEOUT_MS)]));
      source = input;
    } catch (error) {
      if (!closed.signal.aborted) console.error("In-car playlist failed:", error.message);
    }
    res.off("close", onClose);
    if (closed.signal.aborted) return;
    // Without a cut (a live stream, or this failed), ffmpeg seeks by itself.
    respond(req, res, { input: source, start, height, hls: true, cut });
  }

  return function handleCar(req, res, { url, signedIn }) {
    const match = /^\/s\/([a-f0-9]{32})\/car\.mp4$/.exec(url.pathname);
    if (!match) return false;
    if (req.method !== "GET") {
      res.writeHead(405).end();
      return true;
    }
    const id = match[1];
    const signed = auth.verifyUrl(`/s/${id}`, url.searchParams.get("exp"), url.searchParams.get("sig"));
    if (!signedIn && !signed) {
      json(res, 403, { error: "Not signed in" });
      return true;
    }
    const entry = streams.get(id);
    if (!entry) {
      json(res, 404, { error: "Stream not found" });
      return true;
    }
    const link = streamLink(streamOrigin(), entry, auth);
    const start = carStart(url.searchParams.get("start"));
    const height = carHeight(url.searchParams.get("height"));
    if (entry.kind === "hls") return respondHls(req, res, { link, start, height }).then(() => true);
    respond(req, res, { input: link, start, height });
    return true;
  };
}

module.exports = {
  createCarHandler, createFfmpegResponder, carFfmpegArgs, carHeight, carStart, parseFfmpegDuration,
};
