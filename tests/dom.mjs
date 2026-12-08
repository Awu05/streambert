// A browser (jsdom) for component tests, set up before React or any page
// code is imported. Import this first, then the components dynamically.
import { JSDOM } from "jsdom";

const dom = new JSDOM("<!doctype html><html><body></body></html>", {
  url: "http://localhost/", pretendToBeVisual: true,
});
const { window } = dom;

class NoopObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
  takeRecords() { return []; }
}
window.ResizeObserver = NoopObserver;
window.IntersectionObserver = NoopObserver;
window.matchMedia = (query) => ({
  matches: false, media: query, addEventListener() {}, removeEventListener() {},
  addListener() {}, removeListener() {},
});
window.scrollTo = () => {};
window.HTMLElement.prototype.scrollIntoView = function scrollIntoView() {};
// jsdom has no media playback
window.HTMLMediaElement.prototype.play = function play() { return Promise.resolve(); };
window.HTMLMediaElement.prototype.pause = function pause() {};
window.HTMLMediaElement.prototype.load = function load() {};
// ...and no text track list: an empty one that takes listeners
const trackLists = new WeakMap();
Object.defineProperty(window.HTMLMediaElement.prototype, "textTracks", {
  configurable: true,
  get() {
    if (!trackLists.has(this)) trackLists.set(this, Object.assign(new window.EventTarget(), { length: 0 }));
    return trackLists.get(this);
  },
});

for (const key of Object.getOwnPropertyNames(window)) {
  if (!(key in globalThis)) {
    try { globalThis[key] = window[key]; } catch {}
  }
}
for (const key of ["window", "document", "navigator", "location", "localStorage", "Event", "CustomEvent",
  "KeyboardEvent", "MouseEvent", "EventTarget", "requestAnimationFrame", "cancelAnimationFrame"]) {
  Object.defineProperty(globalThis, key, { value: window[key], configurable: true, writable: true });
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

export { window };
