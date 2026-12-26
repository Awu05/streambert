const TIMESTAMP = /^(?:(\d+):)?(\d{2}):(\d{2})[.,](\d{3})$/;

function parseTimestamp(value) {
  const match = TIMESTAMP.exec(value.trim());
  if (!match) return null;
  return Number(match[1] || 0) * 3600 + Number(match[2]) * 60 + Number(match[3]) + Number(match[4]) / 1000;
}

function decodeCueText(value) {
  return value
    .replace(/<[^>]*>/g, "")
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
