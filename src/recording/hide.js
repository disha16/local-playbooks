// Decides which parts of the recorded text are private, once for the whole recording.
// The same decision hides words in the text the AI reads and covers them in the pictures.
import { findPrivatePhrases, findInLines, wholeWords, SCREEN_WORDS } from "../names.js";
import { PATTERNS } from "../redact.js";

// Capitalised words that are often listed with a comma but are not somebody's name.
const ORDINARY = new Set([...SCREEN_WORDS, ...("approved denied rejected pending sent received submitted completed complete done draft active inactive urgent routine " +
  "low medium high normal yes no none other all any left right male female review reviewed cancelled canceled scheduled confirmed referred on off true false " +
  "red blue green black white orange yellow type size color font bold italic insert format data tools table row column total amount price quantity item items " +
  "clinic hospital department insurance pharmacy radiology cardiology surgery lab labs imaging mri ct xray scan nurse doctor physician manager admin staff " +
  "north south east west street road avenue inc llc ltd please thanks hello hi dear and or the to from for with by of in at").split(" ")]);
const WORD = "\\p{Lu}[\\p{L}'’-]+";
const SURNAME_FIRST = new RegExp(`(?:^|[:|]\\s*)((?:${WORD} ){0,2}${WORD}),\\s*(${WORD}(?: ${WORD})?)(?:\\s+\\p{Lu}\\.?)?(?=\\s*(?:$|[|(–—•·\\d]|- ))`, "gu");

export async function createHider({ texts, detect, apps = [], cells = [], onPart }) {
  const unique = [...new Set(texts.flatMap((t) => t.split("\n")).map((l) => l.trim()).filter((l) => l.length > 1))];
  const whole = unique.join("\n");
  const found = detect ? new Map([...await findInLines(unique, detect, { allow: apps, context: whole, onPart }), ...await findPrivatePhrases(whole, detect, { allow: apps })]) : new Map();
  const rules = [];
  for (const [phrase, tag] of found) {
    rules.push([tag, wholeWords(phrase)]);
    // Names and addresses are often split across lines or boxes on screen.
    const pieces = tag === "NAME" ? phrase.split(/[\s,]+/) : phrase.split(/\s*\n\s*|,\s*/);
    for (const piece of pieces) {
      if (piece !== phrase && piece.length >= 3 && (tag !== "NAME" || /^\p{Lu}/u.test(piece)) && !(tag === "ADDRESS" && /^\d+$/.test(piece)))
        rules.push([tag, wholeWords(piece)]);
    }
  }
  // "Okafor, Chidi": hidden even when the model finds neither half, unless the words are ordinary ones.
  const names = new Set([...found].filter(([, tag]) => tag === "NAME").flatMap(([phrase]) => phrase.split(/[\s,]+/)).map((w) => w.toLowerCase()));
  for (const line of unique) for (const [, surname, given] of line.matchAll(SURNAME_FIRST)) {
    const parts = `${surname} ${given}`.split(" "), known = parts.some((w) => names.has(w.toLowerCase()));
    if (!known && parts.some((w) => ORDINARY.has(w.toLowerCase()))) continue;
    rules.push(["NAME", wholeWords(`${surname}, ${given}`)]);
    // One half is certainly a name, so the other half is hidden wherever else it appears too.
    if (known) for (const w of parts) if (w.length >= 3 && !ORDINARY.has(w.toLowerCase())) rules.push(["NAME", wholeWords(w)]);
  }
  // A value can be private only because of its column heading, such as a number under "MRN".
  for (const cell of cells) {
    const value = cell.slice(cell.indexOf(": ") + 2);
    for (const [tag, re] of PATTERNS) if (value.length >= 4 && [...cell.matchAll(re)].some((m) => m.index < cell.length - value.length)) rules.push([tag, wholeWords(value)]);
  }
  rules.push(...PATTERNS);
  return makeHider(rules);
}

export function makeHider(rules = PATTERNS) {
  /** Private ranges in one line: [{start, end, tag}], merged and in order. */
  function ranges(line) {
    const all = [];
    for (const [tag, re] of rules) for (const m of line.matchAll(re)) if (m[0]) all.push({ start: m.index, end: m.index + m[0].length, tag });
    all.sort((a, b) => a.start - b.start || b.end - a.end);
    const merged = [];
    for (const r of all) {
      const last = merged.at(-1);
      if (last && r.start < last.end) last.end = Math.max(last.end, r.end);
      else merged.push({ ...r });
    }
    return merged;
  }
  function hide(text) {
    return String(text ?? "").split("\n").map((line) => {
      let out = "", at = 0;
      for (const r of ranges(line)) { out += line.slice(at, r.start) + `[${r.tag}]`; at = r.end; }
      return out + line.slice(at);
    }).join("\n");
  }
  /** Boxes to cover on a picture, in 0–1 coordinates. */
  function boxes(lines) {
    const out = [];
    for (const line of lines) {
      const private_ = ranges(line.t);
      if (!private_.length) continue;
      for (const w of line.w || []) if (private_.some((r) => w.s < r.end && w.e > r.start)) out.push(w.b);
    }
    return out;
  }
  return { ranges, hide, boxes };
}
