import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { installFakeCodex, buildEnv } from "./fake-codex-fixture.mjs";
import { initGitRepo, makeTempDir, run } from "./helpers.mjs";

const SERVER = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "plugins", "codex", "scripts", "mcp-server.mjs");

function start(behavior = "review-ok") {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir, behavior);
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });
  const env = { ...buildEnv(binDir), CLAUDE_PLUGIN_DATA: makeTempDir("plugin-data-") };
  const child = spawn(process.execPath, [SERVER], { cwd: repo, env, stdio: ["pipe", "pipe", "pipe"] });
  const pending = new Map();
  let nextId = 1;
  readline.createInterface({ input: child.stdout }).on("line", (line) => {
    const message = JSON.parse(line);
    pending.get(message.id)?.(message);
  });
  const call = (method, params) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => reject(new Error(`no reply to ${method}`)), 20000);
      pending.set(id, (message) => {
        clearTimeout(timer);
        resolve(message);
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  const tool = (name, args = {}) => call("tools/call", { name, arguments: { cwd: repo, ...args } });
  return { repo, child, call, tool, raw: (text) => child.stdin.write(text), stop: () => child.kill() };
}

test("initialize advertises tools and the server identity", async () => {
  const s = start();
  const init = await s.call("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } });
  assert.equal(init.result.serverInfo.name, "codex-plugin-hybrid");
  assert.ok(init.result.capabilities.tools);
  assert.equal(init.result.protocolVersion, "2025-06-18");
  assert.deepEqual((await s.call("ping", {})).result, {});
  s.stop();
});

test("tools/list exposes the plugin commands with JSON schemas", async () => {
  const s = start();
  const { result } = await s.call("tools/list", {});
  const names = result.tools.map((tool) => tool.name).sort();
  assert.deepEqual(names, [
    "codex_adversarial_review",
    "codex_approvals",
    "codex_approve",
    "codex_cancel",
    "codex_deny",
    "codex_result",
    "codex_review",
    "codex_setup",
    "codex_status",
    "codex_steer",
    "codex_task"
  ]);
  const task = result.tools.find((tool) => tool.name === "codex_task");
  assert.equal(task.inputSchema.type, "object");
  assert.deepEqual(task.inputSchema.required, ["prompt"]);
  assert.deepEqual(task.inputSchema.properties.sandbox.enum, ["read-only", "workspace-write", "danger-full-access"]);
  assert.deepEqual(task.inputSchema.properties.approval.enum, ["never", "on-request", "on-failure"]);
  s.stop();
});

test("codex_task runs a task and returns the structured result", async () => {
  const s = start();
  const reply = await s.tool("codex_task", { prompt: "summarize the repo" });
  assert.notEqual(reply.result.isError, true, JSON.stringify(reply));
  const payload = JSON.parse(reply.result.content[0].text);
  assert.match(payload.rawOutput, /Handled the requested task/);
  assert.equal(reply.result.structuredContent.status, 0);
  s.stop();
});

test("sandbox and approval choices reach the task", async () => {
  const s = start();
  const refused = await s.tool("codex_task", { prompt: "x", approval: "on-request" });
  assert.equal(refused.result.isError, true);
  assert.match(refused.result.content[0].text, /--background/);
  s.stop();
});

test("codex_setup, codex_status and codex_result answer for an idle repository", async () => {
  const s = start();
  const setup = JSON.parse((await s.tool("codex_setup")).result.content[0].text);
  assert.equal(setup.compat.mode, "app-server");
  const status = await s.tool("codex_status");
  assert.equal(status.result.isError, undefined);
  await s.tool("codex_task", { prompt: "do a thing" });
  const result = await s.tool("codex_result");
  assert.match(result.result.content[0].text, /Handled the requested task/);
  s.stop();
});

test("a command that fails comes back as an error result with its message", async () => {
  const s = start();
  const reply = await s.tool("codex_approve");
  assert.equal(reply.result.isError, true);
  assert.match(reply.result.content[0].text, /No pending approval/i);
  s.stop();
});

test("bad input is rejected before anything runs", async () => {
  const s = start();
  assert.equal((await s.call("tools/call", { name: "codex_task", arguments: {} })).error.code, -32602);
  assert.equal((await s.call("tools/call", { name: "nope", arguments: {} })).error.code, -32602);
  assert.equal((await s.tool("codex_task", { prompt: "x", sandbox: "yolo" })).error.code, -32602);
  assert.equal((await s.tool("codex_task", { prompt: "x", cwd: "/definitely/not/here" })).error.code, -32602);
  assert.equal((await s.call("no/such/method", {})).error.code, -32601);
  s.stop();
});

test("a malformed line is answered with a parse error and the server keeps going", async () => {
  const s = start();
  const parse = new Promise((resolve) => {
    readline.createInterface({ input: s.child.stdout }).once("line", (line) => resolve(JSON.parse(line)));
  });
  s.raw("this is not json\n");
  assert.equal((await parse).error.code, -32700);
  assert.deepEqual((await s.call("ping", {})).result, {});
  s.stop();
});

test("a prompt with shell metacharacters is passed as text and never executed", async () => {
  const s = start();
  const canary = path.join(s.repo, "canary");
  const reply = await s.tool("codex_task", { prompt: `$(touch ${canary}); \`touch ${canary}\`; ' " && touch ${canary}` });
  assert.notEqual(reply.result.isError, true);
  assert.ok(!fs.existsSync(canary), "nothing was executed");
  s.stop();
});

test("JSON that is not a request object gets an Invalid Request error and the server survives", async () => {
  for (const line of ["null", "42", '"text"', "[]", "true"]) {
    const s = start();
    const reply = new Promise((resolve) => {
      readline.createInterface({ input: s.child.stdout }).once("line", (text) => resolve(JSON.parse(text)));
    });
    s.raw(`${line}\n`);
    assert.equal((await reply).error.code, -32600, line);
    assert.deepEqual((await s.call("ping", {})).result, {}, `still alive after ${line}`);
    s.stop();
  }
});
