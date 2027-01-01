// @vitest-environment jsdom
import { afterEach, expect, test } from "vite-plus/test";
import { cleanup, fireEvent } from "@testing-library/react";
import { renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { sourceControlContract } from "../contract/rpc.ts";
import { LandedDirective } from "./landed-card.tsx";
import { legacyTargets } from "./legacy-card.tsx";

afterEach(cleanup);

const message = { id: "m1", threadId: "thread-a", turnId: null, projectId: null };

test("an old card's attributes name a pull request, a branch, or a list of both; anything else is none", () => {
  expect(legacyTargets({ pr: "acme/api#42", account: "scott" })?.map((t) => t.lookup)).toEqual([
    "pr:acme/api#42",
  ]);
  expect(
    legacyTargets({ branch: "0123456789ab", base: "aaaa111", head: "bbbb222" })?.map((t) => [
      t.lookup,
      t.head,
    ]),
  ).toEqual([["branch:0123456789ab", "bbbb222"]]);
  const targets = encodeURIComponent(
    JSON.stringify([{ pr: "acme/api#1" }, { branch: "0123456789ab", base: "a", head: "zz" }]),
  );
  expect(legacyTargets({ targets })?.map((t) => [t.lookup, t.head])).toEqual([
    ["pr:acme/api#1", null],
    ["branch:0123456789ab", null],
  ]);
  expect(legacyTargets({ pr: "https://evil.example/acme/api/pull/1" })).toBeNull();
  expect(legacyTargets({ targets: "%7Bnot json" })).toBeNull();
});

test("the landed card lists what landed as GitHub reports it", async () => {
  const slot = renderSlot(
    { component: LandedDirective },
    {
      attributes: { prs: "acme/api#42", commits: "acme/api@abcdef1", account: "scott" },
      source: "",
      message,
      openWorkspaceFile: null,
    },
    {
      experimental_rpcContract: sourceControlContract,
      pluginId: "source-control",
      sdk: { threads: { get: async () => ({ id: "thread-a", archivedAt: null }) } } as never,
      experimental_panel: { openTab: () => true },
      rpc: {
        landedCard: () => ({
          ok: true,
          landed: {
            prs: [
              {
                ref: { owner: "acme", repo: "api", number: 42 },
                title: "Route gh",
                url: "https://github.com/acme/api/pull/42",
                state: "merged",
              },
            ],
            commits: [
              {
                ref: { owner: "acme", repo: "api", sha: "abcdef1234" },
                branch: "main",
                landed: false,
                headline: "Fix the build",
                url: "https://github.com/acme/api/commit/abcdef1234",
              },
            ],
          },
        }),
      } as never,
    },
  );
  expect(await slot.findByText("1 of 2 merged")).toBeTruthy();
  expect(slot.getByText("Route gh")).toBeTruthy();
  expect(slot.getByText("Fix the build")).toBeTruthy();
  // A plain click on the pull request opens its review beside the thread.
  fireEvent.click(slot.getByText("Route gh"));
  expect(slot.inspection.experimental_panelCalls).toMatchObject([
    { method: "openTab", options: { params: { pr: "acme/api#42" } } },
  ]);
});
