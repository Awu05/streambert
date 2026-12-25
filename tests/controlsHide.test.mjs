// Without input, the player's bars hide after 3 seconds of playing and an open
// menu closes after 5, wherever the focus is.
import { window } from "./dom.mjs";
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";

const { createElement: h } = await import("react");
const { render, screen, fireEvent, cleanup, act } = await import("@testing-library/react");
await import("../src/i18n.js");
const { default: WebPlayer } = await import("../src/components/WebPlayer.jsx");
const { sendKeyToPlayer } = await import("../src/utils/useGamepadNav.js");

afterEach(cleanup);

// assert.equal on DOM nodes prints a huge diff on failure: compare identity
const focused = (element) => element.ownerDocument.activeElement === element;

function playing(t, props) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { container } = render(h(WebPlayer, {
    src: "http://localhost/video.mp4", kind: "mp4", streamId: "s", startAt: 0, title: "Movie", onClose() {}, ...props,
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

test("a control reached with the keyboard gives the focus back too", (t) => {
  const { player, control } = playing(t);
  fireEvent.keyDown(player, { key: "Tab" });
  control.focus();
  waitForHide(t);
  assert.ok(focused(player), "focus is back on the video");
  assert.equal(player.dataset.idle, "true");
});

test("moving the focus without a key (screen reader) counts as activity", (t) => {
  const { player, control } = playing(t);
  act(() => t.mock.timers.tick(2000));
  act(() => control.focus());
  act(() => t.mock.timers.tick(2000));
  assert.equal(player.dataset.idle, "false");
  act(() => t.mock.timers.tick(1000));
  assert.equal(player.dataset.idle, "true");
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

test("moving the mouse in small steps shows the bars", (t) => {
  const { player } = playing(t);
  fireEvent.pointerMove(player, { clientX: 500, clientY: 300 });
  waitForHide(t);
  assert.equal(player.dataset.idle, "true");
  for (let clientX = 501; clientX <= 510; clientX++) fireEvent.pointerMove(player, { clientX, clientY: 300 });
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

test("after closing Options with Escape the bars hide 3 seconds later", (t) => {
  const { player } = playing(t);
  const options = screen.getByRole("button", { name: "Options" });
  fireEvent.click(options);
  fireEvent.keyDown(options.ownerDocument.activeElement, { key: "Escape" });
  assert.ok(focused(options));
  waitForHide(t);
  assert.ok(focused(player));
  assert.equal(player.dataset.idle, "true");
});

const mouseClick = (target) => { fireEvent.pointerDown(target); fireEvent.click(target); };

for (const target of ["picture", "menu row"]) {
  test(`Options opened with the keyboard and closed by clicking the ${target} gives the focus back`, (t) => {
    const { player } = playing(t);
    const options = screen.getByRole("button", { name: "Options" });
    fireEvent.keyDown(player, { key: "Tab" });
    options.focus();
    fireEvent.click(options);
    mouseClick(target === "picture" ? player.querySelector("video") : screen.getByRole("menuitem", { name: /Playback stats/ }));
    waitForHide(t);
    assert.ok(focused(player), "focus is back on the video");
  });
}

test("a control reached with the keyboard and then clicked gives the focus back", (t) => {
  const { player, control } = playing(t);
  fireEvent.keyDown(player, { key: "Tab" });
  control.focus();
  mouseClick(control);
  waitForHide(t);
  assert.ok(focused(player), "focus is back on the video");
});

test("clicking a control again and again with a still mouse keeps the bars up", (t) => {
  const { player } = playing(t);
  const forward = screen.getByRole("button", { name: "Forward 10 seconds" });
  for (let i = 0; i < 6; i++) {
    act(() => t.mock.timers.tick(700));
    mouseClick(forward);
  }
  assert.equal(player.dataset.idle, "false");
  waitForHide(t);
  assert.equal(player.dataset.idle, "true");
});

test("a slow drag on the seek bar keeps the bars up", (t) => {
  const { player } = playing(t);
  const seek = screen.getByRole("slider", { name: "Seek" });
  fireEvent.pointerMove(seek, { clientX: 500, clientY: 700 });
  fireEvent.pointerDown(seek, { clientX: 500, clientY: 700, buttons: 1 });
  for (const clientX of [501, 502, 501, 502, 501]) {
    act(() => t.mock.timers.tick(1000));
    fireEvent.pointerMove(seek, { clientX, clientY: 700, buttons: 1 });
  }
  assert.equal(player.dataset.idle, "false");
});

test("a touch tap on the playing picture shows the hidden bars without pausing", (t) => {
  const { player } = playing(t);
  const video = player.querySelector("video");
  let pauses = 0;
  video.pause = () => { pauses += 1; };
  waitForHide(t);
  fireEvent.pointerDown(video, { pointerType: "touch" });
  fireEvent.click(video);
  assert.equal(player.dataset.idle, "false");
  assert.equal(pauses, 0);
});

// In steps: the mocked clock starts a timer set during a tick at the tick's end
const wait = (t, ms) => { for (let left = ms; left > 0; left -= 100) act(() => t.mock.timers.tick(100)); };
const menuOpen = () => screen.queryByRole("menu") !== null;
const openMenu = () => mouseClick(screen.getByRole("button", { name: "Options" }));

test("an open menu closes after 5 seconds without input, and the bars go with it", (t) => {
  const { player } = playing(t);
  openMenu();
  wait(t, 4900);
  assert.ok(menuOpen());
  wait(t, 100);
  assert.equal(menuOpen(), false);
  assert.equal(player.dataset.idle, "true");
  assert.ok(focused(player), "the keys still reach the player");
});

for (const [name, input] of [
  ["a key", (menu) => fireEvent.keyDown(menu.ownerDocument.activeElement, { key: "ArrowDown" })],
  ["the mouse", (menu) => fireEvent.pointerMove(menu, { clientX: 900, clientY: 400 })],
  ["the wheel", (menu) => fireEvent.wheel(menu)],
  ["a touch scroll", (menu) => fireEvent.touchMove(menu)],
  ["the scrollbar", (menu) => fireEvent.scroll(menu)],
  ["focus moved by a screen reader", () => act(() => screen.getAllByRole("menuitem").at(-1).focus())],
]) {
  test(`${name} in the menu starts its 5 seconds again`, (t) => {
    playing(t);
    openMenu();
    wait(t, 4000);
    input(screen.getByRole("menu"));
    wait(t, 4900);
    assert.ok(menuOpen());
    wait(t, 100);
    assert.equal(menuOpen(), false);
  });
}

test("while paused the menu closes, but the bars stay", (t) => {
  const { player } = playing(t);
  const video = player.querySelector("video");
  Object.defineProperty(video, "paused", { configurable: true, value: true });
  fireEvent(video, new window.Event("pause"));
  openMenu();
  wait(t, 5000);
  assert.equal(menuOpen(), false);
  assert.equal(player.dataset.idle, "false");
  assert.ok(focused(screen.getByRole("button", { name: "Options" })));
});

test("while paused a focused control keeps the focus", (t) => {
  const { player, control } = playing(t);
  const video = player.querySelector("video");
  Object.defineProperty(video, "paused", { configurable: true, value: true });
  fireEvent(video, new window.Event("pause"));
  act(() => control.focus());
  waitForHide(t);
  assert.ok(focused(control));
});

test("a video that plays without having said so still hides the bars", (t) => {
  const { player } = playing(t);
  const video = player.querySelector("video");
  fireEvent(video, new window.Event("pause"));
  waitForHide(t);
  assert.equal(player.dataset.idle, "false");
  fireEvent(video, new window.Event("timeupdate"));
  assert.equal(player.dataset.idle, "true");
});

test("a new stream in the same player doesn't stop the wait", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const player = (n) => h(WebPlayer, {
    src: `http://localhost/${n}.mp4`, kind: "mp4", streamId: `s${n}`, startAt: 0, title: "Show", onClose() {},
  });
  const { container, rerender } = render(player(1));
  const video = container.querySelector("video");
  Object.defineProperty(video, "paused", { configurable: true, value: false });
  fireEvent(video, new window.Event("play"));
  rerender(player(2));
  waitForHide(t);
  assert.equal(container.querySelector("[data-web-player]").dataset.idle, "true");
});

test("Back just after a menu closed by itself doesn't leave the player", (t) => {
  let closed = 0;
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1e12 });
  const { player } = playing({ mock: { timers: { enable() {} } } }, { onClose: () => { closed += 1; } });
  const back = () => fireEvent.keyDown(player.ownerDocument.activeElement, { key: "Escape" });
  openMenu();
  wait(t, 5900);
  assert.equal(menuOpen(), false);
  back();
  assert.equal(closed, 0);
  back();
  assert.equal(closed, 1);
  openMenu();
  wait(t, 6100);
  back();
  assert.equal(closed, 2);
});

test("a loading menu stays open, then has its 5 seconds", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const element = (busy) => h(WebPlayer, {
    src: "http://localhost/video.mp4", kind: "mp4", streamId: "s", startAt: 0, title: "Movie", onClose() {},
    menus: [{ id: "find", label: "Find subtitles", status: "", busy, items: [{ key: "a", label: "A subtitle" }] }],
  });
  const { rerender } = render(element(true));
  openMenu();
  fireEvent.click(screen.getByRole("menuitem", { name: /Find subtitles/ }));
  wait(t, 12000);
  assert.ok(menuOpen());
  rerender(element(false));
  wait(t, 4900);
  assert.ok(menuOpen());
  wait(t, 100);
  assert.equal(menuOpen(), false);
});

test("a stream being replaced doesn't look like a paused video", (t) => {
  const { player } = playing(t);
  const video = player.querySelector("video");
  waitForHide(t);
  // Unloading pauses the video without a pause event
  Object.defineProperty(video, "paused", { configurable: true, value: true });
  fireEvent(video, new window.Event("timeupdate"));
  assert.equal(player.dataset.idle, "true");
});

test("a controller drives the player, also with its bars hidden", (t) => {
  let closed = 0;
  const { player } = playing(t, { onClose: () => { closed += 1; } });
  const active = () => player.ownerDocument.activeElement;
  waitForHide(t);
  assert.equal(sendKeyToPlayer("ArrowUp"), true);
  assert.equal(player.dataset.idle, "false");
  assert.equal(active().getAttribute("aria-label"), "Pause");
  assert.ok(active().classList.contains("gamepad-focused"));
  act(() => screen.getByRole("button", { name: "Options" }).focus());
  act(() => { sendKeyToPlayer("Enter"); });
  assert.ok(menuOpen());
  act(() => { sendKeyToPlayer("Escape"); });
  assert.equal(menuOpen(), false);
  assert.equal(closed, 0);
  act(() => { sendKeyToPlayer("Escape"); });
  assert.ok(focused(player));
  act(() => { sendKeyToPlayer("Escape"); });
  assert.equal(closed, 1);
  cleanup();
  assert.equal(sendKeyToPlayer("ArrowUp"), false);
});

// Mouse positions, one every `every` ms, over the playing picture
function mouse(t, player, every, positions) {
  const shown = [];
  for (const [clientX, clientY] of positions) {
    act(() => t.mock.timers.tick(every));
    fireEvent.pointerMove(player.querySelector("video"), { clientX, clientY });
    shown.push(player.dataset.idle === "false");
  }
  return shown;
}
function playingWithClock(t) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1e12 });
  const { player } = playing({ mock: { timers: { enable() {} } } });
  fireEvent.pointerMove(player.querySelector("video"), { clientX: 500, clientY: 300 });
  return player;
}

for (const [name, position] of [
  ["creeps", (i) => [500 + i, 300]],
  ["shakes", (i) => [500 + (i % 2) * 7, 300 + (i % 3)]],
]) {
  test(`the bars hide, and stay hidden, over a resting mouse that ${name}`, (t) => {
    const player = playingWithClock(t);
    const shown = mouse(t, player, 100, Array.from({ length: 100 }, (_, i) => position(i)));
    assert.equal(shown.lastIndexOf(true) < 30, true, `last shown after ${shown.lastIndexOf(true)} moves`);
  });
}

for (const [name, every, positions] of [
  ["an ordinary move", 16, [1, 3, 6, 10, 15].map((x) => [500 + x, 300])],
  ["a calm move", 50, [2, 4, 6, 8, 10, 12].map((x) => [500 + x, 300])],
  ["one jump", 5000, [[540, 300]]],
]) {
  test(`${name} brings the bars back`, (t) => {
    const player = playingWithClock(t);
    waitForHide(t);
    assert.equal(player.dataset.idle, "true");
    assert.equal(mouse(t, player, every, positions).at(-1), true);
  });
}

const pressEverySecond = (t, press) => { for (let i = 0; i < 6; i++) { wait(t, 1000); act(press); } };

for (const [name, event] of [
  ["a stuck media key", { key: "MediaTrackPrevious", repeat: true }],
  ["a media key", { key: "MediaTrackPrevious" }],
  ["a keep-awake key", { key: "F15" }],
  ["Shift", { key: "Shift", shiftKey: true }],
  ["a shortcut", { key: "ArrowUp", ctrlKey: true }],
  ["held Up", { key: "ArrowUp", repeat: true }],
]) {
  test(`${name} doesn't keep the bars up, or bring them back`, (t) => {
    const { player } = playing(t);
    pressEverySecond(t, () => fireEvent.keyDown(player.ownerDocument.activeElement, event));
    assert.equal(player.dataset.idle, "true");
  });
}

for (const key of ["ArrowUp", "ArrowLeft", " ", "f"]) {
  test(`pressing "${key}" brings the bars back, for 3 seconds`, (t) => {
    const { player } = playing(t);
    waitForHide(t);
    fireEvent.keyDown(player, { key });
    assert.equal(player.dataset.idle, "false");
    wait(t, 2900);
    assert.equal(player.dataset.idle, "false");
    wait(t, 100);
    assert.equal(player.dataset.idle, "true");
  });
}

test("holding a seek key keeps the bars up", (t) => {
  const { player } = playing(t);
  pressEverySecond(t, () => fireEvent.keyDown(player, { key: "ArrowRight", repeat: true }));
  assert.equal(player.dataset.idle, "false");
  const seek = screen.getByRole("slider", { name: "Seek" });
  act(() => seek.focus());
  pressEverySecond(t, () => fireEvent.keyDown(seek, { key: "ArrowRight", repeat: true }));
  assert.equal(player.dataset.idle, "false");
});

test("a held arrow that moves through a menu keeps it open", (t) => {
  const { player } = playing(t);
  openMenu();
  const rows = screen.getAllByRole("menuitem");
  // jsdom has no layout, and arrows go by position
  rows.forEach((row, i) => { row.getBoundingClientRect = () => new window.DOMRect(0, i * 40, 200, 40); });
  act(() => rows[0].focus());
  wait(t, 4000);
  fireEvent.keyDown(rows[0], { key: "ArrowDown", repeat: true });
  assert.ok(focused(rows[1]));
  wait(t, 4900);
  assert.ok(menuOpen());
  wait(t, 100);
  assert.equal(menuOpen(), false);
  assert.equal(player.dataset.idle, "true");
});

test("held Up on the Next episode prompt doesn't bring the bars back", (t) => {
  const { player } = playing(t, { onNext() {} });
  const video = player.querySelector("video");
  Object.defineProperty(video, "duration", { configurable: true, value: 1000 });
  fireEvent(video, new window.Event("durationchange"));
  video.currentTime = 995;
  fireEvent(video, new window.Event("timeupdate"));
  const next = [...player.querySelectorAll("button")].find((button) =>
    /next episode/i.test(button.textContent) && !button.closest(".web-player-controls"));
  act(() => next.focus());
  waitForHide(t);
  assert.equal(player.dataset.idle, "true");
  fireEvent.keyDown(next, { key: "ArrowUp", repeat: true });
  assert.equal(player.dataset.idle, "true");
  fireEvent.keyDown(next, { key: "ArrowUp" });
  assert.equal(player.dataset.idle, "false");
});

// A real mouse click: the browser focuses the control, and counts the click in `detail`
const pressWithMouse = (target, pointerType = "mouse") => {
  fireEvent.pointerDown(target, { pointerType });
  act(() => target.focus());
  fireEvent.click(target, { detail: 1 });
};
function seekable(player) {
  const video = player.querySelector("video");
  Object.defineProperty(video, "duration", { configurable: true, value: 600 });
  fireEvent(video, new window.Event("durationchange"));
  video.currentTime = 100;
  return video;
}
function assertArrowsSeek(player, video) {
  const press = (key) => fireEvent.keyDown(player.ownerDocument.activeElement, { key });
  press("ArrowRight");
  assert.equal(video.currentTime, 110);
  press("ArrowLeft");
  press("ArrowLeft");
  assert.equal(video.currentTime, 90);
}

for (const [role, name] of [["button", "Mute"], ["slider", "Volume"], ["button", "Full screen"]]) {
  test(`Left and Right seek right after a mouse click on ${name}`, (t) => {
    const { player } = playing(t);
    const video = seekable(player);
    pressWithMouse(screen.getByRole(role, { name }));
    assertArrowsSeek(player, video);
  });
}

test("Left and Right seek after clicking the big Play button, which goes away", (t) => {
  const { container } = render(h(WebPlayer, {
    src: "http://localhost/video.mp4", kind: "mp4", streamId: "s", startAt: 0, title: "Movie", onClose() {},
  }));
  const player = container.querySelector("[data-web-player]");
  const video = seekable(player);
  video.play = () => { fireEvent(video, new window.Event("play")); return Promise.resolve(); };
  pressWithMouse(player.querySelector(".web-player-bigplay"));
  assert.equal(player.querySelector(".web-player-bigplay"), null);
  assertArrowsSeek(player, video);
});

test("a menu opened with the mouse takes the focus, and closing it lets Left and Right seek", (t) => {
  const { player } = playing(t);
  const video = seekable(player);
  pressWithMouse(screen.getByRole("button", { name: "Options" }));
  assert.ok(focused(screen.getAllByRole("menuitem")[0]));
  pressWithMouse(screen.getByRole("menuitem", { name: /Playback stats/ }));
  assert.equal(screen.queryByRole("menu"), null);
  assertArrowsSeek(player, video);
});

test("a control pressed with a key or remote keeps the focus, so arrows still move between controls", (t) => {
  const { player, control } = playing(t);
  const video = seekable(player);
  act(() => control.focus());
  fireEvent.click(control, { detail: 0 });
  assert.ok(focused(control));
  fireEvent.keyDown(control, { key: "ArrowRight" });
  assert.equal(video.currentTime, 100);
});

// Chrome's picture-in-picture: the whole player moves to a window of its own
async function floatingPlayer(t, props) {
  const frame = window.document.body.appendChild(window.document.createElement("iframe"));
  const popup = frame.contentWindow;
  window.documentPictureInPicture = { requestWindow: async () => popup };
  const { player } = playing(t, props);
  t.after(() => { cleanup(); delete window.documentPictureInPicture; frame.remove(); });
  const video = seekable(player);
  Object.defineProperty(video, "readyState", { configurable: true, value: 4 });
  Object.defineProperty(video, "videoWidth", { configurable: true, value: 640 });
  Object.defineProperty(video, "videoHeight", { configurable: true, value: 360 });
  fireEvent(video, new window.Event("loadedmetadata"));
  const button = screen.getByRole("button", { name: "Picture-in-picture" });
  await act(async () => pressWithMouse(button));
  assert.ok(player.ownerDocument === popup.document, "the player is in the floating window");
  // Unlike this iframe, a real window never holds the page's focus
  frame.blur();
  return { player, video, popup };
}

test("Left and Right seek in the picture-in-picture window, and back in the page after it closes", async (t) => {
  const { player, video, popup } = await floatingPlayer(t);
  assertArrowsSeek(player, video);
  // The player covers the page again, with the button that had the focus
  const pageButton = window.document.body.appendChild(window.document.createElement("button"));
  t.after(() => pageButton.remove());
  pageButton.focus();
  act(() => { popup.dispatchEvent(new popup.Event("pagehide")); });
  assert.ok(player.ownerDocument === window.document);
  video.currentTime = 100;
  assertArrowsSeek(player, video);
});

test("player keys pressed in the page drive the picture-in-picture player", async (t) => {
  const { video, popup } = await floatingPlayer(t);
  let pauses = 0;
  video.pause = () => { pauses++; };
  const { body } = window.document;
  const add = (tag) => { const el = body.appendChild(window.document.createElement(tag)); t.after(() => el.remove()); return el; };
  const press = (target, key, init) => fireEvent.keyDown(target, { key, ...init });

  press(body, "ArrowRight");
  assert.equal(video.currentTime, 110);
  press(add("button"), "ArrowLeft");
  assert.equal(video.currentTime, 100);
  press(body, " ");
  press(body, " ", { repeat: true });
  assert.equal(pauses, 1);

  // Keys the page itself needs
  press(add("button"), " ");
  assert.equal(pauses, 1);
  for (const tag of ["input", "textarea", "select"]) press(add(tag), "ArrowRight");
  press(body, "ArrowRight", { altKey: true });
  body.classList.add("tv-remote");
  press(body, "ArrowRight");
  body.classList.remove("tv-remote");
  assert.equal(video.currentTime, 100);

  act(() => { popup.dispatchEvent(new popup.Event("pagehide")); });
  press(body, "ArrowRight");
  assert.equal(video.currentTime, 100, "only while in picture-in-picture");
});

test("a dialog open when picture-in-picture closes keeps the focus", async (t) => {
  const { popup } = await floatingPlayer(t);
  const dialog = window.document.body.appendChild(window.document.createElement("div"));
  t.after(() => dialog.remove());
  dialog.setAttribute("role", "dialog");
  const field = dialog.appendChild(window.document.createElement("input"));
  field.focus();
  act(() => { popup.dispatchEvent(new popup.Event("pagehide")); });
  assert.ok(focused(field));
});

test("Back in the picture-in-picture window doesn't end the video", async (t) => {
  let closed = 0;
  const { player } = await floatingPlayer(t, { onClose() { closed++; } });
  for (const key of ["Escape", "Backspace"]) fireEvent.keyDown(player.ownerDocument.activeElement, { key });
  assert.equal(closed, 0);
});

for (const key of ["Escape", "Backspace"]) {
  test(`after a click on a control, the first ${key} doesn't leave the player`, (t) => {
    let closed = 0;
    const { player, control } = playing(t, { onClose() { closed++; } });
    const press = () => fireEvent.keyDown(player.ownerDocument.activeElement, { key });
    pressWithMouse(control);
    press();
    assert.equal(closed, 0);
    press();
    assert.equal(closed, 1);
  });
}

test("Escape leaves the player at once when the bars have hidden since the click, or the picture was clicked", (t) => {
  let closed = 0;
  const { player, control } = playing(t, { onClose() { closed++; } });
  const press = () => fireEvent.keyDown(player.ownerDocument.activeElement, { key: "Escape" });
  pressWithMouse(control);
  waitForHide(t);
  press();
  assert.equal(closed, 1);
  pressWithMouse(control);
  // The browser focuses the player when its picture is clicked
  fireEvent.pointerDown(player.querySelector("video"), { pointerType: "mouse" });
  act(() => player.focus());
  fireEvent.click(player.querySelector("video"), { detail: 1 });
  press();
  assert.equal(closed, 2);
});

test("a tapped control keeps the focus, for screen readers", (t) => {
  const { control } = playing(t);
  pressWithMouse(control, "touch");
  assert.ok(focused(control));
  // A screen reader's click can also come without a press, after a mouse click
  pressWithMouse(control);
  act(() => control.focus());
  fireEvent.click(control, { detail: 1 });
  assert.ok(focused(control));
});
