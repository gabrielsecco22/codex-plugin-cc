import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { installFakeCodex, buildEnv } from "./fake-codex-fixture.mjs";
import { initGitRepo, makeTempDir, run } from "./helpers.mjs";

const SCRIPTS = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "plugins", "codex", "scripts");
const SCRIPT = path.join(SCRIPTS, "codex-companion.mjs");

function fixture(behavior) {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir, behavior);
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });
  const env = { ...buildEnv(binDir), CLAUDE_PLUGIN_DATA: makeTempDir("plugin-data-") };
  const statePath = path.join(binDir, "fake-codex-state.json");
  return {
    repo,
    env,
    cc: (...args) => run("node", [SCRIPT, ...args], { cwd: repo, env }),
    fakeState: () => (fs.existsSync(statePath) ? JSON.parse(fs.readFileSync(statePath, "utf8")) : {}),
    stop: () =>
      run("node", [path.join(SCRIPTS, "session-lifecycle-hook.mjs"), "SessionEnd"], {
        cwd: repo,
        env,
        input: JSON.stringify({ hook_event_name: "SessionEnd", cwd: repo })
      })
  };
}

async function waitFor(fn, ms = 15000) {
  const start = Date.now();
  while (Date.now() - start < ms) {
    const value = fn();
    if (value) {
      return value;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("condition not reached in time");
}

function runningJob(f, jobId) {
  const status = f.cc("status", jobId, "--json");
  const job = JSON.parse(status.stdout).job;
  return job.status === "running" && job.threadId && job.turnId ? job : null;
}

test("steer redirects the turn a background job is running", async () => {
  const f = fixture("interruptible-slow-task");
  const jobId = JSON.parse(f.cc("task", "--background", "--json", "refactor the module").stdout).jobId;
  const job = await waitFor(() => runningJob(f, jobId));

  const result = f.cc("steer", jobId, "also", "keep", "the", "public", "API", "stable", "--json");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).steered, true);

  assert.deepEqual(f.fakeState().lastSteer, {
    threadId: job.threadId,
    expectedTurnId: job.turnId,
    text: "also keep the public API stable"
  });
  assert.match(f.cc("status", jobId).stdout, /Steered: also keep the public API stable/);

  f.cc("cancel", jobId);
  f.stop();
});

test("steer needs a message and an active job", () => {
  const f = fixture("review-ok");
  const noJob = f.cc("steer", "do something else");
  assert.notEqual(noJob.status, 0);
  assert.match(noJob.stderr, /No active Codex jobs/);
});

test("task --fork starts from a copy of an earlier thread instead of mutating it", async () => {
  const f = fixture("review-ok");
  const first = JSON.parse(f.cc("task", "--json", "write the plan").stdout);

  const forked = f.cc("task", "--json", "--fork", first.threadId, "try the other approach");
  assert.equal(forked.status, 0, forked.stderr);
  const payload = JSON.parse(forked.stdout);

  const fork = f.fakeState().lastFork;
  assert.equal(fork.threadId, first.threadId);
  assert.equal(payload.threadId, fork.forkedThreadId, "the new turn ran on the forked thread");
  assert.notEqual(payload.threadId, first.threadId);
  f.stop();
});

test("task --fork accepts a job id and refuses to combine with resume", () => {
  const f = fixture("review-ok");
  const first = JSON.parse(f.cc("task", "--json", "write the plan").stdout);
  const jobs = JSON.parse(f.cc("status", "--json", "--all").stdout);
  const job = [...jobs.recent, ...(jobs.latestFinished ? [jobs.latestFinished] : [])].find((entry) => entry.threadId === first.threadId);
  assert.ok(job, "the finished job is listed");

  const byJob = f.cc("task", "--json", "--fork", job.id, "go on");
  assert.equal(byJob.status, 0, byJob.stderr);
  assert.equal(f.fakeState().lastFork.threadId, first.threadId);

  const clash = f.cc("task", "--fork", job.id, "--resume-last", "go on");
  assert.notEqual(clash.status, 0);
  assert.match(clash.stderr, /--fork/);
  f.stop();
});

test("a steer message that starts like a job id is still a message", async () => {
  const f = fixture("interruptible-slow-task");
  const jobId = JSON.parse(f.cc("task", "--background", "--json", "refactor the module").stdout).jobId;
  const job = await waitFor(() => runningJob(f, jobId));

  const result = f.cc("steer", "task", "list", "first", "--json");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(f.fakeState().lastSteer.text, "task list first");
  assert.equal(f.fakeState().lastSteer.expectedTurnId, job.turnId);

  f.cc("cancel", jobId);
  f.stop();
});

test("cancel still cleans terminals when the interrupted turn is still streaming", async () => {
  const f = fixture("interrupt-keeps-stream");
  const jobId = JSON.parse(f.cc("task", "--background", "--json", "run the long build").stdout).jobId;
  const job = await waitFor(() => runningJob(f, jobId));

  const cancelled = JSON.parse(f.cc("cancel", jobId, "--json").stdout);
  assert.equal(cancelled.turnInterrupted, true);
  assert.equal(cancelled.terminalsCleaned, true, "the broker let the cleanup through the active stream");
  assert.deepEqual(f.fakeState().lastTerminalsClean, { threadId: job.threadId });
  f.stop();
});

test("a cancel that could not clean the terminals says the command may still be running", async () => {
  const f = fixture("interruptible-slow-task");
  // The broker and the job start without the experimental API, so cleanup is refused.
  const env = { ...f.env, CODEX_COMPANION_EXPERIMENTAL_API: "0" };
  const cc = (...args) => run("node", [SCRIPT, ...args], { cwd: f.repo, env });
  const jobId = JSON.parse(cc("task", "--background", "--json", "run the long build").stdout).jobId;
  await waitFor(() => {
    const job = JSON.parse(cc("status", jobId, "--json").stdout).job;
    return job.status === "running" && job.turnId ? job : null;
  });

  const cancelled = cc("cancel", jobId);
  assert.equal(cancelled.status, 0, cancelled.stderr);
  assert.match(cancelled.stdout, /may still be running/i);
  assert.equal(JSON.parse(cc("status", jobId, "--json").stdout).job.status, "cancelled");
  f.stop();
});
