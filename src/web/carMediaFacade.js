// In car mode the picture is drawn on a canvas by WebCodecs, but the player's
// controls and hooks still read the <video> element. These shadow properties
// and methods let it act as the media clock without loading anything into the
// element, so Tesla never sees a playing video.
const PROPERTIES = [
  "paused", "currentTime", "duration", "volume", "muted", "seeking", "readyState",
  "videoWidth", "videoHeight", "disablePictureInPicture",
];

export function installCarMediaFacade(element, initial = {}) {
  const saved = new Map();
  const state = {
    paused: initial.paused ?? true,
    currentTime: Number.isFinite(initial.currentTime) ? initial.currentTime : 0,
    duration: Number.isFinite(initial.duration) ? initial.duration : 0,
    volume: Number.isFinite(initial.volume) ? Math.max(0, Math.min(1, initial.volume)) : 1,
    muted: initial.muted === true,
    seeking: false,
    readyState: 1,
    videoWidth: 0,
    videoHeight: 0,
  };
  const handlers = {
    play: () => Promise.resolve(),
    pause: () => {},
    seek: () => {},
    volume: () => {},
    muted: () => {},
  };

  function define(name, descriptor) {
    saved.set(name, Object.getOwnPropertyDescriptor(element, name));
    Object.defineProperty(element, name, { configurable: true, ...descriptor });
  }

  for (const name of PROPERTIES) {
    if (name === "currentTime") {
      define(name, {
        get: () => state.currentTime,
        set: (value) => {
          const next = Number(value);
          if (Number.isFinite(next)) handlers.seek(Math.max(0, next));
        },
      });
    } else if (name === "volume") {
      define(name, {
        get: () => state.volume,
        set: (value) => {
          const next = Number(value);
          if (!Number.isFinite(next)) return;
          state.volume = Math.max(0, Math.min(1, next));
          handlers.volume(state.volume);
        },
      });
    } else if (name === "muted") {
      define(name, {
        get: () => state.muted,
        set: (value) => {
          state.muted = !!value;
          handlers.muted(state.muted);
        },
      });
    } else if (name === "disablePictureInPicture") {
      define(name, { get: () => true });
    } else if (name === "readyState") {
      define(name, { get: () => state.readyState });
    } else {
      define(name, { get: () => state[name] });
    }
  }
  define("play", {
    writable: true,
    value: () => {
      try { return Promise.resolve(handlers.play()); } catch (error) { return Promise.reject(error); }
    },
  });
  define("pause", { writable: true, value: () => handlers.pause() });
  define("load", { writable: true, value: () => {} });

  function emit(type) {
    element.dispatchEvent(new Event(type));
  }

  function restore() {
    for (const [name, descriptor] of saved) {
      if (descriptor) Object.defineProperty(element, name, descriptor);
      else delete element[name];
    }
    saved.clear();
  }

  return { state, handlers, emit, restore };
}
