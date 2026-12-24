// Unknown provider values never become output keys.
export const providers = Object.freeze(["codex", "claudeAgent", "antigravity", "cursor", "opencode", "unknown"]);

export function provider(turn) {
  const id = turn?.observed?.provider;
  return providers.includes(id) ? id : "unknown";
}
