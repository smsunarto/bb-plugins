// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type * as PluginSdkApp from "@get-bb/plugin-sdk/app";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { UiRuntimeContext, type UiRuntime } from "../../block/runtime";
import { InteractivePlot } from "../data/chartKit";
import { TREE_INDENT, TreeIndentGuides, useTreeFocus } from "./tree";
import { useOpenUrl } from "./links";

vi.mock("@get-bb/plugin-sdk/app", async (importOriginal) => ({
  ...(await importOriginal<typeof PluginSdkApp>()),
  experimental_Icon: ({ name }: { name: string }) => <i data-icon={name} />,
  experimental_useEnvironment: () => ({ environment: null }),
  experimental_useThread: () => ({ thread: null }),
  useSettings: () => ({ values: { animations: false }, isLoading: false }),
}));

let container: HTMLDivElement;
let root: Root;

function pointerEvent(
  type: "pointermove" | "pointerdown" | "pointerout",
  init: { clientX?: number; clientY?: number; pointerType: string },
) {
  const event = new MouseEvent(type, {
    bubbles: true,
    cancelable: true,
    clientX: init.clientX ?? 0,
    clientY: init.clientY ?? 0,
    relatedTarget: null,
  });
  Object.defineProperty(event, "pointerType", { value: init.pointerType });
  return event;
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

describe("shared tree and kit helpers", () => {
  it("useTreeFocus moves roving focus with arrows/Home/End, clamps ends, falls back on removal, and TreeIndentGuides offsets guides", () => {
    const initialRows = [
      { id: "a", depth: 0 },
      { id: "b", depth: 1 },
      { id: "c", depth: 2 },
    ];
    function Demo({ rows }: { rows: readonly { id: string; depth: number }[] }) {
      const { tabStop, rowRef, setFocused, moveFocus } = useTreeFocus(rows, (row) => row.id);
      return (
        <div role="tree">
          {rows.map((row, index) => (
            <div
              key={row.id}
              ref={rowRef(row.id)}
              role="treeitem"
              data-id={row.id}
              tabIndex={row.id === tabStop ? 0 : -1}
              onFocus={() => setFocused(row.id)}
              onKeyDown={(event) => {
                if (moveFocus(event.key, index)) event.preventDefault();
              }}
            >
              <TreeIndentGuides depth={row.depth} rowPad={8} />
              {row.id}
            </div>
          ))}
        </div>
      );
    }
    act(() => root.render(<Demo rows={initialRows} />));
    const items = [...container.querySelectorAll<HTMLDivElement>('[role="treeitem"]')];
    expect(items.map((el) => el.tabIndex)).toEqual([0, -1, -1]);
    expect(items[2]!.querySelectorAll("span[aria-hidden]").length).toBe(2);
    expect(items[2]!.querySelectorAll<HTMLElement>("span[aria-hidden]")[1]!.style.left).toBe(
      `${TREE_INDENT + 15}px`,
    );

    act(() => items[0]!.focus());
    act(() => {
      items[0]!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }));
    });
    expect(document.activeElement).toBe(items[0]);
    act(() => {
      items[0]!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    });
    expect(document.activeElement).toBe(items[1]);
    act(() => {
      items[1]!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }));
    });
    expect(document.activeElement).toBe(items[0]);
    act(() => {
      items[0]!.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true }));
    });
    expect(document.activeElement).toBe(items[2]);
    act(() => {
      items[2]!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    });
    expect(document.activeElement).toBe(items[2]);
    act(() => {
      items[2]!.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true }));
    });
    expect(document.activeElement).toBe(items[0]);
    act(() => {
      items[0]!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    });
    expect(document.activeElement).toBe(items[1]);

    // When the focused row disappears, the tab stop falls back to the first row.
    act(() => root.render(<Demo rows={[initialRows[0]!, initialRows[2]!]} />));
    const remaining = [...container.querySelectorAll<HTMLDivElement>('[role="treeitem"]')];
    expect(remaining.map((el) => el.tabIndex)).toEqual([0, -1]);
  });

  it("InteractivePlot skips children and tooltip at width 0, probes pointer coordinates, clears on mouse leave and blur, and prevents default only for handled keys", () => {
    const probes: [number, number, string][] = [];
    const keys: string[] = [];
    const onClear = vi.fn();
    const renderChildren = vi.fn(() => <circle cx={10} cy={10} r={4} />);
    function Demo({ width }: { width: number }) {
      return (
        <InteractivePlot
          frameRef={() => {}}
          width={width}
          height={100}
          summary="Test plot"
          onProbe={(x, y, pointerType) => probes.push([x, y, pointerType])}
          onKey={(key) => {
            keys.push(key);
            return key === "ArrowRight";
          }}
          onClear={onClear}
          tooltip={<output>Tip</output>}
        >
          {renderChildren}
        </InteractivePlot>
      );
    }

    act(() => root.render(<Demo width={0} />));
    expect(renderChildren).not.toHaveBeenCalled();
    expect(container.querySelector("svg")).toBeNull();
    expect(container.querySelector("output")).toBeNull();

    act(() => root.render(<Demo width={200} />));
    expect(renderChildren).toHaveBeenCalledTimes(1);
    const plot = container.querySelector<HTMLDivElement>('[role="group"]')!;
    expect(plot.querySelector("svg")?.getAttribute("width")).toBe("200");
    expect(plot.querySelector("output")?.textContent).toBe("Tip");

    vi.spyOn(plot, "getBoundingClientRect").mockReturnValue({
      x: 40,
      y: 25,
      left: 40,
      top: 25,
      right: 240,
      bottom: 125,
      width: 200,
      height: 100,
      toJSON: () => ({}),
    });

    act(() => {
      plot.dispatchEvent(
        pointerEvent("pointermove", { clientX: 110, clientY: 60, pointerType: "mouse" }),
      );
      plot.dispatchEvent(
        pointerEvent("pointerdown", { clientX: 90, clientY: 50, pointerType: "touch" }),
      );
    });
    expect(probes).toEqual([
      [70, 35, "mouse"],
      [50, 25, "touch"],
    ]);

    // Touch leave must not clear; mouse leave and blur must clear.
    act(() => {
      plot.dispatchEvent(pointerEvent("pointerout", { pointerType: "touch" }));
    });
    expect(onClear).toHaveBeenCalledTimes(0);

    act(() => {
      plot.dispatchEvent(pointerEvent("pointerout", { pointerType: "mouse" }));
    });
    expect(onClear).toHaveBeenCalledTimes(1);

    act(() => plot.focus());
    act(() => plot.blur());
    expect(onClear).toHaveBeenCalledTimes(2);

    const handled = new KeyboardEvent("keydown", {
      key: "ArrowRight",
      bubbles: true,
      cancelable: true,
    });
    const unhandled = new KeyboardEvent("keydown", {
      key: "a",
      bubbles: true,
      cancelable: true,
    });
    const escape = new KeyboardEvent("keydown", {
      key: "Escape",
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      plot.dispatchEvent(handled);
      plot.dispatchEvent(unhandled);
      plot.dispatchEvent(escape);
    });
    expect(keys).toEqual(["ArrowRight", "a"]);
    expect(handled.defaultPrevented).toBe(true);
    expect(unhandled.defaultPrevented).toBe(false);
    expect(onClear).toHaveBeenCalledTimes(3);
  });

  it("useOpenUrl dispatches an openUrl runtime action", () => {
    const run = vi.fn(async () => {});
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
    function Demo() {
      const openUrl = useOpenUrl();
      return (
        <button type="button" onClick={() => openUrl("https://example.com")}>
          Open
        </button>
      );
    }
    act(() =>
      root.render(
        <UiRuntimeContext value={runtime}>
          <Demo />
        </UiRuntimeContext>,
      ),
    );
    act(() => container.querySelector("button")!.click());
    expect(run).toHaveBeenCalledWith([
      { kind: "action", type: "openUrl", url: "https://example.com" },
    ]);
  });
});
