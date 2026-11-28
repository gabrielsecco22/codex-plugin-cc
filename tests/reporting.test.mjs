import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { installFakeCodex, buildEnv } from "./fake-codex-fixture.mjs";
import { initGitRepo, makeTempDir, run } from "./helpers.mjs";

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "plugins", "codex", "scripts", "codex-companion.mjs");

function fixture(behavior) {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir, behavior);
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });
  const env = { ...buildEnv(binDir), CLAUDE_PLUGIN_DATA: makeTempDir("plugin-data-") };
  return (...args) => run("node", [SCRIPT, ...args], { cwd: repo, env });
}

test("a task reports its token usage in the JSON result, status and result", () => {
  const cc = fixture("review-ok");
  const result = cc("task", "--json", "summarize");
  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.deepEqual(payload.tokenUsage, {
    input: 1200,
    cachedInput: 800,
    output: 50,
    reasoningOutput: 10,
    total: 1250,
    contextWindow: 200000
  });

  const status = cc("status");
  assert.match(status.stdout, /Tokens: 1,250 total \(1,200 input, 800 cached; 50 output\)/);
  const stored = cc("result");
  assert.match(stored.stdout, /Tokens: 1,250 total/);
});

test("a task reports the exit code of every command Codex ran", () => {
  const cc = fixture("command-fails");
  const result = cc("task", "--json", "run the tests");
  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);

  assert.deepEqual(
    payload.commands.map(({ command, exitCode }) => ({ command, exitCode })),
    [
      { command: "npm test", exitCode: 3 },
      { command: "git status", exitCode: 0 }
    ]
  );
  assert.deepEqual(payload.failedCommands, [{ command: "npm test", exitCode: 3 }]);

  const stored = cc("result");
  assert.match(stored.stdout, /Failed commands: npm test \(exit 3\)/);
});

test("a task with no failing command does not mention failures", () => {
  const cc = fixture("review-ok");
  const payload = JSON.parse(cc("task", "--json", "summarize").stdout);
  assert.deepEqual(payload.failedCommands, []);
  assert.doesNotMatch(cc("result").stdout, /Failed commands/);
});

test("review forwards --effort to the review thread and rejects unknown values", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir, "review-ok");
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });
  fs.writeFileSync(path.join(repo, "README.md"), "hello world\n");
  const env = { ...buildEnv(binDir), CLAUDE_PLUGIN_DATA: makeTempDir("plugin-data-") };
  const statePath = path.join(binDir, "fake-codex-state.json");
  const lastThreadStart = () => JSON.parse(fs.readFileSync(statePath, "utf8")).lastThreadStart;

  const plain = run("node", [SCRIPT, "review", "--wait"], { cwd: repo, env });
  assert.equal(plain.status, 0, plain.stderr);
  assert.equal(lastThreadStart().config, undefined);

  const medium = run("node", [SCRIPT, "review", "--wait", "--effort", "medium"], { cwd: repo, env });
  assert.equal(medium.status, 0, medium.stderr);
  assert.deepEqual(lastThreadStart().config, { model_reasoning_effort: "medium" });

  const invalid = run("node", [SCRIPT, "review", "--wait", "--effort", "ultra"], { cwd: repo, env });
  assert.notEqual(invalid.status, 0);
  assert.match(invalid.stderr, /Unsupported reasoning effort "ultra"/);
});
