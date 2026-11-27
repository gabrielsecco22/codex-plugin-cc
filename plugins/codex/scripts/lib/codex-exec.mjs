import { spawn } from "node:child_process";
import readline from "node:readline";

/**
 * Fallback for Codex builds that have no `app-server` (or when
 * CODEX_COMPANION_MODE=exec): run the turn with `codex exec --json` and map its
 * JSONL events onto the result runAppServerTurn returns. It cannot ask for
 * approvals, fork, steer or review; callers refuse those up front.
 */
export const EXEC_MODE_LIMITS =
  "This needs the Codex app-server runtime, which is not in use (this Codex has none, or CODEX_COMPANION_MODE=exec is set), so the codex exec fallback cannot do it.";

const MAX_REPORTED_COMMANDS = 50;

function shorten(text, limit = 200) {
  const normalized = String(text ?? "").trim().replace(/\s+/g, " ");
  return normalized.length <= limit ? normalized : `${normalized.slice(0, limit - 3)}...`;
}

// On Windows the CLI is launched through a shell, so anything it could
// interpret must never reach the argument list. The prompt is the one free-form
// value and travels on stdin.
const SAFE_TOKEN = /^[A-Za-z0-9._:@+\/-]+$/;
const SHELL_METACHARACTERS = /[&|<>^%"'`$;()!\r\n*?[\]{}~]/;

function assertSafeToken(value, label) {
  if (typeof value !== "string" || !SAFE_TOKEN.test(value)) {
    throw new Error(`Refusing to pass an invalid ${label} to codex exec: ${JSON.stringify(value)}.`);
  }
}

function assertSafePath(value, label) {
  if (typeof value !== "string" || value.trim() === "" || SHELL_METACHARACTERS.test(value)) {
    throw new Error(`Refusing to pass an invalid ${label} to codex exec: ${JSON.stringify(value)}.`);
  }
}

function buildExecArgs(cwd, options) {
  assertSafePath(cwd, "working directory");
  if (options.model) {
    assertSafeToken(options.model, "model");
  }
  if (options.effort) {
    assertSafeToken(options.effort, "reasoning effort");
  }
  if (options.resumeThreadId) {
    assertSafeToken(options.resumeThreadId, "thread id");
  }
  const sandbox = options.sandbox ?? "read-only";
  // `exec resume` has no --sandbox or --cd, but -c reaches both commands, so the
  // sandbox is set the same way for a fresh run and a resumed one.
  const common = ["--json", "--skip-git-repo-check", "-c", `sandbox_mode="${sandbox}"`];
  if (options.model) {
    common.push("-m", options.model);
  }
  if (options.effort) {
    common.push("-c", `model_reasoning_effort="${options.effort}"`);
  }
  if (options.resumeThreadId) {
    return ["exec", "resume", options.resumeThreadId, ...common, "-"];
  }
  return ["exec", "-C", cwd, ...common, "-"];
}

function usageSummary(usage) {
  if (!usage) {
    return null;
  }
  const input = usage.input_tokens ?? 0;
  const output = usage.output_tokens ?? 0;
  return {
    input,
    cachedInput: usage.cached_input_tokens ?? 0,
    output,
    reasoningOutput: usage.reasoning_output_tokens ?? 0,
    total: input + output,
    contextWindow: null
  };
}

export async function runExecTurn(cwd, options = {}) {
  const prompt = options.prompt?.trim() || options.defaultPrompt || "";
  if (!prompt) {
    throw new Error("A prompt is required for this Codex run.");
  }
  if (options.forkThreadId || (options.approvalPolicy && options.approvalPolicy !== "never")) {
    throw new Error(EXEC_MODE_LIMITS);
  }

  const args = buildExecArgs(cwd, options);
  options.onProgress?.({ message: "Starting codex exec (app-server fallback).", phase: "starting" });

  const child = spawn("codex", args, {
    cwd,
    env: process.env,
    stdio: ["pipe", "pipe", "pipe"],
    shell: process.platform === "win32" ? (process.env.SHELL || true) : false,
    windowsHide: true
  });
  child.stdin.on("error", () => {});
  child.stdin.end(prompt);

  let threadId = options.resumeThreadId ?? null;
  let finalMessage = "";
  let usage = null;
  let error = null;
  let stderr = "";
  const commands = [];
  const fileChanges = [];

  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });

  const lines = readline.createInterface({ input: child.stdout });
  lines.on("line", (line) => {
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      return;
    }
    switch (event.type) {
      case "thread.started":
        threadId = event.thread_id ?? threadId;
        options.onProgress?.({ message: `Thread ready (${threadId}).`, phase: "starting", threadId });
        break;
      case "item.started":
        if (event.item?.type === "command_execution") {
          options.onProgress?.({ message: `Running command: ${shorten(event.item.command, 96)}`, phase: "running" });
        }
        break;
      case "item.completed": {
        const item = event.item ?? {};
        if (item.type === "agent_message") {
          finalMessage = item.text ?? finalMessage;
          options.onProgress?.({ message: "Assistant message captured.", phase: "finalizing" });
        } else if (item.type === "command_execution") {
          commands.push({
            command: shorten(item.command),
            exitCode: item.exit_code ?? null,
            status: item.status ?? null,
            durationMs: null
          });
          options.onProgress?.({ message: `Command finished (exit ${item.exit_code ?? "?"}): ${shorten(item.command, 80)}`, phase: "running" });
        } else if (item.type === "file_change") {
          fileChanges.push(item);
        }
        break;
      }
      case "turn.completed":
        usage = event.usage ?? usage;
        break;
      case "error":
      case "turn.failed":
        error = { message: event.message ?? event.error?.message ?? "codex exec failed." };
        break;
      default:
        break;
    }
  });

  const code = await new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("close", resolve);
  });

  const failed = code !== 0 || Boolean(error);
  return {
    status: failed ? 1 : 0,
    threadId,
    turnId: null,
    finalMessage,
    reasoningSummary: [],
    turn: { status: failed ? "failed" : "completed" },
    error: failed ? (error ?? { message: stderr.trim() || `codex exec exited with code ${code}.` }) : null,
    stderr: stderr.trim(),
    fileChanges,
    touchedFiles: [],
    commandExecutions: [],
    tokenUsage: usageSummary(usage),
    commands: commands.slice(-MAX_REPORTED_COMMANDS)
  };
}
