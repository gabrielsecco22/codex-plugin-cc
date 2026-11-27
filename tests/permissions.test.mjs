import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { installFakeCodex, buildEnv } from "./fake-codex-fixture.mjs";
import { initGitRepo, makeTempDir, run } from "./helpers.mjs";

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "plugins", "codex", "scripts", "codex-companion.mjs");

function fixture(behavior = "review-ok") {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir, behavior);
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });
  const env = { ...buildEnv(binDir), CLAUDE_PLUGIN_DATA: makeTempDir("plugin-data-") };
  const statePath = path.join(binDir, "fake-codex-state.json");
  return { repo, env, lastThreadStart: () => JSON.parse(fs.readFileSync(statePath, "utf8")).lastThreadStart };
}

function task(f, args) {
  return run("node", [SCRIPT, "task", ...args], { cwd: f.repo, env: f.env });
}

test("a task is read-only with approvals off by default", () => {
  const f = fixture();
  const result = task(f, ["inspect the repo"]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(f.lastThreadStart().sandbox, "read-only");
  assert.equal(f.lastThreadStart().approvalPolicy, "never");
});

test("--write keeps meaning workspace-write", () => {
  const f = fixture();
  assert.equal(task(f, ["--write", "fix it"]).status, 0);
  assert.equal(f.lastThreadStart().sandbox, "workspace-write");
});

test("--sandbox selects the sandbox mode, and full access is flagged in the output", () => {
  const f = fixture();
  const result = task(f, ["--sandbox", "danger-full-access", "install deps"]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(f.lastThreadStart().sandbox, "danger-full-access");
  assert.match(result.stderr + result.stdout, /danger-full-access/);
});

test("--sandbox and --write must agree", () => {
  const f = fixture();
  assert.equal(task(f, ["--sandbox", "workspace-write", "--write", "x"]).status, 0);
  const clash = task(f, ["--sandbox", "read-only", "--write", "x"]);
  assert.notEqual(clash.status, 0);
  assert.match(clash.stderr, /--write/);
});

test("an unknown sandbox is rejected with the valid values", () => {
  const f = fixture();
  const result = task(f, ["--sandbox", "yolo", "x"]);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /read-only, workspace-write, danger-full-access/);
});

test("--approval validates against what the app-server still accepts", () => {
  const f = fixture();
  const untrusted = task(f, ["--background", "--approval", "untrusted", "x"]);
  assert.notEqual(untrusted.status, 0);
  assert.match(untrusted.stderr, /no longer supported/);
  const bogus = task(f, ["--background", "--approval", "sometimes", "x"]);
  assert.notEqual(bogus.status, 0);
  assert.match(bogus.stderr, /never, on-request, on-failure/);
});

test("approvals need a background job because nobody is there to answer a foreground one", () => {
  const f = fixture();
  const result = task(f, ["--approval", "on-request", "x"]);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /--background/);
});
