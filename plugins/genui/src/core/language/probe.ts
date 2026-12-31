// Tries a spec's inputs the way a reader would, before the reader does: each
// slider and stepper at its ends, each toggle flipped, each option picked,
// lists emptied and filled, text cleared, each Set button pressed. A block
// that renders cleanly at its initial state can still fail on the first drag
// (`100 / $n` at `$n = 0`, a price table missing the option just picked);
// render_ui and check_ui report those so the agent fixes them before replying.
import type { Program } from "./ast";
import { componentSpec } from "../catalog";
import type { LoadedData } from "./data";
import { applyWatchers, evaluate } from "./evaluate";
import { finite, isBinding, isObject, listOf as list } from "../kit/fields";
import { walkNodes, type Diagnostic, type UiNode, type UiState, type Value } from "./types";

/** Interactions tried per block, as in Zeron's visual preflight. */
export const MAX_PROBES = 24;

/** Rating's star count when the spec gives none (ui/components/fieldLogic.ts). */
const RATING_MAX_DEFAULT = 5;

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

type ProbeEntry = [string, Value, string];
type MakeProbe = (value: Value, describe?: string) => ProbeEntry;
type ProbeHandler = (
  props: Readonly<Record<string, Value>>,
  current: Value,
  $: string,
  to: MakeProbe,
) => ProbeEntry[];

const pickOptions: ProbeHandler = (props, _current, $, to) =>
  list(props.options).map((option) =>
    to(optionValue(option), `picking ${show(optionValue(option))} for ${$}`),
  );

const emptyList: ProbeHandler = (_props, _current, $, to) => [to([], `removing every row of ${$}`)];

const PROBE_HANDLERS: Readonly<Partial<Record<UiNode["type"], ProbeHandler>>> = {
  Slider: (props, _current, _$, to) => {
    const min = finite(props.min) ?? 0;
    return [to(min), to(Math.max(min, finite(props.max) ?? 100))];
  },
  Stepper: (props, _current, _$, to) =>
    [finite(props.min), finite(props.max)]
      .filter((end): end is number => end !== null)
      .map((end) => to(end)),
  Rating: (props, _current, _$, to) => [
    to(0),
    to(Math.max(1, Math.round(finite(props.max) ?? RATING_MAX_DEFAULT))),
  ],
  Toggle: (_props, current, _$, to) => [to(current !== true)],
  Choice: pickOptions,
  Radio: pickOptions,
  Select: pickOptions,
  OptionCards: (props, current, $, to) => {
    const values = list(props.options).map(optionValue);
    if (Array.isArray(current))
      return [to([], `clearing ${$}`), to(values, `picking every option for ${$}`)];
    return values.map((value) => to(value, `picking ${show(value)} for ${$}`));
  },
  Swatches: (props, _current, $, to) =>
    list(props.colors).map((color) =>
      to(optionValue(color), `picking ${show(optionValue(color))} for ${$}`),
    ),
  Checklist: (props, _current, $, to) => [
    to([], `clearing ${$}`),
    to(list(props.options).map(optionValue), `checking every option for ${$}`),
  ],
  ListEditor: emptyList,
  EditableTable: emptyList,
};

function nodeProbes(node: UiNode): ProbeEntry[] {
  const props: Readonly<Record<string, Value>> = node.props;
  if (node.type === "Button") return setActions(props.action);
  const binding = isBinding(props.value) ? props.value : null;
  if (binding === null) return [];
  const $ = `$${binding.name}`;
  const to: MakeProbe = (value, describe = `setting ${$} to ${show(value)}`) => [
    binding.name,
    value,
    describe,
  ];
  const handler = PROBE_HANDLERS[node.type];
  if (handler !== undefined) return handler(props, binding.value, $, to);
  return componentSpec(node.type)?.formField === "typed" ? [to("", `clearing ${$}`)] : [];
}

function setActions(action: Value | undefined): [string, Value, string][] {
  return list(action).flatMap((item): [string, Value, string][] =>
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

/** An option is its own value, or an object's `value`. */
function optionValue(option: Value): Value {
  return isObject(option) && "value" in option
    ? ((option.value as Value | undefined) ?? null)
    : option;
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

function show(value: Value): string {
  const text = JSON.stringify(value) ?? "null";
  return text.length > 40 ? `${text.slice(0, 37)}...` : text;
}

function diagnosticKey(d: Diagnostic): string {
  return `${d.line}:${d.column}:${d.message}`;
}
