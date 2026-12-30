// Turns a pile of screenshots into the few moments that matter: a click, a switch to
// another window, or a finished bit of typing.
import fs from "node:fs/promises";
import path from "node:path";
import { lineChanges, findHints, findRename } from "./changes.js";
import { tableOf, tableLines } from "./tables.js";

export async function readShots(folder) {
  const raw = await fs.readFile(path.join(folder, "shots.jsonl"), "utf8").catch(() => "");
  const shots = [];
  for (const line of raw.split("\n")) { if (line) try { shots.push(JSON.parse(line)); } catch {} } // a cut-off last line is ignored
  return shots.sort((a, b) => a.time - b.time);
}

const clean = (s) => s.replace(/\s+/g, " ").trim();
export const shotText = (shot) => {
  const table = tableOf(shot);
  return [...shot.lines.filter((l) => !table?.covered.has(l)).map((l) => clean(l.t)).filter((t) => t.length > 1 || /[\p{L}\p{N}]/u.test(t)), ...(table ? tableLines(table) : [])].join("\n");
};

/** The same lines without single characters, which come and go too easily to compare by. */
const steadyLines = (shot) => shotText(shot).split("\n").filter((l) => l.length > 1);

/** The text under (or right next to) a click. */
export function clickedText(shot) {
  if (!shot.click) return "";
  // Text in a terminal is not a button.
  if (/^(com\.apple\.Terminal|com\.googlecode\.iterm2)$/.test(shot.bundle)) return "";
  // The app told us what was clicked (Accessibility, optional). A field's own name, never its contents.
  if (shot.target?.name && clean(shot.target.name).length <= 80) return clean(shot.target.name);
  const [x, y] = shot.click;
  let best = "", bestDistance = 0.02;
  for (const { t, b: [left, top, w, h] } of shot.lines) {
    const dx = Math.max(left - x, 0, x - (left + w)), dy = Math.max(top - y, 0, y - (top + h));
    const distance = Math.hypot(dx, dy);
    if (distance < bestDistance) { best = clean(t); bestDistance = distance; }
  }
  // A "+" is sometimes read apart from the words beside it.
  if (best && !/[\p{L}\p{N}]/u.test(best)) {
    const sign = shot.lines.find((l) => clean(l.t) === best && Math.abs(l.b[1] + l.b[3] / 2 - y) < 0.03 && Math.abs(l.b[0] - x) < 0.05);
    const beside = sign && shot.lines.find((l) => /\p{L}/u.test(l.t) && l.b[0] >= sign.b[0] + sign.b[2] - 0.01 && l.b[0] - sign.b[0] - sign.b[2] < 0.02 && Math.abs(l.b[1] + l.b[3] / 2 - sign.b[1] - sign.b[3] / 2) < 0.012);
    if (beside) best = `${best} ${clean(beside.t).replace(/^[^\p{L}\p{N}]+/u, "")}`;
  }
  return best.length <= 60 ? best : "";
}

/** The screenshots worth reading in one moment, each with what changed since the one before. Half-typed ones are left out. */
function toViews(shots, base, options, max = 4) {
  const has = (shot) => new Set(steadyLines(shot));
  let kept = shots.filter((shot, i) => {
    if (!i || i === shots.length - 1) return true;
    const before = has(shots[i - 1]), next = has(shots[i + 1]), fresh = [...has(shot)].filter((l) => !before.has(l));
    return fresh.length > 0 && fresh.every((l) => next.has(l));
  });
  if (kept.length > max) kept = [kept[0], ...kept.slice(-(max - 1))];
  return kept.map((shot, i) => ({ shot, text: shotText(shot), changes: lineChanges(i ? kept[i - 1] : base, shot, options) }));
}

export function toMoments(shots, { maxMoments = 60 } = {}) {
  const seen = new Map(); // window -> lines already on it
  const latest = new Map(); // window -> its last picture, to compare with
  const hints = new Map(); // window -> its grey hints, wherever in the recording they were seen
  for (const shot of shots) { const key = `${shot.bundle}|${shot.window}`; hints.set(key, [...(hints.get(key) || []), ...findHints(shot)]); }
  let moments = [], previous = null;
  for (const shot of shots) {
    const key = `${shot.bundle}|${shot.window}`;
    const known = seen.has(key), before = seen.get(key) || new Set();
    const lines = steadyLines(shot);
    const fresh = lines.filter((l) => !before.has(l.toLowerCase()));
    seen.set(key, new Set(lines.map((l) => l.toLowerCase())));
    const base = latest.get(key) || shot;
    latest.set(key, shot);
    const rename = previous && findRename(previous, shot);
    if (rename) {
      // Still the same page, under its new name.
      const old = moments.at(-1)?.key;
      hints.set(key, [...(hints.get(`${previous.bundle}|${previous.window}`) || []), ...(hints.get(key) || [])]);
      for (let i = moments.length - 1; i >= 0 && moments[i].key === old; i--) moments[i].key = key;
    }
    let last = moments.at(-1);
    const clicked = clickedText(shot);
    if (last && last.key === key && shot.click) {
      // This picture was taken as the mouse went down, so what was typed just before is on it.
      const still = { ...shot, click: null }, came = previous && lineChanges(previous, shot, { window: shot.window, keyed: true, typed: shot.keys > 2, hints: hints.get(key) });
      if (!last.click && (last.keys || shot.keys) && came.length) { last.shots.push(still); last.shot = still; last.end = shot.time; last.keys += shot.keys || 0; }
      else if (last.click && shot.keys && came.length) moments.push({ key, app: shot.app, window: clean(shot.window || ""), shot: still, start: shot.time, end: shot.time, click: false, clicked: "", keys: shot.keys, fresh, changed: true, base: previous, shots: [still] });
      last = moments.at(-1);
    }
    previous = shot;
    if (last && last.key === key && !shot.click && !last.click) {
      // Still typing or reading on the same window: keep the latest picture.
      last.shots.push(shot); last.shot = shot; last.rename ||= rename; last.end = shot.time; last.keys += shot.keys || 0;
      last.fresh = [...new Set([...last.fresh, ...fresh])].filter((l) => lines.includes(l));
      continue;
    }
    moments.push({ key, app: shot.app, window: clean(shot.window || ""), shot, start: shot.time, end: shot.time,
      click: Boolean(shot.click), clicked, keys: shot.keys || 0, fresh, changed: known && fresh.length > 0, base, shots: [shot], rename });
  }
  for (const [i, m] of moments.entries()) m.end = Math.max(m.end, Math.min(moments[i + 1]?.start ?? m.end, m.end + 60e3));
  const entered = new Set(); // names already written down, which often show up again elsewhere on screen
  for (const [i, m] of moments.entries()) {
    const options = { window: m.window, typed: m.keys > 2, keyed: m.keys > 0, hints: hints.get(`${m.shot.bundle}|${m.shot.window}`) };
    m.changes = lineChanges(m.base, m.shot, options).filter((c) => c.hint || c.before || !entered.has(c.after.toLowerCase()));
    for (const c of m.changes) if (c.hint) entered.add(c.after.toLowerCase());
    if (m.rename && !entered.has(m.rename.after.toLowerCase())) m.changes.unshift(m.rename);
    else if (m.rename && !m.click && !m.changes.length) {
      // The new title only confirms a name already written down, and so does the click beside it that finished it.
      m.done = true;
      const before = moments[i - 1];
      if (before?.click && !before.clicked && !before.changes.length) before.done = true;
    }
    for (const c of m.changes) if (c.renamed) entered.add(c.after.toLowerCase());
    m.views = toViews(m.shots, m.base, options); m.viewShots = m.views.map((v) => v.shot);
    delete m.base; delete m.shots; delete m.rename;
  }
  moments = moments.filter((m) => !m.done);
  // Repeated clicks on nothing readable add no information.
  moments = moments.filter((m, i) => !(m.click && !m.clicked && !m.fresh.length && !m.keys && moments[i - 1]?.key === m.key));
  // Nothing done and nowhere new: part of the moment before it.
  moments = moments.reduce((out, m) => {
    const last = out.at(-1);
    if (last && last.key === m.key && !last.click && !m.click && !m.keys && !m.changes.length) { last.end = m.end; return out; }
    return [...out, m];
  }, []);
  while (moments.length > maxMoments) {
    let weakest = 1, score = Infinity;
    for (let i = 1; i < moments.length; i++) {
      const m = moments[i];
      const s = m.fresh.length + m.keys / 4 + (m.clicked ? 6 : 0) + (moments[i - 1].key !== m.key ? 8 : 0);
      if (s < score) { score = s; weakest = i; }
    }
    moments[weakest - 1].end = Math.max(moments[weakest - 1].end, moments[weakest].end);
    moments.splice(weakest, 1);
  }
  return moments.map((m, i) => ({ ...m, n: i + 1 }));
}
