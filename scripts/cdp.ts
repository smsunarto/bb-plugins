/**
 * The DevTools Protocol page an agent-browser session shows, for scripts that
 * need more than agent-browser's own commands (phone-shot, ui-font).
 */

export function run(cmd: string[], env?: Record<string, string>): string {
  const result = Bun.spawnSync(cmd, { env: { ...process.env, ...env }, stderr: "pipe" });
  if (result.exitCode !== 0) {
    throw new Error(`${cmd.join(" ")} failed (${result.exitCode}):\n${result.stderr.toString()}`);
  }
  return result.stdout.toString().trim();
}

/** Runs an agent-browser command on a session and returns its output. */
export function browser(session: string, ...cmd: string[]): string {
  // agent-browser prints a Chrome-version warning before some results.
  const lines = run(["agent-browser", "--session", session, ...cmd]).split("\n");
  return lines
    .filter((line) => !line.startsWith("⚠"))
    .join("\n")
    .trim();
}

/** A minimal DevTools Protocol client for one page target. */
export async function connect(wsUrl: string) {
  const ws = new WebSocket(wsUrl);
  await new Promise<void>((done, fail) => {
    ws.addEventListener("open", () => done(), { once: true });
    ws.addEventListener("error", () => fail(new Error(`Cannot open ${wsUrl}`)), { once: true });
  });
  let nextId = 0;
  const pending = new Map<number, { done: (v: any) => void; fail: (e: Error) => void }>();
  ws.addEventListener("message", (event) => {
    const message = JSON.parse(String(event.data));
    const waiter = pending.get(message.id);
    if (!waiter) return;
    pending.delete(message.id);
    if (message.error) waiter.fail(new Error(`${message.error.message} (${message.error.code})`));
    else waiter.done(message.result);
  });
  return {
    send(method: string, params: object = {}): Promise<any> {
      const id = ++nextId;
      ws.send(JSON.stringify({ id, method, params }));
      return new Promise((done, fail) => pending.set(id, { done, fail }));
    },
    close: () => ws.close(),
    onClose: (listener: () => void) => ws.addEventListener("close", listener),
  };
}

export type Cdp = Awaited<ReturnType<typeof connect>>;

/** The DevTools WebSocket URL of the page the session currently shows. */
export async function pageTarget(session: string): Promise<string> {
  const browserWs = browser(session, "get", "cdp-url");
  const pageUrl = browser(session, "get", "url");
  const http = browserWs.replace(/^ws/, "http").replace(/\/devtools\/browser\/.*$/, "");
  const targets: Array<{ type: string; url: string; webSocketDebuggerUrl: string }> = await (
    await fetch(`${http}/json/list`)
  ).json();
  const page = targets.find((t) => t.type === "page" && t.url === pageUrl);
  if (!page) throw new Error(`No page target at ${pageUrl} in session ${session}`);
  return page.webSocketDebuggerUrl;
}
