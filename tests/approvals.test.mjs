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
  const cc = (...args) => run("node", [SCRIPT, ...args], { cwd: repo, env });
  return {
    repo,
    cc,
    fakeState: () => (fs.existsSync(statePath) ? JSON.parse(fs.readFileSync(statePath, "utf8")) : {}),
    stop: () =>
      run("node", [path.join(path.dirname(SCRIPT), "session-lifecycle-hook.mjs"), "SessionEnd"], {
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

function launch(f, ...flags) {
  const launched = f.cc("task", "--background", "--json", "--approval", "on-request", ...flags, "create a file");
  assert.equal(launched.status, 0, launched.stderr);
  return JSON.parse(launched.stdout).jobId;
}

function pending(f, jobId) {
  const status = f.cc("approvals", jobId, "--json");
  assert.equal(status.status, 0, status.stderr);
  const list = JSON.parse(status.stdout).approvals;
  return list.length > 0 ? list : null;
}

test("a job waits for approve, then Codex proceeds with the accepted decision", async () => {
  const f = fixture("needs-approval");
  const jobId = launch(f);

  const [request] = await waitFor(() => pending(f, jobId));
  assert.equal(request.kind, "command");
  assert.match(request.summary, /touch created\.txt/);

  const status = f.cc("status", jobId);
  assert.match(status.stdout, /awaiting approval/i);

  const approved = f.cc("approve", jobId, "--json");
  assert.equal(approved.status, 0, approved.stderr);
  assert.equal(JSON.parse(approved.stdout).decision, "accept");

  await waitFor(() => f.fakeState().lastApprovalResponse);
  assert.deepEqual(f.fakeState().lastApprovalResponse, { decision: "accept" });
  const result = await waitFor(() => {
    const r = f.cc("result", jobId);
    return /decision: accept/.test(r.stdout) ? r : null;
  });
  assert.equal(result.status, 0);
  f.stop();
});

test("deny sends decline and the job still finishes", async () => {
  const f = fixture("needs-approval");
  const jobId = launch(f);
  await waitFor(() => pending(f, jobId));

  const denied = f.cc("deny", jobId, "--json");
  assert.equal(denied.status, 0, denied.stderr);
  await waitFor(() => f.fakeState().lastApprovalResponse);
  assert.deepEqual(f.fakeState().lastApprovalResponse, { decision: "decline" });
  f.stop();
});

test("approve --session grants acceptForSession", async () => {
  const f = fixture("needs-approval");
  const jobId = launch(f);
  await waitFor(() => pending(f, jobId));

  assert.equal(f.cc("approve", jobId, "--session").status, 0);
  await waitFor(() => f.fakeState().lastApprovalResponse);
  assert.deepEqual(f.fakeState().lastApprovalResponse, { decision: "acceptForSession" });
  f.stop();
});

test("file change approvals use the same commands", async () => {
  const f = fixture("needs-file-approval");
  const jobId = launch(f);
  const [request] = await waitFor(() => pending(f, jobId));
  assert.equal(request.kind, "fileChange");

  assert.equal(f.cc("approve", jobId).status, 0);
  await waitFor(() => f.fakeState().lastApprovalResponse);
  assert.deepEqual(f.fakeState().lastApprovalResponse, { decision: "accept" });
  f.stop();
});

test("an unanswered request is declined after the timeout instead of hanging", async () => {
  const f = fixture("needs-approval", { CODEX_COMPANION_APPROVAL_TIMEOUT_MS: "700" });
  const jobId = launch(f);
  await waitFor(() => f.fakeState().lastApprovalResponse, 20000);
  assert.deepEqual(f.fakeState().lastApprovalResponse, { decision: "decline" });
  void jobId;
  f.stop();
});

test("approve with nothing pending says so", () => {
  const f = fixture("review-ok");
  const result = f.cc("approve");
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /no pending approval/i);
});

test("when Codex does not offer decline, deny sends cancel and --session is refused", async () => {
  const f = fixture("needs-approval-narrow");
  const jobId = launch(f);
  await waitFor(() => pending(f, jobId));

  const session = f.cc("approve", jobId, "--session");
  assert.notEqual(session.status, 0);
  assert.match(session.stderr, /did not offer "acceptForSession"/);

  assert.equal(f.cc("deny", jobId).status, 0);
  await waitFor(() => f.fakeState().lastApprovalResponse);
  assert.deepEqual(f.fakeState().lastApprovalResponse, { decision: "cancel" });
  f.stop();
});

test("deny never turns into an approval when Codex offers only affirmative decisions", async () => {
  const f = fixture("needs-approval-affirmative");
  const jobId = launch(f);
  await waitFor(() => pending(f, jobId));

  const denied = f.cc("deny", jobId);
  assert.notEqual(denied.status, 0);
  assert.match(denied.stderr, /no way to decline/i);
  assert.equal(f.fakeState().lastApprovalResponse, undefined, "nothing was sent to Codex");
  assert.ok(pending(f, jobId), "the request is still waiting");
  f.cc("cancel", jobId);
  f.stop();
});

test("a timeout with only affirmative decisions errors the request instead of approving it", async () => {
  const f = fixture("needs-approval-affirmative", { CODEX_COMPANION_APPROVAL_TIMEOUT_MS: "700" });
  launch(f);
  await waitFor(() => f.fakeState().lastApprovalResponse, 20000);
  const response = f.fakeState().lastApprovalResponse;
  assert.equal(response.decision, undefined, "no decision was granted");
  assert.match(response.error.message, /no way to decline/i);
  f.stop();
});
