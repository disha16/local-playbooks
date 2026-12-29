import { tableOf, tableChanges, sameColumns } from "./tables.js";

// Works out what was changed on a screen by comparing its text before and after, and says it
// in fixed wording. No AI is involved, so these steps cannot be made up.
const clean = (s) => String(s ?? "").replace(/\s+/g, " ").trim();
/** Text reading is slightly uneven between pictures; stray marks are not a change. */
const plain = (s) => clean(s).toLowerCase().replace(/(?!(?<=\d)[.,:/](?=\d))(?!-(?=\d))[^\p{L}\p{N}\s]/gu, "").replace(/\s+/g, " ").trim();
const words = (s) => clean(s).split(" ").filter(Boolean);
const shared = (a, b) => { const x = words(a), y = words(b); let n = 0; while (n < x.length && n < y.length && plain(x[n]) === plain(y[n])) n++; return n; };
const colonLabel = (s) => /^([^:]{2,40}):(?!\S*\/\/)(?:\s|$)/.exec(clean(s))?.[1];
/** Toolbar icons are read as odd scraps such as "Ev %" or "22 v". Those are not values anyone entered. */
const readable = (s) => { const t = words(s); return t.filter((w) => /[\p{L}\p{N}]{2,}|^\d+$/u.test(w)).length * 2 > t.length; };
const median = (list) => [...list].sort((a, b) => a - b)[Math.floor(list.length / 2)] ?? 0;

/**
 * Pairs of whole lines, [{before, after, label}]. Lines stay whole here because private details
 * are found by reading the full line; they are only taken apart after hiding.
 */
export function lineChanges(before, after, { window = "", typed = false } = {}) {
  if (!before || !after || before === after) return [];
  const oldTable = tableOf(before), nowTable = tableOf(after), inTable = sameColumns(oldTable, nowTable);
  const cells = inTable ? tableChanges(oldTable, nowTable, (a, b) => plain(a) === plain(b), { typed }) : [];
  const usable = (shot) => shot.lines.filter((l) => !inTable || !tableOf(shot).covered.has(l)).map((l) => ({ t: clean(l.t), p: plain(l.t), b: l.b })).filter((l) => l.p && !(window && l.p.includes(plain(window))));
  const old = usable(before), now = usable(after);
  const oldText = new Set(old.map((l) => l.p)), nowText = new Set(now.map((l) => l.p));
  const same = now.filter((l) => oldText.has(l.p));
  const gone = old.filter((l) => !nowText.has(l.p)), fresh = now.filter((l) => !oldText.has(l.p));
  const shift = median(same.map((l) => l.b[1] - old.find((o) => o.p === l.p).b[1]));
  const changes = [], loose = [];
  for (const l of fresh) {
    const label = colonLabel(l.t);
    const at = gone.findIndex((o) => (label && colonLabel(o.t)?.toLowerCase() === label.toLowerCase()) ||
      (Math.abs(o.b[0] - l.b[0]) < 0.03 && Math.abs(o.b[1] + shift - l.b[1]) < 0.015 && shared(o.t, l.t) > 0));
    if (at >= 0) changes.push({ before: gone.splice(at, 1)[0].t, after: l.t, label: "" });
    else loose.push(l);
  }
  // Mostly different text means another page was opened or scrolled to, not that a field was edited.
  if ((same.length + changes.length) * 2 < old.length || Math.abs(shift) > 0.05) return cells;
  for (const l of loose) {
    if (colonLabel(l.t) && !/:$/.test(l.t)) { changes.push({ before: "", after: l.t, label: "" }); continue; }
    if (!typed) continue; // could be anything that appeared by itself
    const near = same.filter((o) => words(o.t).length <= 4 && (
      (Math.abs(o.b[1] - l.b[1]) < 0.015 && o.b[0] + o.b[2] <= l.b[0] + 0.01 && l.b[0] - o.b[0] - o.b[2] < 0.25) ||
      (Math.abs(o.b[0] - l.b[0]) < 0.03 && l.b[1] > o.b[1] && l.b[1] - o.b[1] - o.b[3] < 0.05)));
    changes.push({ before: "", after: l.t, label: near.sort((a, b) => Math.abs(a.b[1] - l.b[1]) - Math.abs(b.b[1] - l.b[1]))[0]?.t || "" });
  }
  // While cells are being edited, the rest of a spreadsheet's window only echoes it. Named fields still count.
  const rest = changes.filter((c) => readable(c.after) && (!c.before || readable(c.before)) && (!cells.length || (colonLabel(c.before) && colonLabel(c.before) === colonLabel(c.after))));
  return [...cells, ...rest].slice(0, 12);
}

const TAGS = { NAME: "the name", PHONE: "the phone number", EMAIL: "the email address", ADDRESS: "the address", ID: "the ID number", DATE: "the date", COORDINATES: "the location" };
const cut = (s, n = 90) => (s.length > n ? s.slice(0, n - 1).trimEnd() + "…" : s);
const quote = (value) => { const tag = /^\[([A-Z_ ]+)\][.,;]?$/.exec(value)?.[1]; return tag ? TAGS[tag] || "the private detail" : `“${cut(value)}”`; };
const strip = (s) => clean(s).replace(/[:\s]+$/, "");

/** Takes a change apart. Give it lines with private details already hidden. */
function parts({ before, after, label, column, row, newRow }) {
  if (newRow) return { name: "", from: "", to: clean(after), added: true, newRow };
  if (column) return { name: strip(column), from: clean(before), to: clean(after), row: clean(row) };
  if (!before) return { name: strip(label), from: "", to: clean(after), added: true };
  const colon = colonLabel(after) && colonLabel(after) === colonLabel(before) ? words(colonLabel(after)).length : 0;
  const n = colon || shared(before, after);
  const name = strip(words(after).slice(0, n).join(" ")), from = words(before).slice(n).join(" "), to = words(after).slice(n).join(" ");
  if (!name || (!colon && (n > 4 || name.length > 40))) return { name: "", from: clean(before), to: clean(after) };
  return { name, from, to };
}

/** One sentence for one change. */
export function sayChange(change) {
  const { name, from, to, added, row, newRow } = parts(change);
  if (newRow) return `Add a row with ${cut(to, 160)}`;
  if (row) return `${sayChange({ ...change, row: "" })} for ${/^\[/.test(row) ? quote(row) : cut(row, 60)}`;
  if (added) return name ? `Enter ${quote(to)} in ${name}` : `${colonLabel(to) ? "Add" : "Type"} ${quote(to)}`;
  if (!name) return `Change ${quote(from)} to ${quote(to)}`;
  if (from === to) return `Update ${name}`; // both hidden, or only stray marks differ
  if (!from) return `Enter ${quote(to)} in ${name}`;
  if (!to) return `Clear ${name}`;
  return `Change ${name} from ${quote(from)} to ${quote(to)}`;
}

const has = (text, value) => ` ${text} `.includes(` ${plain(value)} `);
/** True when a sentence kept every field name and value, in the right order, and added no figures or quotes of its own. */
export function keepsChanges(sentence, changes, source) {
  const text = plain(sentence);
  for (const change of changes) {
    const { name, from, to, row, newRow } = parts(change);
    if (newRow) return false; // many values at once: keep the fixed sentence
    const seen = [name, from, to, row || ""].filter((v) => plain(v) && !/\[[A-Z_ ]+\]/.test(v) && v.length <= 90);
    if (!seen.every((v) => has(text, v))) return false;
    if (from && to && seen.includes(from) && seen.includes(to) && ` ${text} `.lastIndexOf(` ${plain(to)} `) < ` ${text} `.indexOf(` ${plain(from)} `)) return false;
  }
  const known = plain(source);
  const quoted = [...clean(sentence).matchAll(/[“"]([^”"]+)[”"]/g)].map((m) => m[1]);
  return quoted.every((q) => known.includes(plain(q))) && (text.match(/\S*\d\S*/g) || []).every((n) => has(known, n));
}
/** Whether a change itself says this, such as a status set to "Approved" for "approve". */
export const changedTo = (verb, changes) => changes.some((c) => plain(parts(c).to).split(" ").some((w) => w.startsWith(verb.toLowerCase().slice(0, 6))));
