import { tableOf, tableChanges, sameColumns } from "./tables.js";

// Works out what was changed on a screen by comparing its text before and after, and says it
// in fixed wording. No AI is involved, so these steps cannot be made up.
const clean = (s) => String(s ?? "").replace(/\s+/g, " ").trim();
/** Text reading is slightly uneven between pictures; stray marks are not a change. */
const plain = (s) => clean(s).toLowerCase().replace(/(?!(?<=\d)[.,:/](?=\d))(?!-(?=\d))[^\p{L}\p{N}\s]/gu, "").replace(/\s+/g, " ").trim();
/** For deciding whether two texts are the same: "Desk 4" is sometimes read as "Desk4". */
const tight = (s) => plain(s).replace(/ /g, "");
const words = (s) => clean(s).split(" ").filter(Boolean);
const shared = (a, b) => { const x = words(a), y = words(b); let n = 0; while (n < x.length && n < y.length && plain(x[n]) === plain(y[n])) n++; return n; };
const colonLabel = (s) => /^([^:]{2,40}):(?!\S*\/\/)(?:\s|$)/.exec(clean(s))?.[1];
/** Toolbar icons are read as odd scraps such as "Ev %" or "22 v". Those are not values anyone entered. */
const readable = (s) => { const t = words(s); return t.filter((w) => /[\p{L}\p{N}]{2,}|^\d+$/u.test(w)).length * 2 > t.length; };
const median = (list) => [...list].sort((a, b) => a - b)[Math.floor(list.length / 2)] ?? 0;

/** Grey hints such as "Add page title" that show where a name or value goes: [{label, b}]. */
export function findHints(shot) {
  return shot.lines.filter((l) => /^(add|enter|type|write|search|start typing|your)\b/i.test(clean(l.t)) && words(l.t).length <= 6).map((l) => {
    // A large hint can wrap onto a second line.
    const more = shot.lines.find((o) => o !== l && Math.abs(o.b[0] - l.b[0]) < 0.01 && o.b[1] > l.b[1] && o.b[1] - l.b[1] - l.b[3] < 0.02 && o.b[3] > l.b[3] * 0.7 && words(o.t).length <= 3);
    return { label: more && l.b[3] > 0.03 ? `${clean(l.t)} ${clean(more.t)}` : clean(l.t), b: l.b };
  });
}

/**
 * Pairs of whole lines, [{before, after, label}]. Lines stay whole here because private details
 * are found by reading the full line; they are only taken apart after hiding.
 */
export function lineChanges(before, after, { window = "", typed = false, keyed = typed, hints = [] } = {}) {
  if (!before || !after || before === after) return [];
  const oldTable = tableOf(before), nowTable = tableOf(after), inTable = sameColumns(oldTable, nowTable);
  const cells = inTable ? tableChanges(oldTable, nowTable, (a, b) => tight(a) === tight(b), { typed }) : [];
  const usable = (shot) => shot.lines.filter((l) => !inTable || !tableOf(shot).covered.has(l)).map((l) => ({ t: clean(l.t), p: tight(l.t), b: l.b })).filter((l) => l.p && !(window && l.p.includes(tight(window))));
  const old = usable(before), now = usable(after);
  // One or two characters, such as a page named "3", can easily be on screen twice, so their place counts too.
  const isShort = (l) => l.p.length <= 2;
  const within = (l, list) => list.some((o) => o.p === l.p && (!isShort(l) || (Math.abs(o.b[0] - l.b[0]) < 0.03 && Math.abs(o.b[1] - l.b[1]) < 0.03)));
  const same = now.filter((l) => within(l, old));
  const gone = old.filter((l) => !within(l, now)), fresh = now.filter((l) => !within(l, old));
  const shift = median(same.map((l) => l.b[1] - old.find((o) => o.p === l.p).b[1]));
  const changes = [], loose = [];
  // Typed where a hint is shown while empty: that is the field's name, however short the value is.
  const hintAt = (l) => hints.find((h) => Math.abs(h.b[0] - l.b[0]) < 0.02 && Math.abs(h.b[1] - l.b[1]) < 0.02 && !tight(h.label).includes(l.p) && !hints.some((o) => tight(o.label).includes(l.p) && words(l.t).length > 1));
  const filled = keyed ? fresh.filter(hintAt).map((l) => ({ before: "", after: l.t, label: hintAt(l).label, hint: true })) : [];
  const named = new Set(filled.map((c) => tight(c.after)));
  for (const l of fresh) {
    if (named.has(l.p)) continue; // the same name shown again, such as in a side list
    const label = colonLabel(l.t);
    const at = gone.findIndex((o) => (label && colonLabel(o.t)?.toLowerCase() === label.toLowerCase()) ||
      (Math.abs(o.b[0] - l.b[0]) < 0.03 && Math.abs(o.b[1] + shift - l.b[1]) < 0.015 && shared(o.t, l.t) > 0));
    // With no key pressed, a line that differs slightly was most likely just read differently.
    if (at >= 0) { const was = gone.splice(at, 1)[0].t; if (keyed || label || shared(was, l.t) === words(was).length) changes.push({ before: was, after: l.t, label: "" }); }
    else loose.push(l);
  }
  // Mostly different text means another page was opened or scrolled to, not that a field was edited.
  if ((same.length + changes.length) * 2 < old.length || Math.abs(shift) > 0.05) return [...cells, ...filled];
  for (const l of loose) {
    if (colonLabel(l.t) && !/:$/.test(l.t)) { changes.push({ before: "", after: l.t, label: "" }); continue; }
    if (!typed) continue; // could be anything that appeared by itself
    const sameRowOnly = isShort(l);
    const near = same.filter((o) => words(o.t).length <= 4 && (
      (Math.abs(o.b[1] - l.b[1]) < 0.015 && o.b[0] + o.b[2] <= l.b[0] + 0.01 && l.b[0] - o.b[0] - o.b[2] < 0.25) ||
      (!sameRowOnly && Math.abs(o.b[0] - l.b[0]) < 0.03 && l.b[1] > o.b[1] && l.b[1] - o.b[1] - o.b[3] < 0.05)));
    if (sameRowOnly && !near.length) continue;
    changes.push({ before: "", after: l.t, label: near.sort((a, b) => Math.abs(a.b[1] - l.b[1]) - Math.abs(b.b[1] - l.b[1]))[0]?.t || "" });
  }
  // While cells are being edited, the rest of a spreadsheet's window only echoes it. Named fields still count.
  const rest = changes.filter((c) => readable(c.after) && (!c.before || readable(c.before)) && (!cells.length || (colonLabel(c.before) && colonLabel(c.before) === colonLabel(c.after))));
  return [...cells, ...filled, ...rest].slice(0, 12);
}

const TAGS = { NAME: "the name", PHONE: "the phone number", EMAIL: "the email address", ADDRESS: "the address", ID: "the ID number", DATE: "the date", COORDINATES: "the location" };
const cut = (s, n = 90) => (s.length > n ? s.slice(0, n - 1).trimEnd() + "…" : s);
const quote = (value) => { const tag = /^\[([A-Z_ ]+)\][.,;]?$/.exec(value)?.[1]; return tag ? TAGS[tag] || "the private detail" : `“${cut(value)}”`; };
const strip = (s) => clean(s).replace(/[:\s]+$/, "");

/** Takes a change apart. Give it lines with private details already hidden. */
function parts({ before, after, label, column, row, newRow, renamed }) {
  if (renamed) return { name: "", from: clean(before), to: clean(after), renamed };
  if (newRow) return { name: "", from: "", to: clean(after), added: true, newRow };
  if (column) return { name: strip(column), from: clean(before), to: clean(after), row: clean(row) };
  if (!before) return { name: strip(label), from: "", to: clean(after), added: true };
  const colon = colonLabel(after) && colonLabel(after) === colonLabel(before) ? words(colonLabel(after)).length : 0;
  const n = colon || shared(before, after);
  const name = strip(words(after).slice(0, n).join(" ")), from = words(before).slice(n).join(" "), to = words(after).slice(n).join(" ");
  if (!name || (!colon && (n > 4 || name.length > 40))) return { name: "", from: clean(before), to: clean(after) };
  return { name, from, to };
}

/** "Notes · Untitled page - Docs" becoming "Notes · Budget - Docs" is a rename, unless the untitled page is still listed. */
export function findRename(before, after) {
  if (before.bundle !== after.bundle || before.window === after.window) return null;
  const cutTitle = (s) => clean(s).replace(/[\p{Extended_Pictographic}\uFE0F]/gu, "").trim().split(/\s+[·|–—-]\s+/);
  const a = cutTitle(before.window), b = cutTitle(after.window);
  if (a.length !== b.length) return null;
  const at = a.flatMap((x, i) => (x === b[i] ? [] : [i]));
  if (at.length !== 1 || !/^(untitled|new (page|note|document|doc|folder|file|sheet))\b/i.test(a[at[0]]) || /^(untitled|new )/i.test(b[at[0]]) || !b[at[0]]) return null;
  const listed = (shot) => shot.lines.filter((l) => plain(l.t) === plain(a[at[0]])).length;
  if (listed(after) >= Math.max(1, listed(before)) || (!listed(before) && !after.keys)) return null;
  return { before: a[at[0]], after: b[at[0]], label: "", renamed: true };
}

/** One sentence for one change. */
export function sayChange(change) {
  const { name, from, to, added, row, newRow, renamed } = parts(change);
  if (renamed) return `Rename ${quote(from)} to ${quote(to)}`;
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
