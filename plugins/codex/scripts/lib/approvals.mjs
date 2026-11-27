import fs from "node:fs";
import path from "node:path";

import { ensurePrivateDir, writePrivateFile, writePrivateFileOnce } from "./fs.mjs";
import { resolveJobsDir } from "./state.mjs";

export const APPROVAL_METHODS = new Set([
  "item/commandExecution/requestApproval",
  "item/fileChange/requestApproval"
]);

export const DEFAULT_APPROVAL_TIMEOUT_MS = 15 * 60 * 1000;

const POLL_INTERVAL_MS = 250;

/**
 * Approvals live as small files next to the job record. The job worker is the
 * only process connected to the app-server, so `/codex:approve` and
 * `/codex:deny` (separate processes) hand their answer over through the
 * filesystem and the worker picks it up.
 */
export function resolveApprovalsDir(workspaceRoot, jobId) {
  return path.join(resolveJobsDir(workspaceRoot), `${jobId}.approvals`);
}

function safeName(requestId) {
  return String(requestId).replace(/[^A-Za-z0-9_.-]/g, "_");
}

function approvalFile(workspaceRoot, jobId, requestId, suffix) {
  return path.join(resolveApprovalsDir(workspaceRoot, jobId), `${safeName(requestId)}.${suffix}.json`);
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

export function describeApprovalRequest(message) {
  const params = message.params ?? {};
  const kind = message.method === "item/fileChange/requestApproval" ? "fileChange" : "command";
  // One line per request: a multi-line command would break the status listing.
  const oneLine = (value) => String(value).replace(/\r?\n/g, "\\n");
  const detail = params.reason ? ` - ${oneLine(params.reason)}` : "";
  const summary =
    kind === "command"
      ? `${oneLine(params.command ?? "run a command")}${detail}`
      : `${oneLine(params.reason ?? "apply file changes")}${params.grantRoot ? ` (under ${params.grantRoot})` : ""}`;
  const available = Array.isArray(params.availableDecisions)
    ? params.availableDecisions.filter((entry) => typeof entry === "string")
    : null;
  return {
    requestId: String(message.id),
    kind,
    method: message.method,
    summary,
    cwd: params.cwd ?? null,
    availableDecisions: available,
    createdAt: new Date().toISOString()
  };
}

export function recordApprovalRequest(workspaceRoot, jobId, message) {
  const request = describeApprovalRequest(message);
  ensurePrivateDir(resolveApprovalsDir(workspaceRoot, jobId));
  writePrivateFile(approvalFile(workspaceRoot, jobId, request.requestId, "request"), `${JSON.stringify(request, null, 2)}\n`);
  return request;
}

export function listPendingApprovals(workspaceRoot, jobId) {
  if (!workspaceRoot || !jobId) {
    return [];
  }
  const dir = resolveApprovalsDir(workspaceRoot, jobId);
  if (!fs.existsSync(dir)) {
    return [];
  }
  return fs
    .readdirSync(dir)
    .filter((name) => name.endsWith(".request.json"))
    .map((name) => readJson(path.join(dir, name)))
    .filter(Boolean)
    .filter(
      (request) =>
        !fs.existsSync(approvalFile(workspaceRoot, jobId, request.requestId, "decision")) &&
        !fs.existsSync(approvalFile(workspaceRoot, jobId, request.requestId, "resolved"))
    )
    .sort((left, right) => String(left.createdAt).localeCompare(String(right.createdAt)));
}

const NEGATIVE_DECISIONS = ["decline", "cancel"];

/**
 * The "no" answer the protocol will take for this request, or null when Codex
 * offered only affirmative choices. A denial is never mapped onto one of those:
 * answering "accept" to a "deny" would authorise exactly what was refused.
 */
export function denyDecisionFor(request) {
  const available = request?.availableDecisions;
  if (!Array.isArray(available) || available.length === 0) {
    return "decline";
  }
  return NEGATIVE_DECISIONS.find((decision) => available.includes(decision)) ?? null;
}

export const NO_WAY_TO_DECLINE =
  "Codex offered no way to decline this request (only affirmative choices), so it cannot be denied here. Cancel the job with /codex:cancel instead.";

export function submitApprovalDecision(workspaceRoot, jobId, request, decision) {
  const available = request.availableDecisions;
  if (decision !== "decline" && Array.isArray(available) && available.length > 0 && !available.includes(decision)) {
    throw new Error(`Codex did not offer "${decision}" for this request. Offered: ${available.join(", ")}.`);
  }
  const effective = decision === "decline" ? denyDecisionFor(request) : decision;
  if (effective === null) {
    throw new Error(NO_WAY_TO_DECLINE);
  }
  // Exclusive creation makes the decision file the single point of arbitration:
  // whoever creates it first (an answer or the timeout) decides, and every later
  // attempt is told so instead of silently overwriting it.
  const created = writePrivateFileOnce(
    approvalFile(workspaceRoot, jobId, request.requestId, "decision"),
    `${JSON.stringify({ decision: effective, decidedAt: new Date().toISOString() }, null, 2)}\n`
  );
  if (!created) {
    throw new Error(`Request #${request.requestId} was already answered.`);
  }
  return effective;
}

export async function waitForApprovalDecision(workspaceRoot, jobId, request, { timeoutMs = DEFAULT_APPROVAL_TIMEOUT_MS } = {}) {
  const decisionFile = approvalFile(workspaceRoot, jobId, request.requestId, "decision");
  const deadline = Date.now() + timeoutMs;
  let outcome = null;
  while (Date.now() < deadline) {
    const stored = readJson(decisionFile);
    if (stored?.decision) {
      outcome = { decision: stored.decision, timedOut: false };
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, Math.min(POLL_INTERVAL_MS, Math.max(deadline - Date.now(), 1))));
  }
  if (!outcome) {
    const decision = denyDecisionFor(request);
    const claimed = writePrivateFileOnce(
      decisionFile,
      `${JSON.stringify({ decision, timedOut: true, decidedAt: new Date().toISOString() }, null, 2)}\n`
    );
    // An answer may have landed between the last poll and the deadline: it wins.
    const stored = claimed ? null : readJson(decisionFile);
    outcome = stored?.decision ? { decision: stored.decision, timedOut: false } : { decision, timedOut: true };
  }
  writePrivateFile(
    approvalFile(workspaceRoot, jobId, request.requestId, "resolved"),
    `${JSON.stringify({ ...outcome, resolvedAt: new Date().toISOString() }, null, 2)}\n`
  );
  return outcome;
}
