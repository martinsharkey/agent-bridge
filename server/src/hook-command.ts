// #119 follow-up (2026-11-01): the ONE predicate that decides "is this hook
// command an agent-bridge CLI call?" — shared by doctor's hooks-runtime
// CHECKER (checkHooksRuntime) and the CLI's hook WRITER (writeHostHooks), so
// a hook the checker flags as stale is exactly a hook the writer replaces.
// Before this module the two had separate tests and drifted: the checker
// recognised a QUOTED stale path (node "$HOME/.agent-bridge/cli/
// agent-bridge.mjs" session-start) while the writer did not, so `doctor
// --fix` appended the correct runtime hook NEXT TO the stale one and left
// the workspace FAILing hooks-runtime — the host runs every command in the
// file, so the stale CLI kept healing the workspace with old code (the
// original #119 downgrade, in a new costume).
//
// A command is ours when it runs `node` with a path to an agent-bridge CLI —
// any path form: quoted or unquoted, $HOME, ${HOME}, ~, absolute,
// ${CLAUDE_PROJECT_DIR}, or a Windows path — followed by a bridge
// sub-command (session-start, journal-hook). Anything else is the host's own
// hook (the ledger-hook lines, an owner's echo) and is never judged by the
// checker nor replaced by the writer.

/** Matches an agent-bridge CLI hook command in any path form. */
export const BRIDGE_HOOK_COMMAND_RE =
  /node\s+(?:"[^"]*agent-bridge(?:\.mjs)?"|\S*agent-bridge(?:\.mjs)?)\s+(?:session-start|journal-hook)\b/;

/** Is this hook command (from a host hooks file) an agent-bridge CLI call? */
export function isAgentBridgeHookCommand(command: unknown): boolean {
  return typeof command === "string" && BRIDGE_HOOK_COMMAND_RE.test(command);
}
