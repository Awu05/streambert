import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { test } from "node:test";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { proxyStream } = require("../src/ipc/streamProxy");

const PLAYLIST = "#EXTM3U\n#EXTINF:4,\nseg0.ts\n#EXTINF:4,\nseg1.ts\n#EXT-X-ENDLIST\n";

async function harness(t, { alwaysPartial = false } = {}) {
  const upstreamSeen = [];
  const upstream = http.createServer((req, res) => {
    upstreamSeen.push({ url: req.url, range: req.headers.range, method: req.method });
    if (req.url.startsWith("/video.ts")) {
      const body = "0123456789";
      if (req.headers.range) {
        res.writeHead(206, { "Content-Type": "video/mp2t", "Content-Range": "bytes 0-9/10", "Content-Length": "10" });
        res.end(body);
        return;
      }
      res.writeHead(200, { "Content-Type": "video/mp2t", "Content-Length": "10" });
      res.end(body);
      return;
    }
    if (req.headers.range || alwaysPartial) {
      res.writeHead(206, { "Content-Type": "application/vnd.apple.mpegurl", "Content-Range": `bytes 0-${PLAYLIST.length - 1}/${PLAYLIST.length}` });
      res.end(req.method === "HEAD" ? undefined : PLAYLIST);
      return;
    }
    res.writeHead(200, { "Content-Type": "application/vnd.apple.mpegurl" });
    res.end(PLAYLIST);
  }).listen(0, "127.0.0.1");
  await once(upstream, "listening");

  const proxy = http.createServer((req, res) => {
    const target = new URL(req.url, "http://localhost").searchParams.get("target");
    proxyStream(target, req, res, {
      authorizeUrl: async (value) => new URL(value),
      proxyUrl: (source) => `/proxy-child/${encodeURIComponent(source)}`,
      getHeaders: () => ({}),
      playlist: req.headers["x-test-playlist"] === "1",
    });
  }).listen(0, "127.0.0.1");
  await once(proxy, "listening");

  t.after(async () => {
    upstream.closeAllConnections();
    proxy.closeAllConnections();
    await Promise.all([
      new Promise((resolve) => upstream.close(resolve)),
      new Promise((resolve) => proxy.close(resolve)),
    ]);
  });
  const upstreamOrigin = `http://127.0.0.1:${upstream.address().port}`;
  return {
    upstreamOrigin,
    upstreamSeen,
    async fetchThrough(pathname, { range, playlistFlag = false, method = "GET" } = {}) {
      const targetUrl = upstreamOrigin + pathname;
      return fetch(`http://127.0.0.1:${proxy.address().port}/proxy?target=${encodeURIComponent(targetUrl)}`, {
        method,
        headers: {
          ...(range ? { Range: range } : {}),
          ...(playlistFlag ? { "x-test-playlist": "1" } : {}),
        },
      });
    },
  };
}

test("playlist requests never forward Range and always return rewritten 200 playlists", async (t) => {
  for (const [options, label] of [
    [{ range: "bytes=0-", playlistFlag: true }, "explicit playlist option"],
    [{ range: "bytes=0-" }, ".m3u8 target URL without playlist option (HiAnime proxy)"],
  ]) {
    await t.test(label, async (sub) => {
      const { upstreamSeen, fetchThrough } = await harness(sub);
      const response = await fetchThrough("/live.m3u8", options);
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("content-range"), null);
      const text = await response.text();
      assert.ok(text.includes("/proxy-child/"), text);
      assert.ok(!text.includes("\nseg0.ts"), text);
      assert.ok(upstreamSeen.length > 0);
      assert.equal(upstreamSeen[0].range, undefined, "Range header must not be sent upstream for playlists");
    });
  }
});

test("playlist requests returning 206 upstream still rewrite whole body without content-range", async (t) => {
  const { upstreamSeen, fetchThrough } = await harness(t, { alwaysPartial: true });
  const response = await fetchThrough("/playlist"); // no .m3u8 suffix; detected via content-type
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-range"), null);
  const text = await response.text();
  assert.ok(text.includes("/proxy-child/"), text);
  assert.ok(text.includes("seg1.ts"), "full playlist kept");
  assert.equal(upstreamSeen[0].range, undefined);
});

test("segment Range requests still pass through 206 and Content-Range", async (t) => {
  const { upstreamSeen, fetchThrough } = await harness(t);
  const response = await fetchThrough("/video.ts", { range: "bytes=0-9" });
  assert.equal(response.status, 206);
  assert.equal(response.headers.get("content-range"), "bytes 0-9/10");
  assert.equal(await response.text(), "0123456789");
  assert.equal(upstreamSeen[0].range, "bytes=0-9");
});
