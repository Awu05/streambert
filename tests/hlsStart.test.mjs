import assert from "node:assert/strict";
import { test } from "node:test";
import {
  BANDWIDTH_KEY, DEFAULT_ESTIMATE, LOW_END_HLS_CONFIG, hlsBandwidthConfig, hlsDeviceConfig,
  isLowEndPlaybackDevice, screenLevelCap, screenPixelHeight,
  readBandwidthEstimate, saveBandwidthEstimate,
} from "../src/web/hlsStart.js";

function memoryStorage() {
  const map = new Map();
  return { getItem: (key) => map.get(key) ?? null, setItem: (key, value) => map.set(key, String(value)), map };
}

test("bandwidth estimate round-trips through storage", () => {
  const storage = memoryStorage();
  assert.equal(readBandwidthEstimate(storage), 0);
  saveBandwidthEstimate(12_345_678.9, storage);
  assert.equal(storage.map.get(BANDWIDTH_KEY), "12345679");
  assert.equal(readBandwidthEstimate(storage), 12_345_679);
});

test("unusable bandwidth values are ignored", () => {
  const storage = memoryStorage();
  saveBandwidthEstimate(NaN, storage);
  saveBandwidthEstimate(50, storage);
  assert.equal(storage.map.size, 0);
  storage.setItem(BANDWIDTH_KEY, "garbage");
  assert.equal(readBandwidthEstimate(storage), 0);
  assert.equal(readBandwidthEstimate(null), 0);
  assert.equal(readBandwidthEstimate({ getItem() { throw new Error("blocked"); } }), 0);
});

test("hls config starts from the saved estimate, or 5 Mbps", () => {
  assert.deepEqual(hlsBandwidthConfig(0), { abrEwmaDefaultEstimate: DEFAULT_ESTIMATE });
  assert.deepEqual(hlsBandwidthConfig(40_000_000), { abrEwmaDefaultEstimate: 40_000_000 });
});

test("Fire TV and 1 GB devices count as low-end", () => {
  const fireTv = "Mozilla/5.0 (Linux; Android 9; AFTMM Build/PS7633; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/130.0.0.0 Mobile Safari/537.36";
  const fireTvLite = "Mozilla/5.0 (Linux; Android 9; AFTSS) AppleWebKit/537.36";
  const shield = "Mozilla/5.0 (Linux; Android 11; SHIELD Android TV Build/RQ1A.210105.003; wv) AppleWebKit/537.36";
  assert.equal(isLowEndPlaybackDevice({ userAgent: fireTv }), true);
  assert.equal(isLowEndPlaybackDevice({ userAgent: fireTvLite }), true);
  assert.equal(isLowEndPlaybackDevice({ userAgent: shield, deviceMemory: 2 }), false);
  assert.equal(isLowEndPlaybackDevice({ userAgent: shield, deviceMemory: 1 }), true);
  assert.equal(isLowEndPlaybackDevice({ userAgent: shield, deviceMemory: 0.5 }), true);
  assert.equal(isLowEndPlaybackDevice({ userAgent: "Mozilla/5.0 (Windows NT 10.0) AFTERGLOW" }), false);
  assert.equal(isLowEndPlaybackDevice({ userAgent: "", deviceMemory: null }), false);
  assert.equal(isLowEndPlaybackDevice({ userAgent: "", deviceMemory: NaN }), false);
});

test("low-end devices get smaller buffers and the frame-drop cap", () => {
  assert.deepEqual(hlsDeviceConfig(false), {});
  assert.deepEqual(hlsDeviceConfig(true), { ...LOW_END_HLS_CONFIG });
  assert.deepEqual(LOW_END_HLS_CONFIG, { backBufferLength: 30, maxBufferSize: 30_000_000, capLevelOnFPSDrop: true });
  // Not hls.js's size cap: it fights the frame-drop cap in hls.js 1.6
  assert.equal("capLevelToPlayerSize" in LOW_END_HLS_CONFIG, false);
});

test("screen height in device pixels", () => {
  assert.equal(screenPixelHeight({ screen: { width: 960, height: 540 }, devicePixelRatio: 2 }), 1080);
  assert.equal(screenPixelHeight({ screen: { width: 1080, height: 1920 }, devicePixelRatio: 1 }), 1080);
  assert.equal(screenPixelHeight({ screen: { width: 1920, height: 1080 } }), 1080);
  assert.equal(screenPixelHeight({}), 0);
  assert.equal(screenPixelHeight(undefined), 0);
});

test("screen cap: the highest level that fits, or none", () => {
  const levels = [360, 480, 720, 1080, 2160].map((height) => ({ height }));
  assert.equal(screenLevelCap(levels, 1080), 3);
  assert.equal(screenLevelCap(levels, 720), 2);
  assert.equal(screenLevelCap(levels, 2160), -1);
  assert.equal(screenLevelCap(levels, 0), -1);
  assert.equal(screenLevelCap([], 1080), -1);
  // Nothing fits: the lowest level
  assert.equal(screenLevelCap([{ height: 1080 }, { height: 2160 }], 480), 0);
  // Unknown heights don't count
  assert.equal(screenLevelCap([{ height: 720 }, {}, { height: 2160 }], 1080), 1);
});
