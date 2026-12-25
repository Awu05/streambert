// An open player menu closes on a click anywhere outside it.
import { window } from "./dom.mjs";
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";

const { createElement: h } = await import("react");
const { render, screen, fireEvent, cleanup } = await import("@testing-library/react");
await import("../src/i18n.js");
const { default: WebPlayer } = await import("../src/components/WebPlayer.jsx");

afterEach(cleanup);

const button = (name) => screen.getByRole("button", { name });
const row = (name) => screen.queryByRole("menuitem", { name });
const optionsOpen = () => row(/Playback stats/) !== null;

// A mouse click: the press lands on `from`, the click on `target`
function click(target, from = target) {
  fireEvent.pointerDown(from);
  fireEvent.click(target);
}

function openOptions(props) {
  const { container } = render(h(WebPlayer, {
    src: "http://localhost/video.mp4", kind: "mp4", streamId: "s", startAt: 0, title: "Movie", onClose() {}, ...props,
  }));
  const video = container.querySelector("video");
  let pauses = 0;
  Object.defineProperty(video, "paused", { configurable: true, value: false });
  video.pause = () => { pauses += 1; };
  fireEvent(video, new window.Event("play"));
  click(button("Options"));
  assert.ok(optionsOpen());
  return { container, video, player: container.querySelector("[data-web-player]"), pauses: () => pauses };
}

test("clicking the title or an empty part of the control bar closes the menu", () => {
  const { container } = openOptions();
  click(screen.getByRole("heading", { name: "Movie" }));
  assert.equal(optionsOpen(), false);

  click(button("Options"));
  assert.ok(optionsOpen());
  click(container.querySelector(".web-player-bar"));
  assert.equal(optionsOpen(), false);
});

test("clicking the picture closes the menu without pausing", () => {
  const { video, pauses } = openOptions();
  click(video);
  assert.equal(optionsOpen(), false);
  assert.equal(pauses(), 0);
});

test("clicking another control closes the menu and still does its job", () => {
  const { video } = openOptions();
  click(button("Mute"));
  assert.equal(optionsOpen(), false);
  assert.equal(video.muted, true);
});

test("the Options button still toggles its menu", () => {
  openOptions();
  click(button("Options"));
  assert.equal(optionsOpen(), false);
});

test("the Options and episodes buttons switch between their menus", () => {
  openOptions({ episodePanels: [{ id: "episodes", label: "Episodes", items: [{ key: "1", label: "Episode 1" }] }] });
  click(button("Episodes"));
  assert.equal(optionsOpen(), false);
  assert.ok(screen.getByText("Episode 1"));
  click(button("Options"));
  assert.ok(optionsOpen());
});

test("clicks in the menu, and a drag that starts in it, leave it open", () => {
  const { player } = openOptions({
    menus: [{ id: "source", label: "Source", items: [{ key: "a", label: "First source", keepOpen: true }] }],
  });
  click(row(/Source/));
  const item = screen.getByText("First source");
  click(item);
  assert.ok(screen.queryByText("First source") !== null);
  // Selecting text and letting go outside: the click goes to the common parent
  click(player, item);
  assert.ok(screen.queryByText("First source") !== null);
});

test("a click without a mouse press keeps the focus in the player", () => {
  const { player } = openOptions();
  assert.ok(screen.getByRole("menu").contains(player.ownerDocument.activeElement));
  fireEvent.click(screen.getByRole("heading", { name: "Movie" }));
  assert.equal(optionsOpen(), false);
  assert.ok(player.ownerDocument.activeElement === player);
});

test("a control pressed with the keyboard closes the menu, also after a click in the menu", () => {
  openOptions({
    menus: [{ id: "source", label: "Source", items: [{ key: "a", label: "First source", keepOpen: true }] }],
  });
  click(row(/Source/));
  fireEvent.click(button("Mute"));
  assert.equal(screen.queryByText("First source") === null, true);
});
