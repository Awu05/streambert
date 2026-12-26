import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { createRequire } from "node:module";
import { test } from "node:test";

const require = createRequire(import.meta.url);
const { carPlaylist, readCut, loadCut } = require("../src/server/carPlaylist");
const { createCarHandler } = require("../src/server/carRoutes");
const { createStreamHandler, createStreamRegistry, signedCarPath } = require("../src/server/streams");
const { createAuth } = require("../src/server/auth");

const MASTER = `#EXTM3U
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="German",DEFAULT=NO,URI="de.m3u8"
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="English",DEFAULT=YES,URI="en.m3u8"
#EXT-X-STREAM-INF:AVERAGE-BANDWIDTH=1,BANDWIDTH=14000000,RESOLUTION=3840x2160,AUDIO="a"
v2160.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=3000000,RESOLUTION=1280x720,CODECS="avc1,mp4a",AUDIO="a"
v720.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360,AUDIO="a"
v360.m3u8
`;
const uris = (text) => text.split("\n").filter((line) => line && !line.startsWith("#"));

test("in-car playback gets one quality and its default sound", () => {
  const at = (height) => uris(carPlaylist(MASTER, { height, from: 0 }));
  assert.deepEqual(at(720), ["v720.m3u8"]);
  assert.deepEqual(at(480), ["v720.m3u8"], "never below the wanted height when there is a larger one");
  assert.deepEqual(at(360), ["v360.m3u8"]);
  assert.deepEqual(uris(carPlaylist(MASTER.replace(/#.*2160.*\n.*\n/, ""), { height: 1080, from: 0 })), ["v720.m3u8"]);
  const text = carPlaylist(MASTER, { height: 720, from: 0 });
  assert.match(text, /en\.m3u8/);
  assert.doesNotMatch(text, /de\.m3u8/);
  const unsized = "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\nlow.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=9\nhigh.m3u8\n";
  assert.deepEqual(uris(carPlaylist(unsized, { height: 720, from: 0 })), ["high.m3u8"]);
});

test("in-car playback judges widescreen films by width, avoids HDR, and keeps the lighter of two equals", () => {
  const pick = (variants, height) => uris(carPlaylist("#EXTM3U\n" + variants.map(([name, resolution, bandwidth, more = ""]) =>
    `#EXT-X-STREAM-INF:BANDWIDTH=${bandwidth},RESOLUTION=${resolution}${more}\n${name}\n`).join(""), { height, from: 0 }))[0];
  const film = [["4k", "3840x1608", 14e6], ["1080", "1920x804", 6e6], ["720", "1280x536", 3e6], ["360", "640x268", 8e5]];
  assert.deepEqual([360, 480, 720, 1080].map((height) => pick(film, height)), ["360", "720", "720", "1080"]);
  assert.equal(pick([["wide", "1920x1080", 6e6], ["old", "960x720", 3e6]], 720), "old", "4:3 goes by height");
  assert.equal(pick([["heavy", "1280x720", 3e6], ["light", "1280x720", 2e6], ["mid", "1280x720", 25e5]], 720), "light");
  const hdr = ["hdr", "1280x720", 1e6, ",VIDEO-RANGE=PQ"];
  assert.equal(pick([hdr, ["sdr", "1280x720", 3e6, ",VIDEO-RANGE=SDR"]], 720), "sdr");
  assert.equal(pick([hdr], 720), "hdr", "HDR is still better than nothing");
});

test("a playlist with variables is left alone", () => {
  const text = MASTER.replace("#EXTM3U", '#EXTM3U\n#EXT-X-DEFINE:NAME="host",VALUE="x"');
  assert.equal(carPlaylist(text, { height: 720, from: 0 }), text);
});

test("a playlist is cut at the wanted segment and keeps what that segment needs", () => {
  const text = `#EXTM3U
#EXT-X-MEDIA-SEQUENCE:7
#EXT-X-MAP:URI="init.mp4"
#EXT-X-KEY:METHOD=AES-128,URI="one.key"
#EXTINF:6.0,
#EXT-X-BYTERANGE:100@50
all.mp4
#EXT-X-KEY:METHOD=AES-128,URI="two.key"
#EXTINF:6.0,
#EXT-X-BYTERANGE:200
all.mp4
#EXTINF:4.5,
#EXT-X-BYTERANGE:300
last.mp4
#EXT-X-ENDLIST
`;
  const cut = (from) => carPlaylist(text, { height: 720, from });
  assert.deepEqual(uris(cut(0)).length, 3);
  assert.deepEqual(readCut(cut(5.9)), { offset: 0, total: 16.5 });
  assert.deepEqual(readCut(cut(6)), { offset: 6, total: 16.5 });
  const last = cut(12);
  assert.deepEqual(readCut(last), { offset: 12, total: 16.5 });
  assert.deepEqual(uris(last), ["last.mp4"]);
  assert.match(last, /MEDIA-SEQUENCE:9\n/);
  assert.match(last, /URI="init\.mp4"/);
  assert.match(last, /two\.key/);
  assert.doesNotMatch(last, /one\.key/);
  assert.match(last, /BYTERANGE:300@350\n/);
  assert.deepEqual(uris(cut(999)), ["last.mp4"], "past the end keeps the last segment");

  const live = text.replace("#EXT-X-ENDLIST\n", "");
  assert.equal(carPlaylist(live, { height: 720, from: 6 }), live);
  assert.equal(readCut(live), null);
});

test("the car route hands ffmpeg only the wanted quality and position", async (t) => {
  // Sound is split into other lengths than the picture: 3 x 8 s and 4 x 6 s
  const segments = (name) => "#EXTM3U\n#EXT-X-TARGETDURATION:8\n" +
    (name === "en" ? [8, 8, 8] : [6, 6, 6, 6]).map((seconds, i) => `#EXTINF:${seconds},\n${name}${i}.ts\n`).join("") +
    (name === "live" ? "" : "#EXT-X-ENDLIST\n");
  const requested = [];
  const upstream = http.createServer((req, res) => {
    requested.push(req.url);
    const name = req.url.slice(1);
    if (name === "broken.m3u8") return res.writeHead(500).end();
    res.writeHead(200, { "Content-Type": "application/vnd.apple.mpegurl" });
    res.end(name === "master.m3u8" ? MASTER : name === "mixed.m3u8" ? MASTER.replaceAll("v720", "live")
      : segments(name.split(".")[0]));
  }).listen(0, "127.0.0.1");
  await once(upstream, "listening");

  const auth = createAuth({ password: "secret", secret: Buffer.alloc(32) });
  const streams = createStreamRegistry();
  const handleStream = createStreamHandler({ streams, auth, authorizeUrl: async (value) => new URL(value) });
  const calls = [];
  const handleCar = createCarHandler({
    streams, auth, streamOrigin: () => origin,
    responder: (_req, res, options) => { calls.push(options); res.end(); },
  });
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://localhost");
    if (!await handleCar(req, res, { url, signedIn: false })) await handleStream(req, res, { url, signedIn: false });
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = `http://127.0.0.1:${server.address().port}`;
  t.after(() => { for (const item of [server, upstream]) { item.closeAllConnections(); item.close(); } });

  const play = async (name) => {
    const entry = streams.add({ url: `http://127.0.0.1:${upstream.address().port}/${name}`, kind: "hls", headers: {} });
    await fetch(`${origin}${signedCarPath(entry, auth)}&height=720&start=13.5`);
    return calls.at(-1);
  };
  const { input, cut, start } = await play("master.m3u8");
  assert.deepEqual({ cut, start }, { cut: { offset: 8, total: 24 }, start: 13.5 },
    "counts from whichever of picture and sound starts first");
  assert.deepEqual([...new Set(requested)].sort(), ["/en.m3u8", "/master.m3u8", "/v720.m3u8"]);
  const [video] = uris(await (await fetch(input)).text());
  assert.equal(uris(await (await fetch(origin + video)).text()).length, 2, "ffmpeg sees only the segments left");
  assert.deepEqual(await loadCut(input), cut);

  assert.equal((await play("live.m3u8")).cut, null);
  const error = t.mock.method(console, "error", () => {});
  const broken = await play("broken.m3u8");
  assert.equal(broken.cut, null);
  assert.doesNotMatch(broken.input, /car=/, "falls back to the original stream");
  assert.equal(error.mock.callCount(), 1);
  // Finished sound with an unfinished picture: cutting only one would skip ahead twice
  const mixed = await play("mixed.m3u8");
  assert.equal(mixed.cut, null);
  assert.doesNotMatch(mixed.input, /car=/);
});

test("leaving while the playlists load doesn't start ffmpeg", async (t) => {
  const auth = createAuth({ password: "secret", secret: Buffer.alloc(32) });
  const streams = createStreamRegistry();
  const entry = streams.add({ url: "https://media.example/video.m3u8", kind: "hls", headers: {} });
  let started = 0;
  let looking;
  const searching = new Promise((resolve) => { looking = resolve; });
  let handled;
  const handleCar = createCarHandler({
    streams, auth, streamOrigin: () => "http://127.0.0.1:1", responder: () => { started += 1; },
    findCut: (_input, signal) => new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason));
      looking();
    }),
  });
  const server = http.createServer((req, res) => {
    handled = handleCar(req, res, { url: new URL(req.url, "http://localhost"), signedIn: false });
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const leave = new AbortController();
  const request = fetch(`http://127.0.0.1:${server.address().port}${signedCarPath(entry, auth)}`, { signal: leave.signal });
  await searching;
  leave.abort();
  await assert.rejects(request);
  assert.equal(await handled, true);
  assert.equal(started, 0);
});
