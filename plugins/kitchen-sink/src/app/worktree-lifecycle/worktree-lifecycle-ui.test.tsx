import { expect, mock, test } from "bun:test";
import { installDom } from "@bb-plugins/testing";

installDom();
for (const name of ["Event", "CustomEvent", "FocusEvent", "KeyboardEvent", "PointerEvent"] as const)
  if (name in window)
    Object.defineProperty(globalThis, name, { configurable: true, value: window[name as "Event"] });

const { act, fireEvent, waitFor, within } = await import("@testing-library/react");
const { createElement, Fragment } = await import("react");
const { loadPluginApp, renderSlot } = await import("@get-bb/plugin-sdk/testing/app");
const { queryClient } = await import("../query.ts");

const worktreeThread = {
  id: "thr_wt",
  projectId: "proj_1",
  environment: {
    id: "env_wt",
    name: "wt-1",
    branchName: "feat/hooks",
    path: "/worktrees/wt-1",
    isWorktree: true,
    providerId: "git-worktree",
    workspaceDisplayKind: "managed-worktree",
  },
  host: { id: "host_pc", name: "Dev PC", experimental_icon: "MachineDesktopLinux" },
  experimental_workEnvironmentIds: [] as string[],
};

test("ScriptDialog lets users configure lifecycle hooks and previewUrl and validates bad URLs", async () => {
  queryClient.clear();
  const app = await loadPluginApp(() => import("../app.tsx"));
  const workspaceRow = app.threadContextCardRows.find((row) => row.id === "workspace");
  const editorOverlay = app.appOverlays.find((entry) => entry.id === "script-editor");
  if (!workspaceRow || !editorOverlay) throw new Error("Missing workspace row or script editor");

  const save = mock(async (input: unknown) => ({
    scripts: [(input as { edit: { script: unknown } }).edit.script],
  }));

  const Host = () =>
    createElement(
      Fragment,
      null,
      createElement(workspaceRow.component, {
        threadId: worktreeThread.id,
        projectId: worktreeThread.projectId,
        environment: { id: worktreeThread.environment.id },
      }),
      createElement(editorOverlay.component as never),
    );

  const slot = renderSlot(
    { id: "host", component: Host } as never,
    {},
    {
      pluginId: "kitchen-sink",
      sidebarThreads: {
        status: "ready",
        threads: [worktreeThread] as never,
        projects: [{ id: "proj_1", name: "bb-plugins" }] as never,
      },
      rpc: {
        projectScripts: () => ({ scripts: [] }),
        saveProjectScript: save,
        threadDevServers: () => ({ servers: [] }),
      } as never,
    },
  );

  fireEvent.click(await slot.findByText("Add project script"));
  fireEvent.change(await slot.findByRole("textbox", { name: "Name" }), {
    target: { value: "Dev server" },
  });
  fireEvent.change(slot.getByRole("textbox", { name: "Command" }), {
    target: { value: "bun run dev" },
  });

  // Invalid preview URL disables Save with a clear hint.
  const previewInput = slot.getByLabelText("Preview URL");
  fireEvent.change(previewInput, { target: { value: "not-a-url" } });
  expect((slot.getByRole("button", { name: "Save" }) as HTMLButtonElement).disabled).toBe(true);
  expect(slot.getByText("Preview URL must start with http:// or https://.")).toBeTruthy();

  // Valid preview URL unlocks Auto-open preview toggle and Save.
  fireEvent.change(previewInput, { target: { value: "http://localhost:3000" } });
  const autoOpenSwitch = slot.getByRole("switch", { name: /Auto-open preview/ });
  fireEvent.click(autoOpenSwitch);

  // Toggling Run on worktree create reveals Run in background (default checked); toggle it off -> async: false.
  fireEvent.click(slot.getByRole("switch", { name: /Run on worktree create/ }));
  const asyncSwitch = slot.getByRole("switch", { name: /Run in background/ });
  expect(asyncSwitch.getAttribute("aria-checked")).toBe("true");
  fireEvent.click(asyncSwitch);

  fireEvent.click(slot.getByRole("switch", { name: /Stop on settle/ }));
  fireEvent.click(slot.getByRole("switch", { name: /Run on settle/ }));

  fireEvent.click(slot.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(save).toHaveBeenCalledTimes(1));

  expect(save.mock.calls[0]?.[0]).toMatchObject({
    projectId: "proj_1",
    edit: {
      kind: "upsert",
      script: {
        name: "Dev server",
        command: "bun run dev",
        runOnWorktreeCreate: true,
        async: false,
        stopOnSettle: true,
        runOnSettle: true,
        previewUrl: "http://localhost:3000",
        autoOpenPreview: true,
      },
    },
  });

  slot.unmount();
});

test("DevServers rows show live ports in context card and mobile info row, open URL, and stop server", async () => {
  queryClient.clear();
  const app = await loadPluginApp(() => import("../app.tsx"));
  const workspaceRow = app.threadContextCardRows.find((row) => row.id === "workspace");
  const serversInfoRow = app.threadInfoRows.find((row) => row.id === "dev-servers");
  if (!workspaceRow || !serversInfoRow) throw new Error("Missing workspace or dev-servers row");

  const openUrl = mock((_url: string) => true);
  const stopDevServer = mock(async (_input: unknown) => ({ stopped: true, port: 3000 }));
  let probeCalls = 0;

  const props = {
    threadId: worktreeThread.id,
    projectId: worktreeThread.projectId,
    environment: { id: worktreeThread.environment.id },
  };

  const Host = ({ visible = true }: { visible?: boolean }) =>
    visible
      ? createElement(
          Fragment,
          null,
          createElement(workspaceRow.component, props),
          createElement(serversInfoRow.component, props),
        )
      : null;

  const slot = renderSlot(
    { id: "host", component: Host } as never,
    {},
    {
      pluginId: "kitchen-sink",
      sidebarThreads: {
        status: "ready",
        threads: [worktreeThread] as never,
        projects: [{ id: "proj_1", name: "bb-plugins" }] as never,
      },
      openUrl,
      rpc: {
        projectScripts: () => ({ scripts: [] }),
        threadDevServers: () => {
          probeCalls += 1;
          return {
            servers: [{ port: 3000, url: "http://localhost:3000", pid: 4321, command: "vite" }],
          };
        },
        stopDevServer,
      } as never,
    },
  );

  const portLabels = await slot.findAllByText("localhost:3000");
  expect(portLabels.length).toBeGreaterThanOrEqual(2);

  // Clicking the port opens its URL via bb navigation.
  fireEvent.click(portLabels[0]!);
  expect(openUrl).toHaveBeenCalledWith("http://localhost:3000");

  // Stop buttons carry 44x44px coarse mobile touch-target classes (`size-11`) and invoke stopDevServer.
  const stopButtons = slot.getAllByRole("button", { name: "Stop server on port 3000" });
  expect(stopButtons.length).toBe(2);
  for (const button of stopButtons) {
    expect(button.className).toContain("max-md:pointer-coarse:size-11");
  }

  fireEvent.click(stopButtons[0]!);
  await waitFor(() => expect(stopDevServer).toHaveBeenCalledTimes(1));
  expect(stopDevServer.mock.calls[0]?.[0]).toEqual({
    threadId: "thr_wt",
    port: 3000,
    pid: 4321,
    environmentId: "env_wt",
  });

  // Unmounting the card stops all probing.
  const callsBeforeUnmount = probeCalls;
  slot.rerender(createElement(Host, { visible: false }));
  expect(slot.queryByText("localhost:3000")).toBeNull();
  expect(probeCalls).toBe(callsBeforeUnmount);

  slot.unmount();
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((onResolve, onReject) => {
    resolve = onResolve;
    reject = onReject;
  });
  return { promise, resolve, reject };
}

type StopResult = { stopped: boolean; port: number };

/** The details card and the Info tab over two servers, with each stop and list refresh held open. */
async function renderDevServers() {
  queryClient.clear();
  const app = await loadPluginApp(() => import("../app.tsx"));
  const workspaceRow = app.threadContextCardRows.find((row) => row.id === "workspace");
  const serversInfoRow = app.threadInfoRows.find((row) => row.id === "dev-servers");
  if (!workspaceRow || !serversInfoRow) throw new Error("Missing workspace or dev-servers row");

  const listed = [3000, 8080].map((port) => ({
    port,
    url: `http://localhost:${port}`,
    pid: port + 1,
    command: "vite",
  }));
  let servers = listed;
  let refresh: ReturnType<typeof deferred<void>> | null = null;
  const stops = new Map<number, ReturnType<typeof deferred<StopResult>>>();
  const openUrl = mock((_url: string) => true);
  const stopDevServer = mock((input: unknown) => {
    const { port } = input as { port: number };
    const stop = deferred<StopResult>();
    stops.set(port, stop);
    return stop.promise;
  });

  const props = {
    threadId: worktreeThread.id,
    projectId: worktreeThread.projectId,
    environment: { id: worktreeThread.environment.id },
  };
  const Host = ({ card = true }: { card?: boolean }) =>
    createElement(
      Fragment,
      null,
      createElement(
        "section",
        { "aria-label": "Card" },
        card ? createElement(workspaceRow.component, props) : null,
      ),
      createElement(
        "section",
        { "aria-label": "Info" },
        createElement(serversInfoRow.component, props),
      ),
    );
  const slot = renderSlot(
    { id: "host", component: Host } as never,
    {},
    {
      pluginId: "kitchen-sink",
      sidebarThreads: {
        status: "ready",
        threads: [worktreeThread] as never,
        projects: [{ id: "proj_1", name: "bb-plugins" }] as never,
      },
      openUrl,
      rpc: {
        projectScripts: () => ({ scripts: [] }),
        threadDevServers: async () => {
          await refresh?.promise;
          return { servers };
        },
        stopDevServer,
      } as never,
    },
  );

  const region = (name: "Card" | "Info") =>
    within(slot.getByRole("region", { name })) as ReturnType<typeof within>;
  const stopButton = (name: "Card" | "Info", port: number) =>
    region(name).queryByRole("button", {
      name: `Stop server on port ${port}`,
    }) as HTMLButtonElement | null;
  const spinners = (name: "Card" | "Info") =>
    slot.getByRole("region", { name }).querySelectorAll('[data-icon="Spinner"]').length;
  await waitFor(() => {
    expect(stopButton("Card", 8080)).toBeTruthy();
    expect(stopButton("Info", 8080)).toBeTruthy();
  });

  return {
    slot,
    openUrl,
    stopDevServer,
    stopButton,
    spinners,
    cardRow: (port: number) =>
      region("Card")
        .getByText(`localhost:${port}`)
        .closest('[data-testid="bb-thread-context-card-row"]') as HTMLElement,
    showCard: (card: boolean) => slot.rerender(createElement(Host, { card })),
    /** Ends a stop. The refreshed list then waits for the returned function. */
    async succeed(port: number) {
      const held = deferred<void>();
      refresh = held;
      servers = servers.filter((server) => server.port !== port);
      await act(async () => stops.get(port)?.resolve({ stopped: true, port }));
      return () => act(async () => held.resolve());
    },
    fail: (port: number) => act(async () => stops.get(port)?.reject(new Error("offline"))),
  };
}

test("a stopping server spins in the card and the Info tab until the list drops it", async () => {
  const view = await renderDevServers();
  expect([view.spinners("Card"), view.spinners("Info")]).toEqual([0, 0]);

  fireEvent.click(view.stopButton("Card", 3000)!);
  await waitFor(() => expect([view.spinners("Card"), view.spinners("Info")]).toEqual([1, 1]));

  // The card row carries the spinner itself, since bb hides a row's action away from the pointer.
  const row = view.cardRow(3000);
  expect(row.querySelector('[data-icon="Spinner"]')).toBeTruthy();
  expect(row.textContent).toContain("Stopping");
  expect(row.textContent).not.toContain("vite");
  expect(view.stopButton("Card", 3000)).toBeNull();
  fireEvent.click(row);
  expect(view.openUrl).not.toHaveBeenCalled();

  const info = view.stopButton("Info", 3000)!;
  expect(info.querySelector('[data-icon="Spinner"]')).toBeTruthy();
  expect(info.getAttribute("aria-busy")).toBe("true");
  fireEvent.click(info);
  expect(view.stopDevServer).toHaveBeenCalledTimes(1);

  // A reopened card still knows.
  view.showCard(false);
  expect(view.spinners("Card")).toBe(0);
  view.showCard(true);
  await waitFor(() => expect(view.spinners("Card")).toBe(1));

  // Stopped, but still listed: neither surface may offer Stop again.
  const refreshed = await view.succeed(3000);
  expect([view.spinners("Card"), view.spinners("Info")]).toEqual([1, 1]);
  await refreshed();
  await waitFor(() => expect(view.slot.queryAllByText("localhost:3000")).toHaveLength(0));
  expect([view.spinners("Card"), view.spinners("Info")]).toEqual([0, 0]);
  expect(view.stopButton("Card", 8080)).toBeTruthy();

  view.slot.unmount();
});

test("two servers stop on their own, and a failed stop offers Stop again", async () => {
  const view = await renderDevServers();

  fireEvent.click(view.stopButton("Card", 3000)!);
  await waitFor(() => expect(view.spinners("Info")).toBe(1));
  expect(view.stopButton("Info", 8080)!.disabled).toBe(false);
  fireEvent.click(view.stopButton("Info", 8080)!);
  await waitFor(() => expect([view.spinners("Card"), view.spinners("Info")]).toEqual([2, 2]));
  expect(view.stopDevServer.mock.calls.map(([input]) => (input as StopResult).port)).toEqual([
    3000, 8080,
  ]);

  await view.fail(3000);
  await waitFor(() => expect([view.spinners("Card"), view.spinners("Info")]).toEqual([1, 1]));
  expect(view.stopButton("Card", 3000)).toBeTruthy();
  const info = view.stopButton("Info", 3000)!;
  expect(info.disabled).toBe(false);
  expect(info.hasAttribute("aria-busy")).toBe(false);
  expect(info.querySelector("svg")).toBeTruthy();
  expect(view.cardRow(3000).textContent).toContain("vite");

  const refreshed = await view.succeed(8080);
  await refreshed();
  await waitFor(() => expect(view.slot.queryAllByText("localhost:8080")).toHaveLength(0));
  expect([view.spinners("Card"), view.spinners("Info")]).toEqual([0, 0]);

  view.slot.unmount();
});

for (const outcome of ["active", "settled", "failed"] as const) {
  test(`a stopOnSettle launch opens its preview only after successful tracking (${outcome})`, async () => {
    queryClient.clear();
    const app = await loadPluginApp(() => import("../app.tsx"));
    const workspaceRow = app.threadContextCardRows.find((row) => row.id === "workspace");
    if (!workspaceRow) throw new Error("Missing workspace row");

    const openUrl = mock((_url: string) => true);
    const openTerminal = mock(() => true);
    const close = mock(async (_input: unknown) => ({}) as never);
    const recordScriptTerminal = mock(async (_input: unknown) => {
      if (outcome === "failed") throw new Error("offline");
      return { recorded: true as const, settled: outcome === "settled" };
    });

    const slot = renderSlot(
      workspaceRow,
      {
        threadId: worktreeThread.id,
        projectId: worktreeThread.projectId,
        environment: { id: worktreeThread.environment.id },
      },
      {
        pluginId: "kitchen-sink",
        sidebarThreads: {
          status: "ready",
          threads: [worktreeThread] as never,
          projects: [{ id: "proj_1", name: "bb-plugins" }] as never,
        },
        openUrl,
        openTerminal,
        sdk: {
          terminals: {
            create: async () => ({ id: "term_dev_1" }) as never,
            close,
          },
        },
        rpc: {
          projectScripts: () => ({
            scripts: [
              {
                id: "dev",
                name: "Dev",
                command: "bun dev",
                stopOnSettle: true,
                previewUrl: "http://localhost:5173",
                autoOpenPreview: true,
              },
            ],
          }),
          recordScriptTerminal,
          threadDevServers: () => ({ servers: [] }),
        } as never,
      },
    );

    fireEvent.click(await slot.findByText("Run Dev"));
    await waitFor(() => expect(recordScriptTerminal).toHaveBeenCalledTimes(1));
    expect(recordScriptTerminal.mock.calls[0]?.[0]).toEqual({
      threadId: "thr_wt",
      scriptId: "dev",
      terminalId: "term_dev_1",
      stopOnSettle: true,
    });
    if (outcome === "active") {
      await waitFor(() => expect(openUrl).toHaveBeenCalledWith("http://localhost:5173"));
      expect(openTerminal).toHaveBeenCalledTimes(1);
    } else {
      if (outcome === "failed") {
        await waitFor(() =>
          expect(close).toHaveBeenCalledWith({ terminalId: "term_dev_1", mode: "force" }),
        );
      }
      expect(openTerminal).not.toHaveBeenCalled();
      expect(openUrl).not.toHaveBeenCalled();
    }
    if (outcome !== "failed") expect(close).not.toHaveBeenCalled();

    slot.unmount();
  });
}

test("editing a t3.json script shows override description and hides Delete", async () => {
  queryClient.clear();
  const app = await loadPluginApp(() => import("../app.tsx"));
  const workspaceRow = app.threadContextCardRows.find((row) => row.id === "workspace");
  const editorOverlay = app.appOverlays.find((entry) => entry.id === "script-editor");
  if (!workspaceRow || !editorOverlay) throw new Error("Missing workspace row or script editor");

  const Host = () =>
    createElement(
      Fragment,
      null,
      createElement(workspaceRow.component, {
        threadId: worktreeThread.id,
        projectId: worktreeThread.projectId,
        environment: { id: worktreeThread.environment.id },
      }),
      createElement(editorOverlay.component as never),
    );

  const slot = renderSlot(
    { id: "host", component: Host } as never,
    {},
    {
      pluginId: "kitchen-sink",
      sidebarThreads: {
        status: "ready",
        threads: [worktreeThread] as never,
        projects: [{ id: "proj_1", name: "bb-plugins" }] as never,
      },
      rpc: {
        projectScripts: () => ({
          scripts: [
            {
              id: "t3-dev",
              name: "Dev",
              command: "bun dev",
              source: "t3.json",
              runOnWorktreeCreate: true,
            },
          ],
        }),
        threadDevServers: () => ({ servers: [] }),
      } as never,
    },
  );

  await slot.findByText("Run Dev");
  const trigger = slot.getByRole("button", { name: "Project scripts" });
  act(() => {
    trigger.dispatchEvent(
      new window.MouseEvent("pointerdown", { bubbles: true, cancelable: true, button: 0 }),
    );
  });
  fireEvent.click(await slot.findByRole("menuitem", { name: "Edit Dev" }));
  expect(
    await slot.findByText("Loaded from t3.json. Saving creates a project override."),
  ).toBeTruthy();
  expect(slot.queryByRole("button", { name: "Delete" })).toBeNull();
  expect(
    slot.getByRole("switch", { name: /Run on worktree create/ }).getAttribute("aria-checked"),
  ).toBe("true");
  slot.unmount();
});
