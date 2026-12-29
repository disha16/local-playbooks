// Finds a table on a screenshot and writes it as |x|y|z|. The columns come from where the
// words sit on the picture, so no extra permission is needed. If the app itself shared its
// table (Accessibility, optional), that is used instead. When columns are unclear there is no
// table and the text stays as plain lines, so a value is never put under the wrong heading.
const clean = (s) => String(s ?? "").replace(/\s+/g, " ").trim();
const cache = new WeakMap();

/** {columns, rows, covered:Set of text lines that are part of it} or null. */
export function tableOf(shot) {
  if (!cache.has(shot)) { const table = fromApp(shot); cache.set(shot, table ? { ...table, exact: true } : fromPicture(shot)); }
  return cache.get(shot);
}
export const tableLines = ({ columns, rows }) => [columns, columns.map(() => "---"), ...rows].map((r) => `| ${r.map((c) => clean(c).replaceAll("|", "/")).join(" | ")} |`);
/** "Heading: value" for every cell, so hiding knows that 4471 under "MRN" is a record number. */
export const labelledCells = ({ columns, rows }) => rows.flatMap((r) => r.map((c, i) => c && `${columns[i]}: ${c}`).filter(Boolean));

const letters = (row) => row.filter(Boolean).every((c) => /^[A-Z]{1,2}$/.test(c)); // the A, B, C above a spreadsheet
function finish(columns, rows, covered) {
  rows = rows.filter((r) => r.some(Boolean));
  if (columns.length < 2 || !rows.length || columns.some((c) => !/\p{L}/u.test(c) || c.length > 40)) return null;
  return { columns, rows, covered };
}

function fromApp(shot) {
  const found = (shot.tables || []).map(({ b, rows, header }) => {
    let all = rows.map((r) => r.map(clean));
    let columns = header?.map(clean);
    if (!columns || letters(columns)) { while (all.length && (letters(all[0]) || !all[0].some(Boolean))) all = all.slice(1); columns = all.shift(); }
    if (!columns) return null;
    const used = columns.map((c, i) => (c ? i : -1)).filter((i) => i >= 0);
    const covered = new Set(shot.lines.filter(({ b: [x, y, w, h] }) => x + w / 2 >= b[0] && x + w / 2 <= b[0] + b[2] && y + h / 2 >= b[1] && y + h / 2 <= b[1] + b[3]));
    return finish(used.map((i) => columns[i]), all.map((r) => used.map((i) => r[i] || "")), covered);
  }).filter(Boolean);
  return found.sort((a, b) => b.rows.length * b.columns.length - a.rows.length * a.columns.length)[0] || null;
}

/** Text split into cells wherever there is a gap much wider than a space, in picture pixels. */
function toCells(shot) {
  const W = shot.width || 1, H = shot.height || 1, cells = [];
  for (const line of shot.lines) {
    const h = line.b[3] * H, words = (line.w?.length ? line.w : [{ s: 0, e: line.t.length, b: line.b }]).slice().sort((a, b) => a.b[0] - b.b[0]);
    let cell = null;
    for (const w of words) {
      const left = w.b[0] * W, right = left + w.b[2] * W, text = line.t.slice(w.s, w.e);
      if (cell && left - cell.right < h * 0.9) { cell.text += ` ${text}`; cell.right = Math.max(cell.right, right); cell.words.push({ text, left, right }); }
      else cells.push(cell = { text, left, right, words: [{ text, left, right }], y: (line.b[1] + line.b[3] / 2) * H, h, line });
    }
  }
  return cells.filter((c) => clean(c.text));
}
function toRows(cells) {
  const rows = [];
  for (const c of [...cells].sort((a, b) => a.y - b.y)) {
    const row = rows.at(-1);
    if (row && Math.abs(row.y - c.y) < Math.min(row.h, c.h) * 0.6) row.cells.push(c);
    else rows.push({ y: c.y, h: c.h, cells: [c] });
  }
  for (const r of rows) r.cells.sort((a, b) => a.left - b.left);
  return rows;
}
/** Tightly packed cells are read as one. A word starting right under the next heading starts a new cell. */
function splitAtHeadings(cell, head) {
  const out = [];
  let at = -1;
  for (const w of cell.words) {
    const n = head.findIndex((x, k) => k > at && Math.abs(x.left - w.left) < cell.h * 0.7);
    if (!out.length || n >= 0) out.push({ ...cell, text: w.text, left: w.left, right: w.right });
    else { const last = out.at(-1); last.text += ` ${w.text}`; last.right = Math.max(last.right, w.right); }
    if (n >= 0) at = n;
  }
  return out;
}
const isNumber = (t) => /^\d{1,5}$/.test(t);

function fromPicture(shot) {
  const rows = toRows(toCells(shot));
  let best = null;
  for (let i = 0; i < rows.length - 1; i++) {
    let head = rows[i].cells;
    if (head.length > 2 && isNumber(head[0].text)) head = head.slice(1); // a spreadsheet's row number
    if (head.length < 2 || letters(head.map((c) => c.text)) || head.some((c) => c.text.length > 40 || !/\p{L}/u.test(c.text) || /:\s*\S/.test(c.text))) continue;
    const data = [], used = [...rows[i].cells];
    let close = 0, total = 0, step = 0;
    for (let j = i + 1; j < rows.length; j++) {
      const gap = rows[j].y - rows[j - 1].y;
      if (gap > (step ? step * 1.7 : rows[i].h * 4)) break;
      const row = head.map(() => ""), taken = [];
      let fits = true;
      for (const [k, c] of rows[j].cells.flatMap((x) => splitAtHeadings(x, head)).entries()) {
        const fit = head.map((x) => Math.min(Math.abs(x.left - c.left), Math.abs(x.right - c.right), Math.abs((x.left + x.right - c.left - c.right) / 2)));
        let at = fit.indexOf(Math.min(...fit));
        const lined = fit[at] < c.h * 0.8;
        if (!lined) { const over = head.map((x, n) => (c.left < x.right && c.right > x.left ? n : -1)).filter((n) => n >= 0); at = over.length === 1 ? over[0] : -1; }
        // Text running into the next heading's column is not a cell.
        if (at >= 0 && head[at + 1] && c.right > head[at + 1].right) at = -1;
        if (at < 0 && k === 0 && isNumber(c.text)) continue;
        if (at < 0 || row[at]) { fits = false; break; }
        row[at] = clean(c.text); taken.push(c); total++; if (lined) close++;
      }
      if (!fits || !taken.length) break;
      step ||= gap; data.push({ row, taken });
    }
    while (data.length && data.at(-1).taken.length < 2) data.pop(); // a stray line under the table
    const filled = data.reduce((n, d) => n + d.taken.length, 0);
    if (data.length < (head.length > 2 ? 1 : 2) || filled < data.length * head.length * 0.5 || close < total * 0.8) continue;
    if (best && filled + head.length <= best.filled) continue;
    const table = finish(head.map((c) => clean(c.text)), data.map((d) => d.row), new Set([...used, ...data.flatMap((d) => d.taken)].map((c) => c.line)));
    if (table) best = { filled: filled + head.length, table };
  }
  return best?.table || null;
}

/** Cell-by-cell edits between two pictures of the same table. */
export function tableChanges(old, now, same, { typed = false } = {}) {
  const equal = (a, b) => a.length === b.length && a.every((c, i) => same(c, b[i]));
  const before = [...old.rows], after = [];
  for (const r of now.rows) { const at = before.findIndex((o) => equal(o, r)); if (at >= 0) before.splice(at, 1); else after.push(r); }
  const changes = [], added = [];
  for (const r of after) {
    // The same row is the one sharing most cells with it.
    const score = before.map((o) => o.filter((c, i) => c && same(c, r[i])).length);
    const most = Math.max(0, ...score), at = score.indexOf(most);
    if (!most || score.filter((s) => s === most).length > 1 && most < r.length - 1) { added.push(r); continue; }
    const [o] = before.splice(at, 1);
    const name = r.find((c, i) => c && same(c, o[i])) || "";
    // On a picture, an empty cell may only be text that could not be read, so it is not called cleared.
    r.forEach((c, i) => { if (!same(c, o[i]) && (c || (old.exact && now.exact))) changes.push({ before: o[i], after: c, label: "", column: now.columns[i], row: name }); });
  }
  // Old rows gone and new ones there means scrolling, not typing.
  if (typed && !before.length) for (const r of added) changes.push({ before: "", after: r.map((c, i) => c && `${now.columns[i]}: ${c}`).filter(Boolean).join(", "), label: "", newRow: true });
  return changes;
}
export const sameColumns = (a, b) => Boolean(a && b && a.columns.length === b.columns.length && a.columns.filter((c, i) => c.toLowerCase() === b.columns[i].toLowerCase()).length >= a.columns.length - (a.columns.length > 3 ? 1 : 0));
