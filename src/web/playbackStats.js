// Playback stats for diagnosing stalls on a device: is the network too slow
// (download), the CPU (converting each chunk), or the decoder (appending,
// dropped frames)? Collects per-chunk timings from hls.js and stalls from the
// <video>, and turns them into lines for an on-screen overlay.

const KEEP_CHUNKS = 10;
const KEEP_EVENTS = 6;

const average = (values) => values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : 0;
const span = (timing) => (timing && timing.end > timing.start ? timing.end - timing.start : 0);

export function createPlaybackStats(now = () => performance.now()) {
  const chunks = [];
  const events = [];
  let stalls = 0;
  let stalledFor = 0;
  let stallStart = null;
  let copiedFrames = 0;
  return {
    // One hls.js FRAG_BUFFERED: { stats: { loaded, loading, parsing, buffering }, frag: { duration } }
    chunk(stats, duration) {
      if (!stats) return;
      const download = span(stats.loading);
      chunks.push({
        bytes: stats.loaded || 0,
        duration: duration || 0,
        wait: stats.loading?.first > stats.loading?.start ? stats.loading.first - stats.loading.start : 0,
        download,
        parse: span(stats.parsing),
        append: span(stats.buffering),
      });
      if (chunks.length > KEEP_CHUNKS) chunks.shift();
    },
    stallStarted() {
      if (stallStart !== null) return;
      stallStart = now();
      stalls += 1;
    },
    stallEnded() {
      if (stallStart === null) return;
      stalledFor += now() - stallStart;
      stallStart = null;
    },
    // One video frame copied to the canvas (Play while driving)
    frameCopied() {
      copiedFrames += 1;
    },
    event(text) {
      events.push(text);
      if (events.length > KEEP_EVENTS) events.shift();
    },
    snapshot() {
      const current = stallStart === null ? 0 : now() - stallStart;
      return { chunks: [...chunks], events: [...events], stalls, stalledMs: stalledFor + current, copiedFrames };
    },
  };
}

const mbps = (bits) => `${(bits / 1e6).toFixed(1)} Mbps`;
const ms = (value) => `${Math.round(value)} ms`;

// Lines for the overlay, as [label, value] pairs.
// `player` = { kind, level: { height, bitrate } | null, auto (undefined: no levels), estimate, bufferAhead,
// dropped, frames, lowEnd, screenHeight, model, carPlayback, currentTime, paused }
export function statsLines(snapshot, player) {
  const lines = [];
  lines.push(["Device", `${player.model || "unknown"} · screen ${player.screenHeight || "?"}p · ${player.lowEnd ? "low-end mode" : "normal mode"}`]);
  const level = player.level;
  const mode = player.auto === undefined ? "" : player.auto ? " (auto)" : " (fixed)";
  lines.push(["Stream", `${player.kind}${level ? ` · ${level.height ? `${level.height}p` : "?"}${level.bitrate ? ` @ ${mbps(level.bitrate)}` : ""}` : ""}${mode}`]);
  lines.push(["Buffer ahead", `${player.bufferAhead.toFixed(1)} s`]);
  if (player.estimate > 0) lines.push(["Speed estimate", mbps(player.estimate)]);
  const { chunks } = snapshot;
  if (chunks.length) {
    const bytes = chunks.reduce((sum, chunk) => sum + chunk.bytes, 0);
    const downloadMs = chunks.reduce((sum, chunk) => sum + chunk.download, 0);
    const media = chunks.reduce((sum, chunk) => sum + chunk.duration, 0);
    const busy = chunks.reduce((sum, chunk) => sum + chunk.download + chunk.parse + chunk.append, 0);
    lines.push([`Last ${chunks.length} chunks`, `${downloadMs > 0 ? mbps(bytes * 8 / (downloadMs / 1000)) : "?"} download`]);
    lines.push(["Per chunk", `wait ${ms(average(chunks.map((chunk) => chunk.wait)))} · download ${ms(average(chunks.map((chunk) => chunk.download)))} · convert ${ms(average(chunks.map((chunk) => chunk.parse)))} · append ${ms(average(chunks.map((chunk) => chunk.append)))}`]);
    // Below 1x, fetching and preparing video is slower than playing it.
    if (busy > 0 && media > 0) lines.push(["Fetch speed", `${(media * 1000 / busy).toFixed(1)}x real time`]);
  }
  if (player.frames > 0) {
    lines.push(["Dropped frames", `${player.dropped} of ${player.frames} (${(player.dropped / player.frames * 100).toFixed(1)}%)`]);
  }
  if (player.carPlayback) {
    lines.push(["Car canvas", `${snapshot.copiedFrames} frames copied · video at ${player.currentTime.toFixed(1)} s, ${player.paused ? "paused" : "playing"}`]);
  }
  lines.push(["Stalls", `${snapshot.stalls} · ${(snapshot.stalledMs / 1000).toFixed(1)} s total`]);
  for (const event of snapshot.events) lines.push(["Event", event]);
  return lines;
}

// The device model from an Android user agent ("Android 9; AFTMM Build/…" → "AFTMM").
export function deviceModel(userAgent = "") {
  return /Android [\d.]+;\s*([^;)]+?)\s+Build\//.exec(userAgent)?.[1] || "";
}
