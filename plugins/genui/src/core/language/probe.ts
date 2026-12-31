// Tries a spec's inputs the way a reader would, before the reader does: each
// slider and stepper at its ends, each toggle flipped, each option picked,
// lists emptied and filled, text cleared, each Set button pressed. A block
// that renders cleanly at its initial state can still fail on the first drag
// (`100 / $n` at `$n = 0`, a price table missing the option just picked);
// render_ui and check_ui report those so the agent fixes them before replying.
import type { Program } from "./ast";
import { componentSpec } from "../catalog";
import { show } from "../components/inputs/rules";
import type { ProbeEntry } from "../components/rules";
import { rulesOf } from "../rules";
import type { LoadedData } from "./data";
import { evaluate } from "./evaluate";
import { isBinding, isObject, listOf as list } from "../kit/fields";
import { walkNodes, type Diagnostic, type UiNode, type UiState, type Value } from "./types";
import { applyWatchers } from "./watch";

/** Interactions tried per block, as in Zeron's visual preflight. */
export const MAX_PROBES = 24;

export interface Probe {
  /** State name without the `$`. */
  readonly name: string;
  readonly value: Value;
  /** How the reader gets there, e.g. `setting $n to 0`. */
  readonly describe: string;
}

export interface ProbeFailure {
  readonly probe: Probe;
  /** Errors this interaction causes that the initial render doesn't have. */
  readonly diagnostics: readonly Diagnostic[];
}

export interface ProbeReport {
  /** Interactions tried, at most MAX_PROBES. */
  readonly tried: number;
  readonly failures: readonly ProbeFailure[];
  /** Evaluated interaction states, for checking resources revealed by inputs. */
  readonly interactionRoots: readonly (readonly UiNode[])[];
  /** Local (bb-plugins): what each of interactionRoots did, in the same order, by field name only ("changing $more"). */
  readonly interactions: readonly string[];
}

/**
 * Evaluates `program` once per interaction its inputs offer, each from
 * `state`, and returns the errors each one adds to `initial` (the evaluation
 * at `state`).
 */
export function probeInteractions(
  program: Program,
  state: UiState,
  initial: { readonly roots: readonly UiNode[]; readonly diagnostics: readonly Diagnostic[] },
  data?: ReadonlyMap<string, LoadedData>,
): ProbeReport {
  const baseline = new Set(initial.diagnostics.map(diagnosticKey));
  const probes = interactions(initial.roots, state).slice(0, MAX_PROBES);
  const failures: ProbeFailure[] = [];
  const interactionRoots: (readonly UiNode[])[] = [];
  const described: string[] = [];
  for (const probe of probes) {
    described.push(probeLabel(probe));
    const watched = applyWatchers(program, state, { ...state, [probe.name]: probe.value }, data);
    const { roots, diagnostics } = evaluate(program, watched.state, data);
    interactionRoots.push(roots);
    const allDiagnostics = [...watched.diagnostics, ...diagnostics];
    const added = allDiagnostics.filter(
      (d) => d.severity === "error" && !baseline.has(diagnosticKey(d)),
    );
    if (added.length > 0) failures.push({ probe, diagnostics: added });
  }
  return { tried: probes.length, failures, interactionRoots, interactions: described };
}

/** The distinct interactions the inputs in `roots` offer, minus ones that change nothing. */
export function interactions(roots: readonly UiNode[], state: UiState): Probe[] {
  const probes: Probe[] = [];
  const seen = new Set<string>();
  const add = (name: string, value: Value, describe: string) => {
    const key = `${name}=${JSON.stringify(value)}`;
    if (seen.has(key) || JSON.stringify(state[name] ?? null) === JSON.stringify(value)) return;
    seen.add(key);
    probes.push({ name, value, describe });
  };
  walkNodes(roots, (node) => {
    for (const [name, value, describe] of nodeProbes(node)) add(name, value, describe);
  });
  return probes;
}

function nodeProbes(node: UiNode): readonly ProbeEntry[] {
  const props: Readonly<Record<string, Value>> = node.props;
  if (node.type === "Button") return setActions(props.action);
  const binding = isBinding(props.value) ? props.value : null;
  if (binding === null) return [];
  const $ = `$${binding.name}`;
  const probes = rulesOf(node.type)?.probes;
  if (probes !== undefined)
    return probes({
      props,
      current: binding.value,
      $,
      to: (value, describe = `setting ${$} to ${show(value)}`) => [binding.name, value, describe],
    });
  return componentSpec(node.type)?.formField === "typed"
    ? [[binding.name, "", `clearing ${$}`]]
    : [];
}

function setActions(action: Value | undefined): ProbeEntry[] {
  return list(action).flatMap((item): ProbeEntry[] =>
    isObject(item) && item.kind === "action" && item.type === "set" && typeof item.name === "string"
      ? [
          [
            item.name,
            (item.value as Value | undefined) ?? null,
            `pressing a button that sets $${item.name} to ${show((item.value as Value | undefined) ?? null)}`,
          ],
        ]
      : [],
  );
}

/**
 * Local (bb-plugins): an interaction named by the field it changes, never the
 * value it sets, for diagnostics that quote it (the Agent components' check).
 */
function probeLabel(probe: { readonly name: string; readonly describe: string }): string {
  const name = probe.name.length > 30 ? `${probe.name.slice(0, 29)}…` : probe.name;
  return probe.describe.startsWith("pressing")
    ? `pressing a button that sets $${name}`
    : `changing $${name}`;
}

function diagnosticKey(d: Diagnostic): string {
  return `${d.line}:${d.column}:${d.message}`;
}
