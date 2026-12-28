/** The dotfiles repository is a checkout too, so its own AGENTS.md opens in Agent Instructions. */
export function instructionLink(path: string, hostId: string, rootPath: string): string | null {
  if (path !== "AGENTS.md") return null;
  return `/plugins/agent-instructions/instructions/projects/at/${encodeURIComponent(hostId)}/${encodeURIComponent(rootPath)}/${path}`;
}
