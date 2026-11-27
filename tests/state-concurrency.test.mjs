import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { makeTempDir } from "./helpers.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WRITER = path.join(HERE, "state-writer.mjs");

function runWriter(workspace, id, rounds, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [WRITER, workspace, id, String(rounds)], { env, stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`writer ${id} exited ${code}: ${stderr}`))));
  });
}

test("jobs updated by many processes at once all keep their final state", async () => {
  const data = makeTempDir("state-concurrency-data-");
  const workspace = makeTempDir("state-concurrency-ws-");
  const env = { ...process.env, CLAUDE_PLUGIN_DATA: data };
  const ids = Array.from({ length: 16 }, (_, index) => `job-${index}`);

  await Promise.all(ids.map((id) => runWriter(workspace, id, 6, env)));

  process.env.CLAUDE_PLUGIN_DATA = data;
  const { listJobs } = await import("../plugins/codex/scripts/lib/state.mjs");
  const jobs = listJobs(workspace);
  assert.deepEqual(jobs.map((job) => job.id).sort(), [...ids].sort(), "no job was lost");
  const unfinished = jobs.filter((job) => job.status !== "completed" || job.phase !== "done").map((job) => job.id);
  assert.deepEqual(unfinished, [], "no final update was overwritten by a stale write");
});

test("state.json is replaced atomically, never left half-written", async () => {
  const data = makeTempDir("state-atomic-data-");
  const workspace = makeTempDir("state-atomic-ws-");
  process.env.CLAUDE_PLUGIN_DATA = data;
  const { upsertJob, resolveStateFile } = await import("../plugins/codex/scripts/lib/state.mjs");
  for (let index = 0; index < 40; index += 1) {
    upsertJob(workspace, { id: `job-${index}`, status: "completed", summary: "x".repeat(2000) });
  }
  const stateDir = path.dirname(resolveStateFile(workspace));
  assert.deepEqual(
    fs.readdirSync(stateDir).filter((name) => name.endsWith(".tmp")),
    [],
    "no temporary file is left behind"
  );
  assert.doesNotThrow(() => JSON.parse(fs.readFileSync(resolveStateFile(workspace), "utf8")));
});

test("a stale lock left by a crashed process does not block updates", async () => {
  const data = makeTempDir("state-stale-data-");
  const workspace = makeTempDir("state-stale-ws-");
  process.env.CLAUDE_PLUGIN_DATA = data;
  const { upsertJob, resolveStateFile, listJobs } = await import("../plugins/codex/scripts/lib/state.mjs");
  upsertJob(workspace, { id: "first", status: "queued" });
  const lockDir = path.join(path.dirname(resolveStateFile(workspace)), "state.lock");
  fs.mkdirSync(lockDir);
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(lockDir, old, old);

  upsertJob(workspace, { id: "second", status: "queued" });
  assert.deepEqual(listJobs(workspace).map((job) => job.id).sort(), ["first", "second"]);
});
