import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export function ensureAbsolutePath(cwd, maybePath) {
  return path.isAbsolute(maybePath) ? maybePath : path.resolve(cwd, maybePath);
}

export function createTempDir(prefix = "codex-plugin-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function readJsonFile(filePath) {
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

const PRIVATE_FILE_MODE = 0o600;
const PRIVATE_DIR_MODE = 0o700;

/**
 * Job records, logs and state hold the prompts sent to Codex and what it
 * answered, so they are readable by the owner only. The mode applies when a
 * file is created; chmod covers files left by an older, world-readable version.
 */
export function writePrivateFile(filePath, content) {
  fs.writeFileSync(filePath, content, { encoding: "utf8", mode: PRIVATE_FILE_MODE });
  try {
    fs.chmodSync(filePath, PRIVATE_FILE_MODE);
  } catch {
    // Best effort: some filesystems (and Windows) ignore POSIX modes.
  }
}

/** Creates the file only if it does not exist yet; returns whether this call created it. */
export function writePrivateFileOnce(filePath, content) {
  try {
    fs.writeFileSync(filePath, content, { encoding: "utf8", mode: PRIVATE_FILE_MODE, flag: "wx" });
    return true;
  } catch (error) {
    if (error?.code === "EEXIST") {
      return false;
    }
    throw error;
  }
}

export function appendPrivateFile(filePath, content) {
  fs.appendFileSync(filePath, content, { encoding: "utf8", mode: PRIVATE_FILE_MODE });
}

export function ensurePrivateDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true, mode: PRIVATE_DIR_MODE });
  try {
    fs.chmodSync(dirPath, PRIVATE_DIR_MODE);
  } catch {
    // Best effort, as above.
  }
}

export function writeJsonFile(filePath, value) {
  writePrivateFile(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

export function safeReadFile(filePath) {
  return fs.existsSync(filePath) ? fs.readFileSync(filePath, "utf8") : "";
}

export function isProbablyText(buffer) {
  const sample = buffer.subarray(0, Math.min(buffer.length, 4096));
  for (const value of sample) {
    if (value === 0) {
      return false;
    }
  }
  return true;
}

export function readStdinIfPiped() {
  if (process.stdin.isTTY) {
    return "";
  }
  return fs.readFileSync(0, "utf8");
}
