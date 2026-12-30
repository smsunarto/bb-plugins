// @vitest-environment jsdom
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vite-plus/test";
import { ago } from "../src/app/banner.tsx";
import { advisorContract, type Advisor, type AdvisorModels } from "../src/shared/contract.ts";

const app = await loadPluginApp(() => import("../src/app/app.tsx"));
const options = { pluginId: "scott-advisor", experimental_rpcContract: advisorContract };

afterEach(cleanup);

test.each([
  [0, "now"],
  [59_000, "now"],
  [-5_000, "now"],
  [5 * 60_000, "5m ago"],
  [119 * 60_000, "1h ago"],
  [49 * 3_600_000, "2d ago"],
])("%i ms after a review its age reads %s", (elapsed, text) => {
  expect(ago(1_000_000_000, 1_000_000_000 + elapsed)).toBe(text);
});

describe("the banner", () => {
  const banner = (status: Advisor["status"] | null, scope: "thread" | "new-thread" = "thread") =>
    renderSlot(
      { component: app.composerCustomizations[0]!.banners![0]!.component },
      {},
      {
        ...options,
        composer: {
          scope: (scope === "thread"
            ? { kind: "thread", threadId: "thr_1", projectId: "p", environmentId: null }
            : { kind: "new-thread", projectId: "p" }) as never,
        },
        experimental_panel: { toggleTab: () => true },
        rpc: {
          advisors: ({ keys }: { keys: string[] }) => ({
            [keys[0]!]: status === null ? null : { threadId: "thr_advisor", status },
          }),
        } as never,
      },
    );

  test("draws nothing for a thread that never consulted an advisor", async () => {
    const slot = banner(null);
    await waitFor(() => expect(slot.rpcCalls).toHaveLength(1));
    await act(async () => {});
    expect(slot.container.innerHTML).toBe("");
  });

  const finishedAt = Date.now() - 5 * 60_000;
  test.each<[Advisor["status"], string]>([
    [{ state: "reviewing" }, "Advisor Reviewing…"],
    [{ state: "needs-approval" }, "Advisor Needs your approval"],
    [{ state: "approved", finishedAt }, "Advisor Approved 5m ago"],
    [
      { state: "advised", finishedAt, summary: "Cover the retry path" },
      "Advisor Cover the retry path 5m ago",
    ],
    [{ state: "advised", finishedAt, summary: null }, "Advisor Gave its advice 5m ago"],
    [
      { state: "failed", finishedAt, reason: "it was stopped" },
      "Advisor Couldn’t review: it was stopped 5m ago",
    ],
  ])("%j reads as one line that opens the advisor", async (status, line) => {
    const slot = banner(status);
    const button = await slot.findByRole("button");
    const words = [...button.children].map((child) => child.textContent).filter(Boolean);
    expect(words.join(" ")).toBe(line);
    fireEvent.click(button);
    expect(slot.experimental_panelCalls).toEqual([
      expect.objectContaining({
        method: "toggleTab",
        options: { tab: { id: "advisor", context: { kind: "thread" }, availability: "action" } },
      }),
    ]);
  });
});

describe("the side-panel tab", () => {
  const tab = (advisor: Advisor | null) =>
    renderSlot(
      { component: app.tabs[0]!.component as never },
      { threadId: "thr_1", environment: null } as never,
      { ...options, rpc: { advisors: () => ({ thr_1: advisor }) } as never },
    );

  test("shows the advisor's own thread", async () => {
    const slot = tab({ threadId: "thr_advisor", status: { state: "reviewing" } });
    const chat = await slot.findByTestId("bb-thread-chat");
    expect(chat.dataset.threadId).toBe("thr_advisor");
    // The advisor's permissions follow the thread it advises.
    expect(chat.dataset.permissionPolicy ?? "inherit").toBe("inherit");
  });

  test("says when there is no advisor", async () => {
    expect((await tab(null).findByText(/has not consulted/)).textContent).toContain("advisor");
  });
});

describe("the settings", () => {
  const NEON = { providerId: "acp-antigravity", model: "gemini-4-neon", reasoningLevel: "high" };
  const provider = (id: string, displayName: string, available = true) =>
    ({ id, displayName, available, logoUrl: null, icon: null, strings: null }) as never;

  function settings(stored: AdvisorModels, setModel = vi.fn()) {
    let models = stored;
    renderSlot({ component: app.settingsSections[0]!.component }, {}, {
      ...options,
      providers: {
        status: "ready",
        providers: [
          provider("codex", "Codex"),
          provider("devin", "Devin"),
          provider("gone", "Uninstalled", false),
        ],
      },
      rpc: {
        models: () => models,
        setModel: ({ providerId, model }: { providerId: string; model: typeof NEON | null }) => {
          setModel(providerId, model);
          const { [providerId]: _previous, ...others } = models;
          models = model === null ? others : { ...others, [providerId]: model };
          return models;
        },
      } as never,
    } as never);
    return setModel;
  }
  const row = async (name: string) =>
    within((await screen.findByRole("switch", { name: `Advisor for ${name}` })).closest("li")!);

  test("give every available agent a row, and a picker to those with an advisor", async () => {
    settings({ codex: NEON });
    expect((await row("Codex")).getByLabelText<HTMLInputElement>("Model").value).toBe(NEON.model);
    expect((await row("Devin")).queryByLabelText("Model")).toBeNull();
    expect(screen.queryByText("Uninstalled")).toBeNull();
  });

  test("turn an agent's advisor on with a model to start from, and off", async () => {
    const setModel = settings({});
    fireEvent.click(await screen.findByRole("switch", { name: "Advisor for Devin" }));
    await waitFor(() => expect(setModel).toHaveBeenLastCalledWith("devin", NEON));
    await waitFor(async () => expect((await row("Devin")).getByLabelText("Model")).toBeTruthy());
    fireEvent.click(screen.getByRole("switch", { name: "Advisor for Devin" }));
    await waitFor(() => expect(setModel).toHaveBeenLastCalledWith("devin", null));
  });

  test("save a pick, but not the picker's own spelling of the stored one", async () => {
    const setModel = settings({ codex: NEON });
    const codex = await row("Codex");
    const apply = () =>
      fireEvent.click(codex.getByTestId("bb-provider-model-picker").querySelector("button")!);
    fireEvent.change(codex.getByLabelText("Service tier"), { target: { value: "default" } });
    apply();
    await act(async () => {});
    expect(setModel).not.toHaveBeenCalled();
    fireEvent.change(codex.getByLabelText("Model"), { target: { value: "gemini-helium" } });
    apply();
    await waitFor(() =>
      expect(setModel).toHaveBeenCalledWith(
        "codex",
        expect.objectContaining({ model: "gemini-helium" }),
      ),
    );
  });
});
