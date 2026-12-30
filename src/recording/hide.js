// Decides which parts of the recorded text are private, once for the whole recording.
// The same decision hides words in the text the AI reads and covers them in the pictures.
import { findPrivatePhrases, wholeWords, SCREEN_WORDS } from "../names.js";
import { PATTERNS } from "../redact.js";

export async function createHider({ texts, detect, apps = [], cells = [], onPart }) {
  const unique = [...new Set(texts.flatMap((t) => t.split("\n")).map((l) => l.trim()).filter((l) => l.length > 1))];
  const found = detect ? await findPrivatePhrases(unique.join("\n"), detect, { allow: apps, onPart }) : new Map();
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
  // "Okafor, Chidi": the model often finds only one half of a name written surname first.
  const names = new Set([...found].filter(([, tag]) => tag === "NAME").flatMap(([phrase]) => phrase.split(/[\s,]+/)).map((w) => w.toLowerCase()));
  for (const line of unique) for (const m of line.matchAll(/(?:^|[:|]\s*)(\p{Lu}[\p{L}'’-]+),\s*(\p{Lu}[\p{L}'’-]+)(?:\s+\p{Lu}\.?)?(?=\s*(?:$|\|))/gu)) {
    const halves = [m[1], m[2]];
    if (halves.some((w) => names.has(w.toLowerCase()))) for (const w of halves) if (!SCREEN_WORDS.has(w.toLowerCase())) rules.push(["NAME", wholeWords(w)]);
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
