import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { InstructionFiles } from "@bb-plugins/instructions";
import { z } from "zod";

const MODEL = "gpt-6-luna";
const DEADLINE_MS = 20_000;
const MAX_ADVICE_CHARS = 12_000;
const MAX_SUMMARY_CHARS = 120;

/** What Account Pooler's `account-pool.v1.route` answers. */
const routeSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("unavailable") }),
  z.object({ kind: z.literal("routed"), baseUrl: z.url(), token: z.string().min(1) }),
]);

/** The stream events that carry text or end the reply early. Others are skipped. */
const eventSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("response.output_text.delta"), delta: z.string() }),
  z.object({ type: z.enum(["response.failed", "response.incomplete", "error"]) }),
]);

/** The advisor's whole reply when it found nothing to change. */
export const isApproval = (text: string) => /^[*_`"]*approved[*_`".!]*$/iu.test(text.trim());

/** One line of plain text from Markdown: its first line that says something. */
export function firstLine(markdown: string): string {
  const line =
    markdown
      .split("\n")
      .map((text) => text.replace(/^[\s#>*+-]+|[*_`]+/gu, "").trim())
      .find((text) => text !== "" && !isApproval(text)) ?? "";
  return line.length > MAX_SUMMARY_CHARS
    ? `${line.slice(0, MAX_SUMMARY_CHARS - 1).trimEnd()}…`
    : line;
}

/** The text of a Responses API event stream. */
function streamedText(body: string): string {
  let text = "";
  for (const line of body.split("\n")) {
    if (!line.startsWith("data:")) continue;
    const data = line.slice(5).trim();
    if (data === "" || data === "[DONE]") continue;
    const event = eventSchema.safeParse(JSON.parse(data));
    if (!event.success) continue;
    if (event.data.type !== "response.output_text.delta") throw new Error(event.data.type);
    text += event.data.delta;
  }
  return text;
}

/**
 * Sums up advice in one line with GPT-6 Luna, through Account Pooler's route for plugins. Its
 * token stays in this server: a route that names another origin is refused. Falls back to the
 * advice's own first line when the pool or the model can't answer.
 */
export function createSummarizer(
  bb: Pick<BbPluginApi, "sdk" | "server" | "log">,
  files: InstructionFiles,
) {
  async function luna(advice: string): Promise<string> {
    const signal = AbortSignal.timeout(DEADLINE_MS);
    const route = await bb.sdk.plugins.callRpc({
      pluginId: "account-pool",
      method: "account-pool.v1.route",
      input: { api: "openai-codex-responses" },
      outputSchema: routeSchema,
      signal,
    });
    if (route.kind === "unavailable") throw new Error("Account Pooler has no Codex route");
    if (new URL(route.baseUrl).origin !== new URL(bb.server.loopbackBaseUrl).origin)
      throw new Error("Account Pooler named another server");
    const response = await fetch(`${route.baseUrl.replace(/\/$/u, "")}/responses`, {
      method: "POST",
      headers: { authorization: `Bearer ${route.token}`, "content-type": "application/json" },
      body: JSON.stringify({
        model: MODEL,
        instructions: files.read("summary"),
        input: [
          {
            role: "user",
            content: [{ type: "input_text", text: advice.slice(0, MAX_ADVICE_CHARS) }],
          },
        ],
        reasoning: { effort: "low" },
        store: false,
        stream: true,
      }),
      redirect: "error",
      signal,
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return streamedText(await response.text());
  }

  /** One line on `advice`, or null when the model finds that it asks for nothing. */
  return async (advice: string): Promise<string | null> => {
    try {
      const text = await luna(advice);
      if (isApproval(text)) return null;
      const line = firstLine(text);
      if (line !== "") return line;
    } catch (error) {
      bb.log.warn(`advice not summarized: ${String(error)}`);
    }
    return firstLine(advice);
  };
}
