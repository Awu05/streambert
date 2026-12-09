import assert from "node:assert/strict";
import { test } from "node:test";
import { createPlaybackStats, deviceModel, statsLines } from "../src/web/playbackStats.js";

const player = {
  kind: "hls", level: { height: 1080, bitrate: 6_000_000 }, auto: true, estimate: 20_000_000,
  bufferAhead: 3.25, dropped: 0, frames: 0, lowEnd: true, screenHeight: 1080, model: "AFTKA",
};
const line = (lines, label) => lines.find(([name]) => name === label)?.[1];

// A 6 s chunk of 3 MB: 100 ms to first byte, 1 s download, 200 ms convert, 50 ms append.
const chunkStats = {
  loaded: 3_000_000,
  loading: { start: 0, first: 100, end: 1000 },
  parsing: { start: 1000, end: 1200 },
  buffering: { start: 1200, first: 1200, end: 1250 },
};

test("chunk timings average into download speed, phases and fetch speed", () => {
  const stats = createPlaybackStats();
  stats.chunk(chunkStats, 6);
  stats.chunk({ ...chunkStats, loading: { start: 0, first: 300, end: 3000 } }, 6);
  const lines = statsLines(stats.snapshot(), player);
  // 6 MB in 4 s = 12 Mbps
  assert.equal(line(lines, "Last 2 chunks"), "12.0 Mbps download");
  assert.equal(line(lines, "Per chunk"), "wait 200 ms · download 2000 ms · convert 200 ms · append 50 ms");
  // 12 s of video took 4 + 0.4 + 0.1 = 4.5 s
  assert.equal(line(lines, "Fetch speed"), "2.7x real time");
});

test("only the last 10 chunks count", () => {
  const stats = createPlaybackStats();
  stats.chunk({ ...chunkStats, loaded: 999_000_000 }, 6);
  for (let i = 0; i < 10; i++) stats.chunk(chunkStats, 6);
  assert.equal(stats.snapshot().chunks.length, 10);
  assert.equal(line(statsLines(stats.snapshot(), player), "Last 10 chunks"), "24.0 Mbps download");
});

test("stalls count once each and add up their time, including one in progress", () => {
  let clock = 0;
  const stats = createPlaybackStats(() => clock);
  stats.stallStarted();
  clock = 1500;
  stats.stallStarted(); // a second "waiting" during the same stall
  stats.stallEnded();
  stats.stallEnded();
  clock = 5000;
  stats.stallStarted();
  clock = 5500;
  assert.equal(line(statsLines(stats.snapshot(), player), "Stalls"), "2 · 2.0 s total");
});

test("events keep the latest six, oldest first", () => {
  const stats = createPlaybackStats();
  for (let i = 1; i <= 8; i++) stats.event(`e${i}`);
  const events = statsLines(stats.snapshot(), player).filter(([name]) => name === "Event").map(([, value]) => value);
  assert.deepEqual(events, ["e3", "e4", "e5", "e6", "e7", "e8"]);
});

test("stream, buffer, device and dropped frame lines", () => {
  const lines = statsLines(createPlaybackStats().snapshot(), { ...player, auto: false, dropped: 30, frames: 600 });
  assert.equal(line(lines, "Device"), "AFTKA · screen 1080p · low-end mode");
  assert.equal(line(lines, "Stream"), "hls · 1080p @ 6.0 Mbps (fixed)");
  assert.equal(line(lines, "Buffer ahead"), "3.3 s");
  assert.equal(line(lines, "Speed estimate"), "20.0 Mbps");
  assert.equal(line(lines, "Dropped frames"), "30 of 600 (5.0%)");
  assert.equal(line(lines, "Last 0 chunks"), undefined);
  const file = statsLines(createPlaybackStats().snapshot(), { ...player, kind: "mp4", level: null, auto: undefined });
  assert.equal(line(file, "Stream"), "mp4");
});

test("device model comes from an Android WebView user agent", () => {
  assert.equal(deviceModel("Mozilla/5.0 (Linux; Android 9; AFTKA Build/PS7633; wv) AppleWebKit/537.36"), "AFTKA");
  assert.equal(deviceModel("Mozilla/5.0 (Windows NT 10.0; Win64; x64)"), "");
});
