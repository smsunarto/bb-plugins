// @vitest-environment jsdom
import { afterEach, expect, it, vi, type Mock } from "vitest";
import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import type { Rule, Run } from "../lib/types";

afterEach(() => {
  const cancel = screen.queryByRole("button", { name: "Cancel" });
  if (cancel) fireEvent.click(cancel);
  cleanup();
});

const rule: Rule & { dangerous: boolean } = {
  id: "test-rule",
  name: "Review checkout",
  repo: "example/repo",
  enabled: false,
  mode: "shadow",
  triggers: ["ready_for_review", "new_commits"],
  commentKeywords: [],
  conditions: [{ kind: "exclude_author", logins: ["owner"] }],
  authorTrust: "past_contributors",
  requesterTrust: "org_members",
  prompt: "Check correctness.",
  request: {
    projectId: "project-test",
    providerId: "codex",
    model: "saved-model",
    reasoningLevel: "high",
    permissionMode: "auto",
    serviceTier: "ultrafast",
    sessionOptions: { custom: "keep" },
    environment: {
      type: "provider",
      environmentProviderId: "project-checkout",
      inputs: { path: "/saved/checkout" },
      machine: { type: "existing", hostId: "host-test" },
    },
  },
  dedupe: "once_per_head_sha",
  reviewStrategy: "update",
  visibility: "hidden",
  createdAt: 1,
  updatedAt: 1,
  commentTriggerEnabledAt: null,
  dangerous: false,
};

/** Providers and the permission modes bb reports for each. */
const PROVIDERS = [
  ["codex", ["accept-edits", "auto", "full"]],
  ["claude-code", ["accept-edits", "auto", "full"]],
  ["acp-antigravity", ["accept-edits", "full"]],
  ["full-only", ["full"]],
].map(([id, permissionModes]) => ({ id, capabilities: { permissionModes } })) as never;

async function mount(
  saveRule = vi.fn(async (_input: unknown) => ({ rule })),
  displayedRule = rule,
  projects: Record<string, unknown> = {},
) {
  const app = await loadPluginApp(() => import("../app"));
  const slot = renderSlot(
    app.navPanels[0]!,
    { subPath: "" },
    {
      rpc: {
        listRules: () => ({ rules: [displayedRule] }),
        listRuns: () => ({ runs: [] }),
        status: () => ({ ghLogin: "test" }),
        saveRule,
      },
      sdk: {
        hosts: { list: async () => [] },
        projects: { list: async () => [], ...projects },
      },
      providers: { status: "ready", providers: PROVIDERS },
    },
  );
  fireEvent.click(await slot.findByText(displayedRule.name));
  return { slot, saveRule };
}

it("saves an instructions edit without replacing a disabled rule's execution settings", async () => {
  const { slot, saveRule } = await mount();
  expect(slot.queryByRole("button", { name: /submit/i })).toBeNull();
  const instructions = slot.getByLabelText("Review instructions");
  expect(instructions.tagName).toBe("TEXTAREA");
  fireEvent.change(instructions, {
    target: { value: "Check failure handling." },
  });
  fireEvent.click(slot.getByRole("button", { name: "Save rule" }));
  await waitFor(() => expect(saveRule).toHaveBeenCalledOnce());
  expect(saveRule.mock.calls[0]?.[0]).toMatchObject({
    id: rule.id,
    rule: {
      enabled: false,
      prompt: "Check failure handling.",
      request: rule.request,
      mode: rule.mode,
      conditions: rule.conditions,
      dedupe: rule.dedupe,
      visibility: rule.visibility,
    },
  });
});

it("cancels without saving the draft", async () => {
  const { slot, saveRule } = await mount();
  fireEvent.change(slot.getByLabelText("Review instructions"), {
    target: { value: "Unsaved" },
  });
  fireEvent.click(slot.getByRole("button", { name: "Cancel" }));
  expect(saveRule).not.toHaveBeenCalled();
  fireEvent.click(await slot.findByText("Review checkout"));
  expect(slot.getByLabelText("Review instructions")).toHaveProperty("value", rule.prompt);
});

it("keeps the draft and exposes a retry when saving fails", async () => {
  const saveRule = vi.fn().mockRejectedValue(new Error("Server unavailable"));
  const { slot } = await mount(saveRule);
  fireEvent.change(slot.getByLabelText("Review instructions"), {
    target: { value: "Keep this draft" },
  });
  fireEvent.click(slot.getByRole("button", { name: "Save rule" }));
  await slot.findByRole("alert");
  await slot.findByText("Server unavailable");
  expect(slot.getByLabelText("Review instructions")).toHaveProperty("value", "Keep this draft");
  await waitFor(() =>
    expect(slot.getByRole("button", { name: "Save rule" })).not.toHaveProperty("disabled", true),
  );
});

it("requires saving changed settings before running a test", async () => {
  const { slot } = await mount();
  const summary = slot.getByText("Test this rule");
  fireEvent.click(summary);
  fireEvent.change(slot.getByLabelText("Review instructions"), {
    target: { value: "Unsaved behavior" },
  });
  expect(slot.getByText("Save your changes before testing this rule.")).toBeTruthy();
  expect(slot.queryByRole("button", { name: "Dry run" })).toBeNull();
});

it("restores an unsaved draft when the host remounts the panel", async () => {
  const { slot } = await mount();
  fireEvent.change(slot.getByLabelText("Review instructions"), {
    target: { value: "Survives mobile layout" },
  });
  slot.lifecycle.unmount();
  const app = await loadPluginApp(() => import("../app"));
  const restored = renderSlot(
    app.navPanels[0]!,
    { subPath: "" },
    {
      rpc: {
        listRules: () => ({ rules: [rule] }),
        listRuns: () => ({ runs: [] }),
        status: () => ({ ghLogin: "test" }),
      },
    },
  );
  expect(restored.getByLabelText("Review instructions")).toHaveProperty(
    "value",
    "Survives mobile layout",
  );
});

it("does not mark reordered saved filters as unsaved changes", async () => {
  const { slot } = await mount(undefined, {
    ...rule,
    conditions: [
      { kind: "paths", globs: ["src/**"] },
      { kind: "has_label", labels: ["review"] },
      { kind: "exclude_author", logins: ["owner"] },
    ],
  });
  fireEvent.click(slot.getByText("Test this rule"));
  expect(slot.queryByText("Save your changes before testing this rule.")).toBeNull();
  expect(slot.getByRole("button", { name: "Dry run" })).toBeTruthy();
});

it("shows every validation error under its field and focuses the first", async () => {
  const { slot, saveRule } = await mount();
  const name = slot.getByLabelText(/Rule name/);
  const repo = slot.getByLabelText(/Repository/);
  fireEvent.change(name, { target: { value: "" } });
  fireEvent.change(repo, { target: { value: "not a repo" } });
  fireEvent.click(slot.getByRole("button", { name: "Save rule" }));
  expect(await slot.findByRole("alert")).toHaveProperty(
    "textContent",
    "2 fields need attention before saving.",
  );
  expect(name.getAttribute("aria-invalid")).toBe("true");
  expect(repo.getAttribute("aria-invalid")).toBe("true");
  const nameError = document.getElementById(name.getAttribute("aria-describedby") ?? "");
  expect(nameError?.textContent).toBe("Give the rule a name.");
  expect(slot.getByText("Enter the repository as owner/repo.")).toBeTruthy();
  await waitFor(() => expect(document.activeElement).toBe(name));
  expect(saveRule).not.toHaveBeenCalled();

  // Errors track the draft once shown.
  fireEvent.change(name, { target: { value: "Fixed name" } });
  expect(name.getAttribute("aria-invalid")).toBe("false");
  expect(slot.getByRole("alert").textContent).toBe("1 field needs attention before saving.");
});

it("opens agent settings and flags them when a new rule has none", async () => {
  const { slot } = await mount();
  fireEvent.click(slot.getByRole("button", { name: "Cancel" }));
  fireEvent.click(await slot.findByRole("button", { name: "New rule" }));
  fireEvent.change(slot.getByLabelText(/Rule name/), { target: { value: "New" } });
  fireEvent.change(slot.getByLabelText(/Repository/), { target: { value: "example/repo" } });
  expect(slot.getByText("Not set: choose a project, folder, model.")).toBeTruthy();
  fireEvent.click(slot.getByRole("button", { name: "Save rule" }));
  expect(
    await slot.findByText("Choose a project, folder and model in Agent settings."),
  ).toBeTruthy();
  expect(slot.getByRole("button", { name: "Close agent settings" })).toBeTruthy();
});

it("closes the editor on Escape without letting it reach bb", async () => {
  const { slot } = await mount();
  const outer = vi.fn();
  document.addEventListener("keydown", outer);
  fireEvent.keyDown(slot.getByLabelText("Review instructions"), { key: "Escape" });
  document.removeEventListener("keydown", outer);
  expect(outer).not.toHaveBeenCalled();
  expect(await slot.findByText("Review checkout")).toBeTruthy();
  expect(slot.queryByLabelText("Review instructions")).toBeNull();
});

it("keeps an edited draft open on Escape, still without letting it reach bb", async () => {
  const { slot } = await mount();
  fireEvent.change(slot.getByLabelText("Review instructions"), {
    target: { value: "Check every changed file." },
  });
  const outer = vi.fn();
  document.addEventListener("keydown", outer);
  fireEvent.keyDown(slot.getByLabelText("Review instructions"), { key: "Escape" });
  document.removeEventListener("keydown", outer);
  expect(outer).not.toHaveBeenCalled();
  expect(slot.getByLabelText("Review instructions")).toBeTruthy();
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

it("shows loading and retryable error states instead of false gh-unauthenticated or empty states", async () => {
  const app = await loadPluginApp(() => import("../app"));
  let rulesAttempt = 0;
  let statusAttempt = 0;
  const firstRules = deferred<{ rules: (Rule & { dangerous: boolean })[] }>();
  const firstStatus = deferred<{ ghLogin: string | null }>();

  const slot = renderSlot(
    app.navPanels[0]!,
    { subPath: "" },
    {
      rpc: {
        listRules: () => {
          rulesAttempt += 1;
          if (rulesAttempt === 1) return firstRules.promise;
          return { rules: [rule] };
        },
        listRuns: () => ({ runs: [] }),
        status: () => {
          statusAttempt += 1;
          if (statusAttempt === 1) return firstStatus.promise;
          if (statusAttempt === 2) return { ghLogin: null };
          return { ghLogin: "octocat" };
        },
      },
    },
  );

  // While loading: never claim "gh not authenticated" or "No rules yet".
  expect(slot.getByText("Checking gh…")).toBeTruthy();
  expect(slot.getByText("Loading rules…")).toBeTruthy();
  // Tab counts wait for data instead of claiming zero.
  expect(slot.getByRole("tab", { name: /rules/i }).textContent).toBe("rules");
  expect(slot.queryByText("gh not authenticated")).toBeNull();
  expect(slot.queryByText("No rules yet")).toBeNull();

  // Reject both initial loads -> error + retry UI, still not "gh not authenticated".
  firstRules.reject(new Error("Rules backend offline"));
  firstStatus.reject(new Error("Status RPC failed"));
  await slot.findByText("Rules backend offline");
  await slot.findByText(/gh status unavailable/);
  expect(slot.queryByText("gh not authenticated")).toBeNull();
  expect(slot.queryByText("No rules yet")).toBeNull();

  // Retry both -> recovers cleanly.
  const retryButtons = slot.getAllByRole("button", { name: "Retry" });
  expect(retryButtons).toHaveLength(2);
  fireEvent.click(retryButtons[0]!);
  fireEvent.click(retryButtons[1]!);

  await slot.findByText("Review checkout");
  await slot.findByText("gh not authenticated");
});

it("coalesces runs-changed bursts to refetch listRuns only", async () => {
  const app = await loadPluginApp(() => import("../app"));
  let runsCall = 0;
  const firstRuns = deferred<{ runs: Run[] }>();
  const secondRuns = deferred<{ runs: Run[] }>();
  const listRules = vi.fn(() => ({ rules: [rule] }));
  const status = vi.fn(() => ({ ghLogin: "test" }));
  const listRuns = vi.fn(() => {
    runsCall += 1;
    if (runsCall === 1) return firstRuns.promise;
    return secondRuns.promise;
  });

  const slot = renderSlot(
    app.navPanels[0]!,
    { subPath: "" },
    { rpc: { listRules, listRuns, status } },
  );

  await slot.findByText("Review checkout");
  expect(listRules).toHaveBeenCalledTimes(1);
  expect(status).toHaveBeenCalledTimes(1);
  expect(listRuns).toHaveBeenCalledTimes(1);

  // Burst 3 runs-changed events while the first listRuns is still in flight.
  await slot.behavior.emitRealtime("runs-changed", {});
  await slot.behavior.emitRealtime("runs-changed", {});
  await slot.behavior.emitRealtime("runs-changed", {});
  expect(listRuns).toHaveBeenCalledTimes(1);

  firstRuns.resolve({ runs: [] });
  await waitFor(() => expect(listRuns).toHaveBeenCalledTimes(2));
  secondRuns.resolve({ runs: [] });

  // listRules and status were never refetched by runs-changed.
  expect(listRules).toHaveBeenCalledTimes(1);
  expect(status).toHaveBeenCalledTimes(1);
});

it("refreshes on realtime reconnect and ignores stale out-of-order responses", async () => {
  const app = await loadPluginApp(() => import("../app"));
  let rulesCall = 0;
  const staleRules = deferred<{ rules: (Rule & { dangerous: boolean })[] }>();
  const freshRules = deferred<{ rules: (Rule & { dangerous: boolean })[] }>();

  const slot = renderSlot(
    app.navPanels[0]!,
    { subPath: "" },
    {
      realtimeConnectionState: "connected",
      rpc: {
        listRules: () => {
          rulesCall += 1;
          return rulesCall === 1 ? staleRules.promise : freshRules.promise;
        },
        listRuns: () => ({ runs: [] }),
        status: () => ({ ghLogin: "test" }),
      },
    },
  );

  expect(rulesCall).toBe(1);
  await slot.behavior.setRealtimeConnectionState("reconnecting");
  await slot.behavior.setRealtimeConnectionState("connected");
  await waitFor(() => expect(rulesCall).toBe(2));

  // Newer response resolves first, then older stale response resolves later.
  freshRules.resolve({ rules: [{ ...rule, name: "Fresh rule" }] });
  await slot.findByText("Fresh rule");

  staleRules.resolve({ rules: [{ ...rule, name: "Stale rule" }] });
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(slot.getByText("Fresh rule")).toBeTruthy();
  expect(slot.queryByText("Stale rule")).toBeNull();
});

it("handles getRunComments and setRuleEnabled RPC failures without unhandled rejections", async () => {
  const app = await loadPluginApp(() => import("../app"));
  const run: Run = {
    id: "run-1",
    ruleId: rule.id,
    ruleName: rule.name,
    repo: rule.repo,
    targetKind: "pull_request",
    prNumber: 42,
    prTitle: "Fix race",
    prAuthor: "octocat",
    headSha: "abc123",
    trigger: "ready_for_review",
    triggerEventId: null,
    status: "commented",
    mode: "live",
    detail: null,
    threadId: null,
    commentCount: 1,
    startedAt: Date.now(),
    finishedAt: Date.now(),
  };
  let commentAttempt = 0;
  const setRuleEnabled = vi.fn().mockRejectedValue(new Error("Toggle failed"));
  const getRunComments = vi.fn(() => {
    commentAttempt += 1;
    if (commentAttempt === 1) return Promise.reject(new Error("Comments unavailable"));
    return Promise.resolve({
      comments: [
        {
          githubId: "c1",
          kind: "inline",
          path: "src/app.ts",
          line: 10,
          url: null,
          bodyExcerpt: "Looks good",
          attribution: "slopcop",
        },
      ],
    });
  });

  const slot = renderSlot(
    app.navPanels[0]!,
    { subPath: "" },
    {
      rpc: {
        listRules: () => ({ rules: [rule] }),
        listRuns: () => ({ runs: [run] }),
        status: () => ({ ghLogin: "test" }),
        setRuleEnabled,
        getRunComments,
      },
    },
  );

  // Toggle failure is caught gracefully.
  const toggle = await slot.findByRole("switch", { name: `Enable ${rule.name}` });
  fireEvent.click(toggle);
  await waitFor(() => expect(setRuleEnabled).toHaveBeenCalledOnce());

  // Switch to Activity tab and expand comments -> error + retry -> recovers.
  const activityTab = slot.getByRole("tab", { name: /activity/i });
  fireEvent.mouseDown(activityTab);
  fireEvent.click(activityTab);
  fireEvent.click(await slot.findByRole("button", { name: "1 comment" }));
  await slot.findByText("Comments unavailable");
  fireEvent.click(slot.getByRole("button", { name: "Retry" }));
  await slot.findByText("Looks good");
});

type SavedRequest = Record<string, unknown> & { executionInputSources?: Record<string, unknown> };

async function savedRequest(slot: Awaited<ReturnType<typeof mount>>["slot"], saveRule: Mock) {
  fireEvent.click(slot.getByRole("button", { name: "Save rule" }));
  await waitFor(() => expect(saveRule).toHaveBeenCalledOnce());
  const [input] = saveRule.mock.calls[0] ?? [];
  return (input as { rule: { request: SavedRequest } }).rule.request;
}

async function openAgentSettings(slot: Awaited<ReturnType<typeof mount>>["slot"]) {
  const open = slot.queryByRole("button", { name: "Change agent settings" });
  if (open) fireEvent.click(open);
  await slot.findByTestId("bb-provider-model-picker");
}

async function chooseOption(
  slot: Awaited<ReturnType<typeof mount>>["slot"],
  combobox: string,
  option: string | RegExp,
) {
  fireEvent.keyDown(slot.getByRole("combobox", { name: combobox }), { key: "Enter" });
  fireEvent.click(await slot.findByRole("option", { name: option }));
}

function polyfillRadix() {
  const prototype = window.HTMLElement.prototype as unknown as Record<string, unknown>;
  prototype["hasPointerCapture"] ??= () => false;
  prototype["scrollIntoView"] ??= () => {};
}

const TWO_PROJECTS = [
  { id: "project-test", name: "Test project", kind: "project", sources: [] },
  { id: "project-new", name: "New project", kind: "project", sources: [{ hostId: "host-a" }] },
];

/** A Claude Code rule on Full Access whose project the user then changes. */
function fullAccessRule() {
  return {
    ...rule,
    request: {
      ...rule.request,
      providerId: "claude-code",
      model: "claude-opus-5",
      permissionMode: "full",
      environment: { type: "project-default" },
      executionInputSources: {
        providerId: "explicit",
        model: "explicit",
        permissionMode: "explicit",
      },
    },
  };
}

it("routes the pickers by project and asks for a model when the project has no defaults", async () => {
  polyfillRadix();
  const defaultExecutionOptions = vi.fn(async () => null);
  const { slot } = await mount(undefined, fullAccessRule(), {
    list: async () => TWO_PROJECTS,
    defaultExecutionOptions,
  });
  await openAgentSettings(slot);
  expect(slot.getByTestId("bb-provider-model-picker").dataset).toMatchObject({
    routingKind: "project",
    routingId: "project-test",
    disabled: "false",
  });
  await chooseOption(slot, "Project", "New project");
  expect(await slot.findByText(/no saved agent defaults\. Choose a model below/)).toBeTruthy();
  expect(slot.getByTestId("bb-provider-model-picker").dataset).toMatchObject({
    routingKind: "project",
    routingId: "project-new",
    disabled: "false",
  });
  // Changing project does not keep the old rule's Full Access.
  expect(slot.getByLabelText("Permission mode")).toHaveProperty("value", "auto");
});

it("resets project defaults' Full Access to the provider's least permissive mode", async () => {
  polyfillRadix();
  const defaultExecutionOptions = vi.fn(async () => ({
    providerId: "acp-antigravity",
    model: "gemini-4-neon",
    reasoningLevel: "high",
    serviceTier: "default",
    permissionMode: "full" as const,
  }));
  const { slot, saveRule } = await mount(undefined, fullAccessRule(), {
    list: async () => TWO_PROJECTS,
    defaultExecutionOptions,
  });
  await openAgentSettings(slot);
  await chooseOption(slot, "Project", "New project");
  await slot.findByText(/acp-antigravity · gemini-4-neon/);
  await chooseOption(slot, "Folder", /Fresh worktree/);
  const request = await savedRequest(slot, saveRule);
  expect(request).toMatchObject({
    providerId: "acp-antigravity",
    model: "gemini-4-neon",
    permissionMode: "accept-edits",
  });
  // Filled in from defaults, not picked here: nothing is marked as the user's choice.
  expect(request.executionInputSources).toEqual({});
});

it("asks the user for permissions when a provider offers only Full Access", async () => {
  polyfillRadix();
  const { slot, saveRule } = await mount(undefined, fullAccessRule(), {
    list: async () => TWO_PROJECTS,
    defaultExecutionOptions: async () => ({
      providerId: "full-only",
      model: "m",
      reasoningLevel: "high",
      serviceTier: "default",
      permissionMode: "full" as const,
    }),
  });
  await openAgentSettings(slot);
  await chooseOption(slot, "Project", "New project");
  await slot.findByText(/full-only · m/);
  await chooseOption(slot, "Folder", /Fresh worktree/);
  expect(slot.getByText("Not set: choose a permission mode.")).toBeTruthy();
  fireEvent.click(slot.getByRole("button", { name: "Save rule" }));
  expect(await slot.findByText("Choose a permission mode in Agent settings.")).toBeTruthy();
  expect(saveRule).not.toHaveBeenCalled();

  await chooseOption(slot, "Permission mode", "Full Access");
  const request = await savedRequest(slot, saveRule);
  expect(request).toMatchObject({ permissionMode: "full" });
  expect(request.executionInputSources).toMatchObject({ permissionMode: "explicit" });
});

it("refuses Full Access from bb's picker correction but keeps the user's own choice", async () => {
  polyfillRadix();
  const { slot, saveRule } = await mount();
  await openAgentSettings(slot);
  const picker = slot.getByTestId("bb-permission-mode-picker");
  // A change with no user input first is bb correcting an unsupported mode.
  fireEvent.change(picker, { target: { value: "full" } });
  expect(await slot.findByText("Not set: choose a permission mode.")).toBeTruthy();

  await chooseOption(slot, "Permission mode", "Approve for me");
  const user = slot.getByTestId("bb-permission-mode-picker");
  fireEvent.pointerDown(user);
  fireEvent.change(user, { target: { value: "full" } });
  const request = await savedRequest(slot, saveRule);
  expect(request).toMatchObject({ permissionMode: "full" });
  expect(request.executionInputSources).toMatchObject({ permissionMode: "explicit" });
});

it("saves a provider switch as the user's choice, with the new provider's safe permission", async () => {
  const { slot, saveRule } = await mount();
  await openAgentSettings(slot);
  fireEvent.change(slot.getByLabelText("Provider ID"), { target: { value: "acp-antigravity" } });
  fireEvent.change(slot.getByLabelText("Service tier"), { target: { value: "" } });
  fireEvent.click(slot.getByRole("button", { name: "Apply execution selection" }));
  const request = await savedRequest(slot, saveRule);
  expect(request).toMatchObject({ providerId: "acp-antigravity", permissionMode: "accept-edits" });
  expect(request).not.toHaveProperty("serviceTier");
  expect(request).not.toHaveProperty("sessionOptions");
  expect(request.executionInputSources).toMatchObject({
    providerId: "explicit",
    serviceTier: "explicit",
  });
  expect(request.executionInputSources).not.toHaveProperty("permissionMode");
  expect(request.executionInputSources).not.toHaveProperty("model");
});

it("aborts a superseded project-defaults read, and the pending one on close", async () => {
  polyfillRadix();
  const signals: AbortSignal[] = [];
  const defaultExecutionOptions = vi.fn(
    ({ signal }: { signal: AbortSignal }) =>
      new Promise((_, reject) => {
        signals.push(signal);
        signal.addEventListener("abort", () => reject(signal.reason));
      }),
  );
  const { slot } = await mount(undefined, fullAccessRule(), {
    list: async () => TWO_PROJECTS,
    defaultExecutionOptions,
  });
  await openAgentSettings(slot);
  await chooseOption(slot, "Project", "New project");
  await chooseOption(slot, "Project", "Test project");
  await waitFor(() => expect(signals).toHaveLength(2));
  expect(signals[0]?.aborted).toBe(true);
  expect(signals[1]?.aborted).toBe(false);
  fireEvent.click(slot.getByRole("button", { name: "Close agent settings" }));
  cleanup();
  expect(signals[1]?.aborted).toBe(true);
});
