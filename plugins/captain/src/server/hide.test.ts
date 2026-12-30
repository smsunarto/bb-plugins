import { describe, expect, test } from "vite-plus/test";
import { captainContract, CAPTAINS_TAG, HIDDEN_CAPTAINS_TAG } from "../contract/rpc.ts";
import { captainHost, giveOwnProject, newCaptain } from "../../test/test-host.ts";

type Ids = { ids: string[] };

async function hideHost() {
  const host = await captainHost();
  const own = await newCaptain(host);
  await giveOwnProject(host, own);
  const shared = await newCaptain(host, ["--name", "Shared", "--repo", "bb-plugins"]);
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
});
