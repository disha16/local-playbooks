import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { redact } from "../src/redact.js";
import { redactNames, findPrivatePhrases } from "../src/names.js";
import { createHider } from "../src/recording/hide.js";
import { shotText, toMoments } from "../src/recording/moments.js";
import { toActions, writeSteps, parseJson, isBacked } from "../src/recording/steps.js";
import { tableOf, tableLines } from "../src/recording/tables.js";
import { lineChanges, sayChange, keepsChanges } from "../src/recording/changes.js";
import { askReport } from "../src/recording/chat.js";
import { Store } from "../src/recording/store.js";
import { ScreenRecorder } from "../src/recording/recorder.js";
import { isSilent } from "../src/speech.js";
import { createOllamaEngine } from "../src/llm/endpoint.js";

const detector = (...found) => async (text) => found.filter(([w]) => text.includes(w)).map(([word, entity_group]) => ({ word, entity_group, score: 0.99 }));
const detector0 = (word, entity_group) => async () => [{ word, entity_group, score: 0.99 }];
const line = (t, y = 0.1) => { let at = 0; const w = t.split(" ").map((word) => { const s = at; at += word.length + 1; return { s, e: s + word.length, b: [s / 100, y, word.length / 100, 0.02] }; }); return { t, b: [0, y, t.length / 100, 0.02], w }; };
const shot = (i, app, texts, extra = {}) => ({ i, time: i * 1000, app, bundle: app, window: `${app} window`, file: `0000${i}.jpg`, width: 100, height: 100, keys: 0, lines: texts.map((t, n) => line(t, 0.1 + n * 0.1)), ...extra });

test("a found name never changes part of another word", async () => {
  assert.equal((await redactNames("Local Playbooks. Al called.", detector(["Al", "private_person"]))).text, "Local Playbooks. [NAME] called.");
  assert.equal((await redactNames("Local Playbooks", detector(["Loc", "private_person"]))).text, "Local Playbooks");
});
test("part of a name hides the whole name", async () => {
  assert.equal((await redactNames("Call Gonzalez now", detector(["Gonz", "private_person"]))).text, "Call [NAME] now");
});
test("an address is hidden even when the model returns different punctuation", async () => {
  assert.doesNotMatch((await redactNames("Address: 42 Lakeview Terrace, Springfield, IL 62704", detector0("Lakeview Terrace, Springfield IL", "private_address"))).text, /Lakeview|Springfield/);
  assert.doesNotMatch((await redactNames("Lakeview Terrace / Springfield", detector0("Lakeview Terrace Springfield", "private_address"))).text, /Lakeview|Springfield/);
});
test("procedure codes are kept but ZIP codes are hidden", async () => {
  const found = await findPrivatePhrases("CPT 72148\nSpringfield 62704", detector(["48", "private_address"], ["72148", "private_address"], ["62704", "private_address"]));
  assert.deepEqual([...found.keys()], ["62704"]);
});
test("coordinates, mobile numbers and emails are hidden", () => {
  for (const t of ["12.971600, 77.594600", "12.9716° N, 77.5946° E", "+91 98765 43210", "9876543210", "+44 20 7946 0958", "(555) 123-4567", "a.b@example.com"])
    assert.doesNotMatch(redact(`x ${t} y`).text, /\d{3}|@/, t);
  assert.equal(redact("Version 1.25, total 48.50").text, "Version 1.25, total 48.50");
});
test("the same details are covered in the picture and the text", async () => {
  const hider = await createHider({ texts: ["Patient Maria Gonzalez"], detect: detector(["Maria Gonzalez", "private_person"]) });
  assert.equal(hider.hide("Hello Gonzalez\nMaria Gonzalez"), "Hello [NAME]\n[NAME]");
  assert.equal(hider.boxes([line("Patient Maria Gonzalez here")]).length, 2);
});
test("typing on one window is one moment; clicks and switches start new ones", () => {
  const m = toMoments([shot(1, "Form", ["Name"]), shot(2, "Form", ["Name", "Ann"], { keys: 5 }), shot(3, "Form", ["Name", "Submit"], { click: [0.02, 0.21] }), shot(4, "Form", ["Done"]), shot(5, "Sheet", ["Row"], { keys: 4 })]);
  assert.deepEqual(m.map((x) => [x.app, x.clicked, x.keys]), [["Form", "", 5], ["Form", "Submit", 0], ["Form", "", 0], ["Sheet", "", 4]]);
  assert.deepEqual(toActions(m).map((a) => a.moments.length), [1, 2, 1]);
});
test("long recordings are shortened to the limit", () => {
  assert.equal(toMoments(Array.from({ length: 200 }, (_, i) => shot(i + 1, `App${i % 2}`, [`t${i}`])), { maxMoments: 40 }).length, 40);
});
test("invented step numbers are ignored and skipped steps are filled from the recording", async () => {
  const moments = toMoments([shot(1, "Form", ["Submit"], { click: [0.02, 0.11] }), shot(2, "Sheet", ["Row"], { keys: 9 })]);
  const engine = { maxInputChars: 18000, complete: async (_s, p) => p.includes("Steps that were recorded") ? "not json" : '{"step_1":{"action":"Select Submit","detail":""},"step_9":{"action":"Call the bank","detail":""}}' };
  const guide = await writeSteps({ moments, engine });
  assert.deepEqual(guide.steps.map((s) => s.action), ["Click “Submit”", "Fill in the details in Sheet window"]);
});
test("AI answers wrapped in extra text are still read", () => {
  assert.deepEqual(parseJson('Sure:\n```json\n{"a":1}\n```'), { a: 1 });
  assert.throws(() => parseJson("no"), /usable/);
});
test("report and chat never pass private details to the AI", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "lp-rec-")); t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const { default: sharp } = await import("sharp");
  const store = new Store(dir), rec = await store.newRecording("Help Maria Gonzalez");
  await sharp({ create: { width: 100, height: 100, channels: 3, background: "#fff" } }).jpeg().toFile(path.join(rec.folder, "00001.jpg"));
  await fs.writeFile(path.join(rec.folder, "shots.jsonl"), JSON.stringify(shot(1, "Chart", ["Maria Gonzalez", "Phone 9876543210", "Save"], { click: [0.02, 0.31] })) + '\n{"cut off');
  assert.equal((await store.waiting()).count, 1);
  const seen = [];
  const engine = { name: "test", maxInputChars: 18000, complete: async (s, p) => { seen.push(s + p); return p.includes("Steps that were") ? '{"title":"Save","summary":"Saved.","decisions":[],"open_items":[]}' : '{"step_1":{"action":"Select Save","detail":""}}'; } };
  const report = await store.createReport({ recordingId: rec.id, detect: detector(["Maria Gonzalez", "private_person"]), engine });
  await askReport({ report, screens: await store.screens(report.id), question: "What phone number?", engine });
  const hidden = await askReport({ report, screens: await store.screens(report.id), question: "What phone number did I see?", engine: { complete: async () => "That wasn't captured in the recording." } });
  assert.match(hidden, /step 1 .*hidden for privacy/);
  assert.equal(seen.length, 3);
  assert.doesNotMatch(seen.join("\n") + JSON.stringify(report), /Maria|Gonzalez|9876543210/);
  const px = await sharp(path.join(store.report(report.id), "step-1.jpg")).extract({ left: 3, top: 11, width: 1, height: 1 }).raw().toBuffer();
  assert.ok(px[0] < 90, "the name is covered in the picture");
  assert.equal(await store.waiting(), null);
  assert.equal((await store.listReports()).length, 1);
  await assert.rejects(async () => store.readReport("../../etc"), /Unknown/);
  await assert.rejects(() => store.picture(report.id, "../screens.json"), /Unknown/);
  await store.removePicture(report.id, "step-1.jpg");
  assert.equal((await store.readReport(report.id)).steps[0].picture, null);
});
test("recorder reports readiness, counts, permission problems and crashes", async () => {
  const make = () => Object.assign(new EventEmitter(), { stdout: new PassThrough(), kill() { this.stdout.write('{"event":"done","count":3}\n'); setImmediate(() => { this.emit("exit", 0); this.emit("close"); }); } });
  let child; const updates = [], r = new ScreenRecorder({ binary: "x", spawnProcess: () => (child = make()), onUpdate: (u) => updates.push(u) });
  const starting = r.start("/tmp/x"); child.stdout.write('{"event":"ready"}\n{"event":"shot","count":2}\n'); await starting;
  await new Promise(setImmediate); assert.equal(r.count, 2); assert.equal(await r.stop(), 3); assert.equal(r.state, "stopped");
  const denied = r.start("/tmp/x"); child.stdout.write('{"event":"error","error":"permission"}\n'); await assert.rejects(denied, /SCREEN_PERMISSION/); child.emit("exit", 3);
  const again = r.start("/tmp/x"); child.stdout.write('{"event":"ready"}\n'); await again; child.emit("exit", 1);
  assert.match(updates.at(-1).problem, /unexpectedly/);
});
test("Ollama is asked for a reading limit big enough for the prompt", async (t) => {
  const real = globalThis.fetch; t.after(() => { globalThis.fetch = real; });
  let call; globalThis.fetch = async (url, o) => { call = { url, body: JSON.parse(o.body) }; return new Response(JSON.stringify({ message: { content: "OK" } })); };
  assert.equal(await createOllamaEngine({ url: "http://localhost:11434/v1", model: "m" }).complete("s", "u", { schema: { type: "object" } }), "OK");
  assert.equal(call.url, "http://localhost:11434/api/chat"); assert.equal(call.body.options.num_ctx, 8192); assert.deepEqual(call.body.format, { type: "object" });
});
test("silence is not turned into words", () => {
  assert.equal(isSilent(new Float32Array(16000)), true);
  assert.equal(isSilent(Float32Array.from({ length: 16000 }, (_, i) => 0.1 * Math.sin(i / 10))), false);
});
test("steps the recording does not back up are replaced", async () => {
  const moments = toMoments([shot(1, "TextEdit", ["Prior authorization tracker", "Status: Sent, pending review"])]);
  const engine = { maxInputChars: 18000, complete: async (_s, p) => p.includes("Steps that were recorded") ? '{"title":"Order printer paper","summary":"Confirmed the supplier order for printer paper.","decisions":[],"open_items":[]}' : '{"step_1":{"action":"Fill in the new order form in Supplier orders","detail":"Enter the item (printer paper) and the quantity (12)."}}' };
  const guide = await writeSteps({ moments, engine });
  assert.doesNotMatch(JSON.stringify([guide.title, guide.summary, guide.steps.map((s) => [s.action, s.detail])]), /printer|order|Supplier/);
  assert.match(guide.steps[0].detail, /Status: Sent/);
  assert.equal(isBacked("Update the status to Sent", "Status: Sent"), true);
});
test("a step never claims something was sent unless a button for it was clicked", async () => {
  const moments = toMoments([shot(1, "TextEdit", ["Not ready yet"], { click: [0.9, 0.9] }), shot(2, "TextEdit", ["All ready today"], { click: [0.9, 0.9] })]);
  const engine = { maxInputChars: 18000, complete: async (_s, p) => p.includes("Steps that were recorded") ? "{}" : '{"step_1":{"action":"Open TextEdit window","detail":""},"step_2":{"action":"Send TextEdit window","detail":""}}' };
  assert.deepEqual((await writeSteps({ moments, engine })).steps.map((s) => s.action), ["Open TextEdit window", "Update TextEdit window"]);
});
test("a change made to a window seen earlier is written down, not just the window's name", async () => {
  const moments = toMoments([shot(1, "Log", ["Supply request log", "Status: New"]), shot(2, "Mail", ["Inbox today"]), shot(3, "Log", ["Supply request log", "Status: Approved"])]);
  const name = moments[2].window;
  const engine = { maxInputChars: 18000, complete: async (_s, p) => p.includes("Steps that were recorded") ? "{}" : JSON.stringify({ step_3: { action: name, detail: name } }) };
  const last = (await writeSteps({ moments, engine })).steps.at(-1);
  assert.equal(last.action, "Change Status from “New” to “Approved”");
});
const say = (a, b, o) => lineChanges(shot(1, "Log", a), shot(2, "Log", b), o).map(sayChange);
test("edits are read off the screen exactly", () => {
  assert.deepEqual(say(["Log book", "Status: New"], ["Log book", "Status: Approved", "Delivery: Thursday"]), ["Change Status from “New” to “Approved”", "Add “Delivery: Thursday”"]);
  assert.deepEqual(say(["New request", "Procedure code"], ["New request", "Procedure code 72148"]), ["Enter “72148” in Procedure code"]);
  assert.deepEqual(say(["Log book", "Boxes: 10"], ["Log book", "Boxes: 11"]), ["Change Boxes from “10” to “11”"]);
  assert.deepEqual(say(["Log book", "Total 10.5"], ["Log book", "Total 105"], { keyed: true }), ["Change Total from “10.5” to “105”"]);
});
test("stray marks, new pages and text that appears by itself are not edits", () => {
  assert.deepEqual(say(["Log book", "Status: New"], ["Log book ~", "Status: New."]), []);
  assert.deepEqual(say(["Inbox", "Hello", "Lunch"], ["Settings", "Theme", "Sound"]), []);
  assert.deepEqual(say(["News", "Weather"], ["News", "Weather", "Breaking story"]), []);
  assert.deepEqual(say(["News", "Weather"], ["News", "Weather", "Relaunc... :"]), []);
  const under = shot(2, "Log", ["News", "Notes"]);
  under.lines.push(line("Call back", 0.24));
  assert.deepEqual(lineChanges(shot(1, "Log", ["News", "Notes"]), under, { typed: true }).map(sayChange), ["Enter “Call back” in Notes"]);
});
test("private details in an edit stay hidden", async () => {
  assert.equal(sayChange({ before: "Patient: [NAME]", after: "Patient: [NAME]", label: "" }), "Update Patient");
  assert.equal(sayChange({ before: "Patient name", after: "Patient name [NAME]", label: "" }), "Enter the name in Patient name");
});
test("edits keep their exact wording if the AI writes nothing, and clicking into the field is not a separate step", async () => {
  const moments = toMoments([shot(1, "Log", ["Log book", "Status: New"]), shot(2, "Mail", ["Inbox"]), shot(3, "Log", ["Log book", "Status: New"], { click: [0.03, 0.21] }), shot(4, "Log", ["Log book", "Status: Approved"], { keys: 8 })]);
  const asked = [];
  const engine = { maxInputChars: 18000, complete: async (_s, p) => { asked.push(p); return "{}"; } };
  const guide = await writeSteps({ moments, engine });
  assert.equal(guide.steps.length, 3);
  assert.equal(guide.steps[2].action, "Change Status from “New” to “Approved”");
  assert.match(asked.join("\n"), /- Change Status from “New” to “Approved”/);
});
test("the AI's wording of an edit is used only when every value is right", async () => {
  const moments = toMoments([shot(1, "Log", ["Log book", "Status: New", "Boxes: 10"]), shot(2, "Log", ["Log book", "Status: Approved", "Boxes: 10"], { keys: 8 })]);
  const write = async (action, detail = "") => (await writeSteps({ moments, engine: { maxInputChars: 18000, complete: async (_s, p) => p.includes("Steps that were recorded") ? "{}" : JSON.stringify({ step_1: { action, detail } }) } })).steps[0].action;
  const fixed = "Change Status from “New” to “Approved”";
  assert.equal(await write("Approve the log by changing Status from New to Approved"), "Approve the log by changing Status from New to Approved");
  for (const wrong of ["Change Status to Rejected", "Change Status from Approved to New", "Change Status from New to Approved for 12 boxes", "Send the log with Status from New to Approved", "Open the log"]) assert.equal(await write(wrong), fixed, wrong);
  assert.equal(keepsChanges("Enter the name in Patient", [{ before: "Patient", after: "Patient [NAME]", label: "" }], "Patient [NAME]"), true);
});
test("the AI gets the text of each screenshot and what changed in it, without half-typed text", async () => {
  const moments = toMoments([shot(1, "Log", ["Log book", "Status: New", "Boxes: 10"]), shot(2, "Log", ["Log book", "Status: Appr", "Boxes: 10"], { keys: 4 }), shot(3, "Log", ["Log book", "Status: Approved", "Boxes: 10"], { keys: 4 }),
    shot(4, "Log", ["Log book", "Status: Approved", "Boxes: 12"], { keys: 2 })]);
  let sent = "";
  await writeSteps({ moments, engine: { maxInputChars: 18000, complete: async (_s, p) => { sent ||= p; return "{}"; } } });
  assert.match(sent, /Screenshot 1 of 3:\n {2}Text: Log book \| Status: New \| Boxes: 10/);
  assert.match(sent, /Screenshot 2 of 3:\n {2}Changed since the screenshot before: Change Status from “New” to “Approved”\n {2}Text: Log book/);
  assert.match(sent, /Screenshot 3 of 3:\n {2}Changed since the screenshot before: Change Boxes from “10” to “12”/);
  assert.doesNotMatch(sent, /Appr\b/);
});
test("the AI cannot claim a click or copy the description into a step", async () => {
  const moments = toMoments([shot(1, "Chrome", ["Ask Gemini", "Episodes"]), shot(2, "Mail", ["Submit request"], { click: [0.03, 0.11] })]);
  const engine = { maxInputChars: 18000, complete: async (_s, p) => p.includes("Steps that were recorded") ? "{}" : JSON.stringify({ step_1: { action: "Click the Ask Gemini button", detail: "Approve the supply request from the recipient." }, step_2: { action: "Click the other button", detail: "" } }) };
  const { steps } = await writeSteps({ moments, description: "Approving a supply request from the recipient", engine });
  assert.match(steps[0].action, /^Go to/);
  assert.doesNotMatch(steps[0].detail, /supply/);
  assert.equal(steps[1].action, "Click “Submit request”");
});
test("clicks on nothing readable do not repeat the same step", async () => {
  const far = { click: [0.9, 0.95] };
  const moments = toMoments([shot(1, "Chrome", ["Episodes one"]), shot(2, "Chrome", ["Episodes one", "Trailer"], far), shot(3, "Chrome", ["Episodes one", "Cast list"], far)]);
  const engine = { maxInputChars: 18000, complete: async (_s, p) => p.includes("Steps that were recorded") ? "{}" : JSON.stringify(Object.fromEntries([1, 2, 3].map((n) => [`step_${n}`, { action: "Open Chrome window", detail: "" }]))) };
  const guide = await writeSteps({ moments, engine });
  assert.equal(guide.steps.length, 1);
  assert.equal(guide.steps[0].moments.length, 3);
});
// A sheet as it is read off a picture: columns 0.15 apart, words with their own boxes.
const sheet = (i, rows, extra = {}) => ({ ...shot(i, "Excel", []), width: 1400, height: 900, lines: rows.flatMap((r, y) => r.map((t, x) => {
  let at = 0; const top = 0.3 + y * 0.03;
  const w = t.split(" ").map((word) => { const s = at; at += word.length + 1; return { s, e: s + word.length, b: [0.05 + x * 0.15 + s * 0.006, top, word.length * 0.006, 0.014] }; });
  return { t, b: [0.05 + x * 0.15, top, t.length * 0.006, 0.014], w };
}).filter((l) => l.t)), ...extra });
const HEAD = ["Reference", "MRN", "Procedure", "Status"];
const ROWS = [HEAD, ["PA-20391", "448812", "CT chest", "Approved"], ["PA-20417", "559923", "MRI lumbar", "New"]];
const edited = (r, c, value) => ROWS.map((row, y) => row.map((v, x) => (y === r && x === c ? value : v)));
test("a table on a picture is read into rows and columns", () => {
  assert.deepEqual(tableLines(tableOf(sheet(1, ROWS))), ["| Reference | MRN | Procedure | Status |", "| --- | --- | --- | --- |", "| PA-20391 | 448812 | CT chest | Approved |", "| PA-20417 | 559923 | MRI lumbar | New |"]);
  assert.equal(tableOf(shot(1, "Log", ["Dear team", "Please review the request", "Thanks"])), null);
});
test("an edited cell is named by its heading and row", () => {
  const said = (a, b) => lineChanges(sheet(1, a), sheet(2, b), { typed: true }).map(sayChange);
  assert.deepEqual(said(ROWS, edited(2, 3, "Pending")), ["Change Status from “New” to “Pending” for PA-20417"]);
  assert.deepEqual(said(ROWS, [...ROWS, ["PA-20433", "661034", "X-ray knee", "New"]]), ["Add a row with Reference: PA-20433, MRN: 661034, Procedure: X-ray knee, Status: New"]);
  assert.deepEqual(said(ROWS, edited(2, 3, "")), [], "text that could not be read is not a cleared cell");
  assert.deepEqual(said(ROWS, [HEAD, ["PA-30001", "111222", "Ultrasound", "Closed"], ["PA-30002", "333444", "Biopsy", "Denied"]]), [], "scrolling is not editing");
});
test("the app's own table is used when shared, and is not needed", () => {
  const own = (i, rows) => sheet(i, ROWS, { tables: [{ b: [0, 0.2, 1, 0.5], rows: [["A", "B", "C", "D"], ...rows] }] });
  assert.deepEqual(lineChanges(own(1, ROWS), own(2, edited(1, 3, "Denied"))).map(sayChange), ["Change Status from “Approved” to “Denied” for PA-20391"]);
  assert.deepEqual(lineChanges(own(1, ROWS), own(2, edited(1, 3, ""))).map(sayChange), ["Clear Status for PA-20391"]);
});
test("a number that is private only because of its column heading is hidden", async () => {
  const hider = await createHider({ texts: [], cells: ["Reference: PA-20417", "MRN: 559923"] });
  assert.equal(hider.hide("| PA-20417 | 559923 | MRI lumbar |"), "| PA-20417 | [ID] | MRI lumbar |");
});
test("the name of a clicked button comes from the app when it is shared", () => {
  const [m] = toMoments([shot(1, "Form", ["Something else"], { click: [0.02, 0.11], target: { role: "AXButton", name: "Submit request" } })]);
  assert.equal(m.clicked, "Submit request");
});
// A page in a notes app: a side list on the left, a title that shows a hint while empty.
const page = (i, title, list, extra = {}) => ({ ...shot(i, "Chrome", [], extra), window: `Notes · ${extra.tab || "Untitled page"} - Docs`,
  lines: [line("Relaunch to update"), line("3", 0.03), ...[...list, "New page"].map((t, n) => line(t, 0.25 + n * 0.04)), ...(title ? [title] : ["Add page", "title"]).map((t, n) => ({ ...line(t), b: [0.54, 0.22 + n * 0.05, 0.2, 0.04] }))] });
test("one-character names are caught, even when typed just before the next click", async () => {
  const click = (n) => ({ click: [0.03, 0.26 + n * 0.04] });
  const moments = toMoments([page(1, "", ["Untitled page"]), page(2, "1", ["Untitled page"], { keys: 1 }), page(3, "1", ["Untitled page"], click(1)),
    page(4, "", ["1", "Untitled page"], { keys: 1 }), page(5, "2", ["1", "Untitled page"], click(2)), page(6, "3", ["1", "2", "Untitled page"], { keys: 1 }), page(7, "3", ["1", "2", "3"], { tab: "3" })]);
  const { steps } = await writeSteps({ moments, engine: { maxInputChars: 18000, complete: async () => "{}" } });
  assert.deepEqual(steps.map((s) => s.action), ["Enter “1” in Add page title", "Click “New page”", "Enter “2” in Add page title", "Click “New page”", "Enter “3” in Add page title"]);
});
test("a changed page title is a rename, but opening another page is not", () => {
  const said = (a, b) => toMoments([a, b]).flatMap((m) => m.changes).map(sayChange);
  assert.deepEqual(said(page(1, "", ["Untitled page"]), page(2, "Budget", ["Budget"], { tab: "Budget" })), ["Rename “Untitled page” to “Budget”"]);
  assert.deepEqual(said(page(1, "", ["Plan", "Untitled page"]), page(2, "Plan", ["Plan", "Untitled page"], { tab: "Plan" })), []);
});
test("text in a terminal is not a button", () => {
  const [m] = toMoments([{ ...shot(1, "Terminal", ["unzip app"], { click: [0.02, 0.11] }), bundle: "com.apple.Terminal" }]);
  assert.equal(m.clicked, "");
});
test("both halves of a name written surname first are hidden", async () => {
  const detect = async (t) => (t.includes("Okafor") ? [{ entity_group: "private_person", word: "Okafor", score: 0.9 }] : []);
  const hider = await createHider({ texts: ["Okafor, Chidi", "Hello Chidi", "Okafor, Patient", "Status: Sent, Pending"], detect });
  assert.ok(!/Chidi|Okafor/.test(hider.hide("Okafor, Chidi\nHello Chidi")));
  assert.equal(hider.hide("Patient: new\nStatus: Sent, Pending"), "Patient: new\nStatus: Sent, Pending");
});
test("single characters stay in the screen text", () => {
  assert.deepEqual(shotText(shot(1, "Chrome", ["Pages", "1", "•"])).split("\n"), ["Pages", "1"]);
});
test("a surname-first name is hidden even when the model finds neither half, in text and pictures", async () => {
  const texts = ["Okafor, Chidi", "Patient: De La Cruz, Maria", "DELGADO, ROSA 04/12", "Status: Sent, Pending", "Delivery: Thursday, front desk", "Chrome, Safari"];
  const hider = await createHider({ texts, detect: async () => [] });
  assert.ok(!/Okafor|Chidi|Cruz|Maria|DELGADO|ROSA/.test(hider.hide(texts.slice(0, 3).join("\n"))));
  assert.equal(hider.hide(texts.slice(3).join("\n")), texts.slice(3).join("\n"));
  assert.equal(hider.boxes([{ t: "Okafor, Chidi", w: [{ s: 0, e: 6, b: [0, 0, 0.1, 0.1] }, { s: 7, e: 12, b: [0.1, 0, 0.1, 0.1] }] }]).length, 2);
});
test("a name missed in the whole text is caught when its line is checked alone", async () => {
  const detect = async (t) => (t.includes("\n") ? [] : t.includes("Omar") ? [{ entity_group: "private_person", word: "Omar", score: 0.95 }] : t === "Status: Approved" ? [{ entity_group: "private_date", word: "Approved", score: 0.95 }] : t.includes("Plan") ? [{ entity_group: "private_person", word: "Plan", score: 0.6 }] : []);
  const hider = await createHider({ texts: ["Call Omar today", "Status: Approved", "Plan"], detect });
  assert.equal(hider.hide("Call Omar today\nStatus: Approved\nPlan"), "Call [NAME] today\nStatus: Approved\nPlan");
});
test("a plain title and summary survive, and rules are never made up from one recording", async () => {
  const sheetAt = (i, status, extra) => sheet(i, [["Reference", "Procedure", "Status"], ["PA-1", "MRI", status], ["PA-2", "CT", "Denied"]], extra);
  const moments = toMoments([sheetAt(1, "New"), sheetAt(2, "Pending", { keys: 8 })]);
  const run = (reply) => writeSteps({ moments, engine: { maxInputChars: 18000, complete: async (_s, p) => (p.includes("Steps that were recorded") ? JSON.stringify(reply) : "{}") } });
  const good = await run({ title: "Update status", summary: "Updated the status for one ticket.", decisions: ["If the status is New, change it to Pending"], open_items: [] });
  assert.deepEqual([good.title, good.summary, good.decisions], ["Update status", "Updated the status for one ticket.", []]);
  const bad = await run({ title: "Order printer paper", summary: "Ordered printer paper from the supplier.", open_items: [] });
  assert.ok(!/printer/.test(bad.title + bad.summary)); assert.ok(bad.title.startsWith("Update ")); assert.match(bad.summary, /Pending/);
});
test("a missing space is not a change", () => {
  const rows = (status, desk) => [["Reference", "Procedure", "Status", "Desk"], ["PA-1", "MRI", status, "Desk 1"], ["PA-2", "CT", "Denied", desk]];
  const [a, b] = [sheet(1, rows("New", "Desk 4")), sheet(2, rows("Approved", "Desk4"), { keys: 9 })];
  assert.deepEqual(lineChanges(a, b, { typed: true }).map(sayChange), ["Change Status from “New” to “Approved” for PA-1"]);
});
test("an explanation under a click cannot add an instruction, and an edit is not called opening", async () => {
  const run = async (moments, action, detail) => (await writeSteps({ moments, engine: { maxInputChars: 18000, complete: async (_s, p) => (p.includes("Steps that were recorded") ? "{}" : JSON.stringify({ step_1: { action, detail }, step_2: { action, detail } })) } })).steps;
  const [click] = await run(toMoments([shot(1, "Excel", ["Home", "Open the workbook data"], { click: [0.02, 0.11] })]), "Click Home", "Open the workbook data in Excel.");
  assert.equal(click.detail, "");
  const edit = (await run(toMoments([shot(1, "Notes", ["Log", "Status: New", "Desk: One"]), shot(2, "Notes", ["Log", "Status: Approved", "Desk: Two"], { keys: 9 })]), "Open Notes", "Change Status from New to Approved and Desk from One to Two.")).at(-1);
  assert.ok(!/^Open/.test(edit.action));
});
