import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { installFakeCodex, buildEnv } from "./fake-codex-fixture.mjs";
import { initGitRepo, makeTempDir, run } from "./helpers.mjs";
import { explainCodexError, withHint } from "../plugins/codex/scripts/lib/errors.mjs";

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "plugins", "codex", "scripts", "codex-companion.mjs");

test("known Codex failures get an actionable hint", () => {
  const cases = [
    ["401 Unauthorized: Encountered invalidated oauth token", /codex login/],
    ["Your access token could not be refreshed because your refresh token was revoked.", /codex login/],
    ["The 'gpt-6.1-terra' model is not supported when using Codex with a ChatGPT account.", /--model/],
    ['approval_policy = "untrusted" is no longer supported; remove this setting', /--approval/],
    ["codex app-server exited unexpectedly (signal SIGKILL).", /fresh one starts/],
    ["You've hit your usage limit. Try again later.", /usage limit/i],
    ["spawn codex ENOENT", /npm install -g @openai\/codex/]
  ];
  for (const [message, expected] of cases) {
    assert.match(explainCodexError(message) ?? "", expected, message);
  }
});

test("an unknown error gets no invented hint", () => {
  assert.equal(explainCodexError("something odd happened"), null);
  assert.equal(withHint("something odd happened"), "something odd happened");
});

test("withHint keeps the original text and appends the hint once", () => {
  const original = "401 Unauthorized";
  const once = withHint(original);
  assert.ok(once.startsWith(original));
  assert.match(once, /\nHint: /);
  assert.equal(withHint(once), once);
});

test("a task that Codex rejects explains how to fix it", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir, "model-unsupported");
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });
  const env = { ...buildEnv(binDir), CLAUDE_PLUGIN_DATA: makeTempDir("plugin-data-") };

  const result = run("node", [SCRIPT, "task", "do it"], { cwd: repo, env });
  assert.notEqual(result.status, 0);
  const output = result.stderr + result.stdout;
  assert.match(output, /not supported when using Codex with a ChatGPT account/);
  assert.match(output, /Hint: .*--model/);
});
