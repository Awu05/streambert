// Where hls.js starts a stream. With no configured estimate it assumes
// 500 kbps (raised to the first listed variant's bitrate, at most 5 Mbps), so
// the first ~30 s of buffer, and the slow climb after it, often play at a low
// level. Instead, start from the bandwidth this device measured last time, or,
// with no measurement yet, from 5 Mbps. hls.js still picks the start level
// from that estimate (and from codec, HDR and device support).

// Per device, not per profile: a phone on cellular and a TV on ethernet see
// different bandwidth, so this stays in this browser's localStorage rather than
// the (server-synced) settings storage.
export const BANDWIDTH_KEY = "streambert_hlsBandwidthEstimate";
// The starting guess before anything was measured.
export const DEFAULT_ESTIMATE = 5_000_000;
const MIN_ESTIMATE = 100_000;
const MAX_ESTIMATE = 1_000_000_000;

function store() {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

export function readBandwidthEstimate(storage = store()) {
  try {
    const value = Number(storage?.getItem(BANDWIDTH_KEY));
    return Number.isFinite(value) && value >= MIN_ESTIMATE && value <= MAX_ESTIMATE ? value : 0;
  } catch {
    return 0;
  }
}

export function saveBandwidthEstimate(value, storage = store()) {
  if (!Number.isFinite(value) || value < MIN_ESTIMATE) return;
  try {
    storage?.setItem(BANDWIDTH_KEY, String(Math.round(Math.min(value, MAX_ESTIMATE))));
  } catch {}
}

// hls.js config: the remembered bandwidth, or a 5 Mbps guess.
export function hlsBandwidthConfig(savedEstimate = readBandwidthEstimate()) {
  return { abrEwmaDefaultEstimate: savedEstimate > 0 ? savedEstimate : DEFAULT_ESTIMATE };
}

// Fire TV sticks (and other 1 GB devices) run out of memory and decoder time
// with hls.js's defaults: it keeps everything already watched (back buffer
// unbounded) on top of a 60 MB forward buffer, and only adapts to bandwidth,
// so a stream the network carries but the decoder can't keep up with stutters.
// Fire TV WebViews report the device model as AFT…, e.g. "Android 9; AFTMM
// Build/…". That also matches the bigger Fire TVs (Cube, 4K Max), where the
// smaller buffers cost nothing and the caps only act on real frame drops.
// navigator.deviceMemory exists only in Chromium on secure (HTTPS) pages, so
// over plain http only the Fire TV check applies.
export function isLowEndPlaybackDevice({
  userAgent = globalThis.navigator?.userAgent ?? "",
  deviceMemory = globalThis.navigator?.deviceMemory,
} = {}) {
  if (/;\s*AFT[A-Z0-9]*[\s;)]/.test(userAgent)) return true;
  return Number.isFinite(deviceMemory) && deviceMemory > 0 && deviceMemory <= 1;
}

// The 30 MB forward cap is the real limit: hls.js buffers at least
// maxBufferLength (30 s), and further while under maxBufferSize.
// capLevelOnFPSDrop steps automatic quality down when more than 20% of frames
// drop. (hls.js's capLevelToPlayerSize is left off: in hls.js 1.6 it reads
// its own capped index against the full level list, so it keeps restoring
// the level the frame-drop check just removed. screenLevelCap replaces it.)
export const LOW_END_HLS_CONFIG = Object.freeze({
  backBufferLength: 30,
  maxBufferSize: 30 * 1000 * 1000,
  capLevelOnFPSDrop: true,
});

export function hlsDeviceConfig(lowEnd = isLowEndPlaybackDevice()) {
  return lowEnd ? { ...LOW_END_HLS_CONFIG } : {};
}

// The screen's height in device pixels (the player is full-screen on a TV).
export function screenPixelHeight(view = globalThis.window) {
  const { width, height } = view?.screen ?? {};
  const short = Math.min(width, height);
  return Number.isFinite(short) && short > 0 ? Math.round(short * (view.devicePixelRatio || 1)) : 0;
}

// The highest level the screen can show at full size, as an hls.js
// autoLevelCapping: -1 (no cap) when every level fits or nothing is known.
// The frame-drop check only ever lowers the cap, so the two work together.
// Levels without a height don't count against the cap.
export function screenLevelCap(levels, screenHeight) {
  if (!(screenHeight > 0) || !levels?.length) return -1;
  let cap = -1;
  let tooBig = false;
  levels.forEach((level, index) => {
    if (level?.height > screenHeight) tooBig = true;
    else cap = index;
  });
  return tooBig ? Math.max(cap, 0) : -1;
}
