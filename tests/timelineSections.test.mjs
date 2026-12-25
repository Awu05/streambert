// The seek bar marks the intro and the ending, where their times are known.
import { window } from "./dom.mjs";
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { timelineSections } from "../src/web/skipSegments.js";

const { createElement: h } = await import("react");
const { render, fireEvent, cleanup, act } = await import("@testing-library/react");
await import("../src/i18n.js");
const { default: WebPlayer } = await import("../src/components/WebPlayer.jsx");

afterEach(cleanup);

test("sections are in time order and end within the video", () => {
  assert.deepEqual(timelineSections([
    { kind: "outro", startTime: 1300, endTime: null },
    { kind: "intro", startTime: 60, endTime: 150, sourceDuration: 1402 },
    { kind: "outro", startTime: 1200, endTime: 1290 },
  ], 1400), [
    { kind: "intro", startTime: 60, endTime: 150 },
    { kind: "outro", startTime: 1200, endTime: 1290 },
    { kind: "outro", startTime: 1300, endTime: 1400 },
  ]);
  assert.equal(timelineSections([{ kind: "outro", startTime: 1300, endTime: 1400.8 }], 1400)[0].endTime, 1400);
});

test("times that don't fit this video aren't shown", () => {
  const intro = { kind: "intro", startTime: 60, endTime: 150 };
  assert.deepEqual(timelineSections([{ ...intro, sourceDuration: 1500 }], 1400), []);
  assert.deepEqual(timelineSections([intro], 100), []);
  assert.deepEqual(timelineSections([intro], 0), []);
});

async function playerWith(t, data) {
  t.mock.method(globalThis, "fetch", async () => ({ ok: true, json: async () => ({ type: "movie", ...data }) }));
  const { container } = render(h(WebPlayer, {
    src: "http://localhost/video.mp4", kind: "mp4", streamId: "s", startAt: 0, title: "Movie", onClose() {},
    skipMedia: { tmdbId: 550, mediaType: "movie" },
  }));
  const video = container.querySelector("video");
  Object.defineProperty(video, "duration", { configurable: true, value: 1000 });
  await act(async () => { fireEvent(video, new window.Event("durationchange")); });
  return container.querySelector(".web-player-seek");
}
const marks = (seek) => [...seek.querySelectorAll(".web-player-seek-section")].map(({ style }) => [style.left, style.width]);
const labels = (seek) => [...seek.querySelectorAll(".web-player-seek-label")].map((label) =>
  [label.textContent, label.style.left, label.style.right]);

test("the seek bar marks and names the intro and the ending", async (t) => {
  const seek = await playerWith(t, {
    intro: [{ start_ms: 50000, end_ms: 150000 }], credits: [{ start_ms: 900000, end_ms: null }],
  });
  assert.deepEqual(marks(seek), [["5%", "10%"], ["90%", "10%"]]);
  // Each name grows towards the middle, so it stays on the bar
  assert.deepEqual(labels(seek), [["Intro", "5%", ""], ["Ending", "", "0%"]]);
});

test("an ending in two parts is named once", async (t) => {
  const seek = await playerWith(t, {
    credits: [{ start_ms: 800000, end_ms: 850000 }, { start_ms: 900000, end_ms: null }],
  });
  assert.equal(marks(seek).length, 2);
  assert.deepEqual(labels(seek).map(([name]) => name), ["Ending"]);
});

test("without known times the seek bar has no marks", async (t) => {
  const seek = await playerWith(t, {});
  assert.deepEqual([marks(seek), labels(seek)], [[], []]);
});
