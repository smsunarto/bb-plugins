// How a component is declared in its group's catalog.ts, and the params several
// components share.

// The component catalog: the only components, actions and functions a UI
// spec may use. The validator checks specs against it, the renderer draws it,
// and the agent instructions are generated from it, so all three stay in
// lockstep.

export type ParamKind =
  /** Any scalar; numbers and booleans are converted with String(). */
  | "string"
  /** Markdown text. */
  | "text"
  | "number"
  | "boolean"
  /** One of `values`. */
  | "enum"
  /** Children: a node, string, number, null/false (dropped), or a nested list of those. Normalized to UiNode[]. */
  | "nodes"
  /** Any list. */
  | "list"
  /** `number[]`, or an object of series name → `number[]`. */
  | "series"
  /** A `$state` reference (two-way binding). Must be written literally as `$name`. */
  | "binding"
  /** An action call or a list of action calls. Normalized to Action[]. */
  | "actions"
  /**
   * A value, or a function the renderer calls for it (an arrow `t => ...`,
   * or a named function passed by name). Arrives as the value, or as a
   * FunctionValue.
   */
  | "function"
  /** Any value. */
  | "any";

/** What a bound `$state` must hold. `null` always fits: it means "empty". */
export type StateKind = "text" | "number" | "boolean" | "scalar" | "list";

export interface ParamSpec {
  readonly name: string;
  readonly kind: ParamKind;
  /** Optional params may be omitted or passed as `null`. */
  readonly optional?: boolean;
  /** Required param that may also be `null`. */
  readonly nullable?: boolean;
  /** Allowed literals for `enum`. */
  readonly values?: readonly string[];
  /** For `binding`: the state's required type, checked at compile and evaluation time. */
  readonly holds?: StateKind;
  /**
   * A file the host reads before the UI runs, so it has to be a plain string;
   * the call that shows how, for the error that says so.
   */
  readonly file?: string;
  /**
   * Accepted so replies written before it was retired still render, and
   * ignored: left out of every signature, so no prompt teaches it.
   */
  readonly legacy?: true;
  /**
   * Left out of the signatures because the reference states it once, in a
   * line, for every component that takes it (`source:`).
   */
  readonly unlisted?: true;
}

export interface ComponentSpec {
  readonly params: readonly ParamSpec[];
  /** Guidance for the agent instructions, only where the signature alone would mislead. */
  readonly summary?: string;
}

/** Instruction-prompt grouping; one line per group. */
export type ComponentGroup =
  | "Layout"
  | "Content"
  | "Media"
  | "Data"
  | "Inputs"
  | "Widgets"
  | "Project"
  | "Dev"
  | "Manage"
  | "Evidence"
  | "Agent";

export interface CatalogComponentSpec extends ComponentSpec {
  readonly group: ComponentGroup;
  /**
   * Local (bb-plugins): rendered so replies written before it was retired
   * still show, and left out of the reference, ui_examples, the gallery and
   * name suggestions, so no prompt teaches it.
   */
  readonly retired?: true;
  /** Strings inside this call are reader prose, so an unterminated string can show while streaming. */
  readonly proseStreaming?: true;
  /** Waits for the reader's answer, as every input does. */
  readonly asks?: true;
  /** Collects an answer inside a Form; `"typed"` waits for a typing pause before staging. */
  readonly formField?: true | "typed";
  /** Needs its node key via `NodeKeyContext` (e.g. a lone Button or interactive prompt). */
  readonly keyed?: true;
  /** Shows a `source:` caption and carries `loadedFrom` when its data came from `Load`. */
  readonly sourced?: true;
  /** What a reply shows as proof (pictures, checks, changed files, the handoff): a Details around only these stays open under a plain heading. */
  readonly evidence?: true;
}

const TONES = ["neutral", "good", "warn", "bad", "info"] as const;

export const tone = { name: "tone", kind: "enum", optional: true, values: TONES } as const;

export const label = { name: "label", kind: "string", optional: true } as const;

export const children = { name: "children", kind: "nodes" } as const;

/** Where a Table's, Chart's or Metric's numbers come from; a quiet caption under it. */
export const source = { name: "source", kind: "string", optional: true, unlisted: true } as const;

/** Declarative validation rules on a bound input; listed once in the reference instead of per signature. */
export const checks = { name: "checks", kind: "list", optional: true, unlisted: true } as const;

/** Only non-freeform controls may expose their selection to ui_state. */
export const model = { name: "model", kind: "boolean", optional: true, unlisted: true } as const;
