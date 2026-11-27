import assert from "node:assert/strict";
import test from "node:test";

import {
  listPendingApprovals,
  recordApprovalRequest,
  submitApprovalDecision,
  waitForApprovalDecision
} from "../plugins/codex/scripts/lib/approvals.mjs";
import { makeTempDir } from "./helpers.mjs";

function setup() {
  process.env.CLAUDE_PLUGIN_DATA = makeTempDir("approval-race-data-");
  const workspace = makeTempDir("approval-race-ws-");
  const message = {
    id: 7,
    method: "item/commandExecution/requestApproval",
    params: { command: "rm -rf build", availableDecisions: ["accept", "decline", "cancel"] }
  };
  const request = recordApprovalRequest(workspace, "job-1", message);
  return { workspace, request };
}

test("the first answer wins; a later one is refused, whatever it says", () => {
  const { workspace, request } = setup();
  assert.equal(submitApprovalDecision(workspace, "job-1", request, "decline"), "decline");
  assert.throws(() => submitApprovalDecision(workspace, "job-1", request, "accept"), /already answered/i);
  assert.equal(listPendingApprovals(workspace, "job-1").length, 0);
});

test("an answer arriving after the timeout is refused and the timeout decision stands", async () => {
  const { workspace, request } = setup();
  const outcome = await waitForApprovalDecision(workspace, "job-1", request, { timeoutMs: 50 });
  assert.deepEqual(outcome, { decision: "decline", timedOut: true });
  assert.throws(() => submitApprovalDecision(workspace, "job-1", request, "accept"), /already answered/i);
});

test("an answer that lands first is the one the worker uses, even at the deadline", async () => {
  const { workspace, request } = setup();
  submitApprovalDecision(workspace, "job-1", request, "accept");
  const outcome = await waitForApprovalDecision(workspace, "job-1", request, { timeoutMs: 1 });
  assert.deepEqual(outcome, { decision: "accept", timedOut: false });
});

test("many simultaneous answers produce exactly one decision", async () => {
  const { workspace, request } = setup();
  const attempts = await Promise.allSettled(
    ["accept", "decline", "accept", "decline", "acceptForSession"].map(
      (decision) => new Promise((resolve, reject) => setImmediate(() => {
        try {
          resolve(submitApprovalDecision(workspace, "job-1", request, decision));
        } catch (error) {
          reject(error);
        }
      }))
    )
  );
  assert.equal(attempts.filter((entry) => entry.status === "fulfilled").length, 1);
  const outcome = await waitForApprovalDecision(workspace, "job-1", request, { timeoutMs: 1000 });
  assert.equal(outcome.decision, attempts.find((entry) => entry.status === "fulfilled").value);
});
