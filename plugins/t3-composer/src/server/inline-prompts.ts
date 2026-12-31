import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { Context, Effect, Layer } from "effect";
import { Bb } from "./bb";

/** A prompt is sent whole with each message; anything larger belongs in a skill the agent loads. */
const MAX_PROMPT_BYTES = 32 * 1024;
const SKILL_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/u;
const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/u;
const INLINE_KEY = /^inline:[ \t]*true[ \t]*$/mu;

/** The body of a SKILL.md marked `inline: true`, or null when the file is not an inline prompt. */
export function parseInlinePrompt(source: string): string | null {
  const match = FRONTMATTER.exec(source);
  if (!match || !INLINE_KEY.test(match[1] ?? "")) return null;
  const body = source.slice(match[0].length).trim();
  return body.length > 0 ? body : null;
}

/**
 * Inline prompts among bb's user-tier skills, by directory name, which is the skill's name there.
 * bb publishes those skills into its data directory on this server, so every client and checkout
 * host sees the same prompts.
 */
export class InlinePrompts extends Context.Service<
  InlinePrompts,
  {
    readonly names: Effect.Effect<string[]>;
    /** The prompt's text, or null when no inline prompt has that name. */
    readonly read: (name: string) => Effect.Effect<string | null>;
  }
>()("t3-composer/server/InlinePrompts") {
  static readonly layer = Layer.effect(
    InlinePrompts,
    Effect.gen(function* () {
      const bb = yield* Bb;
      const skillsDir = () => path.join(bb.server.experimental_dataDir, "skills");

      const read = Effect.fnUntraced(function* (name: string) {
        if (!SKILL_NAME.test(name)) return null;
        const source = yield* Effect.tryPromise(() =>
          readFile(path.join(skillsDir(), name, "SKILL.md")),
        ).pipe(Effect.orElseSucceed(() => null));
        if (source === null || source.length > MAX_PROMPT_BYTES) return null;
        return parseInlinePrompt(source.toString("utf8"));
      });

      const names = Effect.gen(function* () {
        const entries = yield* Effect.tryPromise(() => readdir(skillsDir())).pipe(
          Effect.orElseSucceed((): string[] => []),
        );
        const inline = yield* Effect.filter(
          entries,
          (name) => read(name).pipe(Effect.map((body) => body !== null)),
          { concurrency: "unbounded" },
        );
        return inline.sort((left, right) => left.localeCompare(right));
      });

      return InlinePrompts.of({ names, read });
    }),
  );
}
