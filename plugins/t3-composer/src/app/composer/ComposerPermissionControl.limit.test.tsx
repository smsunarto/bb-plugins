// @vitest-environment jsdom
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import {
  bb,
  publish,
  renderControl,
  resetFakeComposer,
  setControl,
  trigger,
} from "../../../test/permission-test-composer";
import { CEILING_REASON, type PermissionMode } from "../../core/permission-modes";
// workaround:t3-composer/thread-permission-reset begin
import { forgetAllPermissionModes } from "../../thread-permission-picks";
import { resetWindow } from "../../../test/reset-window";
// workaround:t3-composer/thread-permission-reset end

const MODELS = [{ id: "opus", model: "opus", displayName: "Opus", isDefault: true }];

/**
 * The machine limit as the real catalog reads it: BB's server holds each machine's limit,
 * answers `providers.models` with it, and reports a change as `host-connected` on that host,
 * the way its Settings → Machines route does. "mac" is the primary machine.
 */
const server = {
  limits: new Map<string, PermissionMode>(),
  /** Which machine each thread's environment is on. */
  threadHosts: new Map<string, string>(),
  /** Machines with no daemon session: BB 0.49 answers 200, Full Access and a model load error. */
  disconnected: new Set<string>(),
  /** Machines whose provider cannot list models: a load error, but the real limit. */
  signedOut: new Set<string>(),
  /** How many of the next `providers.models` reads reject, as on a timeout. */
  failNext: 0,
  /** How many of the next `environments.get` lookups reject. */
  failEnvironmentLookups: 0,
  reads: [] as { environmentId?: string; hostId?: string; preferCached?: boolean }[],
  /** Holds the next `providers.models` answers until the test lets them go. */
  held: null as null | (() => void)[],
  hostListeners: new Set<(event: { id?: string; changes: string[] }) => void>(),
  connectionListeners: new Set<(event: { state: string }) => void>(),
};

function hostOf(args: { environmentId?: string; hostId?: string }) {
  return args.hostId ?? args.environmentId?.replace(/^env-/, "") ?? "mac";
}

const PROVIDERS = [
  {
    id: "claude-code",
    displayName: "Claude Code",
    capabilities: { permissionModes: ["accept-edits", "auto", "full"] },
  },
];

const sdk = {
  environments: {
    get: async ({ environmentId }: { environmentId: string }) => {
      if (server.failEnvironmentLookups > 0) {
        server.failEnvironmentLookups -= 1;
        throw new Error("The operation timed out.");
      }
      return { id: environmentId, hostId: hostOf({ environmentId }) };
    },
  },
  hosts: {
    get: async ({ hostId }: { hostId: string }) => ({
      id: hostId,
      maxPermissionMode: server.limits.get(hostId)!,
      status: server.disconnected.has(hostId) ? "disconnected" : "connected",
    }),
  },
  system: { config: async () => ({ primaryHostId: "mac" }) },
  providers: {
    models: async (args: { environmentId?: string; hostId?: string; preferCached?: boolean }) => {
      server.reads.push({
        environmentId: args.environmentId,
        hostId: args.hostId,
        preferCached: args.preferCached,
      });
      const hostId = hostOf(args);
      const fail = server.failNext > 0;
      if (fail) server.failNext -= 1;
      if (server.held) await new Promise<void>((resolve) => server.held!.push(resolve));
      if (fail) throw new Error("The operation timed out.");
      if (server.disconnected.has(hostId)) {
        // BB 0.49's execution options: no machine session, so no machine, so Full Access.
        return {
          permissionCeiling: "full" as PermissionMode,
          providers: PROVIDERS,
          models: [],
          modelLoadError: { providerId: "claude-code", code: "failed", detail: "Not connected" },
        };
      }
      // Read when the server answers, as BB reads the limit from its database.
      const permissionCeiling = server.limits.get(hostId)!;
      if (server.signedOut.has(hostId)) {
        return {
          permissionCeiling,
          providers: PROVIDERS,
          models: [],
          modelLoadError: { providerId: "claude-code", code: "auth_required", detail: null },
        };
      }
      return { permissionCeiling, providers: PROVIDERS, models: MODELS, modelLoadError: null };
    },
  },
  subscribe: (args: { event: string; callback(event: unknown): void }) => {
    if (args.event === "host:changed") {
      server.hostListeners.add(args.callback);
      return () => server.hostListeners.delete(args.callback);
    }
    if (args.event === "realtime:connection") {
      const listener = args.callback;
      server.connectionListeners.add(listener);
      // BB replays its last connection state to a new listener.
      queueMicrotask(() => listener({ state: "connected" }));
      return () => server.connectionListeners.delete(listener);
    }
    return () => {};
  },
};

vi.mock(
  "./composer-handle",
  async () => (await import("../../../test/permission-test-composer")).composerHandleMock,
);
vi.mock("@get-bb/plugin-sdk/app", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@get-bb/plugin-sdk/app")>()),
  useSdk: () => sdk,
  experimental_useProviders: () => ({
    status: "ready",
    providers: [{ id: "claude-code", displayName: "Claude Code" }],
  }),
}));

const { ComposerPermissionControl } = await import("./ComposerPermissionControl");
setControl(ComposerPermissionControl);

/** Changes a machine's limit in Settings → Machines. */
async function setLimit(hostId: string, limit: PermissionMode) {
  server.limits.set(hostId, limit);
  await hostConnected(hostId);
}

async function hostConnected(hostId: string | undefined, times = 1) {
  await act(async () => {
    for (let i = 0; i < times; i += 1) {
      for (const listener of server.hostListeners) {
        listener({ id: hostId, changes: ["host-connected"] });
      }
    }
  });
}

/** Opens the menu once the machine has answered, which makes the trigger interactive. */
async function openMenu() {
  await waitFor(() => expect((trigger() as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(trigger());
  await screen.findAllByRole("menuitemradio");
}

function fullAccess() {
  return screen.getByRole("menuitemradio", { name: /Full Access/ });
}

function isDisabled(row: HTMLElement) {
  return row.getAttribute("aria-disabled") === "true" || row.hasAttribute("data-disabled");
}

const settle = (ms = 50) => act(() => new Promise<void>((resolve) => setTimeout(resolve, ms)));

/** What the model picker reads from the same store. */
const probe = { renders: 0, status: "" };

// oxlint-disable-next-line complexity/complexity -- a describe block of independent cases; nesting is the test layout, not logic.
describe("ComposerPermissionControl's machine limit", () => {
  beforeEach(() => {
    resetFakeComposer();
    server.limits = new Map([
      ["mac", "full"],
      ["linux", "full"],
    ]);
    server.threadHosts = new Map([
      ["a", "mac"],
      ["b", "linux"],
      ["c", "mac"],
    ]);
    // bb names each thread's environment in its composer scope.
    bb.environmentOf = (threadId) => `env-${server.threadHosts.get(threadId)}`;
    publish();
    bb.defaults.set("c", "auto");
    server.disconnected = new Set();
    server.signedOut = new Set();
    server.failNext = 0;
    server.failEnvironmentLookups = 0;
    server.reads = [];
    server.held = null;
    probe.renders = 0;
    probe.status = "";
  });
  afterEach(() => {
    cleanup();
    resetWindow();
    // workaround:t3-composer/thread-permission-reset begin
    forgetAllPermissionModes();
    // workaround:t3-composer/thread-permission-reset end
    server.hostListeners.clear();
    server.connectionListeners.clear();
  });

  it("raises the limit of a machine whose provider cannot list models", async () => {
    server.limits.set("mac", "auto");
    server.signedOut.add("mac");
    renderControl();
    await openMenu();
    expect(isDisabled(fullAccess())).toBe(true);

    await setLimit("mac", "full");

    await waitFor(() => expect(isDisabled(fullAccess())).toBe(false));
  });

  it("enables a refused mode again when the re-read that would confirm the refusal fails", async () => {
    renderControl();
    await waitFor(() => expect(server.reads).toHaveLength(1));
    // Refused for another reason than the limit, and the machine does not answer.
    bb.refuses = new Set(["full"]);
    server.failNext = 1;

    await openMenu();
    fireEvent.click(fullAccess());
    await waitFor(() => expect(server.reads).toHaveLength(2));
    await settle(100);

    await openMenu();
    expect(isDisabled(fullAccess())).toBe(false);
    expect(screen.queryByText(CEILING_REASON)).toBeNull();
  });
});
