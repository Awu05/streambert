// A controller that is stuck, or rests off-centre, must not keep the player's
// bars up, seek or close the player.
import { window } from "./dom.mjs";
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";

const { createElement: h } = await import("react");
const { render, fireEvent, cleanup, act } = await import("@testing-library/react");
await import("../src/i18n.js");
const { default: WebPlayer } = await import("../src/components/WebPlayer.jsx");
const { useGamepadNav } = await import("../src/utils/useGamepadNav.js");

afterEach(cleanup);

function App(props) {
  useGamepadNav({ enabled: true });
  return h(WebPlayer, { src: "http://localhost/video.mp4", kind: "mp4", streamId: "s", startAt: 0, title: "Movie", ...props });
}

// `run(ms)` plays that long, one controller frame every 20 ms
function start(t, axes) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let now = 0;
  let frame = null;
  let closed = 0;
  const pads = [{ index: 0, connected: true, axes, buttons: [] }];
  t.mock.method(performance, "now", () => now);
  const saved = [globalThis.requestAnimationFrame, globalThis.cancelAnimationFrame];
  globalThis.requestAnimationFrame = (next) => { frame = next; return 1; };
  globalThis.cancelAnimationFrame = () => { frame = null; };
  Object.defineProperty(navigator, "getGamepads", { configurable: true, value: () => pads });
  t.after(() => {
    cleanup();
    [globalThis.requestAnimationFrame, globalThis.cancelAnimationFrame] = saved;
    delete navigator.getGamepads;
  });
  const { container } = render(h(App, { onClose: () => { closed += 1; } }));
  const video = container.querySelector("video");
  Object.defineProperty(video, "paused", { configurable: true, value: false });
  Object.defineProperty(video, "duration", { configurable: true, value: 3600 });
  video.currentTime = 600;
  fireEvent(video, new window.Event("play"));
  const run = (ms) => {
    for (let left = ms; left > 0; left -= 20) {
      now += 20;
      act(() => { frame(); t.mock.timers.tick(20); });
    }
  };
  return { pads, video, run, closed: () => closed, idle: () => container.querySelector("[data-web-player]").dataset.idle === "true" };
}

for (const [name, axes] of [["up", [0, -1]], ["down", [0, 1]], ["left", [-1, 0]], ["right", [1, 0]]]) {
  test(`a controller that rests at "${name}" does nothing until it is centred`, (t) => {
    const { pads, video, run, closed, idle } = start(t, axes);
    run(4000);
    assert.ok(idle());
    assert.equal(video.currentTime, 600);
    assert.equal(closed(), 0);
    pads[0].axes = [0, 0];
    run(100);
    pads[0].axes = [1, 0];
    run(100);
    assert.equal(video.currentTime, 610);
    assert.equal(idle(), false);
  });
}

for (const [name, axes] of [["up", [0, -1]], ["down", [0, 1]]]) {
  test(`a stick that gets stuck ${name} lets the bars hide, and doesn't close the player`, (t) => {
    const { pads, run, closed, idle } = start(t, [0, 0]);
    run(100);
    pads[0].axes = axes;
    run(100);
    assert.equal(idle(), false);
    run(6000);
    assert.ok(idle());
    assert.equal(closed(), 0);
  });
}

test("another controller has to be centred too", (t) => {
  const { pads, video, run } = start(t, [0, 0]);
  run(100);
  pads[0] = { ...pads[0], index: 1, axes: [-1, 0] };
  run(1000);
  assert.equal(video.currentTime, 600);
});

test("holding the stick to seek keeps seeking", (t) => {
  const { pads, video, run, idle } = start(t, [0, 0]);
  run(100);
  pads[0].axes = [1, 0];
  run(4000);
  assert.ok(video.currentTime > 700, `at ${video.currentTime}`);
  assert.equal(idle(), false);
});
