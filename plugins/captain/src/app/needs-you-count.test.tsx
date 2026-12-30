// @vitest-environment jsdom
/**
 * The sidebar's Needs you counts as the sidebar reads them: every Captain in one keyed query, over
 * the real server. bb fails that whole query when an answer leaves one Captain out.
 */
import { experimental_useRpcKeyedQuery as useRpcKeyedQuery } from "@get-bb/plugin-sdk/app";
import { cleanup, waitFor } from "@testing-library/react";
import { afterEach, expect, test } from "vite-plus/test";
import { crewTag, captainContract } from "../contract/rpc.ts";
import * as A from "../../test/app-fixtures.ts";
import { captainSession, newCaptain, pendingInteraction } from "../../test/test-host.ts";

afterEach(cleanup);

test("one Captain whose crew bb cannot list keeps its known items, and every other count", async () => {
  const { host, captainId, as, dispatch } = await captainSession({ tasks: ["BBP-1", "BBP-2"] });
  const other = await newCaptain(host, ["--name", "Rampage", "--repo", "rampage"]);
  const block = async (key: string, id: string) => {
    const thread = await dispatch(key);
    host.updateThread(thread, { status: "idle", hasPendingInteraction: true });
    host.interactions.set(thread, [pendingInteraction(thread, id, "Approve")]);
  };
  const ask = ["ask", "Pick the cache", "--task", "BBP-1", "--option", "Redis"];
  await as([...ask, "--option", "SQLite", "--detail", "Builds download it all again."]);
  await block("BBP-2", "int_1");
  host.unlisted.add(captainId);

  const keys = [captainId, other];
  function Counts() {
    const { data, error } = useRpcKeyedQuery({
      contract: captainContract,
      method: "needsYou",
      keys,
    });
    return <i>{error ? error.message : JSON.stringify(data ?? null)}</i>;
  }
  const slot = A.renderCaptainSlot(
    { component: Counts },
    {},
    { pluginId: "captain", rpc: { needsYou: (input: unknown) => host.callRpc("needsYou", input) } },
  );
  const shows = (count: number) =>
    waitFor(() =>
      expect(slot.container.textContent).toBe(JSON.stringify({ [captainId]: count, [other]: 0 })),
    );
  await shows(1);
  // The query still hears this Captain's changes, so the count corrects itself.
  host.unlisted.delete(captainId);
  await slot.behavior.experimental_invalidateRpc([crewTag(captainId)]);
  await shows(2);
});
