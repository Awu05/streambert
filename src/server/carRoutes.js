const { spawn } = require("node:child_process");
const { json } = require("./httpServer");
const { streamLink } = require("./streams");

const MAX_CAR_STREAMS = 4;
const MAX_START_SECONDS = 12 * 3600;
const DEFAULT_HEIGHT = 720;
const MIN_HEIGHT = 360;
const MAX_HEIGHT = 1080;
const DURATION_TIMEOUT_MS = 15000;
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
// while the car is out of Park).
function carFfmpegArgs({ input, start = 0, height = DEFAULT_HEIGHT, hls = false }) {
  const args = ["-nostdin", "-hide_banner", "-rw_timeout", "20000000"];
  if (hls) {
    args.push(
      "-protocol_whitelist", "file,http,https,tcp,tls,crypto,data,httpproxy",
      "-allowed_extensions", "ALL",
    );
  }
  if (start > 0) args.push("-ss", start.toFixed(3));
  args.push(
    "-i", input,
    "-map", "0:v:0", "-map", "0:a:0?",
    "-vf", `scale=-2:'min(${height},ih)',format=yuv420p`,
    "-c:v", "libx264", "-preset", "veryfast", "-crf", "23",
    "-profile:v", "high", "-level", "4.1", "-g", "60", "-keyint_min", "30",
    "-c:a", "aac", "-ac", "2", "-b:a", "160k", "-ar", "48000",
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
function createFfmpegResponder({
  spawnProcess = spawn, ffmpegPath = "ffmpeg", activeLimit = MAX_CAR_STREAMS,
} = {}) {
  const active = new Set();

  return function respondFfmpeg(req, res, { input, start = 0, height = DEFAULT_HEIGHT, hls = false }) {
    if (active.size >= activeLimit) {
      json(res, 503, { error: "Too many in-car streams are playing. Try again shortly." });
      return;
    }
    const args = carFfmpegArgs({ input, start, height, hls });
    let child;
    try {
      child = spawnProcess(ffmpegPath, args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    } catch (error) {
      json(res, 502, { error: "Could not start in-car playback", detail: error.message });
      return;
    }

    const token = {};
    active.add(token);
    let finished = false;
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
    let outputTimer = null;
    const timer = setTimeout(() => {
      if (durationKnown) return;
      if (!sawOutput) {
        stop("Timed out waiting for the stream");
        return;
      }
      durationKnown = true;
      sendHeaders();
    }, DURATION_TIMEOUT_MS);
    timer.unref?.();

    function finish() {
      if (finished) return;
      finished = true;
      active.delete(token);
      clearTimeout(timer);
      clearTimeout(outputTimer);
      res.off("drain", onDrain);
    }

    function kill() {
      if (finished) return;
      try { child.kill("SIGTERM"); } catch {}
      const hard = setTimeout(() => {
        try { child.kill("SIGKILL"); } catch {}
      }, 2000);
      hard.unref?.();
    }

    function stop(message) {
      kill();
      if (headersSent) {
        if (!responseEnded) {
          responseEnded = true;
          res.end();
        }
      } else if (!res.destroyed) {
        json(res, 502, { error: "Could not start in-car playback", detail: message });
      }
      finish();
    }

    function sendHeaders() {
      if (headersSent || finished || res.destroyed) return;
      headersSent = true;
      res.writeHead(200, {
        "Content-Type": "video/mp4",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "X-Streambert-Duration": duration > 0 ? duration.toFixed(3) : "0",
        "Content-Encoding": "identity",
        "X-Accel-Buffering": "no",
      });
      res.flushHeaders?.();
      if (pending.length) {
        const chunks = pending;
        pending = [];
        pendingBytes = 0;
        for (const chunk of chunks) if (!responseEnded) res.write(chunk);
      }
      if (stdoutEnded && !responseEnded) {
        responseEnded = true;
        res.end();
      }
    }

    function onDrain() {
      if (!stdoutEnded && child.stdout) child.stdout.resume();
    }

    res.on("drain", onDrain);
    res.on("close", () => {
      if (!responseEnded) {
        kill();
        finish();
      }
    });

    child.stdout?.on("data", (chunk) => {
      if (finished) return;
      sawOutput = true;
      if (!headersSent) {
        pending.push(chunk);
        pendingBytes += chunk.length;
        if (pendingBytes > MAX_PENDING_OUTPUT) {
          stop("The stream produced too much data before starting");
          return;
        }
        if (durationKnown) sendHeaders();
        else if (!outputTimer) {
          // Normally ffmpeg prints the input Duration before writing video;
          // if the pipe delivers output first, give it a moment to arrive.
          outputTimer = setTimeout(() => {
            if (durationKnown || finished) return;
            durationKnown = true;
            sendHeaders();
          }, 100);
          outputTimer.unref?.();
        }
        return;
      }
      if (!res.write(chunk)) child.stdout.pause();
    });
    child.stdout?.on("end", () => {
      stdoutEnded = true;
      if (headersSent && !responseEnded) {
        responseEnded = true;
        res.end();
      }
    });

    child.stderr?.on("data", (chunk) => {
      const text = chunk.toString();
      stderrTail = (stderrTail + text).slice(-2000);
      if (durationKnown) return;
      stderrProbe = (stderrProbe + text).slice(-4000);
      const match = /Duration:\s*(?:(\d+):(\d+):([\d.]+)|N\/A)/.exec(stderrProbe);
      if (!match) return;
      duration = match[1] === undefined ? 0 : parseFfmpegDuration(match[0]) || 0;
      durationKnown = true;
      sendHeaders();
    });

    child.on("error", (error) => {
      stop(error?.code === "ENOENT" ? "ffmpeg is not installed on the server" : error.message);
    });
    child.on("close", (code) => {
      if (finished) return;
      if (!headersSent) {
        if (sawOutput) sendHeaders();
        else {
          if (code !== 0) console.error("In-car stream failed:", stderrTail.trim().split(/\r?\n/).slice(-3).join(" "));
          finish();
          if (!res.destroyed) {
            json(res, 502, {
              error: "Could not start in-car playback",
              detail: code === 0 ? "The stream ended without video" : `ffmpeg exited with code ${code}`,
            });
          }
          return;
        }
      }
      if (!responseEnded) {
        responseEnded = true;
        res.end();
      }
      finish();
    });
  };
}

function createCarHandler({
  streams, auth, streamOrigin, responder,
  spawnProcess = spawn, ffmpegPath = "ffmpeg", activeLimit = MAX_CAR_STREAMS,
}) {
  const respond = responder || createFfmpegResponder({ spawnProcess, ffmpegPath, activeLimit });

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
    respond(req, res, {
      input: streamLink(streamOrigin(), entry, auth),
      start: carStart(url.searchParams.get("start")),
      height: carHeight(url.searchParams.get("height")),
      hls: entry.kind === "hls",
    });
    return true;
  };
}

module.exports = {
  createCarHandler, createFfmpegResponder, carFfmpegArgs, carHeight, carStart, parseFfmpegDuration,
};
