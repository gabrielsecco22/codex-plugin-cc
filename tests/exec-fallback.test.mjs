import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { installFakeCodex, buildEnv } from "./fake-codex-fixture.mjs";
import { initGitRepo, makeTempDir, run } from "./helpers.mjs";

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "plugins", "codex", "scripts", "codex-companion.mjs");

function fixture(behavior, extraEnv = {}) {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir, behavior);
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });
  const env = { ...buildEnv(binDir), CLAUDE_PLUGIN_DATA: makeTempDir("plugin-data-"), ...extraEnv };
  const statePath = path.join(binDir, "fake-codex-state.json");
  return {
    cc: (...args) => run("node", [SCRIPT, ...args], { cwd: repo, env }),
    lastExec: () => JSON.parse(fs.readFileSync(statePath, "utf8")).lastExec
  };
}

test("without an app-server a task runs through codex exec and reports the same fields", () => {
  const f = fixture("exec-only");
  const result = f.cc("task", "--json", "summarize the repo");
  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);

  assert.match(payload.rawOutput, /exec says: summarize the repo/);
  assert.equal(payload.threadId, "exec-thread-1");
  assert.deepEqual(payload.tokenUsage, { input: 900, cachedInput: 600, output: 40, reasoningOutput: 5, total: 940, contextWindow: null });
  assert.deepEqual(payload.failedCommands, [{ command: "npm test", exitCode: 3 }]);
  assert.equal(payload.commands.length, 2);
});

test("exec mode keeps the sandbox: read-only by default, workspace-write with --write", () => {
  const f = fixture("exec-only");
  f.cc("task", "x");
  assert.ok(f.lastExec().args.join(" ").includes('sandbox_mode="read-only"'), f.lastExec().args.join(" "));
  f.cc("task", "--write", "x");
  assert.ok(f.lastExec().args.join(" ").includes('sandbox_mode="workspace-write"'));
  assert.ok(f.lastExec().args.includes("--json"));
});

test("--resume-last continues the same exec thread", () => {
  const f = fixture("exec-only");
  const first = JSON.parse(f.cc("task", "--json", "first").stdout);
  const second = f.cc("task", "--json", "--resume-last", "and then");
  assert.equal(second.status, 0, second.stderr);
  const args = f.lastExec().args;
  assert.equal(args[1], "resume");
  assert.equal(args[2], first.threadId);
});

test("features that need the app-server say so instead of failing obscurely", () => {
  const f = fixture("exec-only");
  const approval = f.cc("task", "--background", "--approval", "on-request", "x");
  assert.notEqual(approval.status, 0);
  assert.match(approval.stderr, /app-server/);
  const fork = f.cc("task", "--fork", "thread-1", "x");
  assert.notEqual(fork.status, 0);
  assert.match(fork.stderr, /app-server/);
});

test("CODEX_COMPANION_MODE=exec forces exec even when an app-server exists", () => {
  const f = fixture("review-ok", { CODEX_COMPANION_MODE: "exec" });
  const payload = JSON.parse(f.cc("task", "--json", "hello").stdout);
  assert.match(payload.rawOutput, /exec says: hello/);
});

test("a failing exec run reports the error with its hint", () => {
  const f = fixture("exec-fails", { CODEX_COMPANION_MODE: "exec" });
  const result = f.cc("task", "x");
  assert.notEqual(result.status, 0);
  assert.match(result.stderr + result.stdout, /Unauthorized/);
  assert.match(result.stderr + result.stdout, /Hint: .*codex login/);
});

test("setup reports which runtime is in use and what it cannot do", () => {
  const full = JSON.parse(fixture("review-ok").cc("setup", "--json").stdout);
  assert.equal(full.compat.mode, "app-server");
  assert.deepEqual(
    Object.entries(full.compat.features).filter(([, on]) => !on),
    [],
    "every feature is available with an app-server"
  );

  const limited = JSON.parse(fixture("exec-only").cc("setup", "--json").stdout);
  assert.equal(limited.ready, true, "exec mode is still a usable setup");
  assert.equal(limited.compat.mode, "exec");
  assert.deepEqual(
    Object.entries(limited.compat.features)
      .filter(([, on]) => !on)
      .map(([name]) => name)
      .sort(),
    ["approvals", "cancelStopsCommands", "fork", "review", "steer"]
  );

  const text = fixture("exec-only").cc("setup").stdout;
  assert.match(text, /runtime: exec fallback/i);
  assert.match(text, /unavailable: .*review/);
});

test("exec arguments that a shell would interpret are refused, not passed on", async () => {
  const { runExecTurn } = await import("../plugins/codex/scripts/lib/codex-exec.mjs");
  const cwd = makeTempDir();
  for (const options of [
    { model: "gpt-5; touch pwned" },
    { model: "$(touch pwned)" },
    { model: "a b" },
    { effort: "high; echo x" },
    { resumeThreadId: "abc && del *" }
  ]) {
    await assert.rejects(runExecTurn(cwd, { prompt: "hi", ...options }), /Refusing|invalid/i, JSON.stringify(options));
  }
  assert.ok(!fs.existsSync(path.join(cwd, "pwned")));
  await assert.rejects(runExecTurn(path.join(makeTempDir(), "dir&calc"), { prompt: "hi" }), /Refusing|invalid/i);
});
