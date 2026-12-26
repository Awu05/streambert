// HLS playlists cut down for in-car playback. Given a full stream, ffmpeg loads
// video from every quality before it starts, and it can't seek in fragmented
// MP4 segments. So it gets one quality, starting at the segment it needs.

const attribute = (line, name) =>
  new RegExp(`[:,]${name}=(?:"([^"]*)"|([^,]*))`).exec(line)?.slice(1).find((value) => value !== undefined);

const HEADER_TAGS = new Set([
  "#EXTM3U", "#EXT-X-VERSION", "#EXT-X-TARGETDURATION", "#EXT-X-PLAYLIST-TYPE",
  "#EXT-X-MEDIA-SEQUENCE", "#EXT-X-DISCONTINUITY-SEQUENCE", "#EXT-X-INDEPENDENT-SEGMENTS",
]);
const tagName = (line) => line.split(":", 1)[0];

const isMaster = (text) => text.includes("#EXT-X-STREAM-INF");

// The size a quality is known by: a widescreen film's "1080p" is 1920x804.
function qualityHeight(line) {
  const [, width, height] = /^(\d+)x(\d+)$/i.exec(attribute(line, "RESOLUTION") || "") || [];
  return height ? Math.max(Number(height), Math.round(Number(width) * 9 / 16)) : 0;
}

// The smallest quality that is at least `height`, or else the largest. HDR is
// a last resort: its colors would be wrong without converting them.
function pickVariant(variants, height) {
  const sdr = variants.filter((variant) => !/^(?:PQ|HLG)$/.test(attribute(variant.line, "VIDEO-RANGE")));
  const usable = sdr.length ? sdr : variants;
  const sized = usable.filter((variant) => variant.height > 0);
  // Without sizes, the bandwidth is the only guide to the best quality.
  if (!sized.length) return usable.reduce((best, item) => item.bandwidth > best.bandwidth ? item : best);
  const enough = sized.filter((variant) => variant.height >= height);
  const wanted = enough.length
    ? Math.min(...enough.map((variant) => variant.height))
    : Math.max(...sized.map((variant) => variant.height));
  return sized.filter((variant) => variant.height === wanted)
    .reduce((best, item) => item.bandwidth < best.bandwidth ? item : best);
}

function oneQuality(text, height) {
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  // Variables may be used in any line, so leave such a playlist alone.
  if (lines.some((line) => tagName(line) === "#EXT-X-DEFINE")) return text;
  const variants = [];
  lines.forEach((line, index) => {
    if (tagName(line) !== "#EXT-X-STREAM-INF") return;
    const uri = lines.slice(index + 1).find((next) => !next.startsWith("#"));
    if (!uri) return;
    variants.push({
      line, uri,
      height: qualityHeight(line),
      bandwidth: Number(attribute(line, "BANDWIDTH")) || 0,
    });
  });
  if (!variants.length) return text;
  const variant = pickVariant(variants, height);
  const group = attribute(variant.line, "AUDIO");
  const audio = lines.filter((line) => tagName(line) === "#EXT-X-MEDIA" &&
    attribute(line, "TYPE") === "AUDIO" && attribute(line, "GROUP-ID") === group);
  const sound = audio.find((line) => attribute(line, "DEFAULT") === "YES") || audio[0];
  return ["#EXTM3U", sound, variant.line, variant.uri, ""].filter((line) => line !== undefined).join("\n");
}

// Drops the segments before `from` seconds and notes how much was dropped.
// Live playlists have no fixed start, so they are left alone.
function startAt(text, from) {
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (!lines.includes("#EXT-X-ENDLIST")) return text;
  const header = [];
  const segments = [];
  let tags = [];
  for (const line of lines) {
    if (HEADER_TAGS.has(tagName(line))) header.push(line);
    else if (line.startsWith("#")) tags.push(line);
    else {
      const extinf = tags.find((tag) => tagName(tag) === "#EXTINF");
      segments.push({ tags, uri: line, duration: Number.parseFloat(extinf?.slice(8)) || 0 });
      tags = [];
    }
  }
  if (!segments.length) return text;

  const total = segments.reduce((sum, segment) => sum + segment.duration, 0);
  let first = 0;
  let offset = 0;
  while (first < segments.length - 1 && offset + segments[first].duration <= from) {
    offset += segments[first].duration;
    first += 1;
  }

  // The first segment kept still needs the key, init section and byte position
  // that earlier segments set.
  let key;
  let map;
  let position = 0;
  for (const segment of segments.slice(0, first)) {
    for (const tag of segment.tags) {
      if (tagName(tag) === "#EXT-X-KEY") key = tag;
      if (tagName(tag) === "#EXT-X-MAP") map = tag;
      const range = /^#EXT-X-BYTERANGE:(\d+)(?:@(\d+))?/.exec(tag);
      if (range) position = Number(range[2] ?? position) + Number(range[1]);
    }
  }
  const kept = segments.slice(first);
  kept[0].tags = kept[0].tags.map((tag) => /^#EXT-X-BYTERANGE:\d+$/.test(tag) ? `${tag}@${position}` : tag);

  // Segment numbers can be part of the decryption, so they must stay the same.
  const sequence = Number(header.find((line) => tagName(line) === "#EXT-X-MEDIA-SEQUENCE")?.split(":")[1]) || 0;
  return [
    ...header.filter((line) => tagName(line) !== "#EXT-X-MEDIA-SEQUENCE"),
    `#EXT-X-MEDIA-SEQUENCE:${sequence + first}`,
    `#STREAMBERT-CUT:${offset.toFixed(3)},${total.toFixed(3)}`,
    ...[key, map].filter(Boolean),
    ...kept.flatMap((segment) => [...segment.tags, segment.uri]),
    "#EXT-X-ENDLIST", "",
  ].join("\n");
}

function carPlaylist(text, { height, from }) {
  return isMaster(text) ? oneQuality(text, height) : startAt(text, from);
}

// { offset, total } in seconds of a playlist cut by startAt, or null.
function readCut(text) {
  const match = /^#STREAMBERT-CUT:([\d.]+),([\d.]+)$/m.exec(text);
  return match && { offset: Number(match[1]), total: Number(match[2]) };
}

// Where the stream at `input` (a carPlaylist URL) starts and how long the whole
// video is, or null if it couldn't be cut (a live stream).
async function loadCut(input, signal) {
  const load = async (url) => {
    const response = await fetch(url, { signal });
    if (!response.ok) throw new Error(`Playlist failed (${response.status})`);
    return response.text();
  };
  const text = await load(input);
  if (!isMaster(text)) return readCut(text);
  const uris = [...text.matchAll(/^#EXT-X-MEDIA:.*?URI="([^"]+)"|^([^#\s].*)$/gm)].map((match) => match[1] || match[2]);
  const cuts = (await Promise.all(uris.map((uri) => load(new URL(uri, input))))).map(readCut);
  if (cuts.every((cut) => !cut)) return null;
  // Only some were cut, so no single position fits them all
  if (cuts.some((cut) => !cut)) throw new Error("Picture and sound can't be cut together");
  // ffmpeg counts from whichever of picture and sound starts first.
  return { offset: Math.min(...cuts.map((cut) => cut.offset)), total: Math.max(...cuts.map((cut) => cut.total)) };
}

module.exports = { carPlaylist, readCut, loadCut };
