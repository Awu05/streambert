// The Options menu's Play while driving toggle, rendered in jsdom.
import { window } from "./dom.mjs";
import { test, afterEach, after } from "node:test";
import assert from "node:assert/strict";

const { createElement: h } = await import("react");
const { render, screen, fireEvent, cleanup } = await import("@testing-library/react");
await import("../src/i18n.js");
const { default: WebPlayer } = await import("../src/components/WebPlayer.jsx");
const { storage, STORAGE_KEYS } = await import("../src/utils/storage.js");

const originalGetContext = window.HTMLCanvasElement.prototype.getContext;
let draws = [];
window.HTMLCanvasElement.prototype.getContext = function getContext() {
  return { drawImage: (...args) => draws.push(args) };
};

afterEach(() => {
  cleanup();
  storage.remove(STORAGE_KEYS.CAR_PLAYBACK);
  draws = [];
});
after(() => { window.HTMLCanvasElement.prototype.getContext = originalGetContext; });

function player() {
  const { container } = render(h(WebPlayer, {
    src: "http://localhost/video.mp4", kind: "mp4", streamId: "s", startAt: 0, title: "Movie", onClose() {},
  }));
  const video = container.querySelector("video");
  Object.defineProperty(video, "readyState", { configurable: true, value: 4 });
  Object.defineProperty(video, "videoWidth", { configurable: true, value: 640 });
  Object.defineProperty(video, "videoHeight", { configurable: true, value: 360 });
  Object.defineProperty(video, "paused", { configurable: true, value: false });
  return { container, video };
}

test("Options toggles Play while driving and shows the canvas mirror", () => {
  const { container, video } = player();
  assert.equal(container.querySelector("canvas.web-player-mirror"), null);

  fireEvent.click(screen.getByRole("button", { name: "Options" }));
  const row = screen.getByRole("menuitem", { name: /Play while driving/ });
  assert.match(row.textContent, /Off/);
  fireEvent.click(row);

  assert.equal(storage.get(STORAGE_KEYS.CAR_PLAYBACK), true);
  const canvas = container.querySelector("canvas.web-player-mirror");
  assert.notEqual(canvas, null);
  assert.equal(canvas.style.visibility, "visible");
  assert.deepEqual(draws.at(-1), [video, 0, 0, 640, 360]);
  assert.ok(screen.getByText("For passengers only. Keeps the picture visible in a moving Tesla."));

  fireEvent.click(screen.getByRole("button", { name: "Options" }));
  const active = screen.getByRole("menuitem", { name: /Play while driving/ });
  assert.match(active.textContent, /On/);
  fireEvent.click(active);

  assert.equal(storage.get(STORAGE_KEYS.CAR_PLAYBACK), false);
  assert.equal(container.querySelector("canvas.web-player-mirror"), null);
  const count = draws.length;
  fireEvent(video, new window.Event("loadeddata"));
  assert.equal(draws.length, count);
});

test("the remembered setting starts with the canvas mirror on", () => {
  storage.set(STORAGE_KEYS.CAR_PLAYBACK, true);
  const { container, video } = player();
  const canvas = container.querySelector("canvas.web-player-mirror");
  assert.notEqual(canvas, null);
  // The player drew before dimensions were set, so the canvas waits for data
  assert.equal(canvas.style.visibility, "hidden");
  fireEvent(video, new window.Event("loadeddata"));
  assert.equal(canvas.style.visibility, "visible");
  assert.deepEqual(draws.at(-1), [video, 0, 0, 640, 360]);
});
