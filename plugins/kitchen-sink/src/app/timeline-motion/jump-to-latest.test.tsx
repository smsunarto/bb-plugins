import { afterEach, describe, expect, test } from "vite-plus/test";
import { installDom } from "@bb-plugins/testing";
import { jumpToLatestEvent } from "./jump-to-latest.ts";
import { PROBE_ATTRIBUTE } from "./thread-activity.ts";

installDom();
afterEach(() => document.body.replaceChildren());

/** A timeline scroller whose position the test can read back. */
function timeline(start: number) {
  const root = document.createElement("div");
  root.dataset.threadWindow = "test";
  root.innerHTML = '<div class="thread-scrollbar"><div>Rows</div></div>';
  const element = root.firstElementChild as HTMLElement;
  const position = { top: start };
  Object.defineProperties(element, {
    scrollHeight: { get: () => 1200 },
    scrollTop: {
      get: () => position.top,
      set: (value: number) => {
        position.top = value;
      },
    },
  });
  return { root, position };
}

function marker(parent: Element, threadId: string) {
  const span = document.createElement("span");
  span.hidden = true;
  span.setAttribute(PROBE_ATTRIBUTE, threadId);
  parent.append(span);
}

/**
 * A thread pane as bb lays it out: the header (where the marker lives) and
 * the thread window are siblings under the pane wrapper.
 */
function pane(threadId: string, start = 0) {
  const wrapper = document.createElement("div");
  const header = document.createElement("header");
  marker(header, threadId);
  const shown = timeline(start);
  wrapper.append(header, shown.root);
  document.body.append(wrapper);
  return shown;
}

describe("jump to latest event", () => {
  test("sends the timeline to its bottom when the button is not showing", () => {
    const shown = pane("thr_a", 100);
    const other = pane("thr_b", 50);
    expect(jumpToLatestEvent(document, "thr_a")).toBe(true);
    expect(shown.position.top).toBe(1200);
    expect(other.position.top).toBe(50);
    expect(jumpToLatestEvent(document, "thr_missing")).toBe(false);
  });
});
