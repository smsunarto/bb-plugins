// @vitest-environment jsdom
import { afterEach, describe, expect, test } from "vite-plus/test";
import { cleanup, fireEvent, waitFor } from "@testing-library/react";
import { renderSlot } from "@get-bb/plugin-sdk/testing/app";
import type { ExperimentalThreadState, PluginThreadActionEntry } from "@get-bb/plugin-sdk/app";
import { sourceControlContract } from "../contract/rpc.ts";
import { LandedDirective } from "./landed-card.tsx";

afterEach(cleanup);

/** What `experimental_useThread` reports for a thread bb holds; only the fields the card reads matter. */
function threadState(id: string, overrides: Record<string, unknown> = {}): ExperimentalThreadState {
  return {
    status: "ready",
    thread: {
      id,
      projectId: "proj-1",
      parentThreadId: null,
      archivedAt: null,
      status: "idle",
      environmentId: null,
      originPluginId: null,
      workEnvironmentIds: [],
      ...overrides,
    } as never,
  };
}

function renderLanded(options: {
  threadId: string;
  /** What bb reports for the card's thread; omitted → bb has no such thread. */
  thread?: ExperimentalThreadState;
  archived?: string[];
  /** The server's answer; a merged #42 by default. */
  landed?: unknown;
}) {
  const archived = options.archived ?? [];
  return renderSlot(
    { component: LandedDirective },
    {
      attributes: { prs: "acme/api#42", account: "scott" },
      source: "",
      message: { id: "m1", threadId: options.threadId, turnId: null, projectId: null },
      openWorkspaceFile: null,
    },
    {
      experimental_rpcContract: sourceControlContract,
      pluginId: "source-control",
      threads: options.thread ? { [options.threadId]: options.thread } : {},
      // bb hands the resolver only the thread id.
      threadActions: ({ id }): PluginThreadActionEntry[] => [
        {
          key: "bb--core/archive",
          group: "4_lifecycle",
          action: {
            label: "Archive",
            icon: "Archive",
            run: async () => {
              archived.push(id);
            },
          },
        } as PluginThreadActionEntry,
      ],
      rpc: {
        landedCard: () =>
          options.landed ?? {
            ok: true,
            landed: {
              prs: [
                {
                  ref: { owner: "acme", repo: "api", number: 42 },
                  title: "Ship change",
                  url: "https://github.com/acme/api/pull/42",
                  state: "merged",
                },
              ],
              commits: [],
            },
          },
      } as never,
    },
  );
}

describe("LandedCard Settle button", () => {
  test("disables Settle with the stays-open reason for a root Captain thread", async () => {
    const slot = renderLanded({
      threadId: "thr_captain",
      thread: threadState("thr_captain", { originPluginId: "captain", parentThreadId: null }),
    });
    await slot.findByText("Landed");
    const button = slot.getByTestId("sc-landed-settle") as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    expect(slot.getByText("Captain threads stay open")).toBeTruthy();
  });

  test.each(["captain", "scott-tasks"] as const)(
    "offers the normal Settle button for a %s-origin crew child thread",
    async (originPluginId) => {
      const archived: string[] = [];
      const slot = renderLanded({
        threadId: "thr_crew",
        thread: threadState("thr_crew", { originPluginId, parentThreadId: "thr_captain" }),
        archived,
      });
      await slot.findByText("Landed");
      const button = slot.getByTestId("sc-landed-settle") as HTMLButtonElement;
      expect(button.disabled).toBe(false);
      expect(slot.queryByText("Captain threads stay open")).toBeNull();
      fireEvent.click(button);
      await waitFor(() => expect(archived).toEqual(["thr_crew"]));
    },
  );

  test("an archived thread reads Settled, and a thread bb does not have offers no Settle", async () => {
    const archived = renderLanded({
      threadId: "thr_a",
      thread: threadState("thr_a", { archivedAt: 200 }),
    });
    await archived.findByText("Landed");
    const settled = archived.getByRole("button", { name: /Settled/ }) as HTMLButtonElement;
    expect(settled.disabled).toBe(true);
    cleanup();
    const missing = renderLanded({ threadId: "thr_gone" });
    await missing.findByText("Landed");
    const settle = missing.getByRole("button", { name: /Settle thread/ }) as HTMLButtonElement;
    expect(settle.disabled).toBe(true);
  });
});

describe("LandedCard failed read", () => {
  test("warns, says how to recover, and demotes Settle to Settle anyway", async () => {
    const archived: string[] = [];
    const slot = renderLanded({
      threadId: "thr_a",
      thread: threadState("thr_a"),
      archived,
      landed: { ok: false, away: false, message: "No signed-in GitHub account can see acme/api." },
    });
    expect(await slot.findByText("Couldn't check")).toBeTruthy();
    expect(slot.getByTestId("sc-landed-card").textContent).toContain("gh auth login");
    const button = (await slot.findByTestId("sc-landed-settle")) as HTMLButtonElement;
    expect(button.textContent).toContain("Settle anyway");
    fireEvent.click(button);
    await waitFor(() => expect(archived).toEqual(["thr_a"]));
  });

  test("preserves ready state when a subsequent poll throws an error", async () => {
    let call = 0;
    const slot = renderSlot(
      { component: LandedDirective },
      {
        attributes: { prs: "acme/api#42", account: "scott" },
        source: "",
        message: { id: "m1", threadId: "thr_a", turnId: null, projectId: null },
        openWorkspaceFile: null,
      },
      {
        experimental_rpcContract: sourceControlContract,
        pluginId: "source-control",
        threads: { thr_a: threadState("thr_a") },
        rpc: {
          landedCard: () => {
            call += 1;
            if (call === 1) {
              return {
                ok: true,
                landed: {
                  prs: [
                    {
                      ref: { owner: "acme", repo: "api", number: 42 },
                      title: "Still open",
                      url: "https://github.com/acme/api/pull/42",
                      state: "open",
                    },
                  ],
                  commits: [],
                },
              };
            }
            throw new Error("transient disconnect");
          },
        } as never,
      },
    );
    expect(await slot.findByText("0 of 1 landed")).toBeTruthy();
    expect(slot.queryByText("Couldn't check")).toBeNull();
  });
});
