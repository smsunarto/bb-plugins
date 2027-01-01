// @vitest-environment jsdom
// A reply with two ```ui blocks (two React roots, as BB mounts them) against
// a composer that keeps its draft as text plus mention ranges, like BB's.
import { useSyncExternalStore } from "react";
import { act, cleanup, fireEvent, render, within } from "@testing-library/react";
import type * as PluginSdkApp from "@get-bb/plugin-sdk/app";
import type {
  ComposerDraftReplacement,
  ComposerDraftSnapshot,
  ComposerMention,
  PluginComposerApi,
} from "@get-bb/plugin-sdk/app";
import { beforeAll, afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { SlotFence } from "./SlotFence";
import { loadComponents } from "../../../test/chunks";

beforeAll(loadComponents);

/** Vitest's jsdom environment exposes the JSDOM instance; only its window is used here. */
declare const jsdom: { window: Window };

/** A thread composer as the plugin sees it, and what the user does with it. */
interface FakeComposer {
  readonly composer: PluginComposerApi;
  subscribe(listener: () => void): () => void;
  version(): number;
  /** The drafts the user sent. */
  readonly sent: ComposerDraftSnapshot[];
  /** The user edits the draft by hand. */
  edit(
    next: (current: ComposerDraftSnapshot) => {
      text: string;
      mentions?: readonly ComposerMention[];
    },
  ): void;
  /** The user presses send: BB clears the draft and tells the plugin (when this composer reports submissions). */
  send(): void;
  /** The user types `typed` one key at a time at `at` (default: the end), each key its own draft change. */
  type(typed: string, at?: number): void;
  /** The user attaches a file. */
  addAttachment(): void;
  /** BB starts submitting: `isSubmitting` turns true, the draft object unchanged. */
  startSubmit(): void;
}

/** One thread composer: `replace`, `insert`, `onSubmitted` (unless `reports` is false) and `draft` over a string and its mentions. */
function fakeComposer(threadId: string, reports = true): FakeComposer {
  let draft: ComposerDraftSnapshot = { text: "", mentions: [], attachments: [] };
  let version = 0;
  let submitting = false;
  const listeners = new Set<() => void>();
  const submittedListeners = new Set<() => void>();
  const sent: ComposerDraftSnapshot[] = [];
  const set = (next: ComposerDraftSnapshot) => {
    draft = next;
    version++;
    for (const listener of Array.from(listeners)) listener();
  };
  const handle = {
    scope: { kind: "thread", threadId },
    key: `thread:${threadId}`,
    get draft() {
      return draft;
    },
    get text() {
      return draft.text;
    },
    get isEmpty() {
      return draft.text.trim() === "" && draft.mentions.length === 0;
    },
    replace(
      next:
        | ComposerDraftReplacement
        | ((current: ComposerDraftSnapshot) => ComposerDraftReplacement),
    ) {
      const result = typeof next === "function" ? next(draft) : next;
      if (result === draft) return;
      set({ text: result.text, mentions: [...result.mentions], attachments: draft.attachments });
    },
    insert(
      parts: string | readonly string[],
      options?: { at?: "cursor" | "end"; block?: boolean },
    ) {
      const text = typeof parts === "string" ? parts : parts.join("");
      const gap = options?.block === true && draft.text !== "" ? "\n\n" : "";
      set({ ...draft, text: `${draft.text}${gap}${text}` });
    },
    ...(reports
      ? {
          onSubmitted(listener: () => void) {
            submittedListeners.add(listener);
            return () => submittedListeners.delete(listener);
          },
        }
      : {}),
    get isSubmitting() {
      return submitting;
    },
    focus: vi.fn(),
    submit: vi.fn(),
  };
  return {
    composer: handle as unknown as PluginComposerApi,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    version: () => version,
    sent,
    /** The user edits the draft by hand. */
    edit(
      next: (current: ComposerDraftSnapshot) => {
        text: string;
        mentions?: readonly ComposerMention[];
      },
    ) {
      const result = next(draft);
      set({
        text: result.text,
        mentions: [...(result.mentions ?? draft.mentions)],
        attachments: draft.attachments,
      });
    },
    send() {
      sent.push(draft);
      set({ text: "", mentions: [], attachments: [] });
      for (const listener of Array.from(submittedListeners)) listener();
      submitting = false;
    },
    type(typed: string, at?: number) {
      let position = at ?? draft.text.length;
      for (const key of typed) {
        act(() =>
          set({
            ...draft,
            text: `${draft.text.slice(0, position)}${key}${draft.text.slice(position)}`,
          }),
        );
        position++;
      }
    },
    addAttachment() {
      set({
        ...draft,
        attachments: [
          ...draft.attachments,
          { type: "localFile", path: "/tmp/spec.pdf", name: "spec.pdf" },
        ],
      });
    },
    startSubmit() {
      submitting = true;
      version++;
      for (const listener of Array.from(listeners)) listener();
    },
  };
}

const bb = vi.hoisted(() => ({
  composers: null as null | FakeComposer,
  send: vi.fn(async () => ({})),
  superseded: false,
  supersededListeners: new Set<() => void>(),
}));

vi.mock("@get-bb/plugin-sdk/app", async (importOriginal) => ({
  ...(await importOriginal<typeof PluginSdkApp>()),
  useComposers: () => {
    const fake = bb.composers;
    useSyncExternalStore(fake?.subscribe ?? (() => () => undefined), () => fake?.version() ?? 0);
    return fake === null ? [] : [fake.composer];
  },
  useSdk: () => ({ threads: { send: bb.send } }),
  useBbNavigate: () => ({}),
  useRpc: () => ({ call: vi.fn() }),
  useSettings: () => ({ values: { animations: false }, isLoading: false }),
  Markdown: ({ content }: { content: string }) => <p>{content}</p>,
  experimental_Icon: () => <span aria-hidden="true" />,
}));
vi.mock("./useSuperseded", () => ({
  useSuperseded: () =>
    useSyncExternalStore(
      (listener) => {
        bb.supersededListeners.add(listener);
        return () => bb.supersededListeners.delete(listener);
      },
      () => bb.superseded,
    ),
  useReplyIndex: () => 4,
}));

const CHOICE = `Card("Which plan?", [Button("Basic"), Button("Pro")])`;
const FORM = `$name = ""
$formats = []
Card("A few details", [Form([
  Input($name, label: "Project name"),
  Checklist($formats, ["CSV", "JSON", "XLSX"], label: "Which formats?")
])])`;

let thread = 0;
let fake: FakeComposer;
let block1: HTMLElement;
let block2: HTMLElement;

/** Mounts the reply's two blocks as BB does: one root per fence. */
function mountReply(threadId: string, Fence: typeof SlotFence = SlotFence) {
  const message = { id: `${threadId}:assistant:7`, threadId, turnId: "turn", projectId: "project" };
  const original = () => <pre />;
  block1 = render(
    <Fence
      language="ui"
      status="closed"
      code={CHOICE}
      index={0}
      message={message}
      Original={original}
    />,
  ).container;
  block2 = render(
    <Fence
      language="ui"
      status="closed"
      code={FORM}
      index={1}
      message={message}
      Original={original}
    />,
  ).container;
}

const pressed = (block: HTMLElement, name: string) =>
  within(block).getByRole("button", { name }).getAttribute("aria-pressed");

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  // A fresh module load (the reload test) reads it at load, after unstubAllGlobals dropped test-setup's.
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }));
  vi.stubGlobal("CSS", { supports: () => false });
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  // Node 25+ has its own global localStorage (undefined without --localstorage-file), which hides jsdom's.
  vi.stubGlobal("localStorage", jsdom.window.localStorage);
  localStorage.clear();
  thread++;
  fake = fakeComposer(`thr_${thread}`);
  bb.composers = fake;
  bb.send.mockClear();
  bb.superseded = false;
  mountReply(`thr_${thread}`);
});

afterEach(() => {
  cleanup();
  bb.composers = null;
  vi.unstubAllGlobals();
});

describe("the composer is the answer sheet", () => {
  it("never takes back a line the user typed identical to the block's", () => {
    fireEvent.click(within(block1).getByRole("button", { name: "Pro" }));
    act(() => fake.edit(({ text }) => ({ text: `${text}\n\nPro` })));
    fireEvent.click(within(block1).getByRole("button", { name: "Basic" }));
    expect(fake.composer.draft.text).toBe("Pro\n\nPro\n\nBasic");
  });

  it("stops saying the answers are in the message once the user clears the draft", () => {
    fireEvent.click(within(block2).getByRole("checkbox", { name: "CSV" }));
    expect(within(block2).getByText("In your message")).toBeTruthy();
    act(() => fake.edit(() => ({ text: "" })));
    expect(within(block2).queryByText("In your message")).toBeNull();
  });

  it("restores the picks after a reload from a fresh store, the sheet in localStorage and the draft BB kept", async () => {
    act(() => fake.edit(() => ({ text: "Hi" })));
    fireEvent.click(within(block1).getByRole("button", { name: "Pro" }));
    const kept = fake.composer.draft.text;
    cleanup();
    // A fresh page: new modules (an empty sheet registry), a new composer handle holding the draft BB kept.
    vi.resetModules();
    const { SlotFence: Fresh } = await import("./SlotFence");
    fake = fakeComposer(`thr_${thread}`);
    bb.composers = fake;
    act(() => fake.edit(() => ({ text: kept })));
    mountReply(`thr_${thread}`, Fresh);
    expect(fake.composer.draft.text).toBe("Hi\n\nPro");
    expect(pressed(block1, "Pro")).toBe("true");
    // The restored sheet still knows where its block stands: a switch rewrites it in place.
    fireEvent.click(within(block1).getByRole("button", { name: "Basic" }));
    expect(fake.composer.draft.text).toBe("Hi\n\nBasic");
  });

  it("writes a staged Form's last typing before a send: on leaving the field, and on Enter", () => {
    fireEvent.click(within(block2).getByRole("checkbox", { name: "CSV" }));
    const name = within(block2).getByLabelText("Project name");
    fireEvent.change(name, { target: { value: "Orbit" } });
    fireEvent.focusOut(name);
    expect(fake.composer.draft.text).toBe(
      "Project name: Orbit\nWhich formats? CSV (not: JSON, XLSX)",
    );
    fireEvent.change(name, { target: { value: "Orbital" } });
    fireEvent.keyDown(document.body, { key: "Enter" });
    act(() => fake.send());
    expect(fake.sent.map((draft) => draft.text)).toEqual([
      "Project name: Orbital\nWhich formats? CSV (not: JSON, XLSX)",
    ]);
  });
});

describe("validated Form + visible + Watch UI integration", () => {
  it("shows inline errors on blur, blocks composer staging while invalid, reveals untouched errors on Show, and stages once fixed", async () => {
    vi.useFakeTimers();
    try {
      const threadId =
        fake.composer.scope.kind === "thread" ? fake.composer.scope.threadId : "thr_1";
      const rendered = render(
        <SlotFence
          language="ui"
          status="closed"
          code={`$account = "Personal"
$email = ""
$company = ""
Card("Sign up", [Form([
  Choice($account, ["Personal", "Team"], label: "Account"),
  Input($email, label: "Email", checks: ["required", "email"]),
  Input($company, label: "Company", visible: $account == "Team", checks: ["required"])
])])`}
          index={99}
          message={{
            id: `${threadId}:assistant:99`,
            threadId,
            turnId: "turn",
            projectId: "project",
          }}
          Original={() => <pre />}
        />,
      );
      const { container } = rendered;
      expect(within(container).queryByRole("alert")).toBeNull();
      expect(fake.composer.draft.text).toBe("");

      const email = within(container).getByLabelText("Email");
      fireEvent.change(email, { target: { value: "not-an-email" } });
      fireEvent.blur(email);
      await act(() => vi.advanceTimersByTimeAsync(350));
      expect(email.getAttribute("aria-invalid")).toBe("true");
      expect(within(container).getByRole("alert").textContent).toBe("Enter a valid email");
      expect(fake.composer.draft.text).toBe("");
      expect(within(container).getByText(/1 field needs attention/)).toBeTruthy();

      fireEvent.change(email, { target: { value: "ada@acme.dev" } });
      await act(() => vi.advanceTimersByTimeAsync(350));
      expect(within(container).queryByRole("alert")).toBeNull();
      expect(fake.composer.draft.text).toBe("Account: Personal\nEmail: ada@acme.dev");
      expect(within(container).getByText("In your message")).toBeTruthy();

      fireEvent.click(within(container).getByRole("radio", { name: "Team" }));
      expect(fake.composer.draft.text).toBe("");
      fireEvent.click(within(container).getByRole("button", { name: "Show" }));
      expect(within(container).getByRole("alert").textContent).toBe("Required");

      fireEvent.change(within(container).getByLabelText("Company"), { target: { value: "Acme" } });
      await act(() => vi.advanceTimersByTimeAsync(350));
      expect(fake.composer.draft.text).toBe("Account: Team\nEmail: ada@acme.dev\nCompany: Acme");
    } finally {
      vi.useRealTimers();
    }
  });
});
