#!/usr/bin/env node
/**
 * A small MCP server (stdio, newline-delimited JSON-RPC 2.0) that exposes the
 * plugin's commands as tools, for clients that are not Claude Code. It adds no
 * logic of its own: every tool runs `codex-companion.mjs` with `--json` and
 * relays the result, so behaviour, permissions and job state are identical.
 * Arguments are passed as an argv array and prompts on stdin, never through a
 * shell.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

const COMPANION = fileURLToPath(new URL("./codex-companion.mjs", import.meta.url));
const SERVER_INFO = { name: "codex-plugin-hybrid", version: "1.1.0" };
const SUPPORTED_PROTOCOL = "2025-06-18";

const SANDBOXES = ["read-only", "workspace-write", "danger-full-access"];
const APPROVALS = ["never", "on-request", "on-failure"];

const prop = {
  cwd: { type: "string", description: "Repository directory. Defaults to the server's working directory." },
  jobId: { type: "string", description: "Job id (or unique prefix). Omit to use the only active job." },
  string: (description) => ({ type: "string", description }),
  bool: (description) => ({ type: "boolean", description })
};

/** Each tool: a companion subcommand, the schema, and how arguments become argv/stdin. */
const TOOLS = [
  {
    name: "codex_setup",
    description: "Check that Codex is installed and signed in, and which features this install supports.",
    properties: { cwd: prop.cwd },
    build: () => ({ args: ["setup", "--json"] })
  },
  {
    name: "codex_task",
    description:
      "Delegate a task to Codex. Read-only by default; set sandbox to workspace-write to let it edit files. Use background:true for long work, then poll codex_status.",
    properties: {
      prompt: prop.string("What Codex should do."),
      cwd: prop.cwd,
      sandbox: { type: "string", enum: SANDBOXES, description: "Sandbox mode. Default read-only." },
      approval: {
        type: "string",
        enum: APPROVALS,
        description: "Approval policy. Anything but never requires background:true and is answered with codex_approve / codex_deny."
      },
      background: prop.bool("Return a job id immediately instead of waiting."),
      resume: prop.bool("Continue the most recent Codex task thread in this repository."),
      fork: prop.string("Start from a copy of this job id or thread id."),
      model: prop.string("Model override."),
      effort: { type: "string", enum: ["none", "minimal", "low", "medium", "high", "xhigh"], description: "Reasoning effort." }
    },
    required: ["prompt"],
    build: (a) => ({
      args: [
        "task",
        "--json",
        ...(a.background ? ["--background"] : []),
        ...(a.sandbox ? ["--sandbox", a.sandbox] : []),
        ...(a.approval ? ["--approval", a.approval] : []),
        ...(a.resume ? ["--resume-last"] : []),
        ...(a.fork ? ["--fork", a.fork] : []),
        ...(a.model ? ["--model", a.model] : []),
        ...(a.effort ? ["--effort", a.effort] : [])
      ],
      stdin: a.prompt
    })
  },
  {
    name: "codex_review",
    description: "Run a Codex code review of the working tree or a branch.",
    properties: {
      cwd: prop.cwd,
      base: prop.string("Git ref to review against."),
      scope: { type: "string", enum: ["auto", "working-tree", "branch"], description: "What to review." }
    },
    build: (a) => ({
      args: ["review", "--wait", ...(a.base ? ["--base", a.base] : []), ...(a.scope ? ["--scope", a.scope] : [])]
    })
  },
  {
    name: "codex_adversarial_review",
    description: "Run a stricter Codex review that challenges the approach, optionally steered by a focus.",
    properties: {
      cwd: prop.cwd,
      focus: prop.string("What the review should concentrate on."),
      base: prop.string("Git ref to review against."),
      scope: { type: "string", enum: ["auto", "working-tree", "branch"], description: "What to review." }
    },
    build: (a) => ({
      args: [
        "adversarial-review",
        "--wait",
        ...(a.base ? ["--base", a.base] : []),
        ...(a.scope ? ["--scope", a.scope] : []),
        ...(a.focus ? [a.focus] : [])
      ]
    })
  },
  {
    name: "codex_status",
    description: "List Codex jobs, or show one job with its progress, tokens and pending approvals.",
    properties: { cwd: prop.cwd, jobId: prop.jobId, all: prop.bool("Include jobs from other sessions.") },
    build: (a) => ({ args: ["status", ...(a.jobId ? [a.jobId] : []), ...(a.all ? ["--all"] : []), "--json"] })
  },
  {
    name: "codex_result",
    description: "Show the stored output of a finished Codex job.",
    properties: { cwd: prop.cwd, jobId: prop.jobId },
    build: (a) => ({ args: ["result", ...(a.jobId ? [a.jobId] : []), "--json"] })
  },
  {
    name: "codex_cancel",
    description: "Cancel an active job and stop the command it is running.",
    properties: { cwd: prop.cwd, jobId: prop.jobId },
    build: (a) => ({ args: ["cancel", ...(a.jobId ? [a.jobId] : []), "--json"] })
  },
  {
    name: "codex_steer",
    description: "Send new instructions to the turn an active job is running.",
    properties: { cwd: prop.cwd, jobId: prop.jobId, message: prop.string("The new instructions.") },
    required: ["message"],
    build: (a) => ({ args: ["steer", ...(a.jobId ? [a.jobId] : []), "--json", "--", a.message] })
  },
  {
    name: "codex_approvals",
    description: "List the commands and file changes background jobs are waiting for approval on.",
    properties: { cwd: prop.cwd, jobId: prop.jobId },
    build: (a) => ({ args: ["approvals", ...(a.jobId ? [a.jobId] : []), "--json"] })
  },
  {
    name: "codex_approve",
    description: "Approve a pending request. With session:true, also approve similar requests for the rest of the session.",
    properties: {
      cwd: prop.cwd,
      jobId: prop.jobId,
      request: prop.string("Request id, when a job has several pending."),
      session: prop.bool("Remember the approval for the session.")
    },
    build: (a) => ({
      args: ["approve", ...(a.jobId ? [a.jobId] : []), ...(a.request ? ["--request", a.request] : []), ...(a.session ? ["--session"] : []), "--json"]
    })
  },
  {
    name: "codex_deny",
    description: "Deny a pending request.",
    properties: { cwd: prop.cwd, jobId: prop.jobId, request: prop.string("Request id, when a job has several pending.") },
    build: (a) => ({ args: ["deny", ...(a.jobId ? [a.jobId] : []), ...(a.request ? ["--request", a.request] : []), "--json"] })
  }
];

class InvalidParams extends Error {}

function toolDefinition(tool) {
  return {
    name: tool.name,
    description: tool.description,
    inputSchema: {
      type: "object",
      properties: tool.properties,
      ...(tool.required ? { required: tool.required } : {}),
      additionalProperties: false
    }
  };
}

function validateArguments(tool, args) {
  if (args === null || typeof args !== "object" || Array.isArray(args)) {
    throw new InvalidParams("arguments must be an object");
  }
  for (const key of Object.keys(args)) {
    if (!(key in tool.properties)) {
      throw new InvalidParams(`unknown argument "${key}" for ${tool.name}`);
    }
  }
  for (const key of tool.required ?? []) {
    if (typeof args[key] !== "string" || args[key].trim() === "") {
      throw new InvalidParams(`"${key}" is required`);
    }
  }
  for (const [key, schema] of Object.entries(tool.properties)) {
    const value = args[key];
    if (value === undefined) {
      continue;
    }
    if (typeof value !== schema.type) {
      throw new InvalidParams(`"${key}" must be a ${schema.type}`);
    }
    if (schema.enum && !schema.enum.includes(value)) {
      throw new InvalidParams(`"${key}" must be one of: ${schema.enum.join(", ")}`);
    }
  }
  if (args.cwd !== undefined && !(fs.existsSync(args.cwd) && fs.statSync(args.cwd).isDirectory())) {
    throw new InvalidParams(`cwd does not exist: ${args.cwd}`);
  }
}

function runCompanion({ args, stdin }, cwd) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [COMPANION, ...args], {
      cwd,
      env: process.env,
      stdio: [stdin === undefined ? "ignore" : "pipe", "pipe", "pipe"],
      windowsHide: true
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => (stdout += chunk));
    child.stderr.setEncoding("utf8").on("data", (chunk) => (stderr += chunk));
    child.on("error", (error) => resolve({ code: 1, stdout, stderr: `${stderr}${error.message}` }));
    child.on("close", (code) => resolve({ code: code ?? 1, stdout, stderr }));
    if (stdin !== undefined) {
      child.stdin.on("error", () => {});
      child.stdin.end(stdin);
    }
  });
}

async function callTool(name, args) {
  const tool = TOOLS.find((entry) => entry.name === name);
  if (!tool) {
    throw new InvalidParams(`unknown tool "${name}"`);
  }
  validateArguments(tool, args);
  const cwd = path.resolve(args.cwd ?? process.cwd());
  const { code, stdout, stderr } = await runCompanion(tool.build(args), cwd);

  const text = (stdout.trim() || stderr.trim() || (code === 0 ? "ok" : `exit ${code}`)).trim();
  const result = { content: [{ type: "text", text: code === 0 ? text : [stderr.trim(), stdout.trim()].filter(Boolean).join("\n") || text }] };
  if (code !== 0) {
    result.isError = true;
    return result;
  }
  try {
    const parsed = JSON.parse(stdout);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      result.structuredContent = parsed;
    }
  } catch {
    // Plain text output.
  }
  return result;
}

async function handle(message) {
  switch (message.method) {
    case "initialize":
      return {
        protocolVersion: message.params?.protocolVersion ?? SUPPORTED_PROTOCOL,
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER_INFO
      };
    case "ping":
      return {};
    case "tools/list":
      return { tools: TOOLS.map(toolDefinition) };
    case "tools/call":
      return callTool(message.params?.name, message.params?.arguments ?? {});
    default: {
      const error = new Error(`Method not found: ${message.method}`);
      error.rpcCode = -32601;
      throw error;
    }
  }
}

function write(message) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
}

const lines = readline.createInterface({ input: process.stdin });
lines.on("line", async (line) => {
  if (!line.trim()) {
    return;
  }
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    write({ id: null, error: { code: -32700, message: "Parse error" } });
    return;
  }
  if (message === null || typeof message !== "object" || Array.isArray(message)) {
    write({ id: null, error: { code: -32600, message: "Invalid Request" } });
    return;
  }
  if (message.id === undefined) {
    return; // Notifications (initialized, cancelled, ...) need no reply.
  }
  try {
    write({ id: message.id, result: await handle(message) });
  } catch (error) {
    const code = error instanceof InvalidParams ? -32602 : (error.rpcCode ?? -32603);
    write({ id: message.id, error: { code, message: error.message } });
  }
});
lines.on("close", () => process.exit(0));
