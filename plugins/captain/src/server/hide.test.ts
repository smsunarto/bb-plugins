import { describe, expect, test } from "vitest";
import { captainContract, CAPTAINS_TAG, HIDDEN_CAPTAINS_TAG } from "../contract/rpc.ts";
import { captainHost, newCaptain, type CaptainHost } from "../../test/test-host.ts";

type Ids = { ids: string[] };

/** A Captain moved into the shared "Captains" project, as one started before BBP-292 is. */
async function sharedProjectCaptain(host: CaptainHost): Promise<string> {
  const captainId = await newCaptain(host, ["--name", "Shared", "--repo", "bb-plugins"]);
  host.bb.storage
    .database()
    .prepare(
      "UPDATE captains SET home_project_id = 'proj_captains', own_project = 0 WHERE thread_id = ?",
    )
    .run(captainId);
  host.updateThread(captainId, { projectId: "proj_captains" });
  return captainId;
}

async function hideHost() {
  const host = await captainHost();
  const own = await newCaptain(host);
  const shared = await sharedProjectCaptain(host);
  const rpc = (method: string, input: unknown) => host.callRpc(method, input);
  const hidden = async () => ((await rpc("hiddenCaptains", {})) as Ids).ids;
  return { host, own, shared, rpc, hidden };
}

describe("hiding a Captain from the sidebar", () => {
  test("Hide and Unhide flip hiddenCaptains and refresh only the hidden list", async () => {
    const { host, own, rpc, hidden } = await hideHost();
    expect(await hidden()).toEqual([]);
    const before = host.rpcInvalidations().flat().length;
    expect(await rpc("setHidden", { captainId: own, hidden: true })).toEqual({ hidden: true });
    // Roster reads such as adopt options and crew stay put; only the hidden list refreshes.
    expect(host.rpcInvalidations().flat().slice(before)).toEqual([HIDDEN_CAPTAINS_TAG]);
    expect(captainContract.hiddenCaptains.tags?.({} as never, {} as never)).toEqual([
      CAPTAINS_TAG,
      HIDDEN_CAPTAINS_TAG,
    ]);
    expect(await hidden()).toEqual([own]);
    // Hiding again is a no-op; Unhide shows it again.
    await rpc("setHidden", { captainId: own, hidden: true });
    expect(await hidden()).toEqual([own]);
    await rpc("setHidden", { captainId: own, hidden: false });
    expect(await hidden()).toEqual([]);
  });

  test("a hidden Captain stays a live Captain everywhere else", async () => {
    const { own, shared, rpc } = await hideHost();
    await rpc("setHidden", { captainId: own, hidden: true });
    expect(((await rpc("captains", {})) as Ids).ids).toEqual([own, shared]);
    expect(((await rpc("homeProjects", {})) as { projectIds: string[] }).projectIds).toHaveLength(
      2,
    );
    expect(await rpc("needsYou", { keys: [own] })).toEqual({ [own]: 0 });
    expect(await rpc("asks", { captainId: own })).toEqual({ items: [] });
  });

  test("hide state survives a reload, for a Captain in its own project and one in the shared project", async () => {
    const { host, own, shared, rpc, hidden } = await hideHost();
    await rpc("setHidden", { captainId: own, hidden: true });
    await rpc("setHidden", { captainId: shared, hidden: true });
    await host.reload();
    expect(await hidden()).toEqual([own, shared]);
    await rpc("setHidden", { captainId: shared, hidden: false });
    await host.reload();
    expect(await hidden()).toEqual([own]);
  });

  test("refuses a thread that is not a live Captain, and an archived Captain leaves the list", async () => {
    const { host, own, rpc, hidden } = await hideHost();
    await expect(rpc("setHidden", { captainId: "thr_other", hidden: true })).rejects.toThrow(
      /not a live Captain/u,
    );
    await rpc("setHidden", { captainId: own, hidden: true });
    await host.runCli(["archive", "--captain", own]);
    expect(await hidden()).toEqual([]);
    await expect(rpc("setHidden", { captainId: own, hidden: false })).rejects.toThrow(
      /not a live Captain/u,
    );
  });

  test("hiddenCaptains takes no input", async () => {
    const { rpc } = await hideHost();
    expect(await rpc("hiddenCaptains", null)).toEqual({ ids: [] });
    await expect(rpc("hiddenCaptains", { unexpected: true })).rejects.toThrow(
      /rpc input validation failed/u,
    );
  });
});
