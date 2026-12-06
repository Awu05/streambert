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
