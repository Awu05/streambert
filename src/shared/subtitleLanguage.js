// The language of a subtitle file, guessed from its address.

// Languages subtitles commonly come in. Any other short word in an address
// ("vtt", "sub", "api") is taken for just that, not for a rare language.
const COMMON = new Set(("en de fr es it pt nl pl ru ja ko zh ar tr sv da nb no fi cs sk hu ro bg hr sr sl bs mk sq " +
  "el he fa hi bn ta te ml mr ur id ms th vi fil uk et lv lt is ca eu gl ka hy az kk").split(" "));
const englishNames = new Intl.DisplayNames(["en"], { type: "language" });
const NAMES = new Map([...COMMON].map((code) => [englishNames.of(code).toLowerCase(), code]));
// After the language in a file name: "en.sdh.vtt", "eng-2.vtt"
const SUFFIX = /^(?:\d+|sdh|cc|forced|full|subs?|subtitles?|captions?)$/i;
const REGION = /^(?:[a-z]{2}|hans|hant)$/i;
// Folder names that are rarely a language: /id/123/ ("in" is an old code for "id")
const NOT_A_FOLDER = /^(?:id|in)$/i;

// "eng" → "en", "pt-br" → "pt-BR", "English" → "en"; null when it isn't a common language
function parseLanguage(text) {
  const name = NAMES.get(text.toLowerCase());
  if (name) return name;
  if (!/^[a-z]{2,3}(?:[-_][a-z\d]{2,4})?$/i.test(text)) return null;
  try {
    const locale = new Intl.Locale(text.replace("_", "-"));
    return COMMON.has(locale.language) ? locale.toString() : null;
  } catch {
    return null;
  }
}

function fromFileName(name) {
  const words = name.replace(/\.(?:vtt|webvtt|srt|ass|ssa)$/i, "").split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  const first = words[0];
  while (words.length > 1 && SUFFIX.test(words.at(-1))) words.pop();
  const last = words.at(-1);
  if (!last) return null;
  const single = parseLanguage(last);
  // "pt-br", "pt-PT", but not "fr.en"
  const isRegion = words.length > 1 && REGION.test(last) && (!single || words.at(-2).toLowerCase() === last.toLowerCase());
  const tagged = isRegion ? parseLanguage(`${words.at(-2)}-${last}`) : null;
  return tagged ?? single ?? NAMES.get(first.toLowerCase()) ?? null;
}

/** A language tag such as "en" or "pt-BR", or "unknown". */
export function extractSubtitleLang(address) {
  const url = URL.parse(address);
  if (!url) return "unknown";
  for (const name of ["lang", "language", "locale", "sub", "l"]) {
    const value = url.searchParams.get(name);
    const language = value && parseLanguage(value);
    if (language) return language;
    // Named as the language, so a rare one is still not unknown
    if (name.length > 3 && /^[a-z]{2,3}(?:-[a-z\d]+)*$/i.test(value ?? "")) return value.toLowerCase();
  }
  const parts = url.pathname.split("/").filter(Boolean).map((part) => {
    try { return decodeURIComponent(part); } catch { return part; }
  });
  const file = fromFileName(parts.pop() ?? "");
  if (file) return file;
  for (const folder of parts.reverse()) {
    const language = !NOT_A_FOLDER.test(folder) && parseLanguage(folder);
    if (language) return language;
  }
  return "unknown";
}

// The seek bar's preview pictures come as WebVTT too
const THUMBNAILS = /(?:^|[/._-])(?:thumb(?:nail)?s?|sprites?|storyboards?|trickplay)(?=$|[/._\d-])/i;
export const isThumbnailAddress = (address) => THUMBNAILS.test(URL.parse(address)?.pathname ?? "");

// Not a subtitle file: preview pictures, or one piece of a track that the HLS
// stream itself already offers whole
export const isOtherVtt = (text) => /#xywh=|^X-TIMESTAMP-MAP/m.test(text);
