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
// Fire TV WebViews report the device model as AFT…, e.g. "Android 9; AFTMM Build/…".
export function isLowEndPlaybackDevice({
  userAgent = globalThis.navigator?.userAgent ?? "",
  deviceMemory = globalThis.navigator?.deviceMemory,
} = {}) {
  if (/;\s*AFT[A-Z0-9]*[\s;)]/.test(userAgent)) return true;
  return Number.isFinite(deviceMemory) && deviceMemory > 0 && deviceMemory <= 1;
}

// Smaller buffers, and quality capped to the screen and stepped down when
// frames drop. Both caps limit only automatic quality: a level the user fixed
// in the quality picker still plays.
export const LOW_END_HLS_CONFIG = Object.freeze({
  backBufferLength: 30,
  maxBufferLength: 20,
  maxBufferSize: 30 * 1000 * 1000,
  capLevelToPlayerSize: true,
  capLevelOnFPSDrop: true,
});

export function hlsDeviceConfig(lowEnd = isLowEndPlaybackDevice()) {
  return lowEnd ? { ...LOW_END_HLS_CONFIG } : {};
}
