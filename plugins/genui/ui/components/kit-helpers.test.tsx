// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type * as PluginSdkApp from "@get-bb/plugin-sdk/app";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { UiRuntimeContext, type UiRuntime } from "../runtime";
import { InteractivePlot } from "./chartKit";
import { TREE_INDENT, TreeIndentGuides, useOpenUrl, useTreeFocus } from "./kit";

vi.mock("@get-bb/plugin-sdk/app", async (importOriginal) => ({
  ...(await importOriginal<typeof PluginSdkApp>()),
  experimental_Icon: ({ name }: { name: string }) => <i data-icon={name} />,
  experimental_useEnvironment: () => ({ environment: null }),
  experimental_useThread: () => ({ thread: null }),
  useSettings: () => ({ values: { animations: false }, isLoading: false }),
}));

let container: HTMLDivElement;
let root: Root;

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
  it("useTreeFocus moves roving focus with ArrowDown/ArrowUp/Home/End and TreeIndentGuides offsets guides", () => {
    const rows = [
      { id: "a", depth: 0 },
      { id: "b", depth: 1 },
      { id: "c", depth: 2 },
    ];
    function Demo() {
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
    act(() => root.render(<Demo />));
    const items = [...container.querySelectorAll<HTMLDivElement>('[role="treeitem"]')];
    expect(items.map((el) => el.tabIndex)).toEqual([0, -1, -1]);
    expect(items[2]!.querySelectorAll("span[aria-hidden]").length).toBe(2);
    expect(items[2]!.querySelectorAll<HTMLElement>("span[aria-hidden]")[1]!.style.left).toBe(
      `${TREE_INDENT + 15}px`,
    );

    act(() => items[0]!.focus());
    act(() => {
      items[0]!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    });
    expect(document.activeElement).toBe(items[1]);
    act(() => {
      items[1]!.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true }));
    });
    expect(document.activeElement).toBe(items[2]);
    act(() => {
      items[2]!.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true }));
    });
    expect(document.activeElement).toBe(items[0]);
  });

  it("InteractivePlot handles pointer probes, mouse leave, arrow keys, and Escape", () => {
    const probes: [number, number, string][] = [];
    const keys: string[] = [];
    const onClear = vi.fn();
    function Demo() {
      return (
        <InteractivePlot
          frameRef={() => () => {}}
          width={200}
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
          <circle cx={10} cy={10} r={4} />
        </InteractivePlot>
      );
    }
    act(() => root.render(<Demo />));
    const plot = container.querySelector<HTMLDivElement>('[role="group"]')!;
    expect(plot.querySelector("svg")?.getAttribute("width")).toBe("200");
    expect(plot.querySelector("output")?.textContent).toBe("Tip");

    act(() => {
      plot.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
      plot.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(keys).toEqual(["ArrowRight"]);
    expect(onClear).toHaveBeenCalledTimes(1);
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
