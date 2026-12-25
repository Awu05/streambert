// "Play while driving" is per device, not per profile: it is for the car's
// browser, and copying every frame would slow down a TV stick or phone on the
// same profile. So it stays in this browser's localStorage rather than the
// (server-synced) settings storage.
const CAR_PLAYBACK_KEY = "streambert_carPlayback";

export function isCarPlaybackOn() {
  try {
    return localStorage.getItem(CAR_PLAYBACK_KEY) === "true";
  } catch {
    return false;
  }
}

export function saveCarPlayback(on) {
  try {
    localStorage.setItem(CAR_PLAYBACK_KEY, String(on));
  } catch {}
}
