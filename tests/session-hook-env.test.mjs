import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { makeTempDir, run } from "./helpers.mjs";

const HOOK = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "plugins",
  "codex",
  "scripts",
  "session-lifecycle-hook.mjs"
);

function startSession(envFile, input) {
  return run("node", [HOOK, "SessionStart"], {
    cwd: path.dirname(envFile),
    env: { ...process.env, CLAUDE_ENV_FILE: envFile, CLAUDE_PLUGIN_DATA: "/tmp/plugin-data" },
    input: JSON.stringify({ hook_event_name: "SessionStart", ...input })
  });
}

function exportsOf(envFile) {
  return fs
    .readFileSync(envFile, "utf8")
    .split("\n")
    .filter((line) => line.startsWith("export "));
}

test("SessionStart fired again on resume or compaction does not grow the env file", () => {
  const envFile = path.join(makeTempDir(), "sessionstart-hook-1.sh");

  for (let i = 0; i < 5; i += 1) {
    const result = startSession(envFile, { session_id: "sess-1", transcript_path: "/tmp/t.jsonl" });
    assert.equal(result.status, 0, result.stderr);
  }

  const lines = exportsOf(envFile);
  assert.equal(lines.length, 3, `expected one export per variable, got ${lines.length}:\n${lines.join("\n")}`);
  assert.equal(new Set(lines).size, lines.length, "no duplicated lines");
});

test("a changed session id replaces the old value instead of stacking another export", () => {
  const envFile = path.join(makeTempDir(), "sessionstart-hook-1.sh");

  startSession(envFile, { session_id: "sess-1", transcript_path: "/tmp/t.jsonl" });
  startSession(envFile, { session_id: "sess-2", transcript_path: "/tmp/t.jsonl" });

  const lines = exportsOf(envFile);
  assert.equal(lines.filter((line) => line.includes("CODEX_COMPANION_SESSION_ID")).length, 1);
  assert.ok(lines.some((line) => line.includes("sess-2")));
  assert.ok(!lines.some((line) => line.includes("sess-1")));
});

test("lines that are not ours survive the rewrite", () => {
  const envFile = path.join(makeTempDir(), "sessionstart-hook-1.sh");
  fs.writeFileSync(envFile, "export OTHER_TOOL='keep me'\n");

  startSession(envFile, { session_id: "sess-1", transcript_path: "/tmp/t.jsonl" });
  startSession(envFile, { session_id: "sess-1", transcript_path: "/tmp/t.jsonl" });

  const content = fs.readFileSync(envFile, "utf8");
  assert.ok(content.includes("export OTHER_TOOL='keep me'"));
});
