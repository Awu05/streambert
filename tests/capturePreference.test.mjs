import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

const require = createRequire(import.meta.url);
const { createHiddenPageCapture } = require("../src/server/hiddenPage.js");

let nextId = 1;
class FakeWindow {
  constructor() {
    const id = nextId++;
    this.destroyed = false;
    this.webContents = {
      id,
      setAudioMuted() {},
      setWindowOpenHandler() {},
      loadURL: () => new Promise(() => {}),
      executeJavaScript: async () => false,
      getURL: () => "https://player.example/",
    };
    FakeWindow.last = this;
  }
  isDestroyed() { return this.destroyed; }
  destroy() { this.destroyed = true; }
}

const playlists = new Map();
const capture = createHiddenPageCapture({
  BrowserWindow: FakeWindow,
  clickPlayDeep: async () => {},
  buildCleanUserAgent: () => "test",
  fetchPlaylist: async (url, headers) => {
    assert.equal(headers.Referer, "https://player.example/");
    return { url, status: playlists.has(url) ? 200 : 404, text: async () => playlists.get(url) };
  },
});

let requestId = 1;
function respond(webContentsId, url, contentType, extraHeaders = {}) {
  const id = requestId++;
  capture.beforeSend({ id, webContentsId, url, requestHeaders: { Referer: "https://player.example/" } });
  capture.onResponse({
    id, webContentsId, url, statusCode: 200,
    responseHeaders: { "Content-Type": [contentType], ...extraHeaders },
  });
}

// Opens a capture, plays the given responses (each after `wait` ms), and returns the chosen media.
async function chosen(responses) {
  const result = capture.openPage({ url: "https://player.example/movie/1" }, new AbortController().signal);
  const { id } = FakeWindow.last.webContents;
  for (const [wait, url, type, headers] of responses) {
    await delay(wait);
    respond(id, url, type, headers);
  }
  return result;
}

const bigMp4 = { "Content-Length": [String(50 * 1024 * 1024)] };

test("capture prefers HLS over DASH over MP4", { timeout: 20000 }, async () => {
  assert.equal((await chosen([
    [50, "https://cdn.example/a.mpd", "application/dash+xml"],
    [200, "https://cdn.example/a.m3u8", "application/vnd.apple.mpegurl"],
  ])).kind, "hls");

  assert.equal((await chosen([
    [50, "https://cdn.example/a.mp4", "video/mp4", bigMp4],
    [200, "https://cdn.example/b.mpd", "application/dash+xml"],
  ])).kind, "dash");

  const mp4 = await chosen([[50, "https://cdn.example/c.mp4", "video/mp4", bigMp4]]);
  assert.equal(mp4.kind, "mp4");
  assert.equal(mp4.url, "https://cdn.example/c.mp4");
});

test("a short MP4 (an ad) is ignored in favour of the DASH stream", { timeout: 20000 }, async () => {
  const media = await chosen([
    [50, "https://ads.example/ad.mp4", "video/mp4", { "Content-Length": ["300000"] }],
    [100, "https://cdn.example/d.mpd", "application/dash+xml"],
  ]);
  assert.equal(media.kind, "dash");
  assert.equal(media.url, "https://cdn.example/d.mpd");
});

test("capture prefers a later HLS master that lists the captured rendition", async () => {
  const master = "https://cdn.example/show/master.m3u8";
  playlists.set(master, "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=900000\nlow.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=5000000\nhigh.m3u8");
  const media = await chosen([
    [0, "https://cdn.example/show/low.m3u8", "application/vnd.apple.mpegurl"],
    [0, master, "application/vnd.apple.mpegurl"],
  ]);
  assert.equal(media.url, master);
});

test("capture keeps the first HLS rendition when a later master is unrelated", async () => {
  const rendition = "https://cdn.example/show/only.m3u8";
  const unrelated = "https://cdn.example/ad/master.m3u8";
  playlists.set(unrelated, "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=900000\nlow.m3u8");
  const media = await chosen([
    [0, rendition, "application/vnd.apple.mpegurl"],
    [0, unrelated, "application/vnd.apple.mpegurl"],
  ]);
  assert.equal(media.url, rendition);
});

test("only real subtitle files are captured", { timeout: 20000 }, async () => {
  const address = (name) => "https://cdn.example/" + name;
  playlists.set(address("a1.vtt"), "WEBVTT\n\n00:00.000 --> 00:05.000\nsprite.jpg#xywh=0,0,160,90\n");
  playlists.set(address("b2.vtt"), "WEBVTT\n\n00:00.000 --> 00:05.000\nHello\n");
  const vtt = (name) => [0, address(name), "text/vtt"];
  const { subtitles } = await chosen([
    vtt("a1.vtt"), vtt("b2.vtt"), vtt("c3.vtt"), vtt("en.vtt"), vtt("thumbnails.vtt"),
    [0, address("s.m3u8"), "application/vnd.apple.mpegurl"],
  ]);
  // c3 can't be checked (404), so it stays
  assert.deepEqual(subtitles, [
    { url: address("b2.vtt"), lang: "unknown" }, { url: address("c3.vtt"), lang: "unknown" }, { url: address("en.vtt"), lang: "en" },
  ]);
});

test("a subtitle check that never answers doesn't hold up the stream", { timeout: 20000 }, async () => {
  playlists.set("https://cdn.example/slow.vtt", new Promise(() => {}));
  const { subtitles } = await chosen([
    [0, "https://cdn.example/slow.vtt", "text/vtt"], [0, "https://cdn.example/t.m3u8", "application/vnd.apple.mpegurl"],
  ]);
  assert.equal(subtitles.length, 1);
});
