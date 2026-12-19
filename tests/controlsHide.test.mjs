// The player's bars hide while playing, also after a control was clicked
// (a focused control keeps them on screen through :focus-within).
import { window } from "./dom.mjs";
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";

const { createElement: h } = await import("react");
const { render, screen, fireEvent, cleanup, act } = await import("@testing-library/react");
await import("../src/i18n.js");
const { default: WebPlayer } = await import("../src/components/WebPlayer.jsx");

afterEach(cleanup);

function playing() {
  const { container } = render(h(WebPlayer, {
    src: "http://localhost/video.mp4", kind: "mp4", streamId: "s", startAt: 0, title: "Movie", onClose() {},
  }));
  const video = container.ownerDocument.querySelector("video");
  Object.defineProperty(video, "paused", { configurable: true, value: false });
  fireEvent(video, new window.Event("play"));
  return { player: container.querySelector("[data-web-player]"), control: screen.getByRole("button", { name: "Mute" }) };
}

test("a control clicked with the mouse gives the focus back, so the bars hide", async () => {
  const { player, control } = playing();
  fireEvent.pointerDown(control);
  control.focus();
  assert.ok(control.ownerDocument.activeElement === control);
  await act(() => new Promise((resolve) => setTimeout(resolve, 3100)));
  assert.ok(player.ownerDocument.activeElement === player, "focus is back on the video");
  assert.equal(player.dataset.idle, "true");
});

test("a control reached with the keyboard keeps the focus", async () => {
  const { player, control } = playing();
  fireEvent.pointerDown(control);
  control.focus();
  assert.ok(control.ownerDocument.activeElement === control);
  fireEvent.keyDown(control, { key: "Tab" });
  await act(() => new Promise((resolve) => setTimeout(resolve, 3100)));
  assert.ok(player.ownerDocument.activeElement === control, "focus stays on the control");
});
