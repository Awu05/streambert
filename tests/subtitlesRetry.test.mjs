// The subtitle choice outlives the player, which the error screen replaces.
import { window } from "./dom.mjs";
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";

const { createElement: h } = await import("react");
const { render, screen, fireEvent, cleanup } = await import("@testing-library/react");
await import("../src/i18n.js");
window.electron = { onPlayQueue() {}, offPlayQueue() {}, onHiAnimeProgress: () => () => {} };
const { default: BrowserMediaPlayer } = await import("../src/components/BrowserMediaPlayer.jsx");

let streams = 0;
globalThis.fetch = async (url) => Response.json(url === "/api/play/hianime" ? {
  streamId: `s${++streams}`, src: `http://localhost/${streams}.mp4`, kind: "mp4", external: "http://localhost/x",
  subtitles: [{ src: `/s/${streams}.vtt`, lang: "en" }],
} : {});
afterEach(cleanup);

const captions = () => screen.findByRole("button", { name: "Closed captions" });
const pressed = async () => (await captions()).getAttribute("aria-pressed");

test("subtitles turned off stay off when the stream fails and is retried", async () => {
  render(h(BrowserMediaPlayer, {
    itemId: 1, title: "Show", mediaType: "tv", anime: true, anilistId: 1, season: 1, episode: 1, dubMode: "sub",
    progressKey: "k1", watchedThreshold: 120, onClose() {},
  }));
  assert.equal(await pressed(), "true");
  fireEvent.click(await captions());
  assert.equal(await pressed(), "false");

  const video = document.querySelector("video");
  Object.defineProperty(video, "error", { value: { code: 3, message: "" } });
  fireEvent(video, new window.Event("error"));
  fireEvent.click(await screen.findByRole("button", { name: "Retry" }));
  assert.equal(await pressed(), "false");
  assert.equal(streams, 2);
});
