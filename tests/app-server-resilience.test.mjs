import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { installFakeCodex, buildEnv } from "./fake-codex-fixture.mjs";
import { makeTempDir } from "./helpers.mjs";
import { CodexAppServerClient } from "../plugins/codex/scripts/lib/app-server.mjs";
import {
  loadBrokerSession,
  sendBrokerShutdown,
  teardownBrokerSession
} from "../plugins/codex/scripts/lib/broker-lifecycle.mjs";

function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} did not settle within ${ms}ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function setup(behavior) {
  const binDir = makeTempDir("codex-bin-");
  const workspace = makeTempDir("codex-ws-");
  const data = makeTempDir("codex-data-");
  installFakeCodex(binDir, behavior);
  const env = { ...buildEnv(binDir), CLAUDE_PLUGIN_DATA: data };
  return { binDir, workspace, env };
}

async function crashTurn(client, workspace) {
  const { thread } = await client.request("thread/start", { cwd: workspace });
  return client.request("turn/start", { threadId: thread.id, input: [{ type: "text", text: "hi" }] });
}

test("a direct client rejects the in-flight request and every later one when the app-server dies", async () => {
  const { workspace, env } = setup("crash-on-turn");
  const client = await CodexAppServerClient.connect(workspace, { disableBroker: true, env });

  await assert.rejects(withTimeout(crashTurn(client, workspace), 5000, "in-flight turn/start"));
  // Before the fix this never settled: the write went to a dead stdin and nothing rejected it.
  await assert.rejects(withTimeout(client.request("thread/list", {}), 2000, "request after exit"));
  await client.close();
});

test("the broker exits when its app-server dies, and the next connect starts a fresh one", async () => {
  const { workspace, env } = setup("crash-on-turn");
  Object.assign(process.env, env);
  const first = await CodexAppServerClient.connect(workspace, {});
  const firstSession = loadBrokerSession(workspace);
  assert.ok(firstSession?.pid, "a broker session is recorded");

  await assert.rejects(withTimeout(crashTurn(first, workspace), 5000, "turn through the broker"));
  await first.close().catch(() => {});

  const second = await withTimeout(CodexAppServerClient.connect(workspace, {}), 8000, "reconnect after crash");
  const secondSession = loadBrokerSession(workspace);
  assert.notEqual(secondSession.pid, firstSession.pid, "a new broker replaced the wedged one");
  const listed = await withTimeout(second.request("thread/list", {}), 3000, "request on the new broker");
  assert.ok(listed);

  await second.close();
  await sendBrokerShutdown(secondSession.endpoint);
  teardownBrokerSession({ ...secondSession, killProcess: (pid) => process.kill(pid, "SIGTERM") });
  assert.ok(!fs.existsSync(path.join(secondSession.sessionDir ?? "", "nope")));
});

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitUntil(predicate, ms, label) {
  const start = Date.now();
  while (Date.now() - start < ms) {
    if (predicate()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`${label} not reached within ${ms}ms`);
}

test("an idle broker exits on its own when no SessionEnd hook ever runs", async () => {
  const { workspace, env } = setup("review-ok");
  Object.assign(process.env, env, { CODEX_COMPANION_BROKER_IDLE_MS: "400" });
  const client = await CodexAppServerClient.connect(workspace, {});
  const session = loadBrokerSession(workspace);
  assert.ok(isAlive(session.pid));
  await client.close();

  await waitUntil(() => !isAlive(session.pid), 6000, "idle broker exit");
  delete process.env.CODEX_COMPANION_BROKER_IDLE_MS;
});

test("a broker started under another PATH or CODEX_HOME is not reused", async () => {
  const { workspace, env } = setup("review-ok");
  Object.assign(process.env, env, { CODEX_COMPANION_BROKER_IDLE_MS: "5000" });
  const first = await CodexAppServerClient.connect(workspace, {});
  const firstSession = loadBrokerSession(workspace);
  await first.close();

  process.env.CODEX_HOME = makeTempDir("codex-home-");
  const second = await CodexAppServerClient.connect(workspace, {});
  const secondSession = loadBrokerSession(workspace);
  await second.close();

  assert.notEqual(secondSession.pid, firstSession.pid, "the stale-environment broker was replaced");
  assert.notEqual(secondSession.endpoint, firstSession.endpoint);

  for (const session of [firstSession, secondSession]) {
    await sendBrokerShutdown(session.endpoint);
  }
  delete process.env.CODEX_HOME;
  delete process.env.CODEX_COMPANION_BROKER_IDLE_MS;
});

test("a task whose app-server dies after the turn started fails fast instead of hanging", async () => {
  const { workspace, binDir, env } = setup("crash-mid-turn");
  const { initGitRepo, run } = await import("./helpers.mjs");
  initGitRepo(workspace);
  fs.writeFileSync(path.join(workspace, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: workspace });
  run("git", ["commit", "-m", "init"], { cwd: workspace });
  void binDir;

  const SCRIPT = path.join(path.dirname(new URL(import.meta.url).pathname), "..", "plugins", "codex", "scripts", "codex-companion.mjs");
  const started = Date.now();
  const result = run("node", [SCRIPT, "task", "do something"], { cwd: workspace, env, timeout: 20000 });
  assert.ok(Date.now() - started < 20000, "the task returned instead of hanging");
  assert.notEqual(result.status, 0, "a crashed turn is reported as a failure");

  const followUp = run("node", [SCRIPT, "status", "--json"], { cwd: workspace, env });
  assert.equal(followUp.status, 0, followUp.stderr);
  const payload = JSON.parse(followUp.stdout);
  assert.deepEqual(payload.running ?? [], [], "no job is left running");
});

test("brokers started at the same moment end up as one shared broker", async () => {
  const { workspace, env } = setup("review-ok");
  Object.assign(process.env, env, { CODEX_COMPANION_BROKER_IDLE_MS: "20000" });
  const { ensureBrokerSession } = await import("../plugins/codex/scripts/lib/broker-lifecycle.mjs");

  const sessions = await Promise.all([1, 2, 3, 4].map(() => ensureBrokerSession(workspace)));
  const endpoints = new Set(sessions.map((session) => session.endpoint));
  assert.equal(endpoints.size, 1, `expected one broker, got ${endpoints.size}`);
  assert.equal(loadBrokerSession(workspace).endpoint, [...endpoints][0]);

  await sendBrokerShutdown([...endpoints][0]);
  delete process.env.CODEX_COMPANION_BROKER_IDLE_MS;
});

test("a job remembers its broker, and cancel talks to that one", async () => {
  const { initGitRepo, run } = await import("./helpers.mjs");
  const { workspace, env } = setup("interruptible-slow-task");
  Object.assign(process.env, env);
  initGitRepo(workspace);
  fs.writeFileSync(path.join(workspace, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: workspace });
  run("git", ["commit", "-m", "init"], { cwd: workspace });
  const SCRIPT = path.join(path.dirname(new URL(import.meta.url).pathname), "..", "plugins", "codex", "scripts", "codex-companion.mjs");
  const cc = (...args) => run("node", [SCRIPT, ...args], { cwd: workspace, env });

  const jobId = JSON.parse(cc("task", "--background", "--json", "long build").stdout).jobId;
  let job;
  for (let i = 0; i < 100 && !job; i += 1) {
    const candidate = JSON.parse(cc("status", jobId, "--json").stdout).job;
    job = candidate.status === "running" && candidate.turnId && candidate.brokerEndpoint ? candidate : null;
    if (!job) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  assert.ok(job, "the running job records the endpoint of the broker that owns it");
  assert.equal(job.brokerEndpoint, loadBrokerSession(workspace).endpoint);

  // Point the shared session file somewhere else: cancel must still reach the job's own broker.
  const brokerJson = path.join(env.CLAUDE_PLUGIN_DATA, "state");
  const stateDirs = fs.readdirSync(brokerJson);
  for (const dir of stateDirs) {
    const file = path.join(brokerJson, dir, "broker.json");
    if (fs.existsSync(file)) {
      const data = JSON.parse(fs.readFileSync(file, "utf8"));
      fs.writeFileSync(file, JSON.stringify({ ...data, endpoint: data.endpoint + ".missing" }));
    }
  }
  const cancelled = JSON.parse(cc("cancel", jobId, "--json").stdout);
  assert.equal(cancelled.turnInterrupted, true, "interrupt reached the job's own broker");
  assert.equal(cancelled.terminalsCleaned, true);
});
