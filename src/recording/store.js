// Recordings and reports, as plain folders on this computer.
import fs from "node:fs/promises";
import path from "node:path";
import { readShots, shotText, toMoments } from "./moments.js";
import { tableOf, labelledCells } from "./tables.js";
import { createHider } from "./hide.js";
import { coverPicture } from "./picture.js";
import { writeSteps } from "./steps.js";

const ID = /^[0-9TZ-]{10,40}$/;
const newId = () => new Date().toISOString().replace(/[:.]/g, "-");
const writeJson = async (file, value) => { await fs.writeFile(`${file}.tmp`, JSON.stringify(value, null, 1), { mode: 0o600 }); await fs.rename(`${file}.tmp`, file); };
const readJson = async (file, fallback = null) => { try { return JSON.parse(await fs.readFile(file, "utf8")); } catch { return fallback; } };

export class Store {
  constructor(root) { this.recordings = path.join(root, "recordings"); this.reports = path.join(root, "guides"); }
  recording(id) { if (!ID.test(id)) throw new Error("Unknown recording."); return path.join(this.recordings, id); }
  report(id) { if (!ID.test(id)) throw new Error("Unknown report."); return path.join(this.reports, id); }

  async newRecording(description = "") {
    const id = newId();
    await fs.mkdir(this.recording(id), { recursive: true, mode: 0o700 });
    await writeJson(path.join(this.recording(id), "about.json"), { id, description, startedAt: new Date().toISOString() });
    return { id, folder: this.recording(id) };
  }
  async updateRecording(id, change) {
    const file = path.join(this.recording(id), "about.json");
    await writeJson(file, { ...(await readJson(file, { id })), ...change });
  }
  /** The newest recording that has screenshots but no report yet. */
  async waiting() {
    const ids = (await fs.readdir(this.recordings).catch(() => [])).filter((n) => ID.test(n)).sort();
    const id = ids.at(-1);
    if (!id) return null;
    const about = await readJson(path.join(this.recording(id), "about.json"), {});
    const count = (await readShots(this.recording(id))).length;
    return about.reportId || !count ? null : { id, count, description: about.description || "", startedAt: about.startedAt };
  }

  async createReport({ recordingId, detect, engine, onStep = () => {} }) {
    const folder = this.recording(recordingId);
    const about = await readJson(path.join(folder, "about.json"), {});
    const shots = await readShots(folder);
    if (!shots.length) throw new Error("Nothing was recorded. Press Start, do the task in another app, then press Stop.");
    const moments = toMoments(shots);
    onStep("Hiding private details");
    const used = new Set(moments.map((m) => m.shot));
    const cells = [...new Set(moments.flatMap((m) => [m.shot, ...m.viewShots]).map(tableOf).filter(Boolean).flatMap(labelledCells))];
    const hider = await createHider({ detect, cells, apps: [...new Set(shots.map((s) => s.app))],
      texts: [about.description || "", ...cells, ...moments.map((m) => m.window), ...[...used].map(shotText), ...moments.flatMap((m) => [m.clicked, ...m.fresh, ...[...m.changes, ...m.views.flatMap((v) => v.changes)].flatMap((c) => [c.before, c.after, c.label]), ...m.views.map((v) => v.text)])],
      onPart: (n, total) => total > 1 && onStep(`Hiding private details (${n} of ${total})`) });
    const hideChange = (c) => ({ before: hider.hide(c.before), after: hider.hide(c.after), label: hider.hide(c.label),
      ...(c.column ? { column: c.column, row: hider.hide(c.row) } : {}), ...(c.newRow ? { newRow: true } : {}), ...(c.renamed ? { renamed: true } : {}) });
    const safe = moments.map((m) => ({ ...m, window: hider.hide(m.window), clicked: hider.hide(m.clicked), fresh: m.fresh.map(hider.hide), views: m.views.map((v) => ({ text: hider.hide(v.text), changes: v.changes.map(hideChange) })),
      changes: m.changes.map(hideChange) }));
    const description = hider.hide(about.description || "");
    const guide = await writeSteps({ moments: safe, description, engine, onStep });

    onStep("Adding the pictures");
    const id = newId(), out = this.report(id);
    await fs.mkdir(out, { recursive: true, mode: 0o700 });
    const steps = [];
    for (const [i, s] of guide.steps.entries()) {
      const shot = s.picture.shot, picture = `step-${i + 1}.jpg`;
      await coverPicture({ source: path.join(folder, shot.file), target: path.join(out, picture), boxes: hider.boxes(shot.lines), click: shot.click });
      steps.push({ action: hider.hide(s.action), detail: hider.hide(s.detail), app: s.picture.app, seconds: s.seconds, picture });
    }
    const report = { id, recordingId, createdAt: new Date().toISOString(), title: hider.hide(guide.title), description, summary: hider.hide(guide.summary),
      decisions: guide.decisions.map(hider.hide), openItems: guide.openItems.map(hider.hide), steps, ai: engine.name,
      seconds: Math.round((shots.at(-1).time - shots[0].time) / 1000), screenshots: shots.length };
    const screens = guide.steps.flatMap((s, i) => s.moments.map((m) => ({ step: i + 1, app: m.app, text: hider.hide(shotText(m.shot)) })));
    await writeJson(path.join(out, "screens.json"), screens);
    await writeJson(path.join(out, "report.json"), report); // written last: a report without it is ignored
    await this.updateRecording(recordingId, { reportId: id });
    return report;
  }

  async listReports() {
    const out = [];
    for (const id of (await fs.readdir(this.reports).catch(() => [])).filter((n) => ID.test(n)).sort().reverse()) {
      const r = await readJson(path.join(this.report(id), "report.json"));
      if (r) out.push({ id, title: r.title, createdAt: r.createdAt, steps: r.steps.length, seconds: r.seconds });
    }
    return out;
  }
  async readReport(id) {
    const report = await readJson(path.join(this.report(id), "report.json"));
    if (!report) throw new Error("That report could not be opened.");
    return report;
  }
  async picture(id, name) {
    if (!/^step-\d{1,3}\.jpg$/.test(name)) throw new Error("Unknown picture.");
    return `data:image/jpeg;base64,${(await fs.readFile(path.join(this.report(id), name))).toString("base64")}`;
  }
  async removePicture(id, name) {
    if (!/^step-\d{1,3}\.jpg$/.test(name)) throw new Error("Unknown picture.");
    const report = await this.readReport(id);
    for (const s of report.steps) if (s.picture === name) s.picture = null;
    await writeJson(path.join(this.report(id), "report.json"), report);
    await fs.rm(path.join(this.report(id), name), { force: true });
  }
  screens(id) { return readJson(path.join(this.report(id), "screens.json"), []); }
  chat(id) { return readJson(path.join(this.report(id), "chat.json"), []); }
  saveChat(id, messages) { return writeJson(path.join(this.report(id), "chat.json"), messages); }
}
