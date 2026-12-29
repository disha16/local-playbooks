import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createNameDetector } from "../src/names.js";

test("offline name detection looks in the app's model folder, not inside the app", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "lp-names-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await assert.rejects(createNameDetector({ allowDownload: false, cacheDir: dir }), (error) => {
    assert.ok(error.message.includes(dir), error.message);
    return true;
  });
});
