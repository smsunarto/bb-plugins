import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { readFileSync } from "node:fs";
import { installDom } from "@bb-plugins/testing";

installDom();
for (const name of ["Event", "CustomEvent"] as const)
  Object.defineProperty(globalThis, name, { configurable: true, value: window[name] });
const { cleanup, waitFor } = await import("@testing-library/react");
const { createElement } = await import("react");
const { QueryClientProvider } = await import("@tanstack/react-query");
const { renderSlot } = await import("@get-bb/plugin-sdk/testing/app");
const { queryClient } = await import("../src/app/query.ts");
const { mountMcpConnectionsFold } = await import("../src/app/mcp-connections/fold.ts");
const { McpNoticeSource, noticeFor } = await import("../src/app/mcp-connections/notice-source.tsx");

/** bb 0.52.0's card with the section open, captured from a running bb; rows trimmed. */
const CARD_HTML = readFileSync(
  new URL("../../../scripts/fixtures/bb-0.52-thread-context-card/card-open.html", import.meta.url),
  "utf8",
);

/** bb's card, folding as bb does: its state is shared, and a closed section has no body or Manage. */
function bbCard({ open = true } = {}) {
  const holder = document.createElement("div");
  holder.innerHTML = CARD_HTML;
  const card = holder.querySelector<HTMLElement>("[data-thread-context-card]")!;
  const section = card.querySelector('section[aria-label="MCP connections"]')!;
  const toggle = section.querySelector<HTMLButtonElement>("button[aria-expanded]")!;
  const body = section.lastElementChild!;
  const manage = section.firstElementChild!.lastElementChild!;
  const draw = (next: boolean) => {
    toggle.setAttribute("aria-expanded", String(next));
    if (next) {
      section.append(body);
      section.firstElementChild!.append(manage);
    } else {
      body.remove();
      manage.remove();
    }
  };
  draw(open);
  const pressed = mock(() => draw(!isOpen()));
  toggle.addEventListener("click", pressed);
  const isOpen = () => toggle.getAttribute("aria-expanded") === "true";
  return { holder, card, section, toggle, isOpen, pressed };
}

/** Mutation observers have run, as they have before a browser paints. */
const observed = () => new Promise<void>((done) => queueMicrotask(() => queueMicrotask(done)));
const noticeIn = (toggle: Element) =>
  toggle.querySelector<HTMLElement>('[data-ks-mcp-fold="notice"]');

let script: AbortController;
beforeEach(() => {
  script = new AbortController();
});
afterEach(() => {
  cleanup();
  script.abort();
  document.body.replaceChildren();
  queryClient.clear();
});
const mount = () => mountMcpConnectionsFold({ signal: script.signal });

test("a section that arrives open is closed before paint, once", async () => {
  mount();
  const bb = bbCard();
  document.body.append(bb.holder);
  await observed();
  expect(bb.isOpen()).toBe(false);
  expect(bb.pressed).toHaveBeenCalledTimes(1);

  bb.toggle.click();
  await observed();
  expect(bb.isOpen()).toBe(true);
  bb.section.append(document.createElement("p"));
  await observed();
  expect(bb.isOpen()).toBe(true);
});

test("a section already on screen, already closed, or arriving after its card is closed too", async () => {
  const early = bbCard();
  document.body.append(early.holder);
  mount();
  expect(early.isOpen()).toBe(false);

  const closed = bbCard({ open: false });
  document.body.append(closed.holder);
  await observed();
  expect(closed.pressed).not.toHaveBeenCalled();

  // bb mounts the section's root with the card and draws the section after a request.
  const late = bbCard();
  const root = late.section.parentElement!;
  late.section.remove();
  document.body.append(late.holder);
  await observed();
  root.append(late.section);
  await observed();
  expect(late.isOpen()).toBe(false);
});

test("the next thread's card, a card shown again, and leaving the page start closed", async () => {
  mount();
  const first = bbCard();
  document.body.append(first.holder);
  await observed();
  first.toggle.click();
  first.holder.remove();
  // bb shares the open state, so the next thread's section arrives open.
  const next = bbCard();
  document.body.append(next.holder);
  await observed();
  expect(next.isOpen()).toBe(false);

  next.toggle.click();
  next.card.hidden = true;
  await observed();
  next.card.hidden = false;
  await observed();
  expect(next.isOpen()).toBe(false);

  next.toggle.click();
  window.dispatchEvent(new Event("pagehide"));
  expect(next.isOpen()).toBe(false);
});

test("other sections, and the Info tab's copy, are left alone", async () => {
  mount();
  const other = bbCard();
  other.section.closest("[data-bb-plugin]")!.setAttribute("data-bb-plugin", "bb--core");
  const info = bbCard();
  info.card.removeAttribute("data-thread-context-card");
  document.body.append(other.holder, info.holder);
  await observed();
  for (const bb of [other, info]) {
    expect(bb.isOpen()).toBe(true);
    expect(bb.holder.querySelectorAll("[data-ks-mcp-fold]")).toHaveLength(0);
  }
});

test("markup the script does not know is left as bb drew it", async () => {
  mount();
  const bb = bbCard();
  const heading = bb.toggle.parentElement!;
  const div = document.createElement("div");
  heading.replaceWith(div);
  div.append(bb.toggle);
  const before = bb.holder.innerHTML;
  document.body.append(bb.holder);
  await observed();
  expect(bb.holder.innerHTML).toBe(before);
});

test("the heading carries the notice inside its button, and disposal removes every trace", async () => {
  const dispose = mount();
  const bb = bbCard({ open: false });
  const before = bb.holder.innerHTML;
  const source = document.createElement("span");
  source.setAttribute("data-ks-mcp-notice", "Needs sign-in");
  source.title = "Notion: Needs sign-in";
  document.body.append(bb.holder);
  bb.card.append(source);
  await observed();
  expect(noticeIn(bb.toggle)?.textContent).toBe("Needs sign-in");
  expect(noticeIn(bb.toggle)?.title).toBe("Notion: Needs sign-in");

  source.setAttribute("data-ks-mcp-notice", "2 unreachable");
  await observed();
  expect(noticeIn(bb.toggle)?.textContent).toBe("2 unreachable");
  source.setAttribute("data-ks-mcp-notice", "");
  await observed();
  expect(noticeIn(bb.toggle)).toBeNull();

  source.setAttribute("data-ks-mcp-notice", "Can't reach");
  await observed();
  dispose();
  source.remove();
  expect(bb.holder.innerHTML).toBe(before);
  expect(document.querySelector("[data-ks-mcp-fold-style]")).toBeNull();
  const later = bbCard();
  document.body.append(later.holder);
  await observed();
  expect(later.isOpen()).toBe(true);
});

const connection = (name: string, on = true) => ({ id: `mcpc_${name}`, name, on });
const signIn = { ok: false, reason: "needs_sign_in" };
const unreachable = { ok: false, reason: "unreachable" };

test("the notice says what is wrong in bb's words, and names each connection", () => {
  const two = [connection("Notion"), connection("Sentry")];
  const saying = (notion?: object, sentry?: object) =>
    noticeFor(two, (id) => (id === "mcpc_Notion" ? notion : sentry) as never);
  expect(saying({ ok: true }, undefined)).toBeNull();
  expect(saying(signIn, { ok: true })).toEqual({
    text: "Needs sign-in",
    title: "Notion: Needs sign-in",
  });
  expect(saying({ ok: true }, unreachable)?.text).toBe("Can't reach");
  expect(saying(signIn, signIn)?.text).toBe("2 need sign-in");
  expect(saying(unreachable, unreachable)?.text).toBe("2 unreachable");
  expect(saying(signIn, unreachable)).toEqual({
    text: "2 need attention",
    title: "Notion: Needs sign-in\nSentry: Can't reach",
  });
});

function renderSource(callRpc: (args: { method: string; input: unknown }) => Promise<unknown>) {
  const calls = mock(async (args: { method: string; input: unknown; outputSchema: never }) =>
    (args.outputSchema as { parse(value: unknown): unknown }).parse(await callRpc(args)),
  );
  const Source = ({ threadId }: { threadId: string }) =>
    createElement(
      QueryClientProvider,
      { client: queryClient },
      createElement(McpNoticeSource, { threadId }),
    );
  const render = (experiments: string[], threadId = "thr_1") =>
    renderSlot({ id: "source", component: Source } as never, { threadId } as never, {
      pluginId: "kitchen-sink",
      experiments,
      sdk: { plugins: { callRpc: calls as never } },
    });
  const tested = () =>
    calls.mock.calls
      .filter(([{ method }]) => method === "connections.test")
      .map(([{ input }]) => (input as { connection: string }).connection);
  return { calls, render, tested };
}

const notice = (slot: { container: HTMLElement }) =>
  slot.container.querySelector("[data-ks-mcp-notice]")?.getAttribute("data-ks-mcp-notice");

test("only connections that are on are tested, and a healthy one is not asked again", async () => {
  let sentryOn = true;
  const { render, tested } = renderSource(async ({ method, input }) => {
    if (method === "access.thread")
      return {
        connections: [connection("Exa"), connection("Sentry", sentryOn), connection("Off", false)],
      };
    return (input as { connection: string }).connection === "mcpc_Exa" ? { ok: true } : unreachable;
  });
  const first = render(["mcpGateway"]);
  await waitFor(() => expect(notice(first)).toBe("Can't reach"));
  expect(tested().sort()).toEqual(["mcpc_Exa", "mcpc_Sentry"]);
  first.unmount();

  const second = render(["mcpGateway"], "thr_2");
  await waitFor(() => expect(notice(second)).toBe("Can't reach"));
  await waitFor(() => expect(tested().filter((id) => id === "mcpc_Sentry")).toHaveLength(2));
  expect(tested().filter((id) => id === "mcpc_Exa")).toHaveLength(1);

  // Closing the section asks again: its switches may have changed.
  sentryOn = false;
  second.container
    .querySelector("[data-ks-mcp-notice]")!
    .dispatchEvent(new window.Event("ks-mcp-closed"));
  await waitFor(() => expect(notice(second)).toBe(""));
});

test("nothing is asked with bb's experiment off, and a refused or changed answer shows no notice", async () => {
  const off = renderSource(async () => ({ connections: [] }));
  const quiet = off.render([]);
  await new Promise((done) => setTimeout(done, 20));
  expect(off.calls).not.toHaveBeenCalled();
  quiet.unmount();

  const refused = renderSource(async ({ method }) => {
    if (method === "access.thread") return { connections: [connection("Exa")] };
    throw new Error("unknown method");
  });
  const slot = refused.render(["mcpGateway"]);
  await waitFor(() => expect(refused.tested()).toHaveLength(1));
  expect(notice(slot)).toBe("");
});
