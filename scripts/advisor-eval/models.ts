/** Runs an advisor in a sandbox through the CLI that serves its model. */
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { z } from "zod";

const DEADLINE_MS = 15 * 60_000;

export interface Request {
  model: string;
  effort: string;
  instructions: string;
  request: string;
  cwd: string;
  env: Record<string, string>;
}
export interface Answer {
  reply: string;
  /** Tokens read and written over the whole review. */
  tokens: { input: number; output: number };
}

const usage = z.object({ input_tokens: z.number(), output_tokens: z.number() });
const agyResult = z.object({
  conversation_id: z.uuid(),
  status: z.literal("SUCCESS"),
  response: z.string(),
  usage,
});
const claudeResult = z.object({
  is_error: z.literal(false),
  result: z.string(),
  usage: usage.extend({
    cache_creation_input_tokens: z.number(),
    cache_read_input_tokens: z.number(),
  }),
});

const program = (model: string) => {
  if (model.startsWith("claude-")) return "claude";
  if (model.startsWith("gemini-")) return "agy";
  throw new Error(`No CLI for ${model}. Use a claude- or gemini- model, or prepare and grade.`);
};

export const version = (model: string) =>
  execFileSync(program(model), ["--version"], { encoding: "utf8" }).trim();

/** Runs a CLI to its end and returns what it printed. */
async function call(command: string, args: string[], { cwd, env }: Request): Promise<string> {
  const { HOME, USER, LANG } = process.env;
  const running = promisify(execFile)(command, args, {
    cwd,
    env: { HOME, USER, LANG, ...env },
    timeout: DEADLINE_MS,
    maxBuffer: 64 * 1024 * 1024,
  });
  running.child.stdin?.end();
  return (await running).stdout;
}

/** Antigravity gets its instructions in front of the first message, as from bb. */
async function antigravity(request: Request): Promise<Answer> {
  const { instructions, model, effort, cwd } = request;
  const message = `<system_instructions>\n${instructions}\n</system_instructions>\n\n${request.request}`;
  const args = ["--no-server", "--settings", JSON.stringify({ trustedWorkspaces: [cwd] })];
  args.push("--model", model, "--effort", effort, "--dangerously-skip-permissions");
  const raw = await call("agy", [...args, "--output-format", "json", "-p", message], request);
  const { conversation_id, response, usage: used } = agyResult.parse(JSON.parse(raw));
  // Print sessions are kept. This one is only ours.
  await call("agy", ["conversations", "clean", "--yes", conversation_id], request);
  return { reply: response, tokens: { input: used.input_tokens, output: used.output_tokens } };
}

async function claude(request: Request): Promise<Answer> {
  const { instructions, model, effort } = request;
  const args = ["-p", request.request, "--append-system-prompt", instructions, "--model", model];
  args.push("--effort", effort, "--permission-mode", "bypassPermissions");
  const raw = await call("claude", [...args, "--output-format", "json"], request);
  const { result, usage: used } = claudeResult.parse(JSON.parse(raw));
  const input = used.input_tokens + used.cache_creation_input_tokens + used.cache_read_input_tokens;
  return { reply: result, tokens: { input, output: used.output_tokens } };
}

export const advise = (request: Request) =>
  program(request.model) === "agy" ? antigravity(request) : claude(request);
