/**
 * Codex reports most failures as raw API or config text. These rules recognise
 * the ones people actually hit and say what to do about them, so a failed job
 * never ends in a bare "status: error".
 */
const HINTS = [
  {
    pattern: /401|unauthorized|refresh token|invalidated oauth|not logged in|requires openai authentication|sign in again/i,
    hint: "Codex is not signed in (or the login expired). Run `!codex login`, then `/codex:setup` to confirm."
  },
  {
    pattern: /model .*is not supported when using codex with a chatgpt account/i,
    hint: "That model is not available on a ChatGPT account. Pass --model <name> with one that is, or change `model` in ~/.codex/config.toml."
  },
  {
    pattern: /approval_policy .*no longer supported/i,
    hint: "Use --approval never, on-request or on-failure; `untrusted` was removed from Codex."
  },
  {
    pattern: /usage limit|rate limit|429|too many requests/i,
    hint: "The ChatGPT usage limit was reached. Wait for it to reset or use another account."
  },
  {
    pattern: /app-server exited|connection closed|app-server connection/i,
    hint: "The Codex app-server stopped. Rerun the command: a fresh one starts automatically."
  },
  {
    pattern: /ENOENT|command not found|not installed/i,
    hint: "Codex CLI was not found. Install it with `npm install -g @openai/codex`, then run `/codex:setup`."
  }
];

export function explainCodexError(message) {
  const text = String(message ?? "");
  for (const { pattern, hint } of HINTS) {
    if (pattern.test(text)) {
      return hint;
    }
  }
  return null;
}

/** The message with its hint on a second line, or unchanged when there is none. */
export function withHint(message) {
  const text = String(message ?? "");
  if (/\nHint: /.test(text)) {
    return text;
  }
  const hint = explainCodexError(text);
  return hint ? `${text}\nHint: ${hint}` : text;
}
