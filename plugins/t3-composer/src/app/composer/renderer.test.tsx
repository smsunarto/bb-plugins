// @vitest-environment jsdom
import { useRef, useState } from "react";
import { createPortal } from "react-dom";
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { experimental_useComposerRenderer } from "@get-bb/plugin-sdk/app";
import type {
  ComposerAttachment,
  ComposerDraftSnapshot,
  ComposerSelection,
  ExperimentalComposerEditor,
  ExperimentalComposerHistory,
  ExperimentalComposerInput,
  ExperimentalComposerRootProps,
  ExperimentalComposerRendererApi,
  ExperimentalFailedVoiceRecordingsProps,
  PluginComposerApi,
  PluginComposerScope,
} from "@get-bb/plugin-sdk/app";
import { editorIn, input, typeDraft } from "../../../test/typing";
import * as composerHandle from "./composer-handle";
import { SaveDraftAction } from "./SaveDraftAction";
import { useSendPlace, useSubmission } from "../submission/useSubmission";
import {
  changeStarredModels,
  starKey,
  type StarredModel,
  type StarredModelsChange,
} from "../../contract/starred-models";
import * as modelSearch from "../../core/model-search";
import { visibleProviderChoices } from "../../core/catalog";
import { shared } from "../window";
import { PHONE_MEDIA, TABLET_MEDIA, stubMatchMedia } from "../../../test-setup";
import { drawerHeader, drawerRows, openDrawer, touchHold, touchTap } from "../../../test/touch";
import { resetWindow } from "../../../test/reset-window";

/** Each editor the composer hands bb's ComposerRoot, newest last. */
const editorReports = vi.hoisted(() => [] as ExperimentalComposerEditor[]);

// The SDK harness draws other plugins' actions as nothing; mark where BB's group mounts.
// Its failed-recordings list has no buttons; draw BB's Discard so a press can reach one.
vi.mock("@get-bb/plugin-sdk/app", async (importOriginal) => {
  const sdk = await importOriginal<typeof import("@get-bb/plugin-sdk/app")>();
  const ComposerRoot = sdk.experimental_ComposerRoot;
  return {
    ...sdk,
    experimental_ComposerRoot: (props: ExperimentalComposerRootProps) => {
      editorReports.push(props.editor);
      return <ComposerRoot {...props} />;
    },
    experimental_FailedVoiceRecordings: (props: ExperimentalFailedVoiceRecordingsProps) => (
      <ul>
        {props.recordings.map((recording) => (
          <li key={recording.id}>
            <button type="button" onClick={() => props.onDiscard(recording)}>
              Discard
            </button>
          </li>
        ))}
      </ul>
    ),
    experimental_useComposerContributions: () => ({
      ...sdk.experimental_useComposerContributions(),
      Actions: () => <span data-testid="plugin-actions" />,
    }),
  };
});

type SlotOptions = NonNullable<Parameters<typeof renderSlot>[2]>;

// The catalog and the project and machine lists are one store per page; each test starts
// from a page that has read nothing.
beforeEach(() => {
  autofocused.clear();
  resetWindow();
});

// jsdom uses a timer to schedule the next rendering opportunity. Give the
// focus and layout work queued during a gesture two frames before teardown.
function restoreTimers() {
  if (!vi.isFakeTimers()) return;
  act(() => {
    vi.advanceTimersByTime(34);
  });
  vi.useRealTimers();
}

const STAR_CACHE_KEY = "bb-plugin:t3-composer:model-favorites";

/** BB's server side of the starred models, as the plugin's RPC serves it. */
function starServer(initial: readonly StarredModel[] = []) {
  const state = { models: initial, failWrites: false, changes: [] as StarredModelsChange[] };
  return {
    state,
    rpc: {
      starredModels: () => ({ models: [...state.models] }),
      changeStarredModels: (input: unknown) => {
        // The harness has already checked the input against the contract.
        const change = input as StarredModelsChange;
        if (state.failWrites) throw new Error("bb is offline");
        state.changes.push(change);
        state.models = changeStarredModels(state.models, change);
        return { models: [...state.models] };
      },
    },
  };
}

function Sends() {
  const { input } = experimental_useComposerRenderer();
  useSubmission({
    input: { ...input, attachments: input.attachments ?? {} },
    place: useSendPlace(input),
    formRef: useRef(null),
    inputLocked: false,
    isVoiceActive: false,
    secrets: { hasPendingSecrets: false, warnPendingSubmit: () => {} },
    showError: () => {},
  });
  return null;
}

/** The save action as the composer mounts it: beside what sends, under one reader of bb's composer. */
function SaveDraft({ available }: { available: boolean }) {
  return (
    <composerHandle.ComposerHandleProvider>
      <Sends />
      <SaveDraftAction available={available} />
    </composerHandle.ComposerHandleProvider>
  );
}

/** Starts a test from a device that has never starred a model. */
function freshDevice() {
  localStorage.clear();
  resetWindow();
}

/**
 * By composer container, resolves when its editor first takes focus. An editor focuses itself
 * in an animation frame after it mounts, which on a busy machine can come long after.
 */
const autofocused = new Map<HTMLElement, Promise<void>>();

async function mountComposer(
  inputOverrides: Partial<ExperimentalComposerInput> = {},
  scope: PluginComposerScope = { kind: "new-thread", projectId: "p1" },
  options: Pick<SlotOptions, "providers" | "sdk" | "rpc"> & {
    selection?: ComposerSelection;
    text?: string;
  } = {},
) {
  const run = vi.fn();
  const input: ExperimentalComposerInput = {
    surface: "new-thread",
    executionControls: <button type="button">Host model picker</button>,
    mentionTriggers: ["@"],
    commandTriggers: ["/"],
    resolveMentionLink: () => null,
    mentionMenuPlacement: "bottom",
    submission: {
      enter: {
        kind: "send",
        requiresInput: true,
        shortcut: { label: "Enter", ariaKeyshortcuts: "Enter" },
        run,
      },
      modifier: null,
      showModifierInMenu: false,
    },
    ...inputOverrides,
  };
  const renderer: ExperimentalComposerRendererApi = {
    input,
    inputLocked: false,
    focusComposerShortcut: null,
    decorationSources: [],
    threadLinks: { parse: () => null, cached: () => null, resolve: async () => {} },
    clipboard: {
      readMessage: () => null,
      readMessageImage: async () => new File([], "message.png"),
    },
    dispatchAppCommandKey: () => false,
    showError: vi.fn(),
    attachmentSrc: (path) => path,
  };
  const app = await loadPluginApp(() => import("../app"));
  const composer = app.composers[0];
  if (!composer) throw new Error("Composer replacement was not registered");
  const slot = renderSlot(
    composer,
    {},
    {
      composer: {
        scope,
        text: options.text ?? "A draft",
        ...(options.selection ? { selection: options.selection } : {}),
      },
      composerRenderer: renderer,
      ...(options.providers ? { providers: options.providers } : {}),
      ...(options.sdk ? { sdk: options.sdk } : {}),
      rpc: options.rpc ?? starServer().rpc,
    },
  );
  const { container } = slot;
  autofocused.set(
    container,
    new Promise((resolve) => {
      const onFocus = (event: FocusEvent) => {
        if (!(event.target as Element).matches("[contenteditable]")) return;
        container.removeEventListener("focusin", onFocus);
        resolve();
      };
      container.addEventListener("focusin", onFocus);
    }),
  );
  return { slot, run, app, renderer, scope };
}

describe("T3 composer SDK integration", () => {
  it.each(["undo", "partial batch", "decoded name", "touch cancel", "reject", "new upload"])(
    "handles %s while waiting to send",
    async (mode) => {
      if (mode === "touch cancel") stubMatchMedia(PHONE_MEDIA);
      let complete!: (items: readonly ComposerAttachment[]) => void;
      let rejectUpload!: () => void;
      const upload = new Promise<readonly ComposerAttachment[]>((resolve, reject) => {
        rejectUpload = reject;
        complete = resolve;
      });
      const onUpdate = vi.fn();
      const onAttachFiles = () => upload;
      const { slot, run, renderer, app } = await mountComposer(
        { surface: "thread", attachments: { onAttachFiles, onUpdate } },
        { kind: "thread", threadId: "t1", projectId: "p1", environmentId: null },
      );
      try {
        const editor = slot.container.querySelector<HTMLElement>(".ProseMirror")!;
        const Component = app.composers[0]!.component;
        const update = (state: ExperimentalComposerInput["attachments"]) => {
          Object.assign(renderer.input, {
            attachments: { onAttachFiles, onUpdate, ...state },
          });
          slot.rerender(<Component />);
        };
        const file = new File(["a"], "a%22b.txt");
        const item: ComposerAttachment = { type: "localFile", path: "/stored", name: 'a"b.txt' };
        const files = mode === "partial batch" ? [new File([], "first.txt"), file] : [file];
        act(() => editor.focus());
        fireEvent.change(slot.container.querySelector("input[type=file]")!, { target: { files } });
        // The first file can already have failed before Enter.
        update({ pendingUploads: [{ file, id: "last" }], isAttaching: true });
        const blur = vi.spyOn(editor, "blur");
        const enter = { key: "Enter", code: "Enter" };
        if (mode === "touch cancel")
          fireEvent.click(slot.container.querySelector("[data-t3-composer-submit-kind]")!, {
            detail: 1,
          });
        else fireEvent.keyDown(editor, enter);
        const queued = () => slot.container.querySelector('[data-t3-composer-submit-kind="Clock"]');
        expect(queued()).toBeTruthy();
        if (mode === "reject") await act(async () => rejectUpload());
        if (mode === "new upload")
          fireEvent.change(slot.container.querySelector("input[type=file]")!, {
            target: { files: [new File([], "new.txt")] },
          });
        if (mode === "undo") fireEvent.keyDown(editor, { key: "z", code: "KeyZ", ctrlKey: true });
        if (mode === "touch cancel") fireEvent.keyDown(editor, { key: "Escape" });
        expect(Boolean(queued())).toBe(["partial batch", "decoded name"].includes(mode));
        update({ items: [item] });
        expect(run).not.toHaveBeenCalled();
        // BB publishes the batch error after the final pending ID disappears.
        if (mode === "partial batch")
          update({ items: [item], error: "Failed to attach: first.txt" });
        await act(async () => complete([item]));
        expect(run).toHaveBeenCalledTimes(mode === "decoded name" ? 1 : 0);
        if (mode === "undo") expect(onUpdate).toHaveBeenCalledOnce();
        if (mode === "touch cancel") {
          blur.mockClear();
          fireEvent.keyDown(editor, { ...enter, ctrlKey: true });
          expect(run).toHaveBeenCalledOnce();
          expect(blur).not.toHaveBeenCalled();
        }
      } finally {
        slot.lifecycle.unmount();
        vi.unstubAllGlobals();
      }
    },
  );
  it("keeps tiles in pick order, and the open image, when overlapping uploads finish out of order", async () => {
    const preview = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:preview");
    const { slot, renderer, app } = await mountComposer({
      attachments: { onUpdate: vi.fn() },
    });
    const Component = app.composers[0]!.component;
    const show = (state: ExperimentalComposerInput["attachments"]) => {
      Object.assign(renderer.input, { attachments: { onUpdate: vi.fn(), ...state } });
      slot.rerender(<Component />);
    };
    const row = () => slot.container.querySelector("[data-t3-attachments]")!;
    const imageTile = (name: string) => row().querySelector(`button[aria-label="${name}"]`)!;
    /** Every tile from first to last; a pending one says "Uploading". */
    const tiles = () =>
      [
        ...row().querySelectorAll("output, [data-t3-attachment-file], button[aria-label$='.png']"),
      ].flatMap((element) =>
        element.parentElement!.closest("output") || element.matches("[data-t3-attachment-remove]")
          ? []
          : [element.getAttribute("aria-label") ?? element.getAttribute("title")],
      );
    const opened = () =>
      [...slot.container.ownerDocument.querySelectorAll("img")]
        .filter((img) => !row().contains(img))
        .map((img) => img.getAttribute("src"));
    const image = (name: string): ComposerAttachment => ({
      type: "localImage",
      path: `/up/${name}`,
      name,
    });
    const text = (name: string): ComposerAttachment => ({
      type: "localFile",
      path: `/up/${name}`,
      name,
    });
    const upload = (name: string, followingPaths?: string[]) => ({
      id: name,
      file: new File([], name, { type: name.endsWith("png") ? "image/png" : "text/plain" }),
      ...(followingPaths ? { followingPaths } : {}),
    });
    try {
      // The first batch is a.txt and a.png; b.txt, b.png and c.png are picked while it uploads.
      show({
        pendingUploads: ["a.txt", "a.png", "b.txt", "b.png", "c.png"].map((name) => upload(name)),
      });
      expect(tiles()).toEqual(
        ["a.txt", "b.txt", "a.png", "b.png", "c.png"].map((name) => `Uploading ${name}`),
      );

      // The second batch lands first. bb names what finished ahead of each upload still pending.
      const later = ["/up/b.txt", "/up/b.png", "/up/c.png"];
      const second = [text("b.txt"), image("b.png"), image("c.png")];
      show({ items: second, pendingUploads: [upload("a.txt", later), upload("a.png", later)] });
      expect(tiles()).toEqual(["Uploading a.txt", "b.txt", "Uploading a.png", "b.png", "c.png"]);

      const b = imageTile("b.png");
      fireEvent.click(b);
      expect(opened()).toEqual(["/up/b.png"]);

      show({ items: [text("a.txt"), image("a.png"), ...second] });
      expect(tiles()).toEqual(["a.txt", "b.txt", "a.png", "b.png", "c.png"]);
      expect(imageTile("b.png") === b).toBe(true);
      expect(opened()).toEqual(["/up/b.png"]);

      // Taking the open image away closes it, rather than showing its neighbour.
      show({ items: [text("a.txt"), image("a.png"), text("b.txt"), image("c.png")] });
      expect(opened()).toEqual([]);
    } finally {
      slot.lifecycle.unmount();
      preview.mockRestore();
    }
  });
  it("places Save draft beside Submit, outside the model controls", async () => {
    const { slot } = await mountComposer();
    try {
      expect(slot.queryByRole("button", { name: "Send options" })).toBeNull();
      const actions = slot.container.querySelector("[data-t3-composer-save-action]");
      const rightCluster = actions?.closest(
        "[data-promptbox-standard-actions]:not([data-promptbox-expanded-only])",
      );
      expect(rightCluster?.querySelector("[data-promptbox-submit-group]")).toBeTruthy();
      expect(actions?.closest("[data-t3-composer-controls]")).toBeNull();
    } finally {
      slot.lifecycle.unmount();
    }
  }, 15000);

  it("shows plugin actions after the model controls", async () => {
    const expanded = await mountComposer();
    try {
      const actions = await expanded.slot.findByTestId("plugin-actions");
      const modelControls = expanded.slot.container.querySelector("[data-t3-composer-controls]");
      expect(modelControls?.nextElementSibling).toBe(actions);
      expect(
        actions
          .closest("[data-promptbox-standard-actions]")
          ?.querySelector("[data-promptbox-submit-group]"),
      ).toBeNull();
    } finally {
      expanded.slot.lifecycle.unmount();
    }
  });

  it("submits the draft through the host action", async () => {
    const { slot, run } = await mountComposer();
    try {
      const submit = slot.getByRole("button", { name: "Submit (Enter)" });
      await waitFor(() => expect(submit.hasAttribute("disabled")).toBe(false));
      fireEvent.click(submit);
      expect(run).toHaveBeenCalledOnce();
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it("reports only its layout to bb, which computes run, submit and upload state", async () => {
    editorReports.length = 0;
    const { slot } = await mountComposer({}, undefined, { text: "Fix the bug" });
    try {
      await waitFor(() => expect(editorReports.length).toBeGreaterThan(0));
      for (const editor of editorReports) expect(Object.keys(editor.state)).toEqual(["layout"]);
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it("keeps host stop behavior when a turn is running", async () => {
    const onStop = vi.fn();
    const { slot } = await mountComposer({
      submission: {
        disabled: true,
        isRunning: true,
        onStop,
        enter: {
          kind: "queue",
          requiresInput: true,
          shortcut: { label: "Enter", ariaKeyshortcuts: "Enter" },
          run: vi.fn(),
        },
        modifier: null,
        showModifierInMenu: false,
      },
    });
    try {
      const stop = await slot.findByRole("button", { name: "Stop run" });
      // A cancelled press leaves focus in the editor, so a phone's keyboard stays up.
      expect(fireEvent.pointerDown(stop)).toBe(false);
      expect(fireEvent.mouseDown(stop)).toBe(false);
      fireEvent.click(stop);
      expect(onStop).toHaveBeenCalledOnce();
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it("keeps the editor focused when BB's handoff banner and failed recordings are pressed", async () => {
    const exitHandoff = vi.fn();
    const discard = vi.fn();
    const recording = {
      id: "r1",
      key: "r1",
      file: new File([], "voice.webm"),
      promptContext: undefined,
      delivery: "insert",
      createdAt: 0,
      errorMessage: "Transcription failed",
      retrying: false,
    } as const;
    const { slot } = await mountComposer(
      {
        destination: <button type="button" aria-label="Exit handoff" onClick={exitHandoff} />,
        voice: {
          state: "idle",
          delivery: "insert",
          microphoneWarning: null,
          isSupported: true,
          unsupportedMessage: "",
          levels: null,
          failedRecordings: [recording],
          start: vi.fn(),
          stop: vi.fn(),
          send: vi.fn(),
          retry: vi.fn(),
          discard,
          download: vi.fn(),
          cancel: vi.fn(),
        },
      },
      { kind: "thread", threadId: "t1", projectId: "p1", environmentId: null },
    );
    try {
      const exit = slot.getByRole("button", { name: "Exit handoff" });
      expect(fireEvent.mouseDown(exit)).toBe(false);
      fireEvent.click(exit);
      expect(exitHandoff).toHaveBeenCalledOnce();

      const discardButton = await slot.findByRole("button", { name: /discard/i });
      expect(fireEvent.mouseDown(discardButton)).toBe(false);
      fireEvent.click(discardButton);
      expect(discard).toHaveBeenCalledWith(recording);
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it("cancels queued sends on history recall and restore even with unchanged text", async () => {
    const draft: ComposerDraftSnapshot = { text: "", mentions: [], attachments: [] };
    const onSelectEntry = vi.fn();
    const { slot, run } = await mountComposer(
      {
        history: { currentDraft: draft, entries: [draft], onSelectEntry },
        attachments: {
          pendingUploads: [{ file: new File([], "slow.txt"), id: "slow" }],
          isAttaching: true,
        },
      },
      undefined,
      { text: "" },
    );
    try {
      const editor = slot.container.querySelector<HTMLElement>(".ProseMirror")!;
      act(() => editor.focus());
      for (const key of ["ArrowUp", "ArrowDown"]) {
        fireEvent.keyDown(editor, { key: "Enter" });
        expect(slot.queryByRole("button", { name: /Send queued/ })).toBeTruthy();
        fireEvent.keyDown(editor, { key });
        expect(slot.queryByRole("button", { name: /Send queued/ })).toBeNull();
      }
      expect(onSelectEntry).toHaveBeenCalledTimes(2);
      expect(run).not.toHaveBeenCalled();
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it("recalls the newest entry on ArrowUp and restores the original draft on ArrowDown past it", async () => {
    const draft = (text: string): ComposerDraftSnapshot => ({
      text,
      mentions: [],
      attachments: [],
    });
    const selected: string[] = [];
    // BB applies a selected entry to the composer and republishes it as the current draft.
    const history: ExperimentalComposerHistory = {
      currentDraft: draft(""),
      entries: [draft("Newest prompt"), draft("Older prompt")],
      onSelectEntry: (entry) => {
        selected.push(entry.text);
        history.currentDraft = entry;
      },
    };
    const { slot } = await mountComposer({ history }, undefined, { text: "" });
    try {
      await waitFor(() =>
        expect(document.activeElement?.getAttribute("contenteditable")).toBe("true"),
      );
      const editor = document.activeElement as HTMLElement;
      fireEvent.keyDown(editor, { key: "ArrowUp" });
      fireEvent.keyDown(editor, { key: "ArrowUp" });
      fireEvent.keyDown(editor, { key: "ArrowDown" });
      fireEvent.keyDown(editor, { key: "ArrowDown" });
      expect(selected).toEqual(["Newest prompt", "Older prompt", "Newest prompt", ""]);
      // Past the original draft there is no session left to step through.
      fireEvent.keyDown(editor, { key: "ArrowDown" });
      expect(selected).toHaveLength(4);
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it("stays expanded without a collapse button when BB asks for the compact form", async () => {
    const { slot } = await mountComposer({
      compact: { when: "always", placeholder: "Follow up" },
      onCollapse: () => {},
    });
    try {
      expect(await slot.findByText("Host model picker")).toBeTruthy();
      expect(slot.container.querySelector("[data-promptbox-compact]")).toBeNull();
      expect(slot.container.querySelector("[data-promptbox-collapsed]")).toBeNull();
      expect(slot.queryByRole("button", { name: "Collapse prompt box" })).toBeNull();
    } finally {
      slot.lifecycle.unmount();
    }
  });
});

/** BB's picker as the driver sees it: a dialog trigger and a popover with a Daybreak switch. */
function FakeBbPicker(props: { withSwitch?: boolean; stuck?: { current: boolean } }) {
  const [open, setOpen] = useState(false);
  const [on, setOn] = useState(false);
  return (
    <>
      <button
        type="button"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? "fake-bb-popover" : undefined}
        onClick={() => props.stuck?.current || setOpen(!open)}
      >
        BB picker
      </button>
      {open
        ? createPortal(
            <div id="fake-bb-popover">
              {/* Mirrors BB's picker DOM, which the driver finds by role. */}
              {/* oxlint-disable-next-line jsx-a11y/prefer-tag-over-role */}
              <div role="option" aria-selected="true">
                GPT-6-Luna
              </div>
              {props.withSwitch === false ? null : (
                <button
                  type="button"
                  role="switch"
                  aria-label="Daybreak"
                  aria-checked={on}
                  onClick={() => setOn(!on)}
                />
              )}
            </div>,
            document.body,
          )
        : null}
    </>
  );
}

const PERMISSION_MODES = ["accept-edits", "auto", "full"];

const PROVIDERS = [
  {
    id: "claude-code",
    displayName: "Claude Code",
    available: true,
    logoUrl: null,
    reasoningLevels: [
      { id: "low", label: "Low" },
      { id: "high", label: "High" },
      { id: "max", label: "Max" },
    ],
    // As the live provider does: Fast declared for the provider, no per-model list.
    capabilities: { supportsServiceTier: true, permissionModes: PERMISSION_MODES },
    serviceTiers: [
      { id: "default", label: "Default" },
      { id: "fast", label: "Fast" },
    ],
  },
  {
    id: "codex",
    displayName: "Codex",
    available: true,
    logoUrl: null,
    capabilities: { permissionModes: PERMISSION_MODES },
  },
  {
    id: "devin",
    displayName: "Devin",
    available: true,
    logoUrl: null,
    capabilities: { permissionModes: PERMISSION_MODES },
  },
];

function catalogModel(model: string, displayName: string, extra: object = {}) {
  return {
    id: model,
    model,
    displayName,
    description: "",
    isDefault: false,
    defaultReasoningEffort: "high",
    supportedReasoningEfforts: [
      { reasoningEffort: "low", description: "" },
      { reasoningEffort: "high", description: "" },
      { reasoningEffort: "max", description: "" },
    ],
    ...extra,
  };
}

const MODELS: Record<string, object[]> = {
  "devin-cloud": [catalogModel("devin-default", "Devin Cloud")],
  "claude-code": [
    catalogModel("claude-opus-5-5", "Opus 5.5"),
    catalogModel("claude-sonnet-5-5", "Sonnet 5.5"),
  ],
  codex: [
    // As live: Daybreak is an on/off agent option, fixed on some models.
    catalogModel("gpt-6.1-sol", "GPT-6.1-Sol", {
      sessionOptions: [
        { id: "daybreak", label: "Daybreak", type: "boolean", value: false, fixed: true },
      ],
    }),
    catalogModel("gpt-6-luna", "GPT-6-Luna", {
      sessionOptions: [{ id: "daybreak", label: "Daybreak", type: "boolean", value: false }],
    }),
    catalogModel("gpt-5.6-luna", "GPT-5.6-Luna", {
      sessionOptions: [{ id: "daybreak", label: "Daybreak", type: "boolean", value: false }],
    }),
    // Described levels, as live, for the phone effort sheet.
    catalogModel("gpt-6-astra", "GPT-6-Astra", {
      supportedReasoningEfforts: [
        { reasoningEffort: "low", description: "Fast responses with lighter reasoning" },
        { reasoningEffort: "high", description: "Greater reasoning depth for complex problems" },
      ],
    }),
  ],
  devin: [
    catalogModel("acp-default", "Agent default", {
      sessionOptions: [
        { id: "approach", label: "Approach", type: "select", value: "a", values: [] },
      ],
    }),
    catalogModel("acp-mode", "ACP Mode", {
      sessionOptions: [
        {
          id: "mode",
          label: "Mode",
          category: "mode",
          type: "select",
          value: "default",
          values: [
            { id: "default", label: "Default" },
            { id: "accept-edits", label: "Accept edits" },
            { id: "auto", label: "Auto" },
            { id: "plan", label: "Plan" },
          ],
        },
      ],
    }),
  ],
};

const anyWhen = { all: ["mainSurface", "promptAvailable"], none: [] };
const keybinding = (command: string, key: string, mods: object) => ({
  command,
  desktopOnly: false,
  shortcut: { key, mod: false, meta: false, control: false, alt: false, shift: false, ...mods },
  when: anyWhen,
});
// BB's effective bindings, as `system.config()` lists them.
const KEYBINDINGS = [
  keybinding("modelPicker.cycleModel", "m", { alt: true }),
  keybinding("modelPicker.cycleProvider", "ArrowRight", { mod: true, alt: true }),
  keybinding("modelPicker.cycleReasoning", "ArrowUp", { mod: true, alt: true }),
  keybinding("modelPicker.cycleReasoningBackward", "ArrowDown", { mod: true, alt: true }),
];

function pickerOptions(selection: ComposerSelection, sdk: Record<string, unknown> = {}) {
  return {
    selection,
    providers: { status: "ready" as const, providers: PROVIDERS as never },
    sdk: {
      system: { config: async () => ({ keybindings: KEYBINDINGS }) },
      // BB's realtime feed, which the permission picker watches for a machine's changed limit.
      subscribe: () => () => {},
      ...sdk,
      providers: {
        models: async (args?: { providerId?: string }) => ({
          models: MODELS[args?.providerId ?? ""] ?? [],
          modelLoadError: null,
          // The machine's providers, as BB's own picker lists them.
          providers: PROVIDERS,
          permissionCeiling: "full",
          selectedOnlyModels: [],
        }),
      },
    } as never,
  };
}

/** Opens the picker once every composer's mount-time editor autofocus has run, so none can dismiss it. */
async function openModelPicker(
  slot: Awaited<ReturnType<typeof mountComposer>>["slot"],
  model = "Opus 5.5",
) {
  for (const [container, focused] of autofocused) {
    // An unmounted composer's frame was cancelled with it.
    if (container.querySelector("[contenteditable]")) await focused;
  }
  await waitFor(() => expect(document.activeElement?.getAttribute("contenteditable")).toBe("true"));
  fireEvent.click(await slot.findByRole("button", { name: model }));
  return slot.findByPlaceholderText("Search models...");
}

const OPUS_HIGH = { providerId: "claude-code", model: "claude-opus-5-5", reasoningLevel: "high" };

describe("T3 Code model picker", () => {
  it("shows the model with its effort and switches models through the composer selection", async () => {
    const { slot } = await mountComposer({}, undefined, pickerOptions(OPUS_HIGH));
    try {
      expect(await slot.findByRole("button", { name: "Effort: High" })).toBeTruthy();
      expect(slot.queryByText("Host model picker")).toBeNull();
      await openModelPicker(slot);
      fireEvent.click(await slot.findByText("Sonnet 5.5"));
      await waitFor(() =>
        expect(slot.composer.selections.at(-1)).toMatchObject({ model: "claude-sonnet-5-5" }),
      );
      expect(slot.queryByPlaceholderText("Search models...")).toBeNull();
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it("cycles the model, provider and effort with BB's shortcuts from the new-thread editor", async () => {
    const { slot } = await mountComposer({}, undefined, pickerOptions(OPUS_HIGH));
    try {
      await slot.findByRole("button", { name: "Effort: High" });
      await waitFor(() =>
        expect(document.activeElement?.getAttribute("contenteditable")).toBe("true"),
      );
      const editor = document.activeElement as HTMLElement;
      // jsdom reports no platform, so Mod is Control, as on Linux.
      await waitFor(() => {
        fireEvent.keyDown(editor, { key: "ArrowUp", ctrlKey: true, altKey: true });
        expect(slot.composer.selections.at(-1)).toMatchObject({ reasoningLevel: "max" });
      });
      fireEvent.keyDown(editor, { key: "ArrowDown", ctrlKey: true, altKey: true });
      await waitFor(() =>
        expect(slot.composer.selections.at(-1)).toMatchObject({ reasoningLevel: "high" }),
      );
      fireEvent.keyDown(editor, { key: "µ", code: "KeyM", altKey: true });
      await waitFor(() =>
        expect(slot.composer.selections.at(-1)).toMatchObject({
          providerId: "claude-code",
          model: "claude-sonnet-5-5",
        }),
      );
      fireEvent.keyDown(editor, { key: "ArrowRight", ctrlKey: true, altKey: true });
      await waitFor(() =>
        expect(slot.composer.selections.at(-1)).toMatchObject({ providerId: "codex" }),
      );
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it("keeps the current model on Enter in a freshly opened picker", async () => {
    const sonnet = { ...OPUS_HIGH, model: "claude-sonnet-5-5" };
    const { slot } = await mountComposer({}, undefined, pickerOptions(sonnet));
    try {
      const search = await openModelPicker(slot, "Sonnet 5.5");
      const current = await slot.findByRole("option", { name: /Sonnet 5\.5/ });
      expect(search.getAttribute("aria-activedescendant")).toBe(current.id);
      expect(current).not.toBe(slot.getAllByRole("option")[0]);
      fireEvent.keyDown(search, { key: "Enter" });
      expect(slot.composer.selections.map(({ model }) => model)).not.toContain("claude-opus-5-5");
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it("searches every provider's models and picks the highlighted one with Enter", async () => {
    const { slot } = await mountComposer({}, undefined, pickerOptions(OPUS_HIGH));
    try {
      const search = await openModelPicker(slot);
      fireEvent.change(search, { target: { value: "gpt-6-luna" } });
      expect(await slot.findByText("GPT 6 Luna")).toBeTruthy();
      expect(slot.queryByText("Sonnet 5.5")).toBeNull();
      fireEvent.keyDown(search, { key: "Enter" });
      await waitFor(() =>
        expect(slot.composer.selections.at(-1)).toMatchObject({
          providerId: "codex",
          model: "gpt-6-luna",
        }),
      );
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it("leaves Enter to an input method composing in the search box", async () => {
    const { slot } = await mountComposer({}, undefined, pickerOptions(OPUS_HIGH));
    try {
      const search = await openModelPicker(slot);
      fireEvent.change(search, { target: { value: "luna" } });
      expect(await slot.findByText("GPT 6 Luna")).toBeTruthy();
      expect(fireEvent.keyDown(search, { key: "Enter", keyCode: 229 })).toBe(true);
      expect(fireEvent.keyDown(search, { key: "Enter", isComposing: true })).toBe(true);
      expect(slot.composer.selections).toHaveLength(0);
      fireEvent.keyDown(search, { key: "Enter" });
      await waitFor(() =>
        expect(slot.composer.selections.at(-1)).toMatchObject({ model: "gpt-6-luna" }),
      );
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it("does not cycle the model while an input method composes", async () => {
    const { slot } = await mountComposer({}, undefined, pickerOptions(OPUS_HIGH));
    try {
      await slot.findByRole("button", { name: "Effort: High" });
      await waitFor(() =>
        expect(document.activeElement?.getAttribute("contenteditable")).toBe("true"),
      );
      const editor = document.activeElement as HTMLElement;
      // BB's bindings load asynchronously; a working shortcut proves they have.
      await waitFor(() => {
        fireEvent.keyDown(editor, { key: "ArrowUp", ctrlKey: true, altKey: true });
        expect(slot.composer.selections.at(-1)).toMatchObject({ reasoningLevel: "max" });
      });
      const picks = slot.composer.selections.length;
      const cycleDown = { key: "ArrowDown", ctrlKey: true, altKey: true };
      fireEvent.keyDown(editor, { ...cycleDown, keyCode: 229 });
      fireEvent.keyDown(editor, { ...cycleDown, isComposing: true });
      expect(slot.composer.selections).toHaveLength(picks);
      fireEvent.keyDown(editor, cycleDown);
      await waitFor(() =>
        expect(slot.composer.selections.at(-1)).toMatchObject({ reasoningLevel: "high" }),
      );
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it("exposes the list as a combobox whose highlight screen readers follow", async () => {
    const { slot } = await mountComposer({}, undefined, pickerOptions(OPUS_HIGH));
    try {
      const search = await openModelPicker(slot);
      await slot.findByRole("option", { name: /Sonnet 5\.5/ });
      expect(search.getAttribute("role")).toBe("combobox");
      const listbox = slot.getByRole("listbox", { name: "Models" });
      expect(search.getAttribute("aria-controls")).toBe(listbox.id);
      expect(slot.getByRole("option", { name: /Opus 5\.5/ }).getAttribute("aria-selected")).toBe(
        "true",
      );
      fireEvent.keyDown(search, { key: "ArrowDown" });
      const active = document.getElementById(search.getAttribute("aria-activedescendant") ?? "");
      expect(active?.textContent).toContain("Sonnet 5.5");
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it("moves the search highlight without ranking the same models again", async () => {
    const { slot } = await mountComposer({}, undefined, pickerOptions(OPUS_HIGH));
    const rank = vi.spyOn(modelSearch, "rankModelSearch");
    try {
      const search = await openModelPicker(slot);
      fireEvent.change(search, { target: { value: "luna" } });
      const first = await slot.findByRole("option", { name: /GPT 6 Luna/ });
      const second = slot.getByRole("option", { name: /GPT 5.6 Luna/ });
      expect(rank).toHaveBeenCalled();
      rank.mockClear();
      fireEvent.keyDown(search, { key: "ArrowDown" });
      expect(search.getAttribute("aria-activedescendant")).toBe(second.id);
      fireEvent.pointerMove(first);
      expect(search.getAttribute("aria-activedescendant")).toBe(first.id);
      expect(rank).not.toHaveBeenCalled();

      fireEvent.change(search, { target: { value: "sonnet" } });
      expect(rank).toHaveBeenCalled();
      fireEvent.keyDown(search, { key: "Enter" });
      await waitFor(() => expect(slot.composer.selections.at(-1)?.model).toBe("claude-sonnet-5-5"));
    } finally {
      rank.mockRestore();
      slot.lifecycle.unmount();
    }
  });

  it("favorites the highlighted model from the keyboard and keeps favorites in their own tab", async () => {
    freshDevice();
    const server = starServer();
    const { slot } = await mountComposer({}, undefined, {
      ...pickerOptions(OPUS_HIGH),
      rpc: server.rpc,
    });
    try {
      const search = await openModelPicker(slot);
      await slot.findByRole("option", { name: /Sonnet 5\.5/ });
      fireEvent.keyDown(search, { key: "ArrowDown" });
      fireEvent.keyDown(search, { key: "d", ctrlKey: true, metaKey: true });
      expect(await slot.findByRole("option", { name: /Sonnet 5\.5.*favorite/ })).toBeTruthy();
      // Favorites move to the top; the highlight stays on Sonnet, so a second press removes it.
      fireEvent.keyDown(search, { key: "d", ctrlKey: true, metaKey: true });
      await waitFor(() => expect(slot.queryByRole("option", { name: /favorite/ })).toBeNull());
      fireEvent.keyDown(search, { key: "d", ctrlKey: true, metaKey: true });
      expect(await slot.findByRole("option", { name: /Sonnet 5\.5.*favorite/ })).toBeTruthy();
      fireEvent.click(slot.getByRole("button", { name: "Favorites" }));
      await waitFor(() => expect(slot.getAllByRole("option")).toHaveLength(1));
      expect(slot.getByRole("option").textContent).toContain("Sonnet 5.5");
      // The star is the server's, so another device sees it.
      await waitFor(() =>
        expect(server.state.models).toEqual([
          { providerId: "claude-code", model: "claude-sonnet-5-5" },
        ]),
      );
    } finally {
      slot.lifecycle.unmount();
      freshDevice();
    }
  });

  it("shows the server's stars on a device that has starred nothing", async () => {
    freshDevice();
    const server = starServer([{ providerId: "claude-code", model: "claude-sonnet-5-5" }]);
    const { slot } = await mountComposer({}, undefined, {
      ...pickerOptions(OPUS_HIGH),
      rpc: server.rpc,
    });
    try {
      await openModelPicker(slot);
      expect(await slot.findByRole("option", { name: /Sonnet 5\.5.*favorite/ })).toBeTruthy();
      expect(server.state.changes).toEqual([]);
    } finally {
      slot.lifecycle.unmount();
      freshDevice();
    }
  });

  it("adds a device's own stars to the server's once, and keeps both", async () => {
    freshDevice();
    localStorage.setItem(
      STAR_CACHE_KEY,
      JSON.stringify([starKey("claude-code", "claude-sonnet-5-5")]),
    );
    const server = starServer([{ providerId: "codex", model: "gpt-6.1-sol" }]);
    const { slot } = await mountComposer({}, undefined, {
      ...pickerOptions(OPUS_HIGH),
      rpc: server.rpc,
    });
    try {
      await openModelPicker(slot);
      expect(await slot.findByRole("option", { name: /Sonnet 5\.5.*favorite/ })).toBeTruthy();
      await waitFor(() =>
        expect(server.state.models).toEqual([
          { providerId: "codex", model: "gpt-6.1-sol" },
          { providerId: "claude-code", model: "claude-sonnet-5-5" },
        ]),
      );
      await waitFor(() =>
        expect(JSON.parse(localStorage.getItem(STAR_CACHE_KEY) ?? "[]")).toEqual([
          starKey("codex", "gpt-6.1-sol"),
          starKey("claude-code", "claude-sonnet-5-5"),
        ]),
      );
      expect(server.state.changes).toHaveLength(1);
    } finally {
      slot.lifecycle.unmount();
      freshDevice();
    }
  });

  it("takes a star back and says so when the server does not save it", async () => {
    freshDevice();
    const server = starServer();
    server.state.failWrites = true;
    const { slot } = await mountComposer({}, undefined, {
      ...pickerOptions(OPUS_HIGH),
      rpc: server.rpc,
    });
    try {
      const search = await openModelPicker(slot);
      await slot.findByRole("option", { name: /Sonnet 5\.5/ });
      fireEvent.keyDown(search, { key: "ArrowDown" });
      fireEvent.keyDown(search, { key: "d", ctrlKey: true, metaKey: true });
      expect((await slot.findByRole("status")).textContent).toContain("Could not save that star");
      await waitFor(() => expect(slot.queryByRole("option", { name: /favorite/ })).toBeNull());
    } finally {
      slot.lifecycle.unmount();
      freshDevice();
    }
  });

  it("closes and takes no picks while BB hides the composer for a pending question", async () => {
    const { slot } = await mountComposer({}, undefined, pickerOptions(OPUS_HIGH));
    try {
      await openModelPicker(slot);
      await slot.findByRole("option", { name: /Sonnet 5\.5/ });
      // BB hides the composer while the agent waits on a question or approval.
      slot.container.firstElementChild?.setAttribute("hidden", "");
      await waitFor(() => expect(slot.queryByRole("listbox")).toBeNull());
      expect(slot.composer.selections).toHaveLength(0);
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it("opens as a bottom sheet without a search box on a phone", async () => {
    const original = window.matchMedia;
    window.matchMedia = ((query: string) => ({
      matches: query === "(max-width: 767px)",
      media: query,
      addEventListener() {},
      removeEventListener() {},
    })) as unknown as typeof window.matchMedia;
    const { slot } = await mountComposer({}, undefined, pickerOptions(OPUS_HIGH));
    try {
      // After the composer's mount-time editor autofocus, which would take focus from the sheet.
      await waitFor(() =>
        expect(document.activeElement?.getAttribute("contenteditable")).toBe("true"),
      );
      fireEvent.click(await slot.findByRole("button", { name: "Opus 5.5" }));
      const sheet = await slot.findByRole("dialog", { name: "Model" });
      await slot.findByRole("option", { name: /Sonnet 5\.5/ });
      expect(slot.queryByPlaceholderText("Search models...")).toBeNull();
      expect(sheet.querySelector("kbd")).toBeNull();
      // Rows take focus, since no search box drives them.
      fireEvent.click(slot.getByRole("button", { name: "Claude Code" }));
      await slot.findByRole("option", { name: /Opus 5\.5/ });
      // One Tab stop in the list, on the chosen model.
      const stops = sheet.querySelectorAll('[role="option"][tabindex="0"]');
      expect([...stops].map((row) => row.getAttribute("aria-selected"))).toEqual(["true"]);
      const first = slot.getAllByRole("option")[0]!;
      first.focus();
      fireEvent.keyDown(first, { key: "ArrowDown" });
      expect(document.activeElement).toBe(slot.getAllByRole("option")[1]);
      // Another provider's tab does not outlive the sheet.
      fireEvent.click(slot.getByRole("button", { name: "Codex" }));
      expect(await slot.findByRole("option", { name: /GPT 6 Luna/ })).toBeTruthy();
      fireEvent.keyDown(sheet, { key: "Escape" });
      await waitFor(() => expect(sheet.getAttribute("data-state")).toBe("closed"));
      // The closed sheet stays mounted, but its jump keys do not pick models.
      fireEvent.keyDown(window, { key: "1", ctrlKey: true, metaKey: true });
      expect(slot.composer.selections).toHaveLength(0);
      fireEvent.click(slot.getByRole("button", { name: "Opus 5.5" }));
      fireEvent.click(await slot.findByRole("option", { name: /Sonnet 5\.5/ }));
      await waitFor(() =>
        expect(slot.composer.selections.at(-1)).toMatchObject({ model: "claude-sonnet-5-5" }),
      );
      await waitFor(() => expect(sheet.dataset.state).toBe("closed"));
    } finally {
      slot.lifecycle.unmount();
      window.matchMedia = original;
    }
  });

  it("leaves the keyboard down on a tablet when a provider is tapped", async () => {
    stubMatchMedia(TABLET_MEDIA);
    const { slot } = await mountComposer({}, undefined, pickerOptions(OPUS_HIGH));
    try {
      fireEvent.click(await slot.findByRole("button", { name: "Opus 5.5" }));
      const search = await slot.findByPlaceholderText("Search models...");
      expect(slot.getByRole("dialog", { name: "Model" })).toBeTruthy();
      fireEvent.click(slot.getByRole("button", { name: "Codex" }));
      expect(await slot.findByRole("option", { name: /GPT 6 Luna/ })).toBeTruthy();
      await new Promise((resolve) => requestAnimationFrame(resolve));
      expect(document.activeElement).not.toBe(search);
    } finally {
      slot.lifecycle.unmount();
      vi.unstubAllGlobals();
    }
  });

  it("leaves Enter on a phone sheet's focused row to a composing input method", async () => {
    const original = window.matchMedia;
    window.matchMedia = ((query: string) => ({
      matches: query === "(max-width: 767px)",
      media: query,
      addEventListener() {},
      removeEventListener() {},
    })) as unknown as typeof window.matchMedia;
    const { slot } = await mountComposer({}, undefined, pickerOptions(OPUS_HIGH));
    try {
      await waitFor(() =>
        expect(document.activeElement?.getAttribute("contenteditable")).toBe("true"),
      );
      fireEvent.click(await slot.findByRole("button", { name: "Opus 5.5" }));
      const row = await slot.findByRole("option", { name: /Sonnet 5\.5/ });
      row.focus();
      expect(fireEvent.keyDown(row, { key: "Enter", keyCode: 229 })).toBe(true);
      expect(fireEvent.keyDown(row, { key: "Enter", isComposing: true })).toBe(true);
      expect(slot.composer.selections).toHaveLength(0);
      fireEvent.keyDown(row, { key: "Enter" });
      await waitFor(() =>
        expect(slot.composer.selections.at(-1)).toMatchObject({ model: "claude-sonnet-5-5" }),
      );
    } finally {
      slot.lifecycle.unmount();
      window.matchMedia = original;
    }
  });
});

describe("T3 Code effort, Daybreak and fallback pickers", () => {
  it("sets effort from the effort panel", async () => {
    // jsdom has no PointerEvent, and Radix opens menus on a primary-button pointerdown.
    window.PointerEvent ??= class extends MouseEvent {} as typeof PointerEvent;
    const { slot } = await mountComposer({}, undefined, pickerOptions(OPUS_HIGH));
    try {
      const traits = await slot.findByRole("button", { name: "Effort: High" });
      await waitFor(() =>
        expect(document.activeElement?.getAttribute("contenteditable")).toBe("true"),
      );
      fireEvent.pointerDown(traits, { button: 0, ctrlKey: false, pointerType: "mouse" });
      const slider = await slot.findByRole("slider", { name: "Effort" });
      // After a pointer open the menu has focus; Right reaches the slider, and Up from the
      // slider reaches the header's last button, reset.
      await waitFor(() => expect(document.activeElement?.getAttribute("role")).toBe("menu"));
      fireEvent.keyDown(document.activeElement!, { key: "ArrowRight" });
      expect(document.activeElement).toBe(slider);
      fireEvent.keyDown(document.activeElement!, { key: "End" });
      await waitFor(() =>
        expect(slot.composer.selections.at(-1)).toMatchObject({ reasoningLevel: "max" }),
      );
      fireEvent.keyDown(document.activeElement!, { key: "ArrowUp" });
      const reset = await slot.findByRole("menuitem", { name: "Reset effort to High" });
      expect(document.activeElement).toBe(reset);
      // Reset hides once the default applies, so it hands focus back to the slider first.
      fireEvent.click(reset);
      await waitFor(() =>
        expect(slot.composer.selections.at(-1)).toMatchObject({ reasoningLevel: "high" }),
      );
      expect(document.activeElement).toBe(slider);
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it("shows no effort description under the slider on a phone", async () => {
    window.PointerEvent ??= class extends MouseEvent {} as typeof PointerEvent;
    const original = window.matchMedia;
    window.matchMedia = ((query: string) => ({
      matches: query === "(max-width: 767px)",
      media: query,
      addEventListener() {},
      removeEventListener() {},
    })) as unknown as typeof window.matchMedia;
    const { slot } = await mountComposer(
      {},
      undefined,
      pickerOptions({ providerId: "codex", model: "gpt-6-astra", reasoningLevel: "high" }),
    );
    try {
      const traits = await slot.findByRole("button", { name: "Effort: High" });
      await waitFor(() =>
        expect(document.activeElement?.getAttribute("contenteditable")).toBe("true"),
      );
      fireEvent.pointerDown(traits, { button: 0, ctrlKey: false, pointerType: "touch" });
      fireEvent.click(traits);
      const sheet = await slot.findByRole("dialog", { name: "Effort" });
      await slot.findByRole("slider", { name: "Effort" });
      expect(sheet.textContent).not.toContain("Greater reasoning depth");
    } finally {
      slot.lifecycle.unmount();
      window.matchMedia = original;
    }
  });

  it("cycles the speed from the bolt in the effort panel", async () => {
    window.PointerEvent ??= class extends MouseEvent {} as typeof PointerEvent;
    const { slot } = await mountComposer({}, undefined, pickerOptions(OPUS_HIGH));
    try {
      const traits = await slot.findByRole("button", { name: "Effort: High" });
      await waitFor(() =>
        expect(document.activeElement?.getAttribute("contenteditable")).toBe("true"),
      );
      fireEvent.pointerDown(traits, { button: 0, ctrlKey: false, pointerType: "mouse" });
      fireEvent.click(await slot.findByRole("menuitem", { name: /^Speed: Normal/ }));
      await waitFor(() =>
        expect(slot.composer.selections.at(-1)).toMatchObject({ serviceTier: "fast" }),
      );
      // The panel stays open, the bolt now reads Fast, and the effort pill names the speed.
      expect(await slot.findByRole("button", { name: "Effort: High · Fast" })).toBeTruthy();
      fireEvent.click(await slot.findByRole("menuitem", { name: /^Speed: Fast/ }));
      await waitFor(() =>
        expect(slot.composer.selections.at(-1)).toMatchObject({ serviceTier: "default" }),
      );
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it("switches Daybreak through BB's hidden picker", async () => {
    window.PointerEvent ??= class extends MouseEvent {} as typeof PointerEvent;
    const { slot } = await mountComposer(
      { executionControls: <FakeBbPicker /> },
      undefined,
      pickerOptions({ providerId: "codex", model: "gpt-6-luna", reasoningLevel: "high" }),
    );
    try {
      const traits = await slot.findByRole("button", { name: "Effort: High" });
      await waitFor(() =>
        expect(document.activeElement?.getAttribute("contenteditable")).toBe("true"),
      );
      fireEvent.pointerDown(traits, { button: 0, ctrlKey: false, pointerType: "mouse" });
      // The switch under the slider waits for BB's picker, reads it, then sets it there.
      const daybreak = await waitFor(() => {
        const found = document.querySelector<HTMLElement>("[data-t3-agent-switch]");
        if (!found) throw new Error("Daybreak has not been read yet");
        return found;
      });
      expect(daybreak.getAttribute("aria-checked")).toBe("false");
      await waitFor(() => expect(daybreak.hasAttribute("disabled")).toBe(false));
      // Down from the slider reaches the switch, and Up from the switch returns.
      const slider = slot.getByRole("slider", { name: "Effort" });
      slider.focus();
      fireEvent.keyDown(slider, { key: "ArrowDown" });
      expect(document.activeElement).toBe(daybreak);
      fireEvent.keyDown(daybreak, { key: "ArrowUp" });
      expect(document.activeElement).toBe(slider);
      fireEvent.click(daybreak);
      await waitFor(() => expect(daybreak.getAttribute("aria-checked")).toBe("true"));
      expect(await slot.findByRole("button", { name: "Effort: High · Daybreak" })).toBeTruthy();
      // BB's popover closed again, and only the panel is open.
      expect(document.getElementById("fake-bb-popover")).toBeNull();
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it("says it couldn't check Daybreak after a failed read, and Retry checks again", async () => {
    window.PointerEvent ??= class extends MouseEvent {} as typeof PointerEvent;
    const stuck = { current: true };
    const { slot } = await mountComposer(
      { executionControls: <FakeBbPicker stuck={stuck} /> },
      { kind: "new-thread", projectId: "p-stuck" },
      pickerOptions({ providerId: "codex", model: "gpt-6-luna", reasoningLevel: "low" }),
    );
    try {
      const traits = await slot.findByRole("button", { name: "Effort: Low" });
      await waitFor(() =>
        expect(document.activeElement?.getAttribute("contenteditable")).toBe("true"),
      );
      fireEvent.pointerDown(traits, { button: 0, ctrlKey: false, pointerType: "mouse" });
      const row = (await slot.findByText("Daybreak")).closest("label")!;
      await waitFor(() => expect(row.textContent).toContain("Couldn’t check"), { timeout: 6000 });
      expect(row.querySelector(".animate-pulse, [role=switch]")).toBeNull();
      stuck.current = false;
      fireEvent.click(slot.getByRole("button", { name: "Retry" }));
      await waitFor(() => expect(row.querySelector(".animate-pulse")).toBeTruthy());
      await waitFor(() => expect(row.querySelector('[role="switch"]')).toBeTruthy(), {
        timeout: 4000,
      });
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it("hides Daybreak where BB's picker does not offer it", async () => {
    window.PointerEvent ??= class extends MouseEvent {} as typeof PointerEvent;
    const { slot } = await mountComposer(
      { executionControls: <FakeBbPicker withSwitch={false} /> },
      undefined,
      pickerOptions({ providerId: "codex", model: "gpt-5.6-luna", reasoningLevel: "low" }),
    );
    try {
      const traits = await slot.findByRole("button", { name: "Effort: Low" });
      await waitFor(() =>
        expect(document.activeElement?.getAttribute("contenteditable")).toBe("true"),
      );
      fireEvent.pointerDown(traits, { button: 0, ctrlKey: false, pointerType: "mouse" });
      // Unknown at first: a shimmer stands where the switch goes, neither on nor off.
      const row = (await slot.findByText("Daybreak")).closest("label")!;
      expect(row.querySelector(".animate-pulse")).toBeTruthy();
      expect(row.querySelector('[role="switch"]')).toBeNull();
      expect(row.textContent).toBe("Daybreak");
      await waitFor(() => expect(slot.queryByText("Daybreak")).toBeNull(), { timeout: 4000 });
      expect(slot.queryByRole("alert")).toBeNull();
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it("shows Daybreak fixed by the model as a disabled switch", async () => {
    window.PointerEvent ??= class extends MouseEvent {} as typeof PointerEvent;
    const { slot } = await mountComposer(
      { executionControls: <FakeBbPicker /> },
      undefined,
      pickerOptions({ providerId: "codex", model: "gpt-6.1-sol", reasoningLevel: "high" }),
    );
    try {
      const traits = await slot.findByRole("button", { name: "Effort: High" });
      await waitFor(() =>
        expect(document.activeElement?.getAttribute("contenteditable")).toBe("true"),
      );
      fireEvent.pointerDown(traits, { button: 0, ctrlKey: false, pointerType: "mouse" });
      const daybreak = await slot.findByRole("switch", { name: /^Daybreak/ });
      expect(daybreak.getAttribute("aria-checked")).toBe("false");
      expect(daybreak.hasAttribute("disabled")).toBe(true);
      expect(daybreak.closest("label")?.textContent).toContain("Set by this model");
      // Nothing to read, so BB's picker is never opened.
      expect(document.getElementById("fake-bb-popover")).toBeNull();
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it("moves down from the slider past a Daybreak switch the model fixes", async () => {
    window.PointerEvent ??= class extends MouseEvent {} as typeof PointerEvent;
    const { slot } = await mountComposer(
      { executionControls: <FakeBbPicker /> },
      undefined,
      pickerOptions({ providerId: "codex", model: "gpt-6.1-sol", reasoningLevel: "low" }),
    );
    try {
      const traits = await slot.findByRole("button", { name: "Effort: Low" });
      await waitFor(() =>
        expect(document.activeElement?.getAttribute("contenteditable")).toBe("true"),
      );
      fireEvent.pointerDown(traits, { button: 0, ctrlKey: false, pointerType: "mouse" });
      const daybreak = await slot.findByRole("switch", { name: /^Daybreak/ });
      expect(daybreak.hasAttribute("disabled")).toBe(true);
      const slider = slot.getByRole("slider", { name: "Effort" });
      slider.focus();
      fireEvent.keyDown(slider, { key: "ArrowDown" });
      // The disabled switch cannot take focus, so Down goes on to the header, as without one.
      expect(document.activeElement).toBe(
        slot.getByRole("menuitem", { name: "Reset effort to High" }),
      );
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it("shows no Daybreak switch for a model without the option", async () => {
    window.PointerEvent ??= class extends MouseEvent {} as typeof PointerEvent;
    const { slot } = await mountComposer({}, undefined, pickerOptions(OPUS_HIGH));
    try {
      const traits = await slot.findByRole("button", { name: "Effort: High" });
      await waitFor(() =>
        expect(document.activeElement?.getAttribute("contenteditable")).toBe("true"),
      );
      fireEvent.pointerDown(traits, { button: 0, ctrlKey: false, pointerType: "mouse" });
      expect(await slot.findByRole("slider", { name: "Effort" })).toBeTruthy();
      expect(slot.queryByRole("switch")).toBeNull();
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it("keeps BB's read-only control in a queued-message editor", async () => {
    const { slot } = await mountComposer(
      {},
      {
        kind: "queued-message",
        threadId: "t-queued",
        queuedMessageId: "q1",
        projectId: "p1",
        environmentId: null,
      },
      pickerOptions(OPUS_HIGH),
    );
    try {
      expect(await slot.findByText("Host model picker")).toBeTruthy();
      expect(slot.queryByRole("button", { name: "Opus 5.5" })).toBeNull();
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it("reads a thread's models from the environment its scope names, without reading the thread", async () => {
    const requested: unknown[] = [];
    const threadReads: unknown[] = [];
    const options = pickerOptions(OPUS_HIGH, {
      threads: { get: async (args: unknown) => threadReads.push(args) },
    });
    const models = (options.sdk as { providers: { models: (args: unknown) => unknown } }).providers
      .models;
    (options.sdk as { providers: { models: (args: unknown) => unknown } }).providers.models = (
      args,
    ) => {
      requested.push(args);
      return models(args);
    };
    const { slot } = await mountComposer(
      {},
      { kind: "thread", threadId: "t-env", projectId: "p1", environmentId: "env-remote" },
      options,
    );
    try {
      expect(await slot.findByRole("button", { name: "Opus 5.5" })).toBeTruthy();
      expect(requested[0]).toMatchObject({
        environmentId: "env-remote",
        providerId: "claude-code",
      });
      expect(threadReads).toEqual([]);
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it("keeps these pickers while a new thread's machine is still being read", async () => {
    const draft = await mountComposer({}, undefined, pickerOptions(OPUS_HIGH));
    expect(await draft.slot.findByRole("button", { name: "Opus 5.5" })).toBeTruthy();
    draft.slot.lifecycle.unmount();
    const options = pickerOptions(OPUS_HIGH);
    (options.sdk as { providers: { models: () => Promise<never> } }).providers.models = () =>
      new Promise(() => {});
    const { slot } = await mountComposer(
      {},
      { kind: "thread", threadId: "t-just-sent", projectId: "p1", environmentId: "env-just-sent" },
      options,
    );
    try {
      const model = await slot.findByRole("button", { name: "Opus 5.5" });
      expect(slot.queryByText("Host model picker")).toBeNull();
      // The list is the new-thread page's machine's, which this thread's may not run, so
      // neither picker offers it until this machine answers.
      expect((model as HTMLButtonElement).disabled).toBe(true);
      const traits = slot.container.querySelector<HTMLButtonElement>("[data-t3-traits-trigger]");
      expect(traits?.disabled).toBe(true);
    } finally {
      slot.lifecycle.unmount();
    }
  });

  /**
   * A thread whose machine lists Claude Code but has not answered for Codex, after the
   * new-thread page's machine listed Codex with a default model.
   */
  async function mountWithCodexPending(threadId: string) {
    type Models = { models(args: { providerId?: string }): Promise<{ models: object[] }> };
    const draftOptions = pickerOptions(OPUS_HIGH);
    const draftProviders = (draftOptions.sdk as { providers: Models }).providers;
    const draftModels = draftProviders.models;
    draftProviders.models = async (args) => {
      const listed = await draftModels(args);
      if (args.providerId !== "codex") return listed;
      const [first, ...rest] = listed.models;
      return { ...listed, models: [{ ...first, isDefault: true }, ...rest] };
    };
    const draft = await mountComposer({}, undefined, draftOptions);
    const draftSearch = await openModelPicker(draft.slot);
    fireEvent.change(draftSearch, { target: { value: "luna" } });
    expect(await draft.slot.findByText("GPT 6 Luna")).toBeTruthy();
    draft.slot.lifecycle.unmount();

    const options = pickerOptions(OPUS_HIGH);
    const listed = (options.sdk as { providers: Models }).providers;
    const models = listed.models;
    let answerCodex = () => {};
    listed.models = (args) =>
      args.providerId === "codex"
        ? new Promise((resolve) => {
            answerCodex = () => resolve(models(args));
          })
        : models(args);
    const { slot } = await mountComposer(
      {},
      { kind: "thread", threadId, projectId: "p1", environmentId: `env-${threadId}` },
      options,
    );
    return { slot, answerCodex: () => answerCodex() };
  }

  it("shows another machine's models for a provider disabled until this machine lists it", async () => {
    const { slot, answerCodex } = await mountWithCodexPending("t-codex-pending-rows");
    try {
      const search = await openModelPicker(slot);
      fireEvent.change(search, { target: { value: "luna" } });
      const row = (await slot.findByText("GPT 6 Luna")).closest('[role="option"]')!;
      expect(row.getAttribute("aria-disabled")).toBe("true");
      fireEvent.click(row);
      fireEvent.keyDown(search, { key: "Enter" });
      fireEvent.keyDown(window, { key: "1", ctrlKey: true });
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(slot.composer.selections).toHaveLength(0);

      // Once this machine answers, the open list takes picks.
      answerCodex();
      await waitFor(() =>
        expect(
          slot.getByText("GPT 6 Luna").closest('[role="option"]')!.hasAttribute("aria-disabled"),
        ).toBe(false),
      );
      fireEvent.click(slot.getByText("GPT 6 Luna"));
      await waitFor(() =>
        expect(slot.composer.selections.at(-1)).toMatchObject({
          providerId: "codex",
          model: "gpt-6-luna",
        }),
      );
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it("cycles to a provider this machine has not listed without naming another machine's model", async () => {
    const { slot } = await mountWithCodexPending("t-codex-pending-cycle");
    try {
      await slot.findByRole("button", { name: "Effort: High" });
      await waitFor(() =>
        expect(document.activeElement?.getAttribute("contenteditable")).toBe("true"),
      );
      const editor = document.activeElement as HTMLElement;
      await waitFor(() => {
        fireEvent.keyDown(editor, { key: "ArrowRight", ctrlKey: true, altKey: true });
        expect(slot.composer.selections.at(-1)).toMatchObject({ providerId: "codex" });
      });
      // BB picks the provider's default on this machine.
      expect(slot.composer.selections.at(-1)).not.toHaveProperty("model");
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it("moves to the thread's machine when bb gives the thread an environment", async () => {
    const requested: { environmentId?: string }[] = [];
    const options = pickerOptions(OPUS_HIGH);
    const sdk = options.sdk as { providers: { models: (args: object) => Promise<unknown> } };
    const models = sdk.providers.models;
    sdk.providers.models = (args) => {
      requested.push(args);
      return models(args);
    };
    const { slot } = await mountComposer(
      {},
      { kind: "thread", threadId: "t-provisioning", projectId: "p1", environmentId: null },
      options,
    );
    try {
      // No environment yet: bb's primary machine answers.
      expect(await slot.findByRole("button", { name: "Opus 5.5" })).toBeTruthy();
      expect(requested.every((args) => args.environmentId === undefined)).toBe(true);
      await slot.behavior.setComposerScope({
        kind: "thread",
        threadId: "t-provisioning",
        projectId: "p1",
        environmentId: "env-provisioned",
      });
      await waitFor(() =>
        expect(requested.some((args) => args.environmentId === "env-provisioned")).toBe(true),
      );
      expect(await slot.findByRole("button", { name: "Opus 5.5" })).toBeTruthy();
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it("brings these pickers back once a failed model list loads on retry", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const options = pickerOptions(OPUS_HIGH);
    const sdk = options.sdk as { providers: { models: (args: unknown) => Promise<unknown> } };
    const models = sdk.providers.models;
    let attempts = 0;
    sdk.providers.models = async (args) => {
      attempts += 1;
      if (attempts === 1) throw new Error("Host is not connected");
      return models(args);
    };
    const { slot } = await mountComposer(
      {},
      {
        kind: "thread",
        threadId: "t-flaky-models",
        projectId: "p1",
        environmentId: "env-flaky-models",
      },
      options,
    );
    try {
      expect(await slot.findByText("Host model picker")).toBeTruthy();
      await waitFor(() => expect(attempts).toBe(1));
      await vi.advanceTimersByTimeAsync(5_000);
      expect(await slot.findByRole("button", { name: "Opus 5.5" })).toBeTruthy();
      expect(attempts).toBe(2);
    } finally {
      slot.lifecycle.unmount();
      restoreTimers();
    }
  });

  it("shows these pickers for a model whose agent options are only on/off, as in a new Codex thread", async () => {
    const { slot } = await mountComposer(
      {},
      undefined,
      pickerOptions({ providerId: "codex", model: "gpt-6-luna", reasoningLevel: "high" }),
    );
    try {
      expect(await slot.findByRole("button", { name: "GPT 6 Luna" })).toBeTruthy();
      expect(slot.queryByText("Host model picker")).toBeNull();
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it("shows these pickers for an ACP model whose list option has category mode", async () => {
    const { slot } = await mountComposer(
      {},
      undefined,
      pickerOptions({ providerId: "devin", model: "acp-mode", reasoningLevel: "high" }),
    );
    try {
      expect(await slot.findByRole("button", { name: "ACP Mode" })).toBeTruthy();
      expect(await slot.findByRole("button", { name: "Effort: high" })).toBeTruthy();
      expect(slot.queryByText("Host model picker")).toBeNull();
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it("keeps BB's picker for a model with a non-mode list agent option", async () => {
    const { slot } = await mountComposer(
      {},
      undefined,
      pickerOptions({ providerId: "devin", model: "acp-default", reasoningLevel: "high" }),
    );
    try {
      expect(await slot.findByText("Host model picker")).toBeTruthy();
    } finally {
      slot.lifecycle.unmount();
    }
  });
});

/** Lets the lists the composer reads on mount arrive, as they would before anyone types. */
const listsLoad = () => act(async () => new Promise((resolve) => setTimeout(resolve, 50)));

const hostList = [
  { id: "host_pc", name: "dev-pc", type: "persistent", status: "connected" },
  { id: "host_mac", name: "studio", type: "persistent", status: "disconnected" },
];
const listProviders = async () => [
  {
    id: "worktree",
    displayName: "Worktree",
    machineProviderId: null,
    machineAvailability: {},
    requires: {
      gitCheckout: false,
      gitRemote: false,
      projectCheckout: false,
      projectless: false,
    },
  },
];
/** BB's project and machine reads, each a spy, with the realtime events the test sends. */
function bb(
  overrides: {
    projects?: () => Promise<unknown>;
    hosts?: () => Promise<unknown>;
    listProviders?: () => Promise<unknown>;
  } = {},
) {
  const events = new Map<string, (event: unknown) => void>();
  const projects = vi.fn(
    overrides.projects ?? (async () => [{ id: "proj_web", name: "alpha-web", kind: "standard" }]),
  );
  const hosts = vi.fn(overrides.hosts ?? (async () => hostList));
  return {
    projects,
    hosts,
    emit: (name: string, event: unknown) => act(async () => events.get(name)?.(event)),
    sdk: {
      projects: {
        list: projects,
        get: async () => ({ kind: "standard", sources: [], gitRemoteUrl: null }),
      },
      hosts: { list: hosts },
      environments: { listProviders: overrides.listProviders ?? listProviders },
      subscribe: (input: { event: string; callback: (event: unknown) => void }) => {
        events.set(input.event, input.callback);
        return () => events.delete(input.event);
      },
    },
  };
}

/** A read the test answers by hand. */
function held<T>() {
  let answer!: (value: T) => void;
  const promise = new Promise<T>((resolve) => {
    answer = resolve;
  });
  return { read: vi.fn(() => promise), answer };
}

/** Typing. `setComposerText` is text that code put in. */
const typeText = (slot: { container: Element }, text: string) => typeDraft(slot.container, text);

const typeIn = (slot: { container: Element }, text: string) =>
  act(async () => input(editorIn(slot.container), text));
const paste = (slot: { container: Element }, text: string) =>
  act(async () => {
    const event = new Event("paste", { bubbles: true, cancelable: true });
    const clipboardData = {
      items: [],
      files: [],
      types: ["text/plain"],
      getData: (type: string) => (type === "text/plain" ? text : ""),
    };
    editorIn(slot.container).view.dom.dispatchEvent(Object.assign(event, { clipboardData }));
  });

/** What the browser is about to do to the text itself. */
const browserSays = (dom: HTMLElement, inputType: string) =>
  fireEvent(dom, new InputEvent("beforeinput", { bubbles: true, inputType }));

describe("setting keywords", () => {
  it("sets what is typed in the editor, not what code puts in the draft", async () => {
    const { slot } = await mountComposer({}, undefined, pickerOptions(OPUS_HIGH));
    try {
      await listsLoad();
      await slot.setComposerText("Placed #full #max here. ");
      await listsLoad();
      expect(slot.composer.selections).toEqual([]);
      expect(slot.composer.draft.text).toBe("Placed #full #max here. ");
      const editor = editorIn(slot.container);
      act(() => {
        editor.commands.focus("end");
        input(editor, "#max ");
      });
      await waitFor(() =>
        expect(slot.composer.selections).toMatchObject([{ reasoningLevel: "max" }]),
      );
      expect(slot.composer.draft.text).toContain("Placed #full #max here.");
    } finally {
      slot.lifecycle.unmount();
    }
  });
});

describe("which words of a draft the person typed", () => {
  it.each<[string, (slot: { container: Element }) => unknown, string]>([
    ["a paste", (slot) => paste(slot, "Fix #full now"), "Fix #full now"],
    [
      "insertAtCursor",
      () => editorReports.at(-1)!.insertAtCursor({ text: "Fix #full now", mentions: [] }, false),
      "Fix #full now",
    ],
    [
      "a voice transcript",
      () => editorReports.at(-1)!.voice!.deliverTranscript("Fix #full now", "insert"),
      "Fix #full now",
    ],
    [
      "dropped text",
      (slot) => {
        const { view } = editorIn(slot.container);
        const dataTransfer = {
          files: [],
          types: ["text/plain"],
          getData: (type: string) => (type === "text/plain" ? "Fix #full now" : ""),
        };
        const pointer = vi.spyOn(view, "posAtCoords").mockReturnValue({ pos: 1, inside: 0 });
        fireEvent.drop(view.dom, { dataTransfer });
        pointer.mockRestore();
        // It is left selected, and the next key would replace it.
        editorIn(slot.container).commands.focus("end");
      },
      "Fix #full now",
    ],
    [
      "input that made no edit, then a paste",
      async (slot) => {
        const { view } = editorIn(slot.container);
        view.someProp("handleTextInput", (handle) => handle(view, 1, 1, "x", () => view.state.tr));
        await Promise.resolve();
        await paste(slot, "Fix #full now");
      },
      "Fix #full now",
    ],
    [
      "typing around a pasted word",
      async (slot) => {
        await typeIn(slot, "Fix #fu");
        await paste(slot, "ll");
        await typeIn(slot, " now");
      },
      "Fix #full now",
    ],
  ])("keeps a # word that nobody typed as text: %s", async (_, put, text) => {
    const { slot } = await mountComposer({}, undefined, { ...pickerOptions(OPUS_HIGH), text: "" });
    try {
      await listsLoad();
      await act(async () => void (await put(slot)));
      await listsLoad();
      await typeIn(slot, " ");
      await listsLoad();
      expect(slot.composer.draft.text.trimEnd()).toBe(text);
      expect(slot.composer.selections).toEqual([]);
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it.each([" ", "\n"])("keeps a link's last #full once %j is typed after it", async (space) => {
    const text = "Review this PR #full";
    const { slot } = await mountComposer({}, undefined, { ...pickerOptions(OPUS_HIGH), text });
    try {
      await listsLoad();
      act(() => void editorIn(slot.container).commands.focus("end"));
      if (space === " ") await typeIn(slot, space);
      else {
        const { dom } = editorIn(slot.container).view;
        await act(async () => void fireEvent.keyDown(dom, { key: "Enter", shiftKey: true }));
      }
      await listsLoad();
      expect(slot.composer.draft.text).toBe(text + space);
      expect(slot.composer.selections).toEqual([]);
      // The person's own word still counts beside it.
      await typeIn(slot, "#max ");
      await waitFor(() =>
        expect(slot.composer.selections).toMatchObject([{ reasoningLevel: "max" }]),
      );
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it("forgets what was typed once code replaces the draft, even with the same words", async () => {
    const text = "Review #full";
    const { slot } = await mountComposer({}, undefined, { ...pickerOptions(OPUS_HIGH), text: "" });
    try {
      await listsLoad();
      await typeIn(slot, text);
      await slot.setComposerText("");
      await slot.setComposerText(text);
      act(() => void editorIn(slot.container).commands.focus("end"));
      await typeIn(slot, " ");
      await listsLoad();
      expect(slot.composer.draft.text).toBe(text + " ");
      expect(slot.composer.selections).toEqual([]);
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it("sets a word typed right before a # that was pasted, and not the pasted word", async () => {
    const { slot } = await mountComposer({}, undefined, { ...pickerOptions(OPUS_HIGH), text: "" });
    try {
      await listsLoad();
      await paste(slot, "#full is what the log says");
      const { commands } = editorIn(slot.container);
      act(() => void commands.setTextSelection(1));
      for (const key of "#max ") await typeIn(slot, key);
      await waitFor(() =>
        expect(slot.composer.selections).toMatchObject([{ reasoningLevel: "max" }]),
      );
      expect(slot.composer.draft.text).toBe("#full is what the log says");
      act(() => void editorIn(slot.container).commands.setTextSelection(6));
      await typeIn(slot, " ");
      await listsLoad();
      expect(slot.composer.selections).toHaveLength(1);
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it("does not take a pasted line for typing when it becomes a quote", async () => {
    const { slot } = await mountComposer({}, undefined, { ...pickerOptions(OPUS_HIGH), text: "" });
    try {
      await listsLoad();
      await paste(slot, "Use #full");
      const { commands } = editorIn(slot.container);
      act(() => void commands.setTextSelection(1));
      for (const key of "> ") await typeIn(slot, key);
      expect(slot.composer.draft.text.trimEnd()).toBe("> Use #full");
      const end = "  Use #full".length;
      act(() => void editorIn(slot.container).commands.setTextSelection(end));
      await typeIn(slot, " ");
      await listsLoad();
      expect(slot.composer.draft.text.trimEnd()).toBe("> Use #full");
      expect(slot.composer.draft.text).toContain("#full \n");
      expect(slot.composer.selections).toEqual([]);
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it("does not take a pasted word for typing when a line follows it into a quote", async () => {
    const { slot } = await mountComposer({}, undefined, { ...pickerOptions(OPUS_HIGH), text: "" });
    try {
      await listsLoad();
      await paste(slot, "#full\nrest");
      act(() => void editorIn(slot.container).commands.setTextSelection(1));
      for (const key of "> ") await typeIn(slot, key);
      await listsLoad();
      expect(slot.composer.draft.text).toContain("> #full\n");
      expect(slot.composer.selections).toEqual([]);
    } finally {
      slot.lifecycle.unmount();
    }
  });

  // A phone's keyboard edits the page itself, and ProseMirror reads the change back from it.
  describe("words a phone's keyboard writes", () => {
    async function onPhone() {
      const mounted = await mountComposer({}, undefined, { ...pickerOptions(OPUS_HIGH), text: "" });
      await listsLoad();
      const editor = editorIn(mounted.slot.container);
      const { dom } = editor.view;
      act(() => void editor.commands.focus("end"));
      /** The keyboard leaves the paragraph reading `text`, with the caret at its end. */
      const write = (text: string) =>
        act(async () => {
          const paragraph = dom.querySelector("p")!;
          const node = paragraph.firstChild;
          if (node instanceof Text) node.data = text;
          else paragraph.replaceChildren(text);
          getSelection()!.collapse(paragraph.firstChild, text.length);
          await new Promise((resolve) => setTimeout(resolve, 40));
        });
      return { ...mounted, dom, write };
    }
    const isSetTo = (slot: { composer: { selections: unknown } }, permissionMode: string) =>
      waitFor(() => expect(slot.composer.selections).toMatchObject([{ permissionMode }]));

    it("counts a word that ends a composition", async () => {
      const { slot, dom, write } = await onPhone();
      await write("Fix ");
      fireEvent.compositionStart(dom);
      for (const text of ["Fix #", "Fix #fu", "Fix #full"]) await write(text);
      expect(editorIn(slot.container).view.composing).toBe(true);
      fireEvent.compositionEnd(dom);
      await write("Fix #full ");
      await isSetTo(slot, "full");
      expect(slot.composer.draft.text).toBe("Fix ");
      slot.lifecycle.unmount();
    });

    it("counts a word that autocorrect or a tapped suggestion replaced", async () => {
      const { slot, write } = await onPhone();
      await write("Fix #fukk");
      // The correction and the space after it come as one change.
      await write("Fix #full ");
      await isSetTo(slot, "full");
      slot.lifecycle.unmount();
    });

    // The browser puts the text in itself then, and ProseMirror reads it back like typing.
    it.each([
      ["a paste", "paste", ["insertFromPaste"]],
      ["a quoted paste", "paste", ["insertFromPasteAsQuotation"]],
      ["a drop", "drop", ["insertFromDrop"]],
      ["a paste in a browser that says nothing of it", "paste", []],
      ["a paste in a browser that does not name it", "paste", [""]],
      ["a paste that ends the composition", "paste", ["insertFromComposition"]],
      ["a paste that takes the composed text out", "paste", ["deleteCompositionText"]],
    ])("keeps words %s puts in during a composition", async (_, event, inputTypes) => {
      const { slot, dom, write } = await onPhone();
      fireEvent.compositionStart(dom);
      await write("Review");
      fireEvent(dom, new Event(event, { bubbles: true, cancelable: true }));
      for (const inputType of inputTypes) browserSays(dom, inputType);
      await write("Review #full ");
      await listsLoad();
      expect(slot.composer.draft.text).toBe("Review #full ");
      expect(slot.composer.selections).toEqual([]);

      // What is typed next counts again, though the browser names the edit only now.
      fireEvent(dom, new InputEvent("beforeinput", { bubbles: true, inputType: "insertText" }));
      await write("Review #full #auto ");
      await isSetTo(slot, "auto");
      slot.lifecycle.unmount();
    });

    it("keeps a pasted word that the browser's own Redo brings back", async () => {
      const { slot, dom, write } = await onPhone();
      await act(async () => void (await paste(slot, "Review #full ")));
      browserSays(dom, "historyUndo");
      await write("Review");
      browserSays(dom, "historyRedo");
      await write("Review #full ");
      await listsLoad();
      expect(slot.composer.draft.text).toBe("Review #full ");
      expect(slot.composer.selections).toEqual([]);
      slot.lifecycle.unmount();
    });

    it.each([
      ["a key", (dom: HTMLElement) => browserSays(dom, "insertText")],
      ["autocorrect", (dom: HTMLElement) => browserSays(dom, "insertReplacementText")],
      ["a composition", (dom: HTMLElement) => fireEvent.compositionStart(dom)],
    ])("counts what %s types after a paste that put nothing in", async (_, startTyping) => {
      const { slot, dom, write } = await onPhone();
      await write("Fix ");
      fireEvent(dom, new Event("paste", { bubbles: true, cancelable: true }));
      startTyping(dom);
      await write("Fix #full ");
      await isSetTo(slot, "full");
      slot.lifecycle.unmount();
    });

    it("counts what is typed right after pasted text", async () => {
      const { slot, dom, write } = await onPhone();
      await act(async () => void (await paste(slot, "Fix ")));
      browserSays(dom, "insertText");
      await write("Fix #full ");
      await isSetTo(slot, "full");
      slot.lifecycle.unmount();
    });

    it("counts a word that Safari ends a composition with", async () => {
      const { slot, dom, write } = await onPhone();
      fireEvent.compositionStart(dom);
      await write("Fix #ful");
      const inputType = "insertFromComposition";
      fireEvent(dom, new InputEvent("beforeinput", { bubbles: true, inputType }));
      await write("Fix #full ");
      await isSetTo(slot, "full");
      slot.lifecycle.unmount();
    });

    it("keeps a pasted word that a composition only ends with a space", async () => {
      const { slot, dom, write } = await onPhone();
      await act(async () => void (await paste(slot, "Fix #full")));
      fireEvent.compositionStart(dom);
      await write("Fix #full ");
      fireEvent.compositionEnd(dom);
      await listsLoad();
      expect(slot.composer.draft.text).toBe("Fix #full ");
      expect(slot.composer.selections).toEqual([]);
      slot.lifecycle.unmount();
    });
  });
});

describe("setting keywords in a draft", () => {
  it("keeps a half-typed word typed while the one before it is taken out", async () => {
    const { slot } = await mountComposer({}, undefined, { ...pickerOptions(OPUS_HIGH), text: "" });
    try {
      await listsLoad();
      act(() => void editorIn(slot.container).commands.focus("end"));
      act(() => input(editorIn(slot.container), "#max #fu"));
      await waitFor(() => expect(slot.composer.draft.text).toBe("#fu"));
      act(() => void editorIn(slot.container).commands.focus("end"));
      await typeIn(slot, "ll ");
      await waitFor(() =>
        expect(slot.composer.selections).toMatchObject([
          { reasoningLevel: "max" },
          { permissionMode: "full" },
        ]),
      );
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it("sets a starred model once its keyword is followed by a space, and removes the keyword", async () => {
    freshDevice();
    const server = starServer([{ providerId: "codex", model: "gpt-6.1-sol" }]);
    const { slot } = await mountComposer({}, undefined, {
      ...pickerOptions(OPUS_HIGH),
      rpc: server.rpc,
    });
    try {
      await listsLoad();
      await typeText(slot, "Fix #sol the bug");
      await waitFor(() =>
        expect(slot.composer.selections.at(-1)).toMatchObject({
          providerId: "codex",
          model: "gpt-6.1-sol",
        }),
      );
      expect(slot.composer.draft.text).toBe("Fix the bug");
    } finally {
      slot.lifecycle.unmount();
      freshDevice();
    }
  });

  it("applies several keywords in the order typed", async () => {
    const { slot } = await mountComposer(
      {},
      { kind: "thread", threadId: "t1", projectId: "p1", environmentId: null },
      pickerOptions(OPUS_HIGH),
    );
    try {
      await listsLoad();
      await typeText(slot, "#max #full fix it");
      await waitFor(() => expect(slot.composer.selections).toHaveLength(2));
      expect(slot.composer.selections).toMatchObject([
        { reasoningLevel: "max" },
        { permissionMode: "full" },
      ]);
      expect(slot.composer.draft.text).toBe("fix it");
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it.each(["ultra", "persistent"])(
    "says so when the model lacks #%s, and shows the effort bb applied",
    async (effort) => {
      const codex = { ...PROVIDERS[1], reasoningLevels: [{ id: effort, label: effort }] };
      const handles = vi.spyOn(composerHandle, "useComposerHandle");
      const { slot, renderer } = await mountComposer(
        {},
        { kind: "thread", threadId: "t1", projectId: "p1", environmentId: null },
        {
          ...pickerOptions(OPUS_HIGH),
          providers: { status: "ready", providers: [PROVIDERS[0], codex] as never },
        },
      );
      const sdkComposer: PluginComposerApi = handles.mock.results[0]!.value;
      const accept = sdkComposer.setSelection;
      // bb answers with a level the model has, here Low.
      const setSelection = vi
        .spyOn(sdkComposer, "setSelection")
        .mockImplementation((selection) => accept({ ...selection, reasoningLevel: "low" }));
      try {
        await slot.findByRole("button", { name: "Effort: High" });
        await typeText(slot, `#${effort} hello`);
        await slot.findByRole("button", { name: "Effort: Low" });
        expect(setSelection.mock.calls).toEqual([[{ reasoningLevel: effort }]]);
        expect(renderer.showError).toHaveBeenCalledExactlyOnceWith(
          "This model does not support that effort.",
        );
        expect(slot.composer.draft.text).toBe("hello");
      } finally {
        slot.lifecycle.unmount();
        handles.mockRestore();
      }
    },
  );

  it("applies a repeated keyword each time it was typed, so the last one wins", async () => {
    const { slot } = await mountComposer({}, undefined, pickerOptions(OPUS_HIGH));
    try {
      await listsLoad();
      await typeText(slot, "#auto #full #auto hello");
      await waitFor(() => expect(slot.composer.selections).toHaveLength(3));
      expect(slot.composer.selections).toMatchObject([
        { permissionMode: "auto" },
        { permissionMode: "full" },
        { permissionMode: "auto" },
      ]);
      expect(slot.composer.draft.text).toBe("hello");
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it("leaves other # words and a keyword still being typed", async () => {
    const { slot } = await mountComposer({}, undefined, pickerOptions(OPUS_HIGH));
    try {
      await listsLoad();
      await typeText(slot, "Fix #5 and #foo then #high");
      await listsLoad();
      expect(slot.composer.selections).toEqual([]);
      expect(slot.composer.draft.text).toBe("Fix #5 and #foo then #high");
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it("leaves the words of a draft the composer opens with", async () => {
    const { slot } = await mountComposer({}, undefined, {
      ...pickerOptions(OPUS_HIGH),
      text: "#max hello",
    });
    try {
      await listsLoad();
      await typeText(slot, "#max hello!");
      await listsLoad();
      expect(slot.composer.selections).toEqual([]);
      expect(slot.composer.draft.text).toBe("#max hello!");
    } finally {
      slot.lifecycle.unmount();
    }
  });

  describe("projects and machines", () => {
    it("reads the projects and machines when the composer mounts, before any # is typed", async () => {
      const server = bb();
      const { slot } = await mountComposer({}, undefined, pickerOptions(OPUS_HIGH, server.sdk));
      try {
        await waitFor(() => expect(server.projects).toHaveBeenCalledOnce());
        expect(server.hosts).toHaveBeenCalledOnce();
        expect(slot.composer.draft.text).not.toContain("#");
      } finally {
        slot.lifecycle.unmount();
      }
    });

    it("sets a project and then a machine in the order typed, reading nothing more", async () => {
      const server = bb();
      const { slot } = await mountComposer({}, undefined, pickerOptions(OPUS_HIGH, server.sdk));
      try {
        await listsLoad();
        await typeText(slot, "#web #dev-pc ship it");
        await waitFor(() => expect(slot.composer.selections).toHaveLength(2));
        expect(slot.composer.selections).toMatchObject([
          { projectId: "proj_web" },
          {
            environment: {
              type: "provider",
              environmentProviderId: "worktree",
              machine: { type: "existing", hostId: "host_pc" },
            },
          },
        ]);
        await waitFor(() => expect(slot.composer.draft.text).toBe("ship it"));
        expect(server.projects).toHaveBeenCalledOnce();
        expect(server.hosts).toHaveBeenCalledOnce();
      } finally {
        slot.lifecycle.unmount();
      }
    });

    it("keeps a word typed before the lists load as text, even once they load", async () => {
      const hosts = held<unknown>();
      const server = bb({ hosts: hosts.read });
      const { slot, renderer } = await mountComposer(
        {},
        undefined,
        pickerOptions(OPUS_HIGH, server.sdk),
      );
      try {
        await listsLoad();
        await typeText(slot, "#web hello");
        await act(async () => hosts.answer(hostList));
        await listsLoad();
        expect(slot.composer.selections).toEqual([]);
        expect(slot.composer.draft.text).toBe("#web hello");
        expect(renderer.showError).not.toHaveBeenCalled();
        // A word finished once the lists are in is decided.
        await typeText(slot, "#web hello #web ");
        await waitFor(() =>
          expect(slot.composer.selections).toMatchObject([{ projectId: "proj_web" }]),
        );
        await waitFor(() => expect(slot.composer.draft.text).toBe("#web hello "));
      } finally {
        slot.lifecycle.unmount();
      }
    });

    it("leaves the word when the machines could not be read", async () => {
      const server = bb({
        hosts: async () => {
          throw new Error("timeout");
        },
      });
      const { slot, renderer } = await mountComposer(
        {},
        undefined,
        pickerOptions(OPUS_HIGH, server.sdk),
      );
      try {
        await listsLoad();
        await typeText(slot, "#web hello");
        await listsLoad();
        expect(slot.composer.selections).toEqual([]);
        expect(slot.composer.draft.text).toBe("#web hello");
        expect(renderer.showError).not.toHaveBeenCalled();
      } finally {
        slot.lifecycle.unmount();
      }
    });

    it("leaves a word a project names when the stars could not be read", async () => {
      freshDevice();
      const server = bb({
        projects: async () => [{ id: "proj_sol", name: "sol", kind: "standard" }],
      });
      const { slot } = await mountComposer({}, undefined, {
        ...pickerOptions(OPUS_HIGH, server.sdk),
        rpc: {
          ...starServer().rpc,
          starredModels: async () => {
            throw new Error("read failed");
          },
        },
      });
      try {
        await listsLoad();
        await typeText(slot, "#sol hello");
        await listsLoad();
        expect(slot.composer.selections).toEqual([]);
        expect(slot.composer.draft.text).toBe("#sol hello");
      } finally {
        slot.lifecycle.unmount();
        freshDevice();
      }
    });

    it("lets no project claim a reasoning level while BB's providers are unreadable", async () => {
      const server = bb({
        projects: async () => [{ id: "proj_high", name: "high", kind: "standard" }],
      });
      const { slot } = await mountComposer({}, undefined, {
        ...pickerOptions(OPUS_HIGH, server.sdk),
        providers: { status: "error", providers: [] },
      });
      try {
        await listsLoad();
        await typeText(slot, "#high hello");
        await listsLoad();
        expect(slot.composer.selections).toEqual([]);
        expect(slot.composer.draft.text).toBe("#high hello");
      } finally {
        slot.lifecycle.unmount();
      }
    });

    it("refuses a word that names a project and a machine, naming both", async () => {
      const server = bb({
        hosts: async () => [{ id: "h", name: "web", type: "persistent", status: "connected" }],
      });
      const { slot, renderer } = await mountComposer(
        {},
        undefined,
        pickerOptions(OPUS_HIGH, server.sdk),
      );
      try {
        await listsLoad();
        await typeText(slot, "#web hello");
        await waitFor(() =>
          expect(renderer.showError).toHaveBeenCalledWith(
            "#web names both a project and a machine: alpha-web, web.",
          ),
        );
        expect(slot.composer.selections).toEqual([]);
        // A project or machine word leaves the draft only once its setting has landed.
        expect(slot.composer.draft.text).toBe("#web hello");
      } finally {
        slot.lifecycle.unmount();
      }
    });

    it("refuses an offline machine", async () => {
      const server = bb();
      const { slot, renderer } = await mountComposer(
        {},
        undefined,
        pickerOptions({ ...OPUS_HIGH, projectId: "p1" }, server.sdk),
      );
      try {
        await listsLoad();
        await typeText(slot, "#studio hello");
        await waitFor(() => expect(renderer.showError).toHaveBeenCalledWith("studio is offline."));
        expect(slot.composer.selections).toEqual([]);
        expect(slot.composer.draft.text).toBe("#studio hello");
      } finally {
        slot.lifecycle.unmount();
      }
    });

    it("reads the projects again when BB announces a new one, and matches it", async () => {
      let projects = [
        { id: "proj_a", name: "Review-alpha", kind: "standard" },
        { id: "proj_b", name: "Review-bravo", kind: "standard" },
      ];
      const server = bb({ projects: async () => projects });
      const { slot, renderer } = await mountComposer(
        {},
        undefined,
        pickerOptions(OPUS_HIGH, server.sdk),
      );
      try {
        await listsLoad();
        await typeText(slot, "Keep ticket #5 #bravo in the draft.");
        await waitFor(() =>
          expect(slot.composer.selections).toMatchObject([{ projectId: "proj_b" }]),
        );
        projects = [...projects, { id: "proj_late", name: "Review-alpha-late", kind: "standard" }];
        await server.emit("project:changed", {
          entity: "project",
          type: "changed",
          changes: ["project-created"],
        });
        await waitFor(() => expect(server.projects).toHaveBeenCalledTimes(2));
        await listsLoad();
        await typeText(slot, "Keep ticket #5 in the draft. #alpha ");
        await waitFor(() =>
          expect(renderer.showError).toHaveBeenCalledWith(
            "#alpha matches more than one project: Review-alpha, Review-alpha-late.",
          ),
        );
        expect(slot.composer.selections).toHaveLength(1);
        expect(slot.composer.draft.text).toBe("Keep ticket #5 in the draft. #alpha ");
      } finally {
        slot.lifecycle.unmount();
      }
    });

    it("applies a permission word and leaves an issue number, reading nothing", async () => {
      const server = bb();
      const { slot } = await mountComposer({}, undefined, pickerOptions(OPUS_HIGH, server.sdk));
      try {
        await listsLoad();
        await typeText(slot, "#5 #full review");
        await waitFor(() =>
          expect(slot.composer.selections).toMatchObject([{ permissionMode: "full" }]),
        );
        expect(slot.composer.draft.text).toBe("#5 review");
        expect(server.hosts).toHaveBeenCalledOnce();
        expect(server.projects).toHaveBeenCalledOnce();
      } finally {
        slot.lifecycle.unmount();
      }
    });

    it("does no matching for typing that finishes no # word", async () => {
      let nameReads = 0;
      const server = bb({
        projects: async () => [
          {
            id: "proj_web",
            get name() {
              nameReads += 1;
              return "alpha-web";
            },
            kind: "standard",
          },
        ],
      });
      const { slot } = await mountComposer({}, undefined, pickerOptions(OPUS_HIGH, server.sdk));
      try {
        await listsLoad();
        await typeText(slot, "#web hello");
        await waitFor(() =>
          expect(slot.composer.selections).toMatchObject([{ projectId: "proj_web" }]),
        );
        const before = nameReads;
        await typeText(slot, "hello!");
        await typeText(slot, "hello! #5");
        await listsLoad();
        expect(nameReads).toBe(before);
      } finally {
        slot.lifecycle.unmount();
      }
    });

    it("sets nothing from a composer that went away while its machine was being placed", async () => {
      const providers = held<unknown>();
      const server = bb({ listProviders: providers.read });
      const first = await mountComposer(
        {},
        undefined,
        pickerOptions({ ...OPUS_HIGH, projectId: "p1" }, server.sdk),
      );
      await listsLoad();
      await typeText(first.slot, "#dev-pc hello");
      await waitFor(() => expect(providers.read).toHaveBeenCalled());
      first.slot.lifecycle.unmount();
      const second = await mountComposer(
        {},
        undefined,
        pickerOptions({ ...OPUS_HIGH, projectId: "p1" }, server.sdk),
      );
      try {
        await act(async () => providers.answer(await listProviders()));
        await listsLoad();
        expect(first.slot.composer.selections).toEqual([]);
        expect(second.slot.composer.selections).toEqual([]);
      } finally {
        second.slot.lifecycle.unmount();
      }
    });

    it("reads no list again when another composer mounts soon after", async () => {
      const server = bb();
      const first = await mountComposer({}, undefined, pickerOptions(OPUS_HIGH, server.sdk));
      await listsLoad();
      first.slot.lifecycle.unmount();
      const { slot } = await mountComposer(
        {},
        { kind: "thread", threadId: "t1", projectId: "p1", environmentId: null },
        pickerOptions(OPUS_HIGH, server.sdk),
      );
      try {
        await listsLoad();
        expect(server.projects).toHaveBeenCalledOnce();
        expect(server.hosts).toHaveBeenCalledOnce();
      } finally {
        slot.lifecycle.unmount();
      }
    });

    it("keeps a machine word in the draft until its environment has landed", async () => {
      const providers = held<unknown>();
      const server = bb({ listProviders: providers.read });
      const { slot } = await mountComposer(
        {},
        undefined,
        pickerOptions({ ...OPUS_HIGH, projectId: "p1" }, server.sdk),
      );
      try {
        await listsLoad();
        await typeText(slot, "#dev-pc hello");
        await waitFor(() => expect(providers.read).toHaveBeenCalled());
        // Sent now, the message says which machine was meant instead of moving unseen.
        expect(slot.composer.draft.text).toBe("#dev-pc hello");
        await typeText(slot, "#dev-pc hello there");
        await act(async () => providers.answer(await listProviders()));
        await waitFor(() =>
          expect(slot.composer.selections.at(-1)).toMatchObject({
            environment: { machine: { type: "existing", hostId: "host_pc" } },
          }),
        );
        await waitFor(() => expect(slot.composer.draft.text).toBe("hello there"));
      } finally {
        slot.lifecycle.unmount();
      }
    });

    it("explains that a thread cannot move, and keeps the words", async () => {
      const server = bb();
      const { slot, renderer } = await mountComposer(
        {},
        // The thread's machine, whose providers vouch for the stars a word might name.
        { kind: "thread", threadId: "t1", projectId: "p1", environmentId: "env-t1" },
        pickerOptions(OPUS_HIGH, server.sdk),
      );
      try {
        await listsLoad();
        await typeText(slot, "#web #studio fix it");
        await waitFor(() => expect(renderer.showError).toHaveBeenCalledTimes(2));
        expect(renderer.showError).toHaveBeenNthCalledWith(
          1,
          "Only a new thread can change its project.",
        );
        expect(renderer.showError).toHaveBeenNthCalledWith(
          2,
          "Only a new thread can change its machine.",
        );
        expect(slot.composer.selections).toEqual([]);
        expect(slot.composer.draft.text).toBe("#web #studio fix it");
      } finally {
        slot.lifecycle.unmount();
      }
    });
  });

  describe("project and machine lists kept current", () => {
    it("removes only the occurrence it placed, not an older copy typed as text", async () => {
      const firstHosts = held<unknown>();
      let hostReads = 0;
      const providers = held<unknown>();
      const server = bb({
        hosts: async () => {
          hostReads += 1;
          return hostReads === 1 ? firstHosts.read() : hostList;
        },
        listProviders: providers.read,
      });
      const { slot } = await mountComposer(
        {},
        undefined,
        pickerOptions({ ...OPUS_HIGH, projectId: "p1" }, server.sdk),
      );
      try {
        await listsLoad();
        // Typed while the machines are unread: it stays as text, for good.
        await typeText(slot, "Discuss #dev-pc in the changelog. ");
        await act(async () => firstHosts.answer(hostList));
        await listsLoad();
        await typeText(slot, "Discuss #dev-pc in the changelog. #dev-pc ");
        await waitFor(() => expect(providers.read).toHaveBeenCalled());
        // The occurrence being placed is deleted before its machine lands.
        await typeText(slot, "Discuss #dev-pc in the changelog. ");
        await act(async () => providers.answer(await listProviders()));
        await waitFor(() =>
          expect(slot.composer.selections.at(-1)).toMatchObject({
            environment: { machine: { hostId: "host_pc" } },
          }),
        );
        await listsLoad();
        expect(slot.composer.draft.text).toBe("Discuss #dev-pc in the changelog. ");
      } finally {
        slot.lifecycle.unmount();
      }
    });

    it("follows the placed occurrence when text is added before it", async () => {
      const firstHosts = held<unknown>();
      let hostReads = 0;
      const providers = held<unknown>();
      const server = bb({
        hosts: async () => {
          hostReads += 1;
          return hostReads === 1 ? firstHosts.read() : hostList;
        },
        listProviders: providers.read,
      });
      const { slot } = await mountComposer(
        {},
        undefined,
        pickerOptions({ ...OPUS_HIGH, projectId: "p1" }, server.sdk),
      );
      try {
        await listsLoad();
        await typeText(slot, "Discuss #dev-pc now. ");
        await act(async () => firstHosts.answer(hostList));
        await listsLoad();
        await typeText(slot, "Discuss #dev-pc now. #dev-pc ");
        await waitFor(() => expect(providers.read).toHaveBeenCalled());
        // Enough text that the older copy now sits nearer the decided offset than the placed one.
        await typeText(slot, "A longer note goes first. Discuss #dev-pc now. #dev-pc ");
        await act(async () => providers.answer(await listProviders()));
        await waitFor(() =>
          expect(slot.composer.draft.text).toBe("A longer note goes first. Discuss #dev-pc now. "),
        );
      } finally {
        slot.lifecycle.unmount();
      }
    });

    it("matches nothing against the stars while they are read again", async () => {
      freshDevice();
      const reread = held<unknown>();
      let starReads = 0;
      const starredModels = vi.fn(async () => {
        starReads += 1;
        return starReads === 1 ? { models: [] } : reread.read();
      });
      const server = bb({
        projects: async () => [{ id: "proj_sol", name: "sol", kind: "standard" }],
      });
      const { slot } = await mountComposer({}, undefined, {
        ...pickerOptions(OPUS_HIGH, server.sdk),
        rpc: { ...starServer().rpc, starredModels },
      });
      try {
        await listsLoad();
        await act(async () => window.dispatchEvent(new Event("focus")));
        await waitFor(() => expect(starredModels).toHaveBeenCalledTimes(2));
        await typeText(slot, "#sol ");
        await listsLoad();
        expect(slot.composer.selections).toEqual([]);
        expect(slot.composer.draft.text).toBe("#sol ");
        await act(async () =>
          reread.answer({ models: [{ providerId: "codex", model: "gpt-6.1-sol" }] }),
        );
        await listsLoad();
        await typeText(slot, "#sol #sol ");
        await waitFor(() =>
          expect(slot.composer.selections.at(-1)).toMatchObject({ model: "gpt-6.1-sol" }),
        );
        expect(slot.composer.selections).not.toContainEqual(
          expect.objectContaining({ projectId: "proj_sol" }),
        );
      } finally {
        slot.lifecycle.unmount();
        freshDevice();
      }
    });

    it("matches nothing against a list BB has said changed until it is read again", async () => {
      let projects = [{ id: "proj_a", name: "Review-alpha", kind: "standard" }];
      const reread = held<unknown>();
      let reads = 0;
      const server = bb({
        projects: async () => {
          reads += 1;
          return reads === 1 ? projects : reread.read();
        },
      });
      const { slot, renderer } = await mountComposer(
        {},
        undefined,
        pickerOptions(OPUS_HIGH, server.sdk),
      );
      try {
        await listsLoad();
        projects = [...projects, { id: "proj_late", name: "Review-alpha-late", kind: "standard" }];
        await server.emit("project:changed", {
          entity: "project",
          type: "changed",
          changes: ["project-created"],
        });
        await typeText(slot, "#alpha ");
        await listsLoad();
        expect(slot.composer.selections).toEqual([]);
        expect(slot.composer.draft.text).toBe("#alpha ");
        expect(renderer.showError).not.toHaveBeenCalled();
        await act(async () => reread.answer(projects));
        await typeText(slot, "#alpha #alpha ");
        await waitFor(() =>
          expect(renderer.showError).toHaveBeenCalledWith(
            "#alpha matches more than one project: Review-alpha, Review-alpha-late.",
          ),
        );
        expect(slot.composer.selections).toEqual([]);
      } finally {
        slot.lifecycle.unmount();
      }
    });

    it("matches nothing against the machines while focus has them read again", async () => {
      const reread = held<unknown>();
      let reads = 0;
      const server = bb({
        hosts: async () => {
          reads += 1;
          return reads === 1 ? hostList : reread.read();
        },
      });
      const { slot } = await mountComposer(
        {},
        undefined,
        pickerOptions({ ...OPUS_HIGH, projectId: "p1" }, server.sdk),
      );
      try {
        await listsLoad();
        await act(async () => window.dispatchEvent(new Event("focus")));
        expect(server.hosts).toHaveBeenCalledTimes(2);
        await typeText(slot, "#web ");
        await listsLoad();
        expect(slot.composer.selections).toEqual([]);
        await act(async () => reread.answer(hostList));
        await typeText(slot, "#web #web ");
        await waitFor(() =>
          expect(slot.composer.selections).toMatchObject([{ projectId: "proj_web" }]),
        );
      } finally {
        slot.lifecycle.unmount();
      }
    });

    it("reads the stars again on focus after a failed first read, so project words work", async () => {
      freshDevice();
      let fail = true;
      const starredModels = vi.fn(async () => {
        if (fail) throw new Error("read failed");
        return { models: [] };
      });
      const server = bb();
      const { slot } = await mountComposer({}, undefined, {
        ...pickerOptions(OPUS_HIGH, server.sdk),
        rpc: { ...starServer().rpc, starredModels },
      });
      try {
        await listsLoad();
        await typeText(slot, "#web ");
        await listsLoad();
        expect(slot.composer.selections).toEqual([]);
        fail = false;
        const before = starredModels.mock.calls.length;
        await act(async () => window.dispatchEvent(new Event("focus")));
        await waitFor(() => expect(starredModels.mock.calls.length).toBeGreaterThan(before));
        await listsLoad();
        await typeText(slot, "#web #web ");
        await waitFor(() =>
          expect(slot.composer.selections).toMatchObject([{ projectId: "proj_web" }]),
        );
      } finally {
        slot.lifecycle.unmount();
        freshDevice();
      }
    });

    it("retries a failed first read of the stars on its own", async () => {
      freshDevice();
      vi.useFakeTimers({ shouldAdvanceTime: true });
      let fail = true;
      const starredModels = vi.fn(async () => {
        if (fail) throw new Error("read failed");
        return { models: [] };
      });
      const { slot } = await mountComposer({}, undefined, {
        ...pickerOptions(OPUS_HIGH, bb().sdk),
        rpc: { ...starServer().rpc, starredModels },
      });
      try {
        await waitFor(() => expect(starredModels).toHaveBeenCalled());
        fail = false;
        const before = starredModels.mock.calls.length;
        await act(async () => vi.advanceTimersByTimeAsync(6_000));
        await waitFor(() => expect(starredModels.mock.calls.length).toBeGreaterThan(before));
      } finally {
        slot.lifecycle.unmount();
        restoreTimers();
        freshDevice();
      }
    });
  });
});

// The SDK harness does not resolve other plugins' inline/menu contributions.
// Mount this direct action with the availability supplied by that host-filtered metadata.
describe("Save draft SDK action", () => {
  it.each(["expanded", "compact"] as const)(
    "saves without sending in %s layout",
    async (layout) => {
      const { slot: editor, run, renderer, scope } = await mountComposer();
      const slot = renderSlot(
        { component: () => <SaveDraft available /> },
        {},
        {
          composer: { scope, text: "A draft", layout },
          composerRenderer: renderer,
        },
      );
      try {
        fireEvent.click(await slot.findByRole("button", { name: "Save draft" }));
        await waitFor(() =>
          expect(slot.inspection.composer.submits).toEqual([
            {
              experimental_mode: "queue-if-active",
              experimental_data: { kind: "draft" },
            },
          ]),
        );
        expect(run).not.toHaveBeenCalled();
      } finally {
        slot.lifecycle.unmount();
        editor.lifecycle.unmount();
      }
    },
  );

  it("hides Save draft in queued-message editors even when mounted directly", async () => {
    const {
      slot: editor,
      renderer,
      scope,
    } = await mountComposer(
      { surface: "thread" },
      {
        kind: "queued-message",
        threadId: "thread-1",
        queuedMessageId: "queued-1",
        projectId: "p1",
        environmentId: null,
      },
    );
    const slot = renderSlot(
      { component: () => <SaveDraft available /> },
      {},
      {
        composer: { scope, text: "A draft" },
        composerRenderer: renderer,
      },
    );
    try {
      expect(slot.queryByRole("button", { name: "Save draft" })).toBeNull();
    } finally {
      slot.lifecycle.unmount();
      editor.lifecycle.unmount();
    }
  });

  it("does not register a global action group or render without the Drafts contribution", async () => {
    const { slot: editor, app, renderer, scope } = await mountComposer();
    const slot = renderSlot(
      { component: () => <SaveDraft available={false} /> },
      {},
      {
        composer: { scope, text: "A draft" },
        composerRenderer: renderer,
      },
    );
    try {
      expect(app.composerCustomizations).toHaveLength(0);
      expect(slot.queryByRole("button", { name: "Save draft" })).toBeNull();
    } finally {
      slot.lifecycle.unmount();
      editor.lifecycle.unmount();
    }
  });

  it("hides Save draft in hostless thread-surface story editors", async () => {
    const {
      slot: editor,
      renderer,
      scope,
    } = await mountComposer(
      { surface: "thread" },
      {
        kind: "new-thread",
        projectId: null,
      },
    );
    const slot = renderSlot(
      { component: () => <SaveDraft available /> },
      {},
      {
        composer: { scope, text: "A draft" },
        composerRenderer: renderer,
      },
    );
    try {
      expect(slot.queryByRole("button", { name: "Save draft" })).toBeNull();
    } finally {
      slot.lifecycle.unmount();
      editor.lifecycle.unmount();
    }
  });
});

// On a touch screen a hold on these controls opens bb's long-press drawer instead of a tooltip.
describe("long-press drawers in the composer", () => {
  afterEach(() => {
    restoreTimers();
    vi.unstubAllGlobals();
  });

  it.each(["hover", "hold"])("shows the full compact model name on %s", async (gesture) => {
    stubMatchMedia(gesture === "hold" ? PHONE_MEDIA : (query) => query === "(max-width: 767px)");
    const { slot } = await mountComposer({}, undefined, pickerOptions(OPUS_HIGH));
    try {
      const trigger = await slot.findByRole("button", { name: "Opus 5.5" });
      expect(trigger.getAttribute("aria-haspopup")).toBe("dialog");
      if (gesture === "hover") {
        fireEvent.pointerMove(trigger, { pointerType: "mouse" });
        expect((await screen.findByRole("tooltip")).textContent).toBe("Opus 5.5");
      } else {
        vi.useFakeTimers();
        touchHold(trigger);
        expect(drawerHeader(openDrawer()!)?.textContent).toContain("Opus 5.5");
      }
      expect(Object.keys(sessionStorage).filter((key) => key.startsWith("t3-picker:"))).toEqual([]);
    } finally {
      slot.lifecycle.unmount();
    }
  });

  // A touch screen does not autofocus the editor, so nothing races the sheet for focus.
  it("stars a model from the star's drawer without picking it", async () => {
    stubMatchMedia(PHONE_MEDIA);
    freshDevice();
    const server = starServer();
    const { slot } = await mountComposer({}, undefined, {
      ...pickerOptions(OPUS_HIGH),
      rpc: server.rpc,
    });
    try {
      fireEvent.click(await slot.findByRole("button", { name: "Opus 5.5" }));
      const sonnet = await slot.findByRole("option", { name: /Sonnet 5\.5/ });
      const star = sonnet.querySelector("[data-t3-favorite-toggle]")!;
      vi.useFakeTimers();

      touchHold(star);
      const drawer = openDrawer()!;
      // The drawer covers the row, so it names the model, to sight and to a screen reader.
      expect(drawerHeader(drawer)?.textContent).toBe("Sonnet 5.5");
      expect(screen.getByRole("dialog", { name: "Sonnet 5.5" })).toBe(drawer);
      expect(drawerRows(drawer).map((row) => row.textContent)).toEqual(["Add to favorites"]);
      // Neither the header, Space or Enter on the row, nor the row's tap picks the model under it.
      touchTap(drawerHeader(drawer)!);
      fireEvent.keyDown(drawerRows(drawer)[0]!, { key: " " });
      fireEvent.keyDown(drawerRows(drawer)[0]!, { key: "Enter" });
      // Nor does an arrow move focus from the drawer to the next model, as the row's own would.
      drawerRows(drawer)[0]!.focus();
      fireEvent.keyDown(drawerRows(drawer)[0]!, { key: "ArrowDown" });
      fireEvent.keyDown(drawerRows(drawer)[0]!, { key: "ArrowUp" });
      expect(drawer.contains(document.activeElement)).toBe(true);
      touchTap(drawerRows(drawer)[0]!);
      restoreTimers();

      await waitFor(() =>
        expect(server.state.models).toEqual([
          { providerId: "claude-code", model: "claude-sonnet-5-5" },
        ]),
      );
      expect(slot.composer.selections).toHaveLength(0);
      expect(slot.getByRole("dialog", { name: "Model" }).getAttribute("data-state")).toBe("open");
    } finally {
      slot.lifecycle.unmount();
      freshDevice();
    }
  });

  it("keeps focus in the sheet when a favorite's drawer removes its row", async () => {
    stubMatchMedia(PHONE_MEDIA);
    freshDevice();
    const server = starServer([{ providerId: "claude-code", model: "claude-sonnet-5-5" }]);
    const { slot } = await mountComposer({}, undefined, {
      ...pickerOptions(OPUS_HIGH),
      rpc: server.rpc,
    });
    try {
      fireEvent.click(await slot.findByRole("button", { name: "Opus 5.5" }));
      const sheet = await slot.findByRole("dialog", { name: "Model" });
      await slot.findByRole("option", { name: /Sonnet 5\.5.*favorite/ });
      fireEvent.click(slot.getByRole("button", { name: "Favorites" }));
      await waitFor(() => expect(slot.getAllByRole("option")).toHaveLength(1));
      const favorite = slot.getByRole("option");
      vi.useFakeTimers();

      touchHold(favorite.querySelector("[data-t3-favorite-toggle]")!);
      const [row] = drawerRows(openDrawer()!);
      expect(row?.textContent).toBe("Remove from favorites");
      touchTap(row!);
      restoreTimers();

      await waitFor(() => expect(slot.queryByRole("option")).toBeNull());
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(sheet.contains(document.activeElement)).toBe(true);
    } finally {
      slot.lifecycle.unmount();
      freshDevice();
    }
  });

  it("says why Send is disabled when its button is held", async () => {
    stubMatchMedia(PHONE_MEDIA);
    const { slot } = await mountComposer({
      submission: {
        enter: {
          kind: "send",
          requiresInput: true,
          shortcut: { label: "Enter", ariaKeyshortcuts: "Enter" },
          run: vi.fn(),
        },
        modifier: null,
        showModifierInMenu: false,
        disabled: true,
        disabledReason: "Pick a project first",
      },
    });
    try {
      const wrapper = await waitFor(() => {
        const found = slot.container.querySelector("[data-promptbox-submit-tooltip]");
        expect(found).not.toBeNull();
        return found!;
      });
      const send = wrapper.querySelector("button")!;
      expect(send.disabled).toBe(true);
      vi.useFakeTimers();

      touchHold(send);
      expect(drawerHeader(openDrawer()!)?.textContent).toBe("Pick a project first");
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it("names a rail tab from its drawer", async () => {
    stubMatchMedia(PHONE_MEDIA);
    const { slot } = await mountComposer({}, undefined, pickerOptions(OPUS_HIGH));
    try {
      fireEvent.click(await slot.findByRole("button", { name: "Opus 5.5" }));
      const codex = await slot.findByRole("button", { name: "Codex" });
      vi.useFakeTimers();

      touchHold(codex);
      const drawer = openDrawer()!;
      expect(drawerHeader(drawer)?.textContent).toBe("Codex");
      expect(drawerRows(drawer)).toEqual([]);
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it("saves a draft from Save draft's drawer", async () => {
    stubMatchMedia(PHONE_MEDIA);
    const { slot: editor, renderer, scope } = await mountComposer();
    const slot = renderSlot(
      { component: () => <SaveDraft available /> },
      {},
      { composer: { scope, text: "A draft" }, composerRenderer: renderer },
    );
    try {
      const button = await slot.findByRole("button", { name: "Save draft" });
      vi.useFakeTimers();

      touchHold(button);
      const drawer = openDrawer()!;
      // The row names the icon button, so the drawer has no header to repeat it.
      expect(drawerHeader(drawer)).toBeNull();
      const rows = drawerRows(drawer);
      expect(rows.map((row) => row.textContent)).toEqual(["Save draft"]);
      expect(slot.inspection.composer.submits).toEqual([]);
      touchTap(rows[0]!);
      restoreTimers();

      await waitFor(() =>
        expect(slot.inspection.composer.submits).toEqual([
          { experimental_mode: "queue-if-active", experimental_data: { kind: "draft" } },
        ]),
      );
    } finally {
      slot.lifecycle.unmount();
      editor.lifecycle.unmount();
    }
  });

  it("switches speed and resets effort from drawers in a tablet's effort panel", async () => {
    stubMatchMedia(TABLET_MEDIA);
    const { slot } = await mountComposer(
      {},
      undefined,
      pickerOptions({ ...OPUS_HIGH, reasoningLevel: "max" }),
    );
    try {
      const traits = await slot.findByRole("button", { name: "Effort: Max" });
      fireEvent.pointerDown(traits, { button: 0, ctrlKey: false, pointerType: "mouse" });
      const speed = await slot.findByRole("menuitem", { name: /^Speed: Normal/ });
      const reset = await slot.findByRole("menuitem", { name: /^Reset effort/ });
      vi.useFakeTimers();

      touchHold(speed);
      let drawer = openDrawer()!;
      // The header carries the state; the row, with the bolt, the action. No text repeats.
      expect(drawerHeader(drawer)?.textContent).toBe("Speed: Normal");
      expect(drawerRows(drawer).map((row) => row.textContent)).toEqual(["Switch to Fast"]);
      expect(drawerRows(drawer)[0]!.querySelector('[data-icon="Zap"]')).not.toBeNull();
      touchTap(drawerRows(drawer)[0]!);
      expect(slot.composer.selections.at(-1)).toMatchObject({ serviceTier: "fast" });

      touchHold(reset);
      drawer = openDrawer()!;
      expect(drawerHeader(drawer)).toBeNull();
      const [row] = drawerRows(drawer);
      expect(row?.textContent).toMatch(/^Reset effort/);
      touchTap(row!);
      expect(slot.composer.selections.at(-1)).toMatchObject({ reasoningLevel: "high" });
    } finally {
      slot.lifecycle.unmount();
    }
  });

  // A tablet with a hardware keyboard.
  it("keeps a drawer's keys out of a tablet's effort panel, and one Escape closes only the drawer", async () => {
    stubMatchMedia(TABLET_MEDIA);
    const { slot } = await mountComposer(
      {},
      undefined,
      pickerOptions({ ...OPUS_HIGH, reasoningLevel: "max" }),
    );
    try {
      const traits = await slot.findByRole("button", { name: "Effort: Max" });
      fireEvent.pointerDown(traits, { button: 0, ctrlKey: false, pointerType: "mouse" });
      const speed = await slot.findByRole("menuitem", { name: /^Speed: Normal/ });
      const panel = speed.closest<HTMLElement>("[data-t3-composer-menu]")!;
      const slider = panel.querySelector<HTMLElement>('[role="slider"]')!;
      vi.useFakeTimers();

      touchHold(speed);
      const drawer = openDrawer()!;
      const [row] = drawerRows(drawer);
      row!.focus();
      for (const key of ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"]) {
        fireEvent.keyDown(row!, { key });
      }
      expect(document.activeElement).toBe(row);
      expect(slider.getAttribute("aria-valuetext")).toBe("Max");
      expect(slot.composer.selections).toHaveLength(0);

      fireEvent.keyDown(row!, { key: "Escape" });
      act(() => {
        vi.advanceTimersByTime(400);
      });
      expect(openDrawer()).toBeNull();
      expect(panel.isConnected && panel.getAttribute("data-state")).toBe("open");
      // Focus is back on the toggle, whose tooltip is now the top layer, then the panel.
      expect(document.activeElement).toBe(speed);
      const escape = () => {
        fireEvent.keyDown(document.activeElement!, { key: "Escape" });
        act(() => {
          vi.advanceTimersByTime(400);
        });
      };
      const openTooltip = () => document.querySelector('[role="tooltip"]');
      expect(openTooltip()).not.toBeNull();
      escape();
      expect(openTooltip()).toBeNull();
      expect(panel.getAttribute("data-state")).toBe("open");
      escape();
      expect(document.querySelector('[data-t3-composer-menu][data-state="open"]')).toBeNull();
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it("closes only the star's drawer on a tablet's first Escape, then the model picker", async () => {
    stubMatchMedia(TABLET_MEDIA);
    freshDevice();
    const server = starServer();
    const { slot } = await mountComposer({}, undefined, {
      ...pickerOptions(OPUS_HIGH),
      rpc: server.rpc,
    });
    try {
      fireEvent.click(await slot.findByRole("button", { name: "Opus 5.5" }));
      const sonnet = await slot.findByRole("option", { name: /Sonnet 5\.5/ });
      const picker = document.querySelector<HTMLElement>("[data-t3-model-picker-popover]")!;
      vi.useFakeTimers();

      touchHold(sonnet.querySelector("[data-t3-favorite-toggle]")!);
      const [row] = drawerRows(openDrawer()!);
      fireEvent.keyDown(row!, { key: "Escape" });
      act(() => {
        vi.advanceTimersByTime(400);
      });
      expect(openDrawer()).toBeNull();
      expect(picker.getAttribute("data-state")).toBe("open");

      fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
      act(() => {
        vi.advanceTimersByTime(400);
      });
      expect(
        document.querySelector('[data-t3-model-picker-popover][data-state="open"]'),
      ).toBeNull();
    } finally {
      slot.lifecycle.unmount();
      freshDevice();
    }
  });
});

// oxlint-disable-next-line complexity/complexity -- a describe block of independent cases; nesting is the test layout, not logic.
describe("providers the model picker offers", () => {
  type Listed = { id: string; available?: boolean }[];
  type Models = (args: { providerId?: string }) => Promise<Record<string, unknown>>;

  /**
   * A machine that lists `listed` as its providers, as BB's server answers `providers.models`:
   * disabled providers left out, the rest in Settings' order. The provider directory still
   * holds every provider, as `experimental_useProviders` does for a disabled one.
   */
  function machine(
    selection: ComposerSelection,
    listed: (providerId?: string) => Listed,
    sdk: Record<string, unknown> = {},
  ) {
    const emitters = new Map<string, (event: never) => void>();
    const options = pickerOptions(selection, {
      subscribe: (args: { event: string; callback: (event: never) => void }) => {
        emitters.set(args.event, args.callback);
        return () => {
          if (emitters.get(args.event) === args.callback) emitters.delete(args.event);
        };
      },
      ...sdk,
    });
    const emit = (event: string, payload: unknown) => emitters.get(event)?.(payload as never);
    /**
     * `reject`: the machine's reads fail, as with HTTP down; `hold`: reads that wait for
     * `release` (or never answer, if never released).
     */
    const control = {
      reject: false,
      hold: (_args: { providerId?: string }) => false,
      held: [] as (() => void)[],
      release() {
        for (const answerHeld of control.held.splice(0)) answerHeld();
      },
    };
    const providers = (options.sdk as { providers: { models: Models } }).providers;
    const models = providers.models;
    providers.models = async (args) => {
      if (control.reject) throw new Error("Failed to fetch");
      if (control.hold(args)) {
        return new Promise((resolve) => control.held.push(() => resolve(answer(args))));
      }
      return answer(args);
    };
    const answer = async (args: { providerId?: string }) => ({
      ...(await models(args)),
      providers: listed(args.providerId).map((entry) =>
        Object.assign(
          {},
          PROVIDERS.find((provider) => provider.id === entry.id),
          entry,
        ),
      ),
    });
    return {
      options,
      control,
      /** BB's realtime notice after Settings → Providers changed. */
      configChanged: () => act(() => emit("system:changed", { changes: ["config-changed"] })),
      /** BB's notice that a checkout host, `id` or one unnamed, connected again, as after it was away. */
      hostConnected: (id?: string) =>
        act(() => emit("host:changed", { id, changes: ["host-connected"] })),
      catalogChanged: (id: string) =>
        act(() => emit("host:changed", { id, changes: ["provider-model-catalog-changed"] })),
      /** BB's realtime connection dropping and coming back, with no notice of what changed meanwhile. */
      reconnect: () =>
        act(() => {
          emit("realtime:connection", { state: "disconnected" });
          emit("realtime:connection", { state: "connected" });
        }),
    };
  }

  /** The provider tabs down the picker's rail, which BB portals out of the composer. */
  function railTabs() {
    return [...document.querySelectorAll<HTMLElement>("[data-t3-rail-tab]")]
      .map((tab) => tab.dataset.t3RailTab)
      .filter((tab) => tab !== "favorites");
  }

  it("keeps a selected variant when only its siblings and unrelated providers are listed", () => {
    const direct = { id: "direct" };
    const first = { id: "first", pickerParentId: "direct" };
    const second = { id: "second", pickerParentId: "direct" };
    const other = { id: "other" };
    expect(visibleProviderChoices([first, other, second], "second")).toEqual([other, second]);
    expect(visibleProviderChoices([first, direct, other, second], "second")).toEqual([
      second,
      other,
    ]);
    expect(visibleProviderChoices([first, direct, other, second], "other")).toEqual([
      direct,
      other,
    ]);
  });

  function devinMachine(selection: ComposerSelection, local = true, native = true) {
    const cloud = {
      ...PROVIDERS[2]!,
      id: "devin-cloud",
      ...(native ? { pickerParentId: "devin" } : {}),
      placement: "server",
    };
    const host = machine(selection, () => [
      { id: "claude-code" },
      { id: "devin", available: local },
      { id: "codex" },
      cloud,
    ]);
    const providers = (host.options.sdk as { providers: { models: Models } }).providers;
    const readModels = providers.models;
    const reads = vi.spyOn(providers, "models");
    return { ...host, readModels, reads };
  }

  it.each(["new-thread", "thread"] as const)(
    "shows one Devin in its original position for a Cloud %s without a machine",
    async (kind) => {
      const host = devinMachine({
        providerId: "devin-cloud",
        model: "devin-default",
        ...(kind === "new-thread"
          ? { projectId: "p1", environment: { type: "project-default" as const } }
          : {}),
      });
      const { slot } = await mountComposer(
        { surface: kind },
        kind === "thread"
          ? { kind, threadId: "cloud", projectId: "p1", environmentId: null }
          : undefined,
        host.options,
      );
      try {
        const trigger = await slot.findByRole("button", { name: "Devin Cloud" });
        await autofocused.get(slot.container);
        fireEvent.click(trigger);
        const search = await slot.findByPlaceholderText("Search models...");
        await waitFor(() => expect(railTabs()).toEqual(["claude-code", "devin-cloud", "codex"]));
        expect(host.reads.mock.calls[0]?.[0]).toMatchObject({ providerId: "devin-cloud" });
        expect(host.reads.mock.calls[0]?.[0]).not.toHaveProperty("hostId");
        expect(host.reads.mock.calls[0]?.[0]).not.toHaveProperty("environmentId");
        fireEvent.change(search, { target: { value: "Agent default" } });
        await slot.findByText("No models found");
        expect(host.reads.mock.calls.map(([args]) => args.providerId)).not.toContain("devin");
      } finally {
        slot.lifecycle.unmount();
      }
    },
  );

  it.each(["unavailable", "no models"])(
    "offers an explicit Cloud model when local Devin has %s, without changing the draft on its own",
    async (failure) => {
      const host = devinMachine(OPUS_HIGH, failure !== "unavailable");
      host.reads.mockImplementation(async (args) => {
        const result = await host.readModels(args);
        return args.providerId === "devin" ? { ...result, models: [] } : result;
      });
      const { slot } = await mountComposer({}, undefined, host.options);
      try {
        const search = await openModelPicker(slot);
        await waitFor(() => expect(railTabs()).toEqual(["claude-code", "devin-cloud", "codex"]));
        expect(slot.composer.selections).toEqual([]);
        fireEvent.change(search, { target: { value: "Devin Cloud" } });
        fireEvent.click(await slot.findByText("Devin Cloud"));
        await waitFor(() =>
          expect(slot.composer.selections.at(-1)).toMatchObject({
            providerId: "devin-cloud",
            model: "devin-default",
          }),
        );
      } finally {
        slot.lifecycle.unmount();
      }
    },
  );

  it("keeps one Devin on BB 0.52.1 after the catalog loads without picker metadata", async () => {
    const host = devinMachine(OPUS_HIGH, true, false);
    const { slot } = await mountComposer({}, undefined, host.options);
    try {
      await openModelPicker(slot);
      await waitFor(() => expect(railTabs()).toEqual(["claude-code", "devin", "codex"]));
      expect(shared.catalog.parentOf("devin-cloud")).toBe("devin");
      expect(host.reads.mock.calls.map(([args]) => args.providerId)).not.toContain("devin-cloud");
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it("hides Cloud in the rail and search of a regular draft", async () => {
    const host = devinMachine(OPUS_HIGH);
    const { slot } = await mountComposer({}, undefined, host.options);
    try {
      const search = await openModelPicker(slot);
      await waitFor(() => expect(railTabs()).toEqual(["claude-code", "devin", "codex"]));
      fireEvent.change(search, { target: { value: "Devin Cloud" } });
      await slot.findByText("No models found");
      expect(host.reads.mock.calls.map(([args]) => args.providerId)).not.toContain("devin-cloud");
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it("cycles from Cloud to the provider after Devin without switching to its host counterpart", async () => {
    const host = devinMachine({ providerId: "devin-cloud", model: "devin-default" });
    const { slot } = await mountComposer({}, undefined, host.options);
    try {
      await slot.findByRole("button", { name: "Devin Cloud" });
      await autofocused.get(slot.container);
      fireEvent.keyDown(document.activeElement!, {
        key: "ArrowRight",
        ctrlKey: true,
        altKey: true,
      });
      await waitFor(() =>
        expect(slot.composer.selections.at(-1)).toMatchObject({ providerId: "codex" }),
      );
    } finally {
      slot.lifecycle.unmount();
    }
  });

  function openCodeMachine(selection: ComposerSelection = OPUS_HIGH, withDevin = false) {
    const host = machine(
      {
        ...selection,
        environment: { type: "host", hostId: "dev", workspace: { type: "unmanaged", path: null } },
      },
      () => [
        { id: "claude-code" },
        ...(withDevin ? [{ id: "devin" }] : []),
        {
          id: "acp-opencode",
          displayName: "OpenCode",
          available: true,
          capabilities: { permissionModes: PERMISSION_MODES, modelCatalogScope: "workspace" },
        },
      ],
    );
    const providers = (host.options.sdk as { providers: { models: Models } }).providers;
    const models = providers.models;
    const reads: { providerId?: string; preferCached?: boolean; signal?: AbortSignal }[] = [];
    const state = { fail: false, name: "Big Pickle" };
    providers.models = async (args) => {
      reads.push(args);
      const { fail, name } = state;
      const result = await models(args);
      if (args.providerId === "devin") throw new Error("Sign in required");
      if (args.providerId !== "acp-opencode") return result;
      if (fail) throw new Error("Catalog unavailable");
      return { ...result, models: [catalogModel("opencode/big-pickle", name)] };
    };
    return { ...host, reads, state };
  }

  it("keeps search pending for a slow OpenCode workspace and accepts its late models", async () => {
    const host = openCodeMachine();
    host.control.hold = (args) => args.providerId === "acp-opencode";
    const { slot } = await mountComposer({}, undefined, host.options);
    const deadline = vi.spyOn(AbortSignal, "timeout");
    try {
      const search = await openModelPicker(slot);
      await slot.findByText("Sonnet 5.5");
      fireEvent.change(search, { target: { value: "opencode" } });
      expect(slot.queryByText("No models found")).toBeNull();
      expect(slot.getByText("Loading models…")).toBeTruthy();
      const read = host.reads.find((entry) => entry.providerId === "acp-opencode");
      expect(read?.preferCached).toBe(true);
      const request = deadline.mock.results.findIndex((result) => result.value === read?.signal);
      expect(deadline.mock.calls[request]?.[0]).toBeGreaterThan(30_000);
      await act(async () => host.control.release());
      fireEvent.click(await slot.findByText("Big Pickle"));
      await waitFor(() =>
        expect(slot.composer.selections.at(-1)).toMatchObject({
          providerId: "acp-opencode",
          model: "opencode/big-pickle",
        }),
      );
    } finally {
      deadline.mockRestore();
      slot.lifecycle.unmount();
    }
  });

  it("recovers a failed OpenCode search on a catalog change from its own machine", async () => {
    const host = openCodeMachine();
    host.state.fail = true;
    const { slot } = await mountComposer({}, undefined, host.options);
    try {
      const search = await openModelPicker(slot);
      fireEvent.change(search, { target: { value: "pickle" } });
      await slot.findByRole("button", { name: "Retry" });
      host.state.fail = false;
      host.catalogChanged("mac");
      await act(async () => {});
      expect(host.reads.map((read) => read.providerId)).toEqual(["claude-code", "acp-opencode"]);
      host.catalogChanged("dev");
      await slot.findByText("Big Pickle");
      host.state.name = "Big Pickle v2";
      host.catalogChanged("dev");
      await slot.findByText("Big Pickle v2");
      expect(host.reads.filter((read) => read.providerId === "claude-code")).toHaveLength(1);
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it("recovers the selected OpenCode model on a push without opening the picker", async () => {
    const host = openCodeMachine({ providerId: "acp-opencode", model: "opencode/big-pickle" });
    host.state.fail = true;
    const { slot } = await mountComposer({}, undefined, host.options);
    try {
      await slot.findByText("Host model picker");
      host.state.fail = false;
      host.catalogChanged("dev");
      await slot.findByRole("button", { name: "Big Pickle" });
      expect(host.reads.map((read) => read.providerId)).toEqual(["acp-opencode", "acp-opencode"]);
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it("can retry OpenCode from search even when an earlier provider stays signed out", async () => {
    const host = openCodeMachine(OPUS_HIGH, true);
    host.state.fail = true;
    const { slot } = await mountComposer({}, undefined, host.options);
    try {
      const search = await openModelPicker(slot);
      fireEvent.change(search, { target: { value: "pickle" } });
      const retry = await slot.findByRole("button", { name: "Retry" });
      host.state.fail = false;
      fireEvent.click(retry);
      await slot.findByText("Big Pickle");
      expect(host.reads.filter((read) => read.providerId === "claude-code")).toHaveLength(1);
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it("coalesces OpenCode catalog changes that arrive during an older read", async () => {
    const host = openCodeMachine();
    host.control.hold = (args) => args.providerId === "acp-opencode";
    host.state.fail = true;
    const { slot } = await mountComposer({}, undefined, host.options);
    try {
      const search = await openModelPicker(slot);
      fireEvent.change(search, { target: { value: "pickle" } });
      await waitFor(() => expect(host.control.held).toHaveLength(1));
      host.state.fail = false;
      host.catalogChanged("dev");
      host.catalogChanged("dev");
      host.control.hold = () => false;
      await act(async () => host.control.release());
      await slot.findByText("Big Pickle");
      expect(host.reads.filter((read) => read.providerId === "acp-opencode")).toHaveLength(2);
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it("retries only the failed provider from search and shows loading until the answer", async () => {
    const host = openCodeMachine();
    host.state.fail = true;
    const { slot } = await mountComposer({}, undefined, host.options);
    try {
      const search = await openModelPicker(slot);
      fireEvent.change(search, { target: { value: "pickle" } });
      const retry = await slot.findByRole("button", { name: "Retry" });
      host.state.fail = false;
      host.control.hold = () => true;
      fireEvent.click(retry);
      await slot.findByText("Loading models…");
      expect(host.reads.map((read) => read.providerId)).toEqual([
        "claude-code",
        "acp-opencode",
        "acp-opencode",
      ]);
      expect(host.reads.at(-1)?.preferCached).toBeUndefined();
      await act(async () => host.control.release());
      await slot.findByText("Big Pickle");
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it("offers eligible providers when a composer returns during a superseded read's limit lookup", async () => {
    // Host A's first read answers with fallback models and a load error after host A connected
    // again, while no composer watches it; its composer returns during the machine-limit lookup.
    const listed = () => [{ id: "claude-code" }];
    const onHost = (hostId: string) => ({
      type: "host" as const,
      hostId,
      workspace: { type: "unmanaged" as const, path: null },
    });
    const hostB = machine(
      { providerId: "codex", model: "gpt-6-luna", environment: onHost("host-b") },
      listed,
    );
    let releaseHost: (() => void) | undefined;
    const hostA = machine({ ...OPUS_HIGH, environment: onHost("host-a") }, listed, {
      hosts: {
        get: async () => {
          await new Promise<void>((resolve) => (releaseHost = resolve));
          return { maxPermissionMode: "full" };
        },
      },
    });
    const providers = (hostA.options.sdk as { providers: { models: Models } }).providers;
    const models = providers.models;
    let reads = 0;
    providers.models = async (args) => {
      const firstRead = ++reads === 1;
      const result = await models(args);
      return firstRead
        ? {
            ...result,
            modelLoadError: { providerId: "claude-code", code: "failed", detail: null },
          }
        : result;
    };
    const b = await mountComposer({}, undefined, hostB.options);
    hostA.control.hold = () => true;
    const first = await mountComposer({}, undefined, hostA.options);
    await waitFor(() => expect(hostA.control.held.length).toBeGreaterThan(0));
    first.slot.lifecycle.unmount();
    hostB.hostConnected("host-a");
    hostA.control.hold = () => false;
    await act(async () => hostA.control.release());
    await waitFor(() => expect(releaseHost).toBeDefined());
    const back = await mountComposer({}, undefined, hostA.options);
    try {
      await act(async () => releaseHost?.());
      await openModelPicker(back.slot);
      await waitFor(() => expect(railTabs()).toEqual(["claude-code"]));
    } finally {
      back.slot.lifecycle.unmount();
      b.slot.lifecycle.unmount();
    }
  });

  it.each([
    ["before", true],
    ["after", false],
  ])(
    "offers eligible providers on returning to a reconnected host %s its superseded read answers",
    async (_when, remountFirst) => {
      // Host A's first read is under way when its composer unmounts and host A connects again.
      const listed = () => [{ id: "claude-code" }];
      const onHost = (hostId: string) => ({
        type: "host" as const,
        hostId,
        workspace: { type: "unmanaged" as const, path: null },
      });
      const hostB = machine(
        {
          providerId: "codex",
          model: "gpt-6-luna",
          environment: onHost("host-b"),
        },
        listed,
      );
      const hostA = machine({ ...OPUS_HIGH, environment: onHost("host-a") }, listed);
      const b = await mountComposer({}, undefined, hostB.options);
      let reads = 0;
      hostA.control.hold = () => (reads += 1) === 1;
      const first = await mountComposer({}, undefined, hostA.options);
      await waitFor(() => expect(hostA.control.held.length).toBeGreaterThan(0));
      first.slot.lifecycle.unmount();
      hostB.hostConnected("host-a");
      const answer = () => act(async () => hostA.control.release());
      if (!remountFirst) await answer();
      const back = await mountComposer({}, undefined, hostA.options);
      try {
        if (remountFirst) await answer();
        // The returning composer reads the machine again by itself, before any picker opens.
        await waitFor(() => expect(reads).toBe(2));
        await openModelPicker(back.slot);
        await waitFor(() => expect(railTabs()).toEqual(["claude-code"]));
      } finally {
        back.slot.lifecycle.unmount();
        b.slot.lifecycle.unmount();
      }
    },
  );

  it("leaves out a provider disabled in bb Settings, and its models", async () => {
    const { options } = machine(OPUS_HIGH, () => [{ id: "claude-code" }, { id: "devin" }]);
    const { slot } = await mountComposer({}, undefined, options);
    try {
      const search = await openModelPicker(slot);
      await waitFor(() => expect(railTabs()).toEqual(["claude-code", "devin"]));
      fireEvent.change(search, { target: { value: "luna" } });
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(slot.queryByText("GPT 6 Luna")).toBeNull();
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it("orders providers as bb Settings does", async () => {
    const { options } = machine(OPUS_HIGH, () => [
      { id: "devin" },
      { id: "claude-code" },
      { id: "codex" },
    ]);
    const { slot } = await mountComposer({}, undefined, options);
    try {
      await openModelPicker(slot);
      await waitFor(() => expect(railTabs()).toEqual(["devin", "claude-code", "codex"]));
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it("follows a provider disabled, reordered, and enabled again while the picker is open", async () => {
    let listed: Listed = [{ id: "claude-code" }, { id: "codex" }, { id: "devin" }];
    const { options, configChanged } = machine(OPUS_HIGH, () => listed);
    const { slot } = await mountComposer({}, undefined, options);
    try {
      await openModelPicker(slot);
      await waitFor(() => expect(railTabs()).toEqual(["claude-code", "codex", "devin"]));
      listed = [{ id: "devin" }, { id: "claude-code" }];
      configChanged();
      await waitFor(() => expect(railTabs()).toEqual(["devin", "claude-code"]));
      listed = [{ id: "codex" }, { id: "devin" }, { id: "claude-code" }];
      configChanged();
      await waitFor(() => expect(railTabs()).toEqual(["codex", "devin", "claude-code"]));
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it("moves an open picker off the tab of a provider just disabled", async () => {
    let listed: Listed = [{ id: "claude-code" }, { id: "codex" }];
    const { options, configChanged } = machine(OPUS_HIGH, () => listed);
    const { slot } = await mountComposer({}, undefined, options);
    try {
      await openModelPicker(slot);
      fireEvent.click(await slot.findByRole("button", { name: "Codex" }));
      expect(await slot.findByText("GPT 6 Luna")).toBeTruthy();
      listed = [{ id: "claude-code" }];
      configChanged();
      // The selected provider's tab shows instead of an empty one.
      expect(await slot.findByText("Sonnet 5.5")).toBeTruthy();
      expect(slot.queryByText("GPT 6 Luna")).toBeNull();
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it("enables a provider's tab once bb reports it ready", async () => {
    let listed: Listed = [{ id: "claude-code" }, { id: "devin", available: false }];
    const { options, configChanged } = machine(OPUS_HIGH, () => listed);
    const { slot } = await mountComposer({}, undefined, options);
    try {
      await openModelPicker(slot);
      const notReady = await slot.findByRole("button", { name: "Devin: Not ready." });
      expect((notReady as HTMLButtonElement).disabled).toBe(true);
      listed = [{ id: "claude-code" }, { id: "devin", available: true }];
      configChanged();
      const ready = await slot.findByRole("button", { name: "Devin" });
      expect((ready as HTMLButtonElement).disabled).toBe(false);
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it("shows core's selection for an existing thread whose provider is disabled, as bb's picker does", async () => {
    const { options } = machine(OPUS_HIGH, () => [{ id: "claude-code" }, { id: "devin" }]);
    // BB's composer hands the thread its first enabled provider instead: OPUS_HIGH.
    const { slot } = await mountComposer(
      {},
      { kind: "thread", threadId: "t-on-codex", projectId: "p1", environmentId: "env-on-codex" },
      options,
    );
    try {
      expect(await slot.findByRole("button", { name: "Opus 5.5" })).toBeTruthy();
      expect(await slot.findByRole("button", { name: "Effort: High" })).toBeTruthy();
      expect(slot.queryByRole("button", { name: "gpt 6 luna" })).toBeNull();
      await openModelPicker(slot);
      await waitFor(() => expect(railTabs()).toEqual(["claude-code", "devin"]));
    } finally {
      slot.lifecycle.unmount();
    }
  });

  /** Opens the picker on Codex's tab and waits for its models. */
  async function openOnCodex(slot: Awaited<ReturnType<typeof mountComposer>>["slot"]) {
    await openModelPicker(slot);
    fireEvent.click(await slot.findByRole("button", { name: "Codex" }));
    return slot.findByText("GPT 6 Luna");
  }

  /**
   * While the machine's list is read again, Codex may have been disabled: it stays on show,
   * dimmed, and nothing picks it.
   */
  async function expectCodexHeld(slot: Awaited<ReturnType<typeof mountComposer>>["slot"]) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(slot.getByRole("button", { name: "Codex" }).getAttribute("aria-disabled")).toBe("true");
    const luna = slot.getByRole("option", { name: /GPT 6 Luna/ });
    expect(luna.getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(luna);
    fireEvent.keyDown(slot.getByPlaceholderText("Search models..."), { key: "Enter" });
    fireEvent.keyDown(window, { key: "1", ctrlKey: true });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(slot.composer.selections.filter((pick) => pick.providerId === "codex")).toEqual([]);
  }

  it("holds a provider on the settings event itself, and drops it once its refresh answers", async () => {
    let listed: Listed = [{ id: "claude-code" }, { id: "codex" }];
    const { options, control, configChanged } = machine(OPUS_HIGH, () => listed);
    const { slot } = await mountComposer({}, undefined, options);
    try {
      await openOnCodex(slot);
      control.hold = () => true;
      listed = [{ id: "claude-code" }];
      configChanged();
      await expectCodexHeld(slot);
      control.hold = () => false;
      await act(async () => control.release());
      await waitFor(() => expect(railTabs()).toEqual(["claude-code"]));
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it("holds a just-disabled provider while its refresh fails, and drops it once a retry answers", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let listed: Listed = [{ id: "claude-code" }, { id: "codex" }, { id: "devin" }];
    const { options, control, configChanged } = machine(OPUS_HIGH, () => listed);
    const { slot } = await mountComposer({}, undefined, options);
    try {
      await openOnCodex(slot);
      control.reject = true;
      listed = [{ id: "devin" }, { id: "claude-code" }];
      configChanged();
      await expectCodexHeld(slot);
      control.reject = false;
      await vi.advanceTimersByTimeAsync(5_000);
      await waitFor(() => expect(railTabs()).toEqual(["devin", "claude-code"]));
    } finally {
      slot.lifecycle.unmount();
      restoreTimers();
    }
  });

  it("clears a kept failure once a later refresh succeeds, before the retry is due", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let listed: Listed = [{ id: "claude-code" }, { id: "codex" }];
    const { options, control, configChanged } = machine(OPUS_HIGH, () => listed);
    const { slot } = await mountComposer({}, undefined, options);
    try {
      await openOnCodex(slot);
      control.reject = true;
      listed = [{ id: "claude-code" }];
      configChanged();
      expect(await slot.findByRole("button", { name: "Retry" })).toBeTruthy();
      control.reject = false;
      configChanged();
      await waitFor(() => expect(railTabs()).toEqual(["claude-code"]));
      await waitFor(() => expect(slot.queryByRole("button", { name: "Retry" })).toBeNull());
    } finally {
      slot.lifecycle.unmount();
      restoreTimers();
    }
  });

  it("re-reads a machine before offering anything once no composer watched it", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let listed: Listed = [{ id: "claude-code" }, { id: "codex" }];
    const first = machine(OPUS_HIGH, () => listed);
    const a = await mountComposer({}, undefined, first.options);
    try {
      await openOnCodex(a.slot);
    } finally {
      a.slot.lifecycle.unmount();
    }
    // Disabled in Settings while no composer was mounted to hear it, then the refresh fails.
    listed = [{ id: "claude-code" }];
    const second = machine(OPUS_HIGH, () => listed);
    second.control.reject = true;
    const b = await mountComposer({}, undefined, second.options);
    try {
      await openModelPicker(b.slot);
      expect(b.slot.getByRole("button", { name: "Codex" }).getAttribute("aria-disabled")).toBe(
        "true",
      );
      expect(b.slot.getByRole("button", { name: "Retry" })).toBeTruthy();
      second.control.reject = false;
      // Opening the picker asked once more, which spaced the next retry out to 10s.
      await vi.advanceTimersByTimeAsync(10_000);
      await waitFor(() => expect(railTabs()).toEqual(["claude-code"]));
    } finally {
      b.slot.lifecycle.unmount();
      restoreTimers();
    }
  });

  it("applies no keyword for a provider disabled while no composer was mounted", async () => {
    freshDevice();
    const server = starServer([{ providerId: "codex", model: "gpt-6-luna" }]);
    let listed: Listed = [{ id: "claude-code" }, { id: "codex" }];
    const first = machine(OPUS_HIGH, () => listed);
    const a = await mountComposer({}, undefined, { ...first.options, rpc: server.rpc });
    try {
      await openOnCodex(a.slot);
    } finally {
      a.slot.lifecycle.unmount();
    }
    await act(async () => {});
    // Disabled in Settings while no composer was mounted; the next read is slow to answer.
    listed = [{ id: "claude-code" }];
    const second = machine(OPUS_HIGH, () => listed);
    second.control.hold = () => true;
    const b = await mountComposer({}, undefined, {
      ...second.options,
      text: "Try #luna please",
      rpc: server.rpc,
    });
    try {
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(b.slot.composer.selections.filter((pick) => pick.providerId === "codex")).toEqual([]);
      second.control.hold = () => false;
      await act(async () => second.control.release());
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(b.slot.composer.selections.filter((pick) => pick.providerId === "codex")).toEqual([]);
    } finally {
      b.slot.lifecycle.unmount();
      freshDevice();
    }
  });

  it("drops a provider's old confirmation when its checkout host connects again", async () => {
    // Codex starts out listed by every read, then becomes request-only while the host is away.
    let requestOnly = false;
    const listed = (providerId?: string): Listed =>
      !requestOnly || providerId === "codex"
        ? [{ id: "claude-code" }, { id: "codex" }]
        : [{ id: "claude-code" }];
    const onClaude = machine(OPUS_HIGH, listed);
    const a = await mountComposer({}, undefined, onClaude.options);
    const onCodex = machine({ providerId: "codex", model: "gpt-6-luna" }, listed);
    const b = await mountComposer({}, undefined, onCodex.options);
    try {
      await b.slot.findByRole("button", { name: "GPT 6 Luna" });
      await openModelPicker(a.slot);
      await waitFor(() => expect(railTabs()).toEqual(["claude-code", "codex"]));
      requestOnly = true;
      // Claude's re-read answers first; Codex's, which lists Codex as requested, after it.
      const holdCodex = (args: { providerId?: string }) => args.providerId === "codex";
      onClaude.control.hold = holdCodex;
      onCodex.control.hold = holdCodex;
      onClaude.hostConnected();
      await waitFor(() => expect(railTabs()).toEqual(["claude-code"]));
      onClaude.control.hold = () => false;
      onCodex.control.hold = () => false;
      await act(async () => {
        onClaude.control.release();
        onCodex.control.release();
      });
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(railTabs()).toEqual(["claude-code"]);
    } finally {
      a.slot.lifecycle.unmount();
      b.slot.lifecycle.unmount();
    }
  });

  /**
   * A composer on Claude and one on Codex, sharing one machine whose reads each wait until
   * `answer` releases them, one at a time per provider in the order asked.
   */
  async function heldPair(listed: (providerId?: string) => Listed, sdk?: Record<string, unknown>) {
    const onClaude = machine(OPUS_HIGH, listed, sdk);
    const onCodex = machine({ providerId: "codex", model: "gpt-6-luna" }, listed, sdk);
    const pending: Record<string, (() => void)[]> = { "claude-code": [], codex: [] };
    for (const { options } of [onClaude, onCodex]) {
      const providers = (options.sdk as { providers: { models: Models } }).providers;
      const models = providers.models;
      providers.models = async (args) => {
        const result = await models(args);
        await new Promise<void>((resolve) => pending[args.providerId ?? ""]?.push(resolve));
        return result;
      };
    }
    const a = await mountComposer({}, undefined, onClaude.options);
    const b = await mountComposer({}, undefined, onCodex.options);
    // Both first reads are under way.
    await waitFor(() =>
      expect([pending["claude-code"]?.length, pending.codex?.length]).toEqual([1, 1]),
    );
    return {
      onClaude,
      onClaudeSlot: a.slot,
      answer: async (providerId: string) => {
        await waitFor(() => expect(pending[providerId]?.length).toBeGreaterThan(0));
        await act(async () => pending[providerId]?.shift()?.());
      },
      unmount: () => {
        a.slot.lifecycle.unmount();
        b.slot.lifecycle.unmount();
      },
    };
  }

  it("drops a confirmation read before the host connected again, though no read had answered", async () => {
    // Codex becomes request-only while the host is away, before either composer's first read answers.
    let requestOnly = false;
    const listed = (providerId?: string): Listed =>
      !requestOnly || providerId === "codex"
        ? [{ id: "claude-code" }, { id: "codex" }]
        : [{ id: "claude-code" }];
    const { onClaude, onClaudeSlot, answer, unmount } = await heldPair(listed);
    try {
      requestOnly = true;
      onClaude.hostConnected();
      // The first reads, which list Codex to both, answer after the host connected again.
      await answer("claude-code");
      await openModelPicker(onClaudeSlot);
      expect(railTabs()).not.toContain("codex");
      await answer("codex");
      await answer("claude-code");
      await waitFor(() => expect(railTabs()).toEqual(["claude-code"]));
      // Codex's own re-read lists Codex as requested; the old Claude read must not vouch for it.
      await answer("codex");
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(railTabs()).toEqual(["claude-code"]);
    } finally {
      unmount();
    }
  });

  it("keeps a confirmation read before another machine's host connected again", async () => {
    // Every read lists Codex; only a machine other than this composer's connects again.
    const { onClaude, onClaudeSlot, answer, unmount } = await heldPair(
      () => [{ id: "claude-code" }, { id: "codex" }],
      {
        system: { config: async () => ({ keybindings: KEYBINDINGS, primaryHostId: "this-host" }) },
      },
    );
    try {
      onClaude.hostConnected("other-host");
      await answer("claude-code");
      // The latest read is Codex's own, so only Claude's read can vouch for Codex to Claude.
      await answer("codex");
      await openModelPicker(onClaudeSlot);
      await waitFor(() => expect(railTabs()).toEqual(["claude-code", "codex"]));
    } finally {
      unmount();
    }
  });

  it("re-reads a machine before offering anything after a realtime reconnect", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let listed: Listed = [{ id: "claude-code" }, { id: "codex" }];
    const { options, control, reconnect } = machine(OPUS_HIGH, () => listed);
    const { slot } = await mountComposer({}, undefined, options);
    try {
      await openOnCodex(slot);
      // Disabled while the connection was down, so no settings event arrives; the re-read fails.
      control.reject = true;
      listed = [{ id: "claude-code" }];
      reconnect();
      await expectCodexHeld(slot);
      control.reject = false;
      await vi.advanceTimersByTimeAsync(5_000);
      await waitFor(() => expect(railTabs()).toEqual(["claude-code"]));
    } finally {
      slot.lifecycle.unmount();
      restoreTimers();
    }
  });

  it("keeps a provider the server lists for one composer's read off another composer's rail", async () => {
    // Codex is enabled but hidden: the server adds it only to a read that asks for it.
    const listed = (providerId?: string): Listed =>
      providerId === "codex" ? [{ id: "claude-code" }, { id: "codex" }] : [{ id: "claude-code" }];
    const onClaude = machine(OPUS_HIGH, listed);
    const a = await mountComposer({}, undefined, onClaude.options);
    const onCodex = machine({ providerId: "codex", model: "gpt-6-luna" }, listed);
    const b = await mountComposer({}, undefined, onCodex.options);
    try {
      // Codex's own read has answered: its trigger names the model.
      await b.slot.findByRole("button", { name: "GPT 6 Luna" });
      await openModelPicker(a.slot);
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(railTabs()).toEqual(["claude-code"]);
    } finally {
      a.slot.lifecycle.unmount();
      b.slot.lifecycle.unmount();
    }
  });

  it("shares a provider every read lists, though the latest read was that provider's own", async () => {
    const listed = (): Listed => [{ id: "claude-code" }, { id: "codex" }];
    const onClaude = machine(OPUS_HIGH, listed);
    const a = await mountComposer({}, undefined, onClaude.options);
    const onCodex = machine({ providerId: "codex", model: "gpt-6-luna" }, listed);
    const b = await mountComposer({}, undefined, onCodex.options);
    try {
      await b.slot.findByRole("button", { name: "GPT 6 Luna" });
      await openModelPicker(a.slot);
      await waitFor(() => expect(railTabs()).toEqual(["claude-code", "codex"]));
    } finally {
      a.slot.lifecycle.unmount();
      b.slot.lifecycle.unmount();
    }
  });

  it("keeps a provider disabled on one tab's read off every tab of that machine", async () => {
    let listed: Listed = [{ id: "claude-code" }, { id: "codex" }, { id: "devin" }];
    const first = machine(OPUS_HIGH, () => listed);
    const a = await mountComposer({}, undefined, first.options);
    try {
      await openModelPicker(a.slot);
      fireEvent.click(await a.slot.findByRole("button", { name: "Codex" }));
      expect(await a.slot.findByText("GPT 6 Luna")).toBeTruthy();
      listed = [{ id: "claude-code" }, { id: "codex" }];
      first.configChanged();
      await waitFor(() => expect(railTabs()).toEqual(["claude-code", "codex"]));
    } finally {
      a.slot.lifecycle.unmount();
    }
    // A composer on Codex, on the same machine, whose own read has not answered yet.
    const second = machine({ providerId: "codex", model: "gpt-6-luna" }, () => listed);
    second.control.hold = (args) => args.providerId === "codex";
    const b = await mountComposer({}, undefined, second.options);
    try {
      await waitFor(() =>
        expect(document.activeElement?.getAttribute("contenteditable")).toBe("true"),
      );
      fireEvent.click(await b.slot.findByRole("button", { name: "GPT 6 Luna" }));
      await b.slot.findByPlaceholderText("Search models...");
      await new Promise((resolve) => setTimeout(resolve, 50));
      // No composer watched the machine meanwhile, so nothing is offered until it answers.
      for (const tab of b.slot.getAllByRole("button", { name: /^(Codex|Claude Code)$/ }))
        expect(tab.getAttribute("aria-disabled")).toBe("true");
      second.control.hold = () => false;
      await act(async () => second.control.release());
      await waitFor(() => expect(railTabs()).toEqual(["claude-code", "codex"]));
    } finally {
      b.slot.lifecycle.unmount();
    }
  });

  it("offers no model of a just-disabled provider while the refresh fails, and retries it", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let listed: Listed = [{ id: "claude-code" }, { id: "codex" }];
    const { options, control, configChanged } = machine(OPUS_HIGH, () => listed);
    const { slot } = await mountComposer({}, undefined, options);
    try {
      await openModelPicker(slot);
      fireEvent.click(await slot.findByRole("button", { name: "Codex" }));
      const luna = await slot.findByText("GPT 6 Luna");
      control.reject = true;
      listed = [{ id: "claude-code" }];
      configChanged();
      await new Promise((resolve) => setTimeout(resolve, 50));
      fireEvent.click(luna);
      fireEvent.keyDown(window, { key: "1", ctrlKey: true });
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(slot.composer.selections).toEqual([]);
      // The failed refresh is tried again, without a reconnect.
      control.reject = false;
      await vi.advanceTimersByTimeAsync(5_000);
      await waitFor(() => expect(railTabs()).toEqual(["claude-code"]));
    } finally {
      slot.lifecycle.unmount();
      restoreTimers();
    }
  });

  it("keeps a bounded number of machines' provider lists", async () => {
    const { catalog } = shared;
    const sdk = pickerOptions(OPUS_HIGH).sdk as Parameters<typeof catalog.load>[0];
    for (let index = 0; index < 100; index += 1) {
      const routing = { kind: "host", hostId: `host-${index}` } as const;
      catalog.load(sdk, routing, "claude-code");
      await vi.waitFor(() => expect(catalog.models(routing, "claude-code").status).toBe("ready"));
    }
    expect(catalog.machineCount).toBeLessThanOrEqual(32);
  });
});
