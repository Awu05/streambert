const TIMESTAMP = /^(?:(\d+):)?(\d{2}):(\d{2})[.,](\d{3})$/;

function parseTimestamp(value) {
  const match = TIMESTAMP.exec(value.trim());
  if (!match) return null;
  return Number(match[1] || 0) * 3600 + Number(match[2]) * 60 + Number(match[3]) + Number(match[4]) / 1000;
}

// Remove markup characters in the raw VTT line only: escaped entities like
// &lt;line&gt; are literal cue text and must survive to be rendered as text.
function stripVttMarkup(value) {
  let out = "";
  let inTag = false;
  for (const ch of value) {
    if (ch === "<") {
      inTag = true;
      continue;
    }
    if (inTag && ch === ">") {
      inTag = false;
      continue;
    }
    if (!inTag) out += ch;
  }
  return out;
}

function fromCodePoint(value) {
  const point = Number(value);
  return Number.isInteger(point) && point >= 0 && point <= 0x10ffff ? String.fromCodePoint(point) : "";
}

function decodeCueText(value) {
  return stripVttMarkup(value)
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => fromCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, num) => fromCodePoint(num))
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .trim();
}

// The cues of a WebVTT file as { start, end, text } in file order.
export function parseVttCues(text) {
  const lines = String(text).replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").split("\n");
  const cues = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index].trim();
    if (!line.includes("-->")) continue;
    const [from, to] = line.split("-->");
    const start = parseTimestamp(from);
    const end = parseTimestamp((to || "").trim().split(/\s+/)[0] || "");
    if (start == null || end == null) continue;
    const body = [];
    index += 1;
    while (index < lines.length && lines[index].trim()) {
      body.push(decodeCueText(lines[index]));
      index += 1;
    }
    const textValue = body.filter(Boolean).join("\n");
    if (textValue) cues.push({ start, end, text: textValue });
  }
  return cues;
}

export function activeCueText(cues, time) {
  if (!Array.isArray(cues) || !cues.length || !Number.isFinite(time)) return "";
  return cues.filter((cue) => cue.start <= time && time < cue.end).map((cue) => cue.text).join("\n");
}
