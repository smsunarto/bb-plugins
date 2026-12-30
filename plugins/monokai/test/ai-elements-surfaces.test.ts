import { describe, expect, test } from "vite-plus/test";
import { installDom } from "@bb-plugins/testing";
import { mountTimelineTrace, readTimelineRowMeta } from "../app/timeline-trace.ts";

function attachFiberRow(el: Element, row: Record<string, unknown>): void {
  const fiber = { memoizedProps: { row }, return: null };
  (el as unknown as Record<string, unknown>).__reactFiber$test = {
    memoizedProps: {},
    return: fiber,
  };
}

async function flushObserverAndFrame(frames: FrameRequestCallback[]): Promise<void> {
  // MutationObserver callbacks run as microtasks in happy-dom / browsers.
  await Promise.resolve();
  await Promise.resolve();
  const pending = frames.splice(0, frames.length);
  for (const cb of pending) cb(16);
}

describe("bb Monokai shadcn Base UI AI Elements surfaces", () => {
  test("timeline-trace tags error rows and multi-intent static headers, handles late-mount/re-render, defers rootObserver, and stays inert when inactive", async () => {
    installDom();
    const origRaf = globalThis.requestAnimationFrame;
    const origCancelRaf = globalThis.cancelAnimationFrame;
    const origGetComputedStyle = globalThis.getComputedStyle;
    const frames: FrameRequestCallback[] = [];
    let rafId = 0;
    let computedStyleCalls = 0;
    globalThis.requestAnimationFrame = (cb: FrameRequestCallback) => {
      frames.push(cb);
      return ++rafId;
    };
    globalThis.cancelAnimationFrame = () => {
      frames.length = 0;
    };
    globalThis.getComputedStyle = ((el: Element, pseudo?: string | null) => {
      computedStyleCalls++;
      const base = origGetComputedStyle(el, pseudo);
      if (el !== document.documentElement) return base;
      return new Proxy(base, {
        get(target, prop, receiver) {
          if (prop === "getPropertyValue") {
            return (name: string) => {
              if (name === "--bb-monokai-active") {
                const inlineVal = target.getPropertyValue(name).trim();
                if (inlineVal) return inlineVal;
                const styleText = document.getElementById("bb-app-theme")?.textContent ?? "";
                return styleText.includes("--bb-monokai-active: 1") ? "1" : "";
              }
              return target.getPropertyValue(name);
            };
          }
          return Reflect.get(target, prop, receiver);
        },
      });
    }) as typeof getComputedStyle;

    try {
      document.documentElement.className = "dark";
      const themeStyle = document.createElement("style");
      themeStyle.id = "bb-app-theme";
      themeStyle.textContent = ":root { --bb-monokai-active: 1; }";
      document.head.appendChild(themeStyle);
      document.body.innerHTML = `
        <div data-timeline-row-list="top-level" id="tl-root">
          <div data-timeline-row-id="t:user:1">
            <div data-message-column=""></div>
          </div>
          <div data-timeline-row-id="t:error:1">
            <div class="rounded-md text-muted-foreground w-full">
              <div class="group/timeline-row">
                <button type="button" aria-expanded="true" class="px-2">
                  <span><span class="inline-flex"><span>Provider error</span></span></span>
                </button>
              </div>
              <div aria-hidden="false"><div class="overflow-hidden"><div class="px-2 pb-1 pt-0.5"></div></div></div>
            </div>
          </div>
          <div data-timeline-row-id="t:error:2">
            <div class="w-full rounded-md text-muted-foreground opacity-40">
              <span><span class="inline-flex"><span>Static provider error</span></span></span>
            </div>
          </div>
          <div data-timeline-row-id="t:turn-1:turn">
            <div class="rounded-md text-muted-foreground w-full">
              <div class="group/timeline-row">
                <button type="button" aria-expanded="true" class="px-2">
                  <span><span class="inline-flex"><span>Worked for 19ms</span></span></span>
                </button>
              </div>
              <div aria-hidden="false"><div class="overflow-hidden"><div class="px-2 pb-1 pt-0.5">
                <div data-timeline-row-list="bundle">
                  <div data-timeline-row-id="t:turn-1:work-summary:c1">
                    <div class="rounded-md text-muted-foreground w-full">
                      <div class="group/timeline-row">
                        <button type="button" aria-expanded="true" class="px-0">
                          <span><span class="inline-flex"><span>Explored 1 file</span></span></span>
                        </button>
                      </div>
                      <div aria-hidden="false"><div class="overflow-hidden"><div class="px-0 pb-1 pt-0.5"></div></div></div>
                    </div>
                  </div>
                  <div data-timeline-row-id="t:command:c-err">
                    <div class="rounded-md text-muted-foreground w-full">
                      <div class="group/timeline-row">
                        <button type="button" aria-expanded="true" class="px-0">
                          <span><span class="inline-flex opacity-40"><svg data-icon-root=""></svg><span>Ran pnpm seed</span></span></span>
                        </button>
                      </div>
                      <div aria-hidden="false"><div class="overflow-hidden"><div class="px-0 pb-1 pt-0.5"></div></div></div>
                    </div>
                  </div>
                  <div data-timeline-row-id="t:tool:t-err">
                    <div class="rounded-md text-muted-foreground w-full">
                      <div class="group/timeline-row">
                        <button type="button" aria-expanded="true" class="px-0">
                          <span><span class="inline-flex opacity-40"><svg data-icon-root=""></svg><span>Ran tool seed</span></span></span>
                        </button>
                      </div>
                      <div aria-hidden="false"><div class="overflow-hidden"><div class="px-0 pb-1 pt-0.5"></div></div></div>
                    </div>
                  </div>
                  <div data-timeline-row-id="t:multi-intent:1">
                    <div class="w-full rounded-md text-muted-foreground opacity-40" id="intent-1">
                      <span><span class="inline-flex"><svg data-icon-root=""></svg><span>Read a.ts</span></span></span>
                    </div>
                    <div class="w-full rounded-md text-muted-foreground opacity-40" id="intent-2">
                      <span><span class="inline-flex"><svg data-icon-root=""></svg><span>Read b.ts</span></span></span>
                    </div>
                  </div>
                </div>
              </div></div></div>
            </div>
          </div>
          <div data-bb-plugin-root="" data-bb-plugin="kitchen-sink">
            <div data-timeline-row-id="t:command:inside-plugin">
              <div class="rounded-md w-full"><div class="group/timeline-row"><button aria-expanded="true" class="px-0"></button></div></div>
            </div>
          </div>
        </div>
      `;

      const cmdErr = document.querySelector('[data-timeline-row-id="t:command:c-err"]')!;
      attachFiberRow(cmdErr, { kind: "work", workKind: "command", status: "error" });
      const toolErr = document.querySelector('[data-timeline-row-id="t:tool:t-err"]')!;
      attachFiberRow(toolErr, { kind: "work", workKind: "tool", status: "error" });
      const provErr = document.querySelector('[data-timeline-row-id="t:error:1"]')!;
      attachFiberRow(provErr, { kind: "system", systemKind: "error", status: "error" });
      const staticErr = document.querySelector('[data-timeline-row-id="t:error:2"]')!;
      attachFiberRow(staticErr, { kind: "system", systemKind: "error", status: "error" });
      const summary = document.querySelector('[data-timeline-row-id="t:turn-1:work-summary:c1"]')!;
      attachFiberRow(summary, { kind: "step-summary", status: "error" });
      const multiIntent = document.querySelector('[data-timeline-row-id="t:multi-intent:1"]')!;
      attachFiberRow(multiIntent, { kind: "work", workKind: "command", status: "error" });

      expect(readTimelineRowMeta(cmdErr)).toEqual({
        kind: "work",
        status: "error",
        systemKind: undefined,
      });

      const ac = new AbortController();
      const dispose = mountTimelineTrace({
        pluginId: "monokai",
        generation: 1,
        signal: ac.signal,
      });

      // Conversation rows and plugin roots are untouched; layout rails are pure CSS (no rail/group/reasoning tags).
      expect(document.querySelector('[data-timeline-row-id="t:user:1"]')!.attributes.length).toBe(
        1,
      );
      expect(
        document
          .querySelector('[data-timeline-row-id="t:command:inside-plugin"]')!
          .hasAttribute("data-monokai-trace-status"),
      ).toBe(false);
      expect(document.querySelectorAll("[data-monokai-trace-rail]").length).toBe(0);
      expect(document.querySelectorAll("[data-monokai-trace-group]").length).toBe(0);

      // Every error row shape receives data-monokai-trace-status="error", while
      // summaries receive data-monokai-trace-has-error.
      expect(cmdErr.getAttribute("data-monokai-trace-status")).toBe("error");
      expect(summary.hasAttribute("data-monokai-trace-status")).toBe(false);
      expect(summary.hasAttribute("data-monokai-trace-has-error")).toBe(true);
      expect(toolErr.getAttribute("data-monokai-trace-status")).toBe("error");
      expect(provErr.getAttribute("data-monokai-trace-status")).toBe("error");
      expect(staticErr.getAttribute("data-monokai-trace-status")).toBe("error");

      // Multi-intent static row tags EVERY sibling TimelineStaticRowHeader, not only the first.
      expect(multiIntent.getAttribute("data-monokai-trace-status")).toBe("error");
      expect(document.getElementById("intent-1")!.hasAttribute("data-monokai-trace-static")).toBe(
        true,
      );
      expect(document.getElementById("intent-2")!.hasAttribute("data-monokai-trace-static")).toBe(
        true,
      );

      // Late-mount via bodyObserver addedNodes loop: appending a brand-new FAILED row
      // directly into the list (whose target is NOT inside a row) must tag it on rAF.
      const tlRoot = document.getElementById("tl-root")!;
      const lateErrRow = document.createElement("div");
      lateErrRow.setAttribute("data-timeline-row-id", "t:command:late-fail");
      lateErrRow.innerHTML = `
        <div class="rounded-md text-muted-foreground w-full">
          <div class="group/timeline-row"><button type="button" aria-expanded="false" class="px-2"><span>Late failed cmd</span></button></div>
        </div>
      `;
      attachFiberRow(lateErrRow, { kind: "work", workKind: "command", status: "error" });
      tlRoot.appendChild(lateErrRow);
      await flushObserverAndFrame(frames);
      expect(lateErrRow.getAttribute("data-monokai-trace-status")).toBe("error");

      // Re-render: row transitions error -> completed, then completed -> error on DOM update.
      attachFiberRow(lateErrRow, { kind: "work", workKind: "command", status: "completed" });
      lateErrRow.querySelector("button")!.appendChild(document.createElement("span"));
      await flushObserverAndFrame(frames);
      expect(lateErrRow.hasAttribute("data-monokai-trace-status")).toBe(false);

      attachFiberRow(lateErrRow, { kind: "work", workKind: "command", status: "error" });
      lateErrRow.querySelector("button")!.lastElementChild!.remove();
      await flushObserverAndFrame(frames);
      expect(lateErrRow.getAttribute("data-monokai-trace-status")).toBe("error");

      // rootObserver ignores irrelevant <head> mutations (e.g. <meta>) with zero getComputedStyle calls.
      computedStyleCalls = 0;
      const metaEl = document.createElement("meta");
      metaEl.setAttribute("name", "viewport");
      document.head.appendChild(metaEl);
      await Promise.resolve();
      await Promise.resolve();
      expect(computedStyleCalls).toBe(0);
      expect(frames.length).toBe(0);

      // Theme toggle OFF through <style id="bb-app-theme"> characterData mutation
      // (without touching documentElement), coalesced into ONE deferred rAF check.
      computedStyleCalls = 0;
      themeStyle.firstChild!.textContent = ":root { --other: 1; }";
      themeStyle.firstChild!.textContent = "";
      await Promise.resolve();
      await Promise.resolve();
      expect(computedStyleCalls).toBe(0);
      expect(frames.length).toBe(1);
      await flushObserverAndFrame(frames);
      expect(computedStyleCalls).toBe(1);
      expect(document.querySelectorAll("[data-monokai-trace-status]").length).toBe(0);
      expect(document.querySelectorAll("[data-monokai-trace-has-error]").length).toBe(0);
      expect(document.querySelectorAll("[data-monokai-trace-static]").length).toBe(0);

      // While inactive, appending new error rows schedules ZERO frames and leaves ZERO tags.
      const inactiveRow = document.createElement("div");
      inactiveRow.setAttribute("data-timeline-row-id", "t:command:while-inactive");
      inactiveRow.innerHTML = `
        <div class="rounded-md text-muted-foreground w-full">
          <div class="group/timeline-row"><button type="button" aria-expanded="false" class="px-2"><span>Inactive</span></button></div>
        </div>
      `;
      attachFiberRow(inactiveRow, { kind: "work", workKind: "command", status: "error" });
      tlRoot.appendChild(inactiveRow);
      await Promise.resolve();
      await Promise.resolve();
      expect(frames.length).toBe(0);
      expect(inactiveRow.hasAttribute("data-monokai-trace-status")).toBe(false);

      // Theme toggle ON through <style id="bb-app-theme"> textContent replacement (STYLE childList).
      themeStyle.textContent = ":root { --bb-monokai-active: 1; }";
      await flushObserverAndFrame(frames);
      expect(inactiveRow.getAttribute("data-monokai-trace-status")).toBe("error");
      expect(cmdErr.getAttribute("data-monokai-trace-status")).toBe("error");

      // Disposal removes every attribute added by the content script.
      dispose();
      expect(document.querySelectorAll("[data-monokai-trace-status]").length).toBe(0);
      expect(document.querySelectorAll("[data-monokai-trace-has-error]").length).toBe(0);
      expect(document.querySelectorAll("[data-monokai-trace-static]").length).toBe(0);
    } finally {
      globalThis.requestAnimationFrame = origRaf;
      globalThis.cancelAnimationFrame = origCancelRaf;
      globalThis.getComputedStyle = origGetComputedStyle;
      document.body.innerHTML = "";
      document.head.innerHTML = "";
      document.documentElement.className = "";
      document.documentElement.style.removeProperty("--bb-monokai-active");
    }
  });
});
