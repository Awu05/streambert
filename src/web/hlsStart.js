// How hls.js starts a stream. Its defaults assume 500 kbps until it has
// measured the connection, so the first ~30 s of buffer (and the slow climb
// after it) play at the lowest quality. Instead, start from the bandwidth this
// device measured last time, or, with no measurement yet, from the top level.

// Per device, not per profile: a phone on cellular and a TV on ethernet see
// different bandwidth, so this stays in this browser's localStorage rather than
// the (server-synced) settings storage.
export const BANDWIDTH_KEY = "streambert_hlsBandwidthEstimate";
// The starting guess before anything was measured (hls.js uses 500 kbps).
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
export function hlsBandwidthConfig(savedEstimate) {
  const estimate = savedEstimate > 0 ? savedEstimate : DEFAULT_ESTIMATE;
  return { abrEwmaDefaultEstimate: estimate, abrEwmaDefaultEstimateMax: Math.max(estimate, DEFAULT_ESTIMATE) };
}

// The level to load first: the preferred-quality level when one is set and
// available, else -1 (hls.js picks from the remembered bandwidth), else, the
// first time on this device, the highest bitrate (ABR steps down if it is too
// much for the connection).
export function pickStartLevel(levels, { preferredLevel = -1, savedEstimate = 0 } = {}) {
  if (preferredLevel !== -1) return preferredLevel;
  if (savedEstimate > 0 || !Array.isArray(levels) || levels.length === 0) return -1;
  let best = -1;
  let bestBitrate = -1;
  levels.forEach((level, index) => {
    const bitrate = Number(level?.bitrate);
    if (Number.isFinite(bitrate) && bitrate > bestBitrate) {
      best = index;
      bestBitrate = bitrate;
    }
  });
  return best;
}
