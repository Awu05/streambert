// The player's Playback stats overlay, rendered in jsdom.
import { window } from "./dom.mjs";
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";

const { createElement: h } = await import("react");
const { render, screen, fireEvent, cleanup, within } = await import("@testing-library/react");
await import("../src/i18n.js");
const { default: WebPlayer } = await import("../src/components/WebPlayer.jsx");

afterEach(cleanup);

function toggleStats() {
  fireEvent.click(screen.getByRole("button", { name: "Options" }));
  fireEvent.click(screen.getByRole("menuitem", { name: /Playback stats/ }));
}
const statsLine = (label) => within(screen.getByTestId("playback-stats"))
  .getByText(label).parentElement.textContent.slice(label.length + 1);

test("Options turns the playback stats on and off, and they count stalls", () => {
  const { container } = render(h(WebPlayer, {
    src: "http://localhost/video.mp4", kind: "mp4", streamId: "s", startAt: 0, title: "Movie", onClose() {},
  }));
  assert.equal(screen.queryByTestId("playback-stats"), null);
  const video = container.ownerDocument.querySelector("video");
  Object.defineProperty(video, "currentTime", { configurable: true, value: 12 });

  // A stall while playing counts; a "waiting" from seeking doesn't
  fireEvent(video, new window.Event("waiting"));
  fireEvent(video, new window.Event("playing"));
  Object.defineProperty(video, "seeking", { configurable: true, value: true });
  fireEvent(video, new window.Event("waiting"));
  fireEvent(video, new window.Event("playing"));

  toggleStats();
  assert.match(statsLine("Stalls"), /^1 · /);
  assert.equal(statsLine("Stream"), "mp4");

  toggleStats();
  assert.equal(screen.queryByTestId("playback-stats"), null);
});
