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

// assert.equal on DOM nodes prints a huge diff on failure: compare identity
const focused = (element) => element.ownerDocument.activeElement === element;

function playing(t) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { container } = render(h(WebPlayer, {
    src: "http://localhost/video.mp4", kind: "mp4", streamId: "s", startAt: 0, title: "Movie", onClose() {},
  }));
  const video = container.ownerDocument.querySelector("video");
  Object.defineProperty(video, "paused", { configurable: true, value: false });
  fireEvent(video, new window.Event("play"));
  const control = screen.getByRole("button", { name: "Mute" });
  return { player: container.querySelector("[data-web-player]"), control };
}

function waitForHide(t) {
  act(() => t.mock.timers.tick(3000));
}

test("a control clicked with the mouse gives the focus back, so the bars hide", (t) => {
  const { player, control } = playing(t);
  fireEvent.pointerDown(control);
  control.focus();
  assert.ok(focused(control));
  waitForHide(t);
  assert.ok(focused(player), "focus is back on the video");
  assert.equal(player.dataset.idle, "true");
});

test("a key pressed on a clicked control doesn't keep the bars up", (t) => {
  const { player, control } = playing(t);
  fireEvent.pointerDown(control);
  control.focus();
  fireEvent.keyDown(control, { key: " " });
  waitForHide(t);
  assert.ok(focused(player), "focus is back on the video");
});

test("a control reached with the keyboard keeps the focus", (t) => {
  const { control } = playing(t);
  fireEvent.keyDown(control.ownerDocument.activeElement, { key: "Tab" });
  control.focus();
  waitForHide(t);
  assert.ok(focused(control), "focus stays on the control");
});

test("a control focused without a pointer or key (screen reader) keeps the focus", (t) => {
  const { control } = playing(t);
  control.focus();
  waitForHide(t);
  assert.ok(focused(control), "focus stays on the control");
});

test("a resting mouse that jitters or repeats its position doesn't keep the bars up", (t) => {
  const { player } = playing(t);
  fireEvent.pointerMove(player, { clientX: 500, clientY: 300 });
  for (const clientX of [500, 501, 499, 500]) {
    act(() => t.mock.timers.tick(1000));
    fireEvent.pointerMove(player, { clientX, clientY: 300 });
  }
  assert.equal(player.dataset.idle, "true");
});

test("moving the mouse shows the bars, also slowly", (t) => {
  const { player } = playing(t);
  fireEvent.pointerMove(player, { clientX: 500, clientY: 300 });
  waitForHide(t);
  assert.equal(player.dataset.idle, "true");
  for (let clientX = 501; clientX <= 505; clientX++) fireEvent.pointerMove(player, { clientX, clientY: 300 });
  assert.equal(player.dataset.idle, "false");
});

test("a clicked control still gives the focus back after switching windows", (t) => {
  const { player, control } = playing(t);
  fireEvent.pointerDown(control);
  control.focus();
  fireEvent.keyDown(control, { key: "Alt", altKey: true });
  // The browser focuses the same control again when the window comes back
  fireEvent.focusIn(control);
  waitForHide(t);
  assert.ok(focused(player), "focus is back on the video");
});

for (const [input, handedBack] of [["pointer", true], ["key", false]]) {
  test(`Options opened with a ${input} and closed with Escape ${handedBack ? "gives the focus back" : "keeps the focus"}`, (t) => {
    const { player } = playing(t);
    const options = screen.getByRole("button", { name: "Options" });
    if (input === "pointer") fireEvent.pointerDown(options);
    else fireEvent.keyDown(player, { key: "Tab" });
    options.focus();
    fireEvent.click(options);
    fireEvent.keyDown(options.ownerDocument.activeElement, { key: "Escape" });
    assert.ok(focused(options));
    waitForHide(t);
    assert.ok(focused(handedBack ? player : options));
  });
}
