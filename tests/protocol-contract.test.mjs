import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { makeTempDir, run } from "./helpers.mjs";

const SCRIPTS = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "plugins", "codex", "scripts");

// Method-looking string literals the plugin sends or listens for.
const METHOD_PATTERN =
  /["']((?:thread|turn|item|review|account|config|model|externalAgentConfig|fs|command|app|skills|mcpServer|plugin|hook)\/[A-Za-z/]+)["']/g;

function codexAvailable() {
  const probe = run("codex", ["--version"], {});
  return probe.status === 0;
}

function generateSchema(extraArgs) {
  const out = makeTempDir("codex-schema-");
  const result = run("codex", ["app-server", "generate-json-schema", ...extraArgs, "--out", out], {});
  if (result.status !== 0) {
    return null;
  }
  return out;
}

function methodsIn(schemaDir, file) {
  const filePath = path.join(schemaDir, file);
  if (!fs.existsSync(filePath)) {
    return new Set();
  }
  const schema = JSON.parse(fs.readFileSync(filePath, "utf8"));
  const methods = new Set();
  for (const variant of schema.oneOf ?? []) {
    for (const method of variant.properties?.method?.enum ?? []) {
      methods.add(method);
    }
  }
  return methods;
}

function allMethods(schemaDir) {
  return new Set(
    ["ClientRequest.json", "ServerNotification.json", "ServerRequest.json"].flatMap((file) => [
      ...methodsIn(schemaDir, file)
    ])
  );
}

function pluginMethods() {
  const used = new Set();
  const visit = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        visit(full);
      } else if (entry.name.endsWith(".mjs")) {
        for (const match of fs.readFileSync(full, "utf8").matchAll(METHOD_PATTERN)) {
          used.add(match[1]);
        }
      }
    }
  };
  visit(SCRIPTS);
  return used;
}

const skipReason = codexAvailable() ? false : "codex CLI not installed";

test("every protocol method the plugin uses exists in the installed Codex schema", { skip: skipReason }, () => {
  const experimental = generateSchema(["--experimental"]);
  assert.ok(experimental, "codex app-server generate-json-schema --experimental failed");
  const known = allMethods(experimental);
  assert.ok(known.size > 50, `suspiciously small schema (${known.size} methods)`);

  const unknown = [...pluginMethods()].filter((method) => !known.has(method)).sort();
  assert.deepEqual(unknown, [], "methods the installed Codex does not define");
});

test("methods that only exist in the experimental API are covered by the experimentalApi opt-in", { skip: skipReason }, async () => {
  const stable = generateSchema([]);
  const experimental = generateSchema(["--experimental"]);
  assert.ok(stable && experimental);

  const stableMethods = allMethods(stable);
  const experimentalOnly = [...pluginMethods()].filter(
    (method) => allMethods(experimental).has(method) && !stableMethods.has(method)
  );
  if (experimentalOnly.length === 0) {
    return;
  }

  const source = fs.readFileSync(path.join(SCRIPTS, "lib", "app-server.mjs"), "utf8");
  assert.match(
    source,
    /experimentalApi:\s*EXPERIMENTAL_API/,
    `experimental-only methods in use (${experimentalOnly.join(", ")}) need experimentalApi at initialize`
  );
  assert.match(source, /CODEX_COMPANION_EXPERIMENTAL_API !== "0"/, "the opt-in must default to on");
});
