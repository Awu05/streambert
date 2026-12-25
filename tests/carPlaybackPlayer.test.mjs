// The Options menu's Play while driving toggle, rendered in jsdom.
import { window } from "./dom.mjs";
import { test, afterEach, after } from "node:test";
import assert from "node:assert/strict";

const { createElement: h } = await import("react");
const { render, screen, fireEvent, cleanup, act } = await import("@testing-library/react");
await import("../src/i18n.js");
const { default: WebPlayer } = await import("../src/components/WebPlayer.jsx");
const { storage } = await import("../src/utils/storage.js");
const { isCarPlaybackOn, saveCarPlayback } = await import("../src/web/carPlayback.js");
const HINT = "For passengers only. Keeps the picture visible in a moving Tesla.";

const originalGetContext = window.HTMLCanvasElement.prototype.getContext;
let draws = [];
window.HTMLCanvasElement.prototype.getContext = function getContext() {
  return { drawImage: (...args) => draws.push(args) };
};

afterEach(() => {
  cleanup();
  saveCarPlayback(false);
  draws = [];
});
after(() => { window.HTMLCanvasElement.prototype.getContext = originalGetContext; });

const element = (streamId) => h(WebPlayer, {
  src: `http://localhost/${streamId}.mp4`, kind: "mp4", streamId, startAt: 0, title: "Movie", onClose() {},
});

function player() {
  const { container, rerender } = render(element("s"));
  const video = container.querySelector("video");
  Object.defineProperty(video, "readyState", { configurable: true, value: 4 });
  Object.defineProperty(video, "videoWidth", { configurable: true, value: 640 });
  Object.defineProperty(video, "videoHeight", { configurable: true, value: 360 });
  Object.defineProperty(video, "paused", { configurable: true, value: false });
  return { container, video, playNext: () => rerender(element("next")) };
}

test("Options toggles Play while driving and shows the canvas mirror", () => {
  const { container, video } = player();
  fireEvent.play(video);
  assert.equal(container.querySelector("canvas.web-player-mirror"), null);

  fireEvent.click(screen.getByRole("button", { name: "Options" }));
  const row = screen.getByRole("menuitem", { name: /Play while driving/ });
  assert.match(row.textContent, /Off/);
  fireEvent.click(row);

  assert.equal(isCarPlaybackOn(), true);
  const canvas = container.querySelector("canvas.web-player-mirror");
  assert.notEqual(canvas, null);
  assert.equal(canvas.style.visibility, "visible");
  assert.deepEqual(draws.at(-1), [video, 0, 0, 640, 360]);
  assert.ok(screen.getByText(HINT));

  fireEvent.click(screen.getByRole("button", { name: "Options" }));
  const active = screen.getByRole("menuitem", { name: /Play while driving/ });
  assert.match(active.textContent, /On/);
  fireEvent.click(active);

  assert.equal(isCarPlaybackOn(), false);
  assert.equal(container.querySelector("canvas.web-player-mirror"), null);
  const count = draws.length;
  fireEvent(video, new window.Event("loadeddata"));
  assert.equal(draws.length, count);
});

test("the remembered setting starts with the canvas mirror on", () => {
  saveCarPlayback(true);
  const { container, video } = player();
  const canvas = container.querySelector("canvas.web-player-mirror");
  assert.notEqual(canvas, null);
  // The player drew before dimensions were set, so the canvas waits for data
  assert.equal(canvas.style.visibility, "hidden");
  fireEvent(video, new window.Event("loadeddata"));
  assert.equal(canvas.style.visibility, "visible");
  assert.deepEqual(draws.at(-1), [video, 0, 0, 640, 360]);
});

test("the setting stays on this device, out of the synced settings", (t) => {
  const synced = t.mock.method(storage, "set");
  player();
  fireEvent.click(screen.getByRole("button", { name: "Options" }));
  fireEvent.click(screen.getByRole("menuitem", { name: /Play while driving/ }));
  assert.equal(isCarPlaybackOn(), true);
  assert.equal(synced.mock.callCount(), 0);
});

test("the next stream hides the old picture, and shows the passenger hint once it plays", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  saveCarPlayback(true);
  const { container, video, playNext } = player();
  const canvas = container.querySelector("canvas.web-player-mirror");
  const hintShown = () => screen.queryByText(HINT) !== null;
  assert.equal(hintShown(), false);
  fireEvent.play(video);
  fireEvent(video, new window.Event("loadeddata"));
  assert.equal(hintShown(), true);
  assert.equal(canvas.style.visibility, "visible");

  // The new stream has no frame yet
  Object.defineProperty(video, "readyState", { configurable: true, value: 0 });
  playNext();
  assert.equal(canvas.style.visibility, "hidden");
  assert.equal(hintShown(), false);

  fireEvent.play(video);
  assert.equal(hintShown(), true);
  act(() => t.mock.timers.tick(4500));
  assert.equal(hintShown(), false);
});

test("Playback stats count the copied frames while the mode is on", () => {
  saveCarPlayback(true);
  const { video } = player();
  fireEvent(video, new window.Event("loadeddata"));
  fireEvent.click(screen.getByRole("button", { name: "Options" }));
  fireEvent.click(screen.getByRole("menuitem", { name: /Playback stats/ }));
  const line = screen.getByText("Car canvas").parentElement.textContent;
  assert.match(line, /[1-9]\d* frames copied · video at 0\.0 s, playing/);
});
