// Tests build their own plugin data dir and session id. Drop the ones inherited from an enclosing
// Claude Code session (with this plugin installed) so they cannot leak into the code under test.
delete process.env.CLAUDE_PLUGIN_DATA;
delete process.env.CODEX_COMPANION_SESSION_ID;
delete process.env.CODEX_COMPANION_TRANSCRIPT_PATH;
