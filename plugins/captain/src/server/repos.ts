import { join } from "node:path";
import type { Drive } from "./drive.ts";
import type { Blocker } from "./output.ts";
import type { Repo } from "./store.ts";

export type BbProject = { id: string; name: string };

/** Find a bb project by id, else by exact name (case-insensitive). */
export function resolveBbProject(
  address: string,
  projects: readonly BbProject[],
): { project: BbProject } | { blocker: Blocker } {
  const wanted = address.trim();
  const byId = projects.find((project) => project.id === wanted);
  if (byId !== undefined) return { project: byId };
  const named = projects.filter((project) => project.name.toLowerCase() === wanted.toLowerCase());
  const [only] = named;
  if (only !== undefined && named.length === 1) return { project: only };
  if (named.length > 1) {
    return {
      blocker: {
        reason: `${named.length} bb projects are named ${JSON.stringify(wanted)}`,
        fix: `pass the project id: ${named.map((project) => project.id).join(", ")}`,
      },
    };
  }
  return {
    blocker: { reason: `no bb project is ${JSON.stringify(wanted)}`, fix: "bb project list" },
  };
}

export function repoPolicy(drive: Drive, dir: string | null, repo: Repo, maxBytes?: number) {
  const id = repo.bbProjectId;
  if (!/^[a-zA-Z0-9_-]+$/u.test(id)) throw new Error("Invalid bb project id for Drive policy");
  const read = (name: string) => {
    const driveFile = `repos/${name}.md`;
    return { driveFile, body: dir ? drive.read(join(dir, driveFile), maxBytes) : null };
  };
  const primary = read(id);
  const key = repo.linearTeamKey;
  return primary.body === null && key && /^[A-Z0-9_-]+$/iu.test(key) ? read(key) : primary;
}
