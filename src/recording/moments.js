// Turns a pile of screenshots into the few moments that matter: a click, a switch to
// another window, or a finished bit of typing.
import fs from "node:fs/promises";
import path from "node:path";
import { lineChanges } from "./changes.js";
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
  return [...shot.lines.filter((l) => !table?.covered.has(l)).map((l) => clean(l.t)).filter((t) => t.length > 1), ...(table ? tableLines(table) : [])].join("\n");
};

/** The text under (or right next to) a click. */
export function clickedText(shot) {
  if (!shot.click) return "";
  // The app told us what was clicked (Accessibility, optional). A field's own name, never its contents.
  if (shot.target?.name && clean(shot.target.name).length <= 80) return clean(shot.target.name);
  const [x, y] = shot.click;
  let best = "", bestDistance = 0.02;
  for (const { t, b: [left, top, w, h] } of shot.lines) {
    const dx = Math.max(left - x, 0, x - (left + w)), dy = Math.max(top - y, 0, y - (top + h));
    const distance = Math.hypot(dx, dy);
    if (distance < bestDistance) { best = clean(t); bestDistance = distance; }
  }
  return best.length <= 80 ? best : "";
}

/** The screenshots worth reading in one moment, each with what changed since the one before. Half-typed ones are left out. */
function toViews(shots, base, window, typed, max = 4) {
  const has = (shot) => new Set(shotText(shot).split("\n"));
  let kept = shots.filter((shot, i) => {
    if (!i || i === shots.length - 1) return true;
    const before = has(shots[i - 1]), next = has(shots[i + 1]), fresh = [...has(shot)].filter((l) => !before.has(l));
    return fresh.length > 0 && fresh.every((l) => next.has(l));
  });
  if (kept.length > max) kept = [kept[0], ...kept.slice(-(max - 1))];
  return kept.map((shot, i) => ({ shot, text: shotText(shot), changes: lineChanges(i ? kept[i - 1] : base, shot, { window, typed }) }));
}

export function toMoments(shots, { maxMoments = 60 } = {}) {
  const seen = new Map(); // window -> lines already on it
  const latest = new Map(); // window -> its last picture, to compare with
  let moments = [];
  for (const shot of shots) {
    const key = `${shot.bundle}|${shot.window}`;
    const known = seen.has(key), before = seen.get(key) || new Set();
    const lines = shotText(shot).split("\n").filter(Boolean);
    const fresh = lines.filter((l) => !before.has(l.toLowerCase()));
    seen.set(key, new Set(lines.map((l) => l.toLowerCase())));
    const base = latest.get(key) || shot;
    latest.set(key, shot);
    const last = moments.at(-1);
    const clicked = clickedText(shot);
    if (last && last.key === key && !shot.click && !last.click) {
      // Still typing or reading on the same window: keep the latest picture.
      last.shots.push(shot); last.shot = shot; last.end = shot.time; last.keys += shot.keys || 0;
      last.fresh = [...new Set([...last.fresh, ...fresh])].filter((l) => lines.includes(l));
      continue;
    }
    moments.push({ key, app: shot.app, window: clean(shot.window || ""), shot, start: shot.time, end: shot.time,
      click: Boolean(shot.click), clicked, keys: shot.keys || 0, fresh, changed: known && fresh.length > 0, base, shots: [shot] });
  }
  for (const [i, m] of moments.entries()) m.end = Math.max(m.end, Math.min(moments[i + 1]?.start ?? m.end, m.end + 60e3));
  for (const m of moments) { m.changes = lineChanges(m.base, m.shot, { window: m.window, typed: m.keys > 2 }); m.views = toViews(m.shots, m.base, m.window, m.keys > 2); m.viewShots = m.views.map((v) => v.shot); delete m.base; delete m.shots; }
  // Repeated clicks on nothing readable add no information.
  moments = moments.filter((m, i) => !(m.click && !m.clicked && !m.fresh.length && !m.keys && moments[i - 1]?.key === m.key));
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
