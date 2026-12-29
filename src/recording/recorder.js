// Starts and stops the Mac screenshot recorder (recorder/main.swift).
import { spawn } from "node:child_process";

export const RECORDER_NAME = "playbooks-recorder";

export class ScreenRecorder {
  constructor({ binary, exclude = [], interval = 1, onUpdate = () => {}, spawnProcess = spawn }) {
    Object.assign(this, { binary, exclude, interval, onUpdate, spawnProcess });
    this.child = null; this.state = "stopped"; this.count = 0;
  }
  set(state, extra = {}) { this.state = state; this.onUpdate({ state, count: this.count, ...extra }); }
  start(folder) {
    if (this.child) throw new Error("Already recording.");
    this.count = 0;
    const child = this.spawnProcess(this.binary, ["record", "--out", folder, "--interval", String(this.interval), "--exclude", this.exclude.join(",")],
      { stdio: ["ignore", "pipe", "ignore"] });
    this.child = child;
    this.set("starting");
    return new Promise((resolve, reject) => {
      let pending = "", ready = false;
      const fail = (message) => { if (!ready) reject(new Error(message)); };
      child.stdout.on("data", (chunk) => {
        pending += chunk;
        const lines = pending.split("\n"); pending = lines.pop();
        for (const line of lines) {
          let m; try { m = JSON.parse(line); } catch { continue; }
          if (m.event === "ready") { ready = true; this.set("recording"); resolve(); }
          else if (m.event === "shot") { this.count = m.count; if (this.state === "recording") this.set("recording"); }
          else if (m.event === "status" && this.state === "recording") this.set("recording", { status: m.status });
          else if (m.event === "done") this.count = m.count;
          else if (m.event === "error") fail(m.error === "permission" ? "SCREEN_PERMISSION" : "The recording folder could not be created.");
        }
      });
      child.once("error", () => { this.child = null; this.set("stopped"); fail("The recorder could not start. Reinstall the app."); });
      child.once("exit", (code) => {
        const unexpected = this.child === child && ready;
        if (this.child === child) this.child = null;
        this.set("stopped", unexpected ? { problem: "Recording stopped unexpectedly. What was recorded so far is saved." } : {});
        fail("The recorder stopped before it was ready.");
      });
    });
  }
  stop() {
    const child = this.child;
    if (!child) return Promise.resolve(this.count);
    this.child = null; this.set("stopping");
    return new Promise((resolve) => {
      // Reading the text on the last few screenshots can take a moment.
      const timer = setTimeout(() => child.kill("SIGKILL"), 20000);
      child.once("close", () => { clearTimeout(timer); resolve(this.count); });
      child.kill("SIGTERM");
    });
  }
}
