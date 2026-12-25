const UNKNOWN = /^(?:|und|unknown|xx)$/i;

// A language code usable as <track srclang>: "und" when the language is unknown.
export const trackLanguage = (code) => (UNKNOWN.test(String(code || "").trim()) ? "und" : String(code).trim());

// "eng" and "en-US" → "en"; null when unknown
export function baseLanguage(code) {
  const value = trackLanguage(code);
  if (value === "und") return null;
  try { return new Intl.Locale(value).language; } catch { return value.toLowerCase(); }
}

// How close two tags of the same language are: 2 for the same region ("en" is
// "en-US"), 1 for the same script ("zh-CN" and "zh-SG"), else 0
export function languageCloseness(a, b) {
  try {
    const [first, second] = [a, b].map((code) => new Intl.Locale(trackLanguage(code)).maximize());
    return first.script !== second.script ? 0 : first.region === second.region ? 2 : 1;
  } catch {
    return 0;
  }
}

// A readable subtitle name: "en" → "English"; unknown languages → `fallback`.
export function languageLabel(code, fallback = "Subtitles", locale = globalThis.navigator?.language || "en") {
  const value = trackLanguage(code);
  if (value === "und") return fallback;
  try {
    return new Intl.DisplayNames([locale], { type: "language" }).of(value) || value;
  } catch {
    return value.toUpperCase();
  }
}
