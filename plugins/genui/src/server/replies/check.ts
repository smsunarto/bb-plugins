// What render_ui and check_ui tell the agent about one ```ui block before the
// user sees it.
import { Effect } from "effect";
import {
  collectLoads,
  compile,
  dataKey,
  evaluate,
  formatDiagnostics,
  initialState,
  probeInteractions,
} from "../../core/language";
import type { UiNode } from "../../core/language/types";
import {
  agentProblems,
  linkedImages,
  localImages,
  localVideos,
  projectProblems,
} from "../../core/markdown";
import { FILE_READS, rootsMarkdown } from "./markdown";
import type { BlockChecks, MediaCheck } from "./readers";

export interface CheckedBlock {
  readonly ok: boolean;
  readonly report: string;
  /** What a passing block's compile corrected, so the agent learns the right form. */
  readonly warnings?: string;
}

/** Each of `paths` (once) that `check` can't load, as `path: error`; none without a check. */
const mediaProblems = (
  paths: readonly string[],
  check: MediaCheck | undefined,
): Effect.Effect<string[]> =>
  check === undefined
    ? Effect.succeed([])
    : Effect.map(
        // A few at a time: one slow host shouldn't hold up the rest, nor many large files load at once.
        Effect.forEach(
          new Set(paths),
          (path) =>
            Effect.map(check(path), (result) => (result.ok ? [] : [`${path}: ${result.error}`])),
          { concurrency: 4 },
        ),
        (problems) => problems.flat(),
      );

/** Web images load over https only. */
const httpsOnly =
  (check: MediaCheck): MediaCheck =>
  (url) =>
    /^http:/i.test(url)
      ? Effect.succeed({ ok: false, error: "only https:// images load; use an https link" })
      : check(url);

/**
 * Local (bb-plugins): the Agent components' reader errors, at first render and
 * after each interaction tried, the latter named by the interaction.
 */
function agentCheck(
  roots: readonly UiNode[],
  probed: ReturnType<typeof probeInteractions>,
): string[] {
  const initial = agentProblems(roots);
  return [
    ...initial,
    ...probed.interactionRoots.flatMap((after, index) => {
      const added = agentProblems(after).filter((problem) => !initial.includes(problem));
      return added.length === 0
        ? []
        : [`After ${probed.interactions[index]}:\n${added.join("\n")}`];
    }),
  ];
}

/**
 * Why the block fails to compile, which files Load and Snippet can't read,
 * which images don't load, evaluation errors, the errors its inputs cause once
 * used (each slider end, toggle, option...), and otherwise the text version of
 * what the user will see.
 */
export const checkSpec = Effect.fnUntraced(function* (
  spec: string,
  readers: BlockChecks,
): Effect.fn.Return<CheckedBlock> {
  const compiled = compile(spec);
  if (compiled.program === null) {
    return {
      ok: false,
      report: `The block does not compile:\n${formatDiagnostics(compiled.diagnostics)}`,
    };
  }
  const loaded = yield* Effect.forEach(
    collectLoads(compiled.program),
    (request) => Effect.map(readers.load(request), (result) => ({ request, result })),
    FILE_READS,
  );
  const data = new Map(loaded.map(({ request, result }) => [dataKey(request), result]));
  const state = initialState(compiled.program, data);
  const initial = evaluate(compiled.program, state, data);
  const { roots, diagnostics } = initial;
  const probed = probeInteractions(compiled.program, state, initial, data);
  const shown = [roots, ...probed.interactionRoots];
  const problems = [
    ...(yield* mediaProblems(shown.flatMap(localImages), readers.image)),
    ...(yield* mediaProblems(
      shown.flatMap(linkedImages),
      readers.linkedImage && httpsOnly(readers.linkedImage),
    )),
    ...(yield* mediaProblems(shown.flatMap(localVideos), readers.video)),
    ...loaded.flatMap(({ request, result }) =>
      result.ok ? [] : [`${request.path}: ${result.error}`],
    ),
    ...(diagnostics.length > 0 ? [formatDiagnostics(diagnostics)] : []),
    ...projectProblems(roots),
    ...agentCheck(roots, probed),
    ...probed.failures.map(
      ({ probe, diagnostics }) => `After ${probe.describe}:\n${formatDiagnostics(diagnostics)}`,
    ),
  ];
  const preview = `Text version of what the user will see:\n\n${yield* rootsMarkdown(roots, readers)}`;
  if (problems.length > 0)
    return { ok: false, report: `Fix before replying:\n${problems.join("\n")}\n\n${preview}` };
  const tried =
    probed.tried === 0 ? "" : ` Tried ${probed.tried} interaction${probed.tried === 1 ? "" : "s"}.`;
  const corrected = compiled.diagnostics.filter((diagnostic) => diagnostic.severity === "warning");
  const warnings =
    corrected.length === 0
      ? ""
      : `It renders, with these warnings; write it that way next time:\n${formatDiagnostics(corrected)}`;
  return {
    ok: true,
    report: `No errors.${tried} ${warnings && `${warnings}\n\n`}${preview}`,
    warnings,
  };
});
