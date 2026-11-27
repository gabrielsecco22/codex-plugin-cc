import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { installFakeCodex, buildEnv } from "./fake-codex-fixture.mjs";
import { initGitRepo, makeTempDir, run } from "./helpers.mjs";

const SCRIPT = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "plugins",
  "codex",
  "scripts",
  "codex-companion.mjs"
);

function walk(dir) {
  const entries = [];
  for (const name of fs.readdirSync(dir)) {
    const full = path.join(dir, name);
    const stat = fs.statSync(full);
    entries.push({ full, stat });
    if (stat.isDirectory()) {
      entries.push(...walk(full));
    }
  }
  return entries;
}

test("job state, job records and logs are private to the user", { skip: process.platform === "win32" }, () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  const data = makeTempDir("plugin-data-");
  installFakeCodex(binDir, "review-ok");
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });

  const env = { ...buildEnv(binDir), CLAUDE_PLUGIN_DATA: data };
  const result = run("node", [SCRIPT, "task", "summarize the repository"], { cwd: repo, env });
  assert.equal(result.status, 0, result.stderr);

  const entries = walk(data);
  assert.ok(entries.some(({ full }) => full.endsWith("state.json")), "state.json was written");
  assert.ok(entries.some(({ full }) => full.endsWith(".log")), "a job log was written");

  const exposed = entries
    .filter(({ stat }) => (stat.mode & 0o077) !== 0)
    .map(({ full, stat }) => `${(stat.mode & 0o777).toString(8)} ${full}`);
  assert.deepEqual(exposed, [], "files and directories readable by group or others");
});
