/** Settings of `renderSlot` this helper fills; everything else passes through. */
type SlotOptions = Record<string, unknown> & {
  rpc?: object;
  sdk?: object;
  /** Selector for the screen itself, when a `lazy()` import shows a fallback before it. */
  until?: string;
};

type MountedSlot = {
  container: Element;
  behavior: { setRealtimeConnectionState(state: "connecting"): Promise<void> };
};

/** Words that state a result. A screen that shows one before its data arrived is guessing. */
const CLAIMS = [
  /(?:^|[.!?·]\s+)No\s/,
  /\bnothing\b/i,
  /\bnot (?:found|authenticated|connected|signed in|set|installed|available)\b/i,
  /\bunbound\b/i,
  /\boffline\b/i,
  /\bdisconnected\b/i,
  /\breconnecting\b/i,
  /\b(?:couldn['’]t|could not|can['’]t reach)\b/i,
  /\bunavailable\b/i,
  /\bfailed\b/i,
  /^0(?:\s|$)/,
];

type Read = () => Promise<never>;

/** Reads that answer nothing while the screen is up, then fail so no cache waits on them. */
function holdReads() {
  const waiting = new Set<(cause: Error) => void>();
  let released = false;
  const gone = () => new Error("The screen this read was held for is gone.");
  const read: Read = () =>
    released
      ? Promise.reject(gone())
      : new Promise((_resolve, reject) => {
          waiting.add(reject);
        });
  /** Requests can be shared through module state, which outlives the test that made them. */
  const releaseAfter = (container: Element) => {
    const timer = setInterval(() => {
      if (container.isConnected) return;
      clearInterval(timer);
      released = true;
      for (const reject of waiting) reject(gone());
    }, 5);
    // A test that never removes its slot must not keep the process alive.
    (timer as { unref?: () => void }).unref?.();
  };
  return { read, releaseAfter };
}

/** `provided`, with a held read in place of every method it lacks. */
function holdMissing(provided: object | undefined, read: Read): object {
  return new Proxy(provided ?? {}, { get: (target, key) => Reflect.get(target, key) ?? read });
}

/** The same for `useSdk()`, whose methods sit one level down in areas. */
function holdSdk(provided: object | undefined, read: Read): object {
  return new Proxy(provided ?? {}, {
    get(target, key) {
      const given: unknown = Reflect.get(target, key);
      if (typeof given === "function") return given;
      // The one call on the client itself, and not a read.
      if (key === "subscribe") return () => () => {};
      return holdMissing(given as object | undefined, read);
    },
  });
}

async function until(met: () => boolean, failure: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!met()) {
    if (Date.now() > deadline) throw new Error(failure);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 50));

/** Each run of text and each label a person can see or have read out. */
function statedText(container: Element): string[] {
  const texts: string[] = [];
  const visit = (element: Element) => {
    if (element.nodeName === "STYLE" || element.nodeName === "SCRIPT") return;
    for (const name of ["aria-label", "title"]) texts.push(element.getAttribute(name) ?? "");
    // React draws `exit {code}` as two text nodes; read them as the one sentence they are.
    let run = "";
    for (const node of element.childNodes) {
      if (node.nodeType === node.TEXT_NODE) run += node.textContent;
      else if (node.nodeType === node.ELEMENT_NODE) {
        texts.push(run);
        run = "";
        visit(node as Element);
      }
    }
    texts.push(run);
  };
  visit(container);
  return texts.map((text) => text.replace(/\s+/g, " ").trim()).filter(Boolean);
}

function claimsOf(container: Element): string[] {
  return statedText(container).filter((text) => CLAIMS.some((claim) => claim.test(text)));
}

function expectNoClaims(container: Element, reason: string): void {
  const claims = claimsOf(container);
  if (claims.length === 0) return;
  throw new Error(
    `${reason}, but the screen says: ${claims.map((text) => JSON.stringify(text)).join(", ")}. Draw a Skeleton from @bb-plugins/ui/skeleton until the read answers.`,
  );
}

/**
 * Mount a plugin's page, tab or card as it looks before anything has answered:
 * every RPC, `useSdk()` call and `fetch` held open and the connection at
 * `connecting`. Throws when the text claims something ("No rules yet", "not
 * found", "Offline", a bare 0), and returns the slot for further checks.
 *
 * To cover another plugin, add `"@bb-plugins/testing": "workspace:*"` to its
 * devDependencies and one test (in the Node environment, call `installDom()` first):
 *
 *   test("the page claims nothing before its data arrives", async () => {
 *     const app = await loadPluginApp(() => import("./app.tsx"));
 *     const page = app.navPanels[0]!; // or .tabs, .settingsSections, .threadContextCardRows, …
 *     const slot = await mountUnanswered(renderSlot, page, { subPath: "" });
 *     expect(slot.container.querySelector(".animate-pulse")).not.toBeNull();
 *   });
 *
 * Keep that last line: without it a screen that draws nothing also passes. The
 * composer's prompt stack is the exception, where nothing is the right wait.
 *
 * A page behind `lazy()` shows its fallback first. Name the real page's root with
 * `{ until: "[data-review-inbox]" }`, or only the fallback gets read.
 *
 * The fourth argument takes `renderSlot`'s options. Handlers given in `rpc` or
 * `sdk` do answer, which is how to test one late read after an earlier one.
 * Every held read fails once the test's `cleanup()` removes the slot.
 * `renderSlot` is passed in so a plugin pinned to another SDK version uses its own.
 */
export async function mountUnanswered<Slot extends MountedSlot>(
  renderSlot: (registration: never, props: never, options?: never) => Slot,
  registration: object,
  props: object,
  { until: root, ...options }: SlotOptions = {},
): Promise<Slot> {
  const realFetch = globalThis.fetch;
  const { read, releaseAfter } = holdReads();
  globalThis.fetch = read as unknown as typeof fetch;
  try {
    const slot = renderSlot(
      registration as never,
      props as never,
      {
        sidebarThreads: { status: "loading" },
        providers: { status: "loading" },
        environmentProviders: { status: "loading" },
        ...options,
        realtimeConnectionState: "connecting",
        rpc: holdMissing(options.rpc, read),
        sdk: holdSdk(options.sdk, read),
      } as never,
    );
    releaseAfter(slot.container);
    if (root !== undefined) {
      await until(
        () => slot.container.querySelector(root) !== null,
        `${root} never appeared, so nothing was read.`,
      );
    }
    // Long enough for effects, resolved handlers and the renders they cause.
    await settle();
    await slot.behavior.setRealtimeConnectionState("connecting");

    expectNoClaims(slot.container, "Nothing has answered yet");
    return slot;
  } finally {
    globalThis.fetch = realFetch;
  }
}

/**
 * A read that fails until its Retry is pressed and is held open after that, to
 * check that the screen goes back to loading instead of keeping the error:
 *
 *   const { read, retry } = failedRead();
 *   const slot = renderSlot(page, { subPath: "" }, { rpc: { listRules: read } });
 *   await retry(slot.container);
 *
 * `retry` waits for the button, and throws when nothing said the read failed or
 * when anything still does once it runs again. `name` picks the button by a part
 * of its text or label.
 */
export function failedRead() {
  const { read: hold, releaseAfter } = holdReads();
  let held = false;
  const read: Read = () => (held ? hold() : Promise.reject(new Error("The read failed.")));
  const retry = async (container: Element, name = "Retry"): Promise<void> => {
    const find = () =>
      [...container.querySelectorAll("button")].find((button) =>
        `${button.textContent} ${button.getAttribute("aria-label")}`.includes(name),
      );
    await until(() => find() !== undefined, `No ${name} button appeared.`);
    if (claimsOf(container).length === 0) throw new Error("Nothing says that the read failed.");
    held = true;
    releaseAfter(container);
    find()?.click();
    await settle();
    expectNoClaims(container, "The read is running again");
  };
  return { read, retry };
}
