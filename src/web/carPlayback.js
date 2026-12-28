// "Play while driving" is per device, not per profile: it is for the car's
// browser, and copying every frame would slow down a TV stick or phone on the
// same profile. So it and its volume boost stay in this browser's localStorage
// rather than the (server-synced) settings storage.
const CAR_PLAYBACK_KEY = "streambert_carPlayback";
const CAR_VOLUME_BOOST_KEY = "streambert_carVolumeBoost";

function isOn(key) {
  try {
    return localStorage.getItem(key) === "true";
  } catch {
    return false;
  }
}

function save(key, on) {
  try {
    localStorage.setItem(key, String(on));
  } catch {}
}

export const isCarPlaybackOn = () => isOn(CAR_PLAYBACK_KEY);
export const saveCarPlayback = (on) => save(CAR_PLAYBACK_KEY, on);
export const isCarVolumeBoostOn = () => isOn(CAR_VOLUME_BOOST_KEY);
export const saveCarVolumeBoost = (on) => save(CAR_VOLUME_BOOST_KEY, on);
