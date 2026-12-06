import assert from "node:assert/strict";
import { test } from "node:test";
import {
  BANDWIDTH_KEY, DEFAULT_ESTIMATE, hlsBandwidthConfig,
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
