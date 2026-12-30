import { readFileSync } from "node:fs";
import { afterEach, describe, expect, test, vi } from "vite-plus/test";
import { instructionFiles } from "@bb-plugins/instructions";
import { createSummarizer, firstLine, isApproval } from "../src/server/summary.ts";

const SERVER = "http://127.0.0.1:38886";
const files = instructionFiles(import.meta.url);

function summarizer(route: unknown = { kind: "routed", baseUrl: `${SERVER}/pool`, token: "t" }) {
  const warn = vi.fn();
  const summarize = createSummarizer(
    {
      sdk: { plugins: { callRpc: async () => route } },
      server: { loopbackBaseUrl: SERVER },
      log: { warn },
    } as never,
    files,
  );
  return { summarize, warn };
}

/** Answers the model call with a stream of `events`, and records the request. */
function luna(events: unknown[], status = 200) {
  const requests: { url: string; init: RequestInit }[] = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    requests.push({ url, init });
    const body = events.map((event) => `event: x\ndata: ${JSON.stringify(event)}\n\n`).join("");
    return new Response(`${body}data: [DONE]\n\n`, { status });
  });
  return requests;
}
const says = (...deltas: string[]) =>
  deltas.map((delta) => ({ type: "response.output_text.delta", delta }));

afterEach(() => vi.unstubAllGlobals());

test.each(["Approved", "approved.", "**Approved**", "`Approved`", "\nApproved!\n"])(
  "%j is an approval",
  (text) => expect(isApproval(text)).toBe(true),
);
test.each(["Approved, but cover the retry path", "Not approved", "", "Approved\n\nOne more thing"])(
  "%j is not an approval",
  (text) => expect(isApproval(text)).toBe(false),
);

test("the first line drops Markdown and stays short", () => {
  expect(firstLine("\n## Cover the `retry` path\n\nIt matters.")).toBe("Cover the retry path");
  expect(firstLine("- **Stop** here")).toBe("Stop here");
  const long = firstLine("word ".repeat(100));
  expect(long.length).toBeLessThanOrEqual(120);
  expect(long.endsWith("…")).toBe(true);
});

describe("a summary", () => {
  test("comes from GPT-6 Luna through Account Pooler", async () => {
    const requests = luna([{ type: "response.created" }, ...says("Cover the ", "retry path")]);
    const { summarize, warn } = summarizer();
    expect(await summarize("Long advice.")).toBe("Cover the retry path");
    expect(warn).not.toHaveBeenCalled();
    const [{ url, init }] = requests as [(typeof requests)[number]];
    expect(url).toBe(`${SERVER}/pool/responses`);
    expect(init.headers).toMatchObject({ authorization: "Bearer t" });
    expect(JSON.parse(String(init.body))).toMatchObject({
      model: "gpt-6-luna",
      store: false,
      instructions: readFileSync(
        new URL("../instructions/summary.md", import.meta.url),
        "utf8",
      ).trim(),
    });
  });

  test("is null when the model finds that the advice asks for nothing", async () => {
    luna(says("Approved"));
    expect(await summarizer().summarize("All good, ship it.")).toBeNull();
  });

  test("is the advice's first line when no model can answer", async () => {
    const requests = luna(says("unused"));
    const { summarize, warn } = summarizer({ kind: "unavailable" });
    expect(await summarize("# Cover the retry path\n\nMore.")).toBe("Cover the retry path");
    expect(requests).toEqual([]);
    expect(warn).toHaveBeenCalledOnce();
  });

  test("is the advice's first line when the model's answer breaks off or fails", async () => {
    luna([...says("Cover"), { type: "response.failed" }]);
    expect(await summarizer().summarize("Use the lock.")).toBe("Use the lock.");
    luna([], 429);
    expect(await summarizer().summarize("Use the lock.")).toBe("Use the lock.");
  });

  test("never sends the pool's token to another server", async () => {
    const requests = luna(says("unused"));
    const { summarize } = summarizer({
      kind: "routed",
      baseUrl: "https://example.com/pool",
      token: "t",
    });
    expect(await summarize("Use the lock.")).toBe("Use the lock.");
    expect(requests).toEqual([]);
  });
});
