import { afterEach, expect, test } from "vite-plus/test";
import { installDom } from "./install-dom.ts";
import { failedRead, mountUnanswered } from "./unanswered.ts";

installDom();
afterEach(() => document.body.replaceChildren());

type Options = {
  rpc: Record<string, () => Promise<unknown>>;
  sdk: Record<string, Record<string, () => Promise<unknown>>>;
  realtimeConnectionState: string;
};

/** Stands in for the SDK's `renderSlot`: draws the markup a registration returns. */
function renderSlot(draw: (options: Options) => string, _props: object, options?: Options) {
  const container = document.createElement("div");
  container.innerHTML = draw(options!);
  document.body.append(container);
  return { container, behavior: { setRealtimeConnectionState: async () => {} } };
}
const mount = (html: string) => mountUnanswered(renderSlot, () => html, {});

test.each([
  ["<p>No rules yet.</p>"],
  ["<p>Ready. No runs yet.</p>"],
  ["<p>Nothing open.</p>"],
  ["<p>gh not authenticated</p>"],
  ["<kbd>Unbound</kbd>"],
  ["<span>Offline</span>"],
  ["<p>Couldn’t load projects</p>"],
  ["<p>State unavailable</p>"],
  ["<b>0</b>"],
  ["<b>0 open</b>"],
  ['<button aria-label="0 annotations"></button>'],
])("fails on %s", async (html) => {
  await expect(mount(html)).rejects.toThrow("Nothing has answered yet");
});

test("passes loading states and names that are always true", async () => {
  await mount(
    '<h1>Notes</h1><div class="animate-pulse" aria-label="Loading rules"></div><p>10 minutes</p>',
  );
});

test("reads neighbouring text nodes as one sentence", async () => {
  const draw = (...parts: string[]) => {
    const container = document.createElement("div");
    container.append(...parts);
    return { container, behavior: { setRealtimeConnectionState: async () => {} } };
  };
  await mountUnanswered(() => draw("exit ", "0"), {}, {});
  await expect(mountUnanswered(() => draw("0", " open"), {}, {})).rejects.toThrow('"0 open"');
});

test("reads a lazy screen rather than its fallback", async () => {
  const draw = (late: string) => {
    const container = document.createElement("div");
    container.textContent = "Loading";
    setTimeout(() => (container.innerHTML = late), 80);
    return { container, behavior: { setRealtimeConnectionState: async () => {} } };
  };
  await expect(
    mountUnanswered(() => draw("<main>No rules yet</main>"), {}, {}, { until: "main" }),
  ).rejects.toThrow("No rules yet");
});

test("holds every read, answers the given ones, and starts at connecting", async () => {
  let seen!: Options;
  const { container } = await mountUnanswered(
    renderSlot,
    (options: Options) => {
      seen = options;
      return "";
    },
    {},
    { rpc: { status: async () => "answered" }, sdk: { hosts: { list: async () => [] } } },
  );
  const settled = (read: Promise<unknown>) =>
    Promise.race([read, new Promise((resolve) => setTimeout(() => resolve("held"), 5))]);
  expect(seen.realtimeConnectionState).toBe("connecting");
  expect(await settled(seen.rpc["status"]!())).toBe("answered");
  expect(await settled(seen.rpc["listRules"]!())).toBe("held");
  expect(await settled(seen.sdk["hosts"]!["list"]!())).toEqual([]);
  expect(await settled(seen.sdk["hosts"]!["get"]!())).toBe("held");
  expect(await settled(seen.sdk["projects"]!["list"]!())).toBe("held");

  const read = seen.rpc["listRules"]!();
  container.remove();
  await expect(read).rejects.toThrow("is gone");
});

/** A screen with one read: "Loading", then "Failed" and a Retry that may forget the error. */
function draw(read: () => Promise<unknown>, forgets: boolean) {
  const container = document.createElement("div");
  document.body.append(container);
  const load = () =>
    void read().catch(() => (container.innerHTML = "<p>Load failed</p><button>Retry</button>"));
  container.addEventListener("click", () => {
    if (forgets) container.textContent = "Loading";
    load();
  });
  load();
  return container;
}

test("a retry must go back to loading while its read runs", async () => {
  const good = failedRead();
  await good.retry(draw(good.read, true));
  const bad = failedRead();
  await expect(bad.retry(draw(bad.read, false))).rejects.toThrow('"Load failed"');
});
