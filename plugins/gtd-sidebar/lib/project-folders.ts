// Which folder a project header's menu offers, and opening it. Both go by bb's
// own project and machine records; the app only ever names a project.
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { folderHostContract, type OpenFolderResult } from "./open-folder.ts";
import type { ProjectFolder } from "./rpc-contract.ts";

type Host = Awaited<ReturnType<BbPluginApi["sdk"]["hosts"]["list"]>>[number];
type Project = Awaited<ReturnType<BbPluginApi["sdk"]["projects"]["list"]>>[number];

/** Longer than a machine takes to start its worker and open a window. */
const OPEN_TIMEOUT_MS = 10_000;

const FAILURES: Record<Exclude<OpenFolderResult, "opened">, (machine: string) => string> = {
  missing: (machine) => `The project’s folder is gone from ${machine}.`,
  noDesktop: (machine) => `${machine} has no desktop to show the folder on.`,
  failed: (machine) => `Couldn’t open the folder on ${machine}.`,
};

/** The project's folder on the user's machine, else its default one; null when it has none. */
function pickFolder(project: Project, hosts: ReadonlyMap<string, Host>, localId: string) {
  const sources = project.sources.filter((source) => hosts.has(source.hostId));
  const source =
    sources.find(({ hostId }) => hostId === localId) ??
    sources.find(({ isDefault }) => isDefault) ??
    sources[0];
  if (source === undefined) return null;
  return { path: source.path, host: hosts.get(source.hostId)!, local: source.hostId === localId };
}

export function createProjectFolders(bb: BbPluginApi, localMachineId: () => Promise<string>) {
  const client = bb.hosts.experimental_client({ contract: folderHostContract });

  /** Reads bb's records only, so a sleeping machine never holds up a menu. */
  async function folders() {
    const [projects, hosts, setting] = await Promise.all([
      bb.sdk.projects.list(),
      bb.sdk.hosts.list(),
      localMachineId(),
    ]);
    // As the sidebar's own `useLocalMachine` has it.
    const localId = setting.trim() || (await bb.sdk.system.config()).primaryHostId || "";
    const hostById = new Map(hosts.map((host) => [host.id, host]));
    return new Map(projects.map((project) => [project.id, pickFolder(project, hostById, localId)]));
  }

  return {
    async list(): Promise<ProjectFolder[]> {
      return [...(await folders())].flatMap(([projectId, folder]) => {
        if (folder === null) return [];
        const { path, host, local } = folder;
        const fileManager = host.os?.family === "macos" ? "finder" : "other";
        return [{ projectId, path, machine: host.name, opensIn: local ? fileManager : null }];
      });
    },

    async open(projectId: string): Promise<{ failure: string | null }> {
      const folder = (await folders()).get(projectId);
      if (!folder?.local) {
        return { failure: "This project has no folder on your machine." };
      }
      const { path, host } = folder;
      if (host.status !== "connected") return { failure: `${host.name} is offline.` };
      try {
        const { result } = await client.call(
          "openFolder",
          { path },
          { hostId: host.id, timeoutMs: OPEN_TIMEOUT_MS },
        );
        return { failure: result === "opened" ? null : FAILURES[result](host.name) };
      } catch (error) {
        bb.log.warn(`gtd-sidebar: opening a project folder on ${host.id} failed: ${String(error)}`);
        return { failure: FAILURES.failed(host.name) };
      }
    },
  };
}
