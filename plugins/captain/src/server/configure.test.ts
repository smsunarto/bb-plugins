import { describe, expect, test } from "vite-plus/test";

import {
  captainSession,
  seedCrewRole,
  writeDrive,
  type CaptainHost,
} from "../../test/test-host.ts";

const CREW_LEAD = 'You are crew for the "Plugins" Captain';
type ConfigOverrides = Parameters<CaptainHost["resolveConfig"]>[0];

async function setup() {
  const { host, captainId, resolveConfig } = await captainSession();
  const drive = (path: string, text: string) => writeDrive(host, captainId, path, text);
  const captain = () =>
    resolveConfig({ thread: { id: captainId }, pluginMetadata: { captain: { name: "Plugins" } } });
  const crew = (id = "thr_crew", projectId = "proj_plugins", extra?: Partial<ConfigOverrides>) =>
    resolveConfig({
      thread: { id, parentThreadId: captainId },
      project: { id: projectId },
      ...extra,
    });
  const putReview = (threadId: string) =>
    seedCrewRole(host.server.store, captainId, { threadId, role: "review", rung: null });
  return { host, captainId, resolveConfig, drive, captain, crew, putReview };
}

describe("configure", () => {
  test("a Ship (or legacy merge) thread's metadata role wins over any other role record", async () => {
    const { drive, crew, putReview } = await setup();
    drive("CREW.md", "Never force-push.");
    putReview("thr_merge");
    const resolved = await crew("thr_merge", "proj_plugins", { pluginMetadata: { role: "merge" } });
    expect(resolved.instructions).toContain(CREW_LEAD);
    expect(resolved.instructions).toContain("Never force-push.");
    expect(resolved.instructions).not.toContain("# Role: Review");
    expect(resolved.skills).toEqual([]);
  });
});
