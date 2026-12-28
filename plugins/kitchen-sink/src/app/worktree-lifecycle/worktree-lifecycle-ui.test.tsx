import { expect, mock, test } from "bun:test";
import { installDom } from "@bb-plugins/testing";

installDom();
for (const name of ["Event", "CustomEvent", "FocusEvent", "KeyboardEvent", "PointerEvent"] as const)
  if (name in window)
    Object.defineProperty(globalThis, name, { configurable: true, value: window[name as "Event"] });

const { act, fireEvent, waitFor } = await import("@testing-library/react");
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

for (const outcome of ["stopped", "failed"] as const) {
  test(`a Stop button shows a spinner until its server is gone (${outcome})`, async () => {
    queryClient.clear();
    const app = await loadPluginApp(() => import("../app.tsx"));
    const serversInfoRow = app.threadInfoRows.find((row) => row.id === "dev-servers");
    if (!serversInfoRow) throw new Error("Missing dev-servers row");

    const server = { port: 3000, url: "http://localhost:3000", pid: 4321, command: "vite" };
    const stop = deferred<{ stopped: boolean; port: number }>();
    const refresh = deferred<{ servers: (typeof server)[] }>();
    let probeCalls = 0;
    const stopDevServer = mock((_input: unknown) => stop.promise);

    const slot = renderSlot(
      serversInfoRow,
      { threadId: worktreeThread.id, projectId: worktreeThread.projectId } as never,
      {
        pluginId: "kitchen-sink",
        sidebarThreads: {
          status: "ready",
          threads: [worktreeThread] as never,
          projects: [{ id: "proj_1", name: "bb-plugins" }] as never,
        },
        rpc: {
          threadDevServers: () => (++probeCalls === 1 ? { servers: [server] } : refresh.promise),
          stopDevServer,
        } as never,
      },
    );

    const button = () =>
      slot.getByRole("button", { name: "Stop server on port 3000" }) as HTMLButtonElement;
    await slot.findByText("localhost:3000");
    expect(button().querySelector("rect")).toBeTruthy();
    expect(button().hasAttribute("aria-busy")).toBe(false);

    fireEvent.click(button());
    await waitFor(() => expect(button().getAttribute("aria-busy")).toBe("true"));
    expect(button().disabled).toBe(true);
    expect(button().querySelector("rect")).toBeNull();
    fireEvent.click(button());
    expect(stopDevServer).toHaveBeenCalledTimes(1);

    if (outcome === "stopped") {
      await act(async () => stop.resolve({ stopped: true, port: 3000 }));
      // Stopped, but still listed: the button must not offer Stop again.
      await waitFor(() => expect(probeCalls).toBe(2));
      expect(button().getAttribute("aria-busy")).toBe("true");
      await act(async () => refresh.resolve({ servers: [] }));
      await waitFor(() => expect(slot.queryByText("localhost:3000")).toBeNull());
    } else {
      await act(async () => stop.reject(new Error("offline")));
      await waitFor(() => expect(button().disabled).toBe(false));
      expect(button().hasAttribute("aria-busy")).toBe(false);
      expect(button().querySelector("rect")).toBeTruthy();
    }

    slot.unmount();
  });
}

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
