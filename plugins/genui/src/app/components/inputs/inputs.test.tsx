// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import type * as PluginSdkApp from "@get-bb/plugin-sdk/app";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { Action, Value } from "../../../core/language/types";
import { useBlockAnswerTarget, type AnswerTarget } from "../../block/LiveUi";
import { AnswersContext, UiRuntimeContext, type UiRuntime } from "../../block/runtime";
import type { Props } from "../../block/values";
import { List } from "../content/explain";
import { Button } from "./button";

// BB draws icons; here each is an element naming its icon, in place.
vi.mock("@get-bb/plugin-sdk/app", async (importOriginal) => ({
  ...(await importOriginal<typeof PluginSdkApp>()),
  experimental_Icon: ({ name }: { name: string }) => <i data-icon={name} />,
  useSettings: () => ({ values: undefined, isLoading: true }),
  useComposers: () => [],
}));

const send = (text: string): Action => ({ kind: "action", type: "send", text });
const copy = (text: string): Action => ({ kind: "action", type: "copy", text });
const set = (name: string, value: Value): Action => ({ kind: "action", type: "set", name, value });

const run = vi.fn(async (_actions: readonly Action[]) => {});
const runtime: UiRuntime = {
  setValue() {},
  run,
  openFile: null,
  loadImage: null,
  holdHeight: () => () => {},
  readText: null,
  loadVideo: null,
  superseded: false,
  threadId: null,
  blockKey: null,
};

/** The gallery's answer sheet: a pick goes into the (previewed) message, as it would into a thread's composer. */
const GALLERY: AnswerTarget = { kind: "gallery" };
/** A block's questions on the answer sheet `target`; each test is its own block, so no pick carries over. */
let blockKey = "";
function Block({ target, children }: { target: AnswerTarget; children: ReactNode }) {
  const answers = useBlockAnswerTarget(target, blockKey, false, () => 0);
  return <AnswersContext value={answers}>{children}</AnswersContext>;
}

let container: HTMLDivElement;
let root: Root;
let blocks = 0;
beforeEach(() => {
  blockKey = `inputs.test:${++blocks}`;
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  // jsdom has no Web Animations, which entrances play.
  Object.defineProperty(Element.prototype, "animate", {
    configurable: true,
    value: () => ({ cancel() {} }),
  });
  run.mockClear();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

function render(element: ReactNode, target: AnswerTarget = GALLERY): void {
  act(() =>
    root.render(
      <UiRuntimeContext value={runtime}>
        <Block target={target}>{element}</Block>
      </UiRuntimeContext>,
    ),
  );
}

/** A button's content in order: `[Name]` for an icon, its text otherwise. */
function face(button: Element): string {
  return [...button.querySelectorAll("[data-icon], span")]
    .map((part) =>
      part.hasAttribute("data-icon") ? `[${part.getAttribute("data-icon")}]` : part.textContent,
    )
    .join(" ");
}

/** The hint a keyboard user gets on focusing `button`, or null when it has none. */
function hintOnFocus(button: HTMLElement): string | null {
  // BB's tooltip opens on focus only after keyboard input, as a Tab would be.
  act(() => {
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab" }));
    button.focus();
  });
  const hint = document.querySelector('[role="tooltip"]')?.textContent ?? null;
  act(() => button.blur());
  return hint;
}

function renderButton(props: Props, target?: AnswerTarget): HTMLButtonElement {
  render(<Button props={props} />, target);
  return container.querySelector("button")!;
}

describe("Button", () => {
  it("gives a button that only changes this UI no glyph and no hint", () => {
    const button = renderButton({ label: "Reset", action: [set("seats", 10)], icon: "RotateCcw" });
    expect(face(button)).toBe("[RotateCcw] Reset");
    expect(hintOnFocus(button)).toBeNull();
  });
});

describe("List rows", () => {
  it("draw an action's glyph given as a row's icon once, at the end, and keep it on a row that doesn't act", () => {
    render(
      <List
        props={{
          items: [
            { title: "Copy the token", icon: "Copy", action: copy("ghp_example") },
            { title: "Read the docs", icon: "external-link", action: send("Summarise the docs") },
            { title: "Copied to your clipboard", icon: "Copy" },
          ],
        }}
      />,
    );
    const icons = [...container.querySelectorAll("li")].map((row) =>
      [...row.querySelectorAll("[data-icon]")].map((icon) => icon.getAttribute("data-icon")),
    );
    expect(icons).toEqual([["Copy"], ["Sent"], ["Copy"]]);
  });
});
