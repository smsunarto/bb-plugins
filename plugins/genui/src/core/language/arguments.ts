// What can be checked about one argument before the program runs.
import type { ParamSpec } from "../components/spec";
import type { Expr } from "./ast";
import { CHECK_TYPES, SHORTHAND_CHECKS, validateCheckRule } from "./checks";
import { loadPath } from "./data";
import type { Declarations } from "./declarations";
import type { DiagnosticList } from "./diagnostics";
import {
  coerceState,
  DESCRIPTIONS,
  EXPECTED,
  LITERAL_KINDS,
  stateMismatch,
  staticKind,
} from "./kinds";
import { ACTION_LIST, COMPONENT_SPECS, FUNCTION_ARITY } from "./specs";
import { closestNames, didYouMean } from "./suggest";

/** Reports what is already wrong with the expression given for `param`. */
export function checkArgument(
  owner: string,
  param: ParamSpec,
  slot: Expr,
  declared: Declarations,
  diagnostics: DiagnosticList,
): void {
  const label = `\`${owner}\` ${param.name}`;
  if (param.file !== undefined)
    checkPath(
      slot,
      owner,
      `\`${owner}\` takes its ${param.name} as a literal string, as in ${param.file}`,
      diagnostics,
    );
  if (param.name === "checks") checkRules(label, slot, diagnostics);
  if (param.name === "model" && !(slot.type === "literal" && typeof slot.value === "boolean")) {
    diagnostics.report(
      slot.pos,
      "Use a literal model: true to share a selection, or omit model to keep it local",
    );
  }
  if (param.kind === "binding") checkBinding(label, param, slot, declared, diagnostics);
  const wanted = LITERAL_KINDS[param.kind];
  const got = staticKind(slot);
  if (
    wanted !== undefined &&
    got !== undefined &&
    got !== wanted &&
    !(got === "null" && (param.optional || param.nullable))
  ) {
    diagnostics.report(
      slot.pos,
      `${label} needs ${EXPECTED[param.kind]}, got ${DESCRIPTIONS[got]}`,
    );
  }
  if (
    param.kind === "enum" &&
    slot.type === "literal" &&
    !(slot.value === null && param.optional)
  ) {
    const values = param.values ?? [];
    if (typeof slot.value !== "string" || !values.includes(slot.value)) {
      diagnostics.report(
        slot.pos,
        `${label} must be one of ${values.join(", ")}; got ${JSON.stringify(slot.value)}`,
      );
    }
  }
  if (param.kind === "actions") checkActions(label, slot, diagnostics);
}

function checkBinding(
  label: string,
  param: ParamSpec,
  slot: Expr,
  declared: Declarations,
  diagnostics: DiagnosticList,
): void {
  if (slot.type !== "state") {
    // A bare state name (`plan` for `$plan`) is already reported with a `$` suggestion.
    if (slot.type !== "ident" || !declared.states.has(slot.name))
      diagnostics.report(slot.pos, `${label} must be a state variable written as \`$name\``);
    return;
  }
  const initial = declared.states.get(slot.name)?.decl.value;
  const kind = initial === undefined ? undefined : staticKind(initial);
  const mismatch =
    kind === undefined ? null : stateMismatch(label, param, slot.name, kind, "starts as");
  if (mismatch === null) return;
  // A literal the input can read losslessly is only worth a warning.
  const coercible =
    initial?.type === "literal" && coerceState(param.holds, initial.value) !== undefined;
  diagnostics.report(slot.pos, mismatch, coercible ? "warning" : "error");
}

function checkActions(label: string, slot: Expr, diagnostics: DiagnosticList): void {
  for (const item of slot.type === "list" ? slot.items : [slot]) {
    let got: string | undefined;
    if (item.type === "call" && (COMPONENT_SPECS.has(item.name) || FUNCTION_ARITY.has(item.name)))
      got = `\`${item.name}(...)\``;
    else if (item.type === "literal" && item.value !== null) got = JSON.stringify(item.value);
    if (got !== undefined)
      diagnostics.report(item.pos, `${label} takes actions: ${ACTION_LIST}; got ${got}`);
  }
}

/** The host fetches files before evaluating, so the path must be readable from the source alone. */
export function checkPath(
  arg: Expr,
  owner: string,
  usage: string,
  diagnostics: DiagnosticList,
): void {
  const path = loadPath(arg);
  if (path === null) {
    diagnostics.report(
      arg.pos,
      `${usage}; the file is read before the UI runs, so the path cannot be computed or use \`\${}\``,
    );
  } else if (path.trim() === "") {
    diagnostics.report(arg.pos, `\`${owner}\` needs a file path`);
  }
}

/** Literal `checks: [...]` entries. */
function checkRules(label: string, slot: Expr, diagnostics: DiagnosticList): void {
  if (slot.type !== "list") return;
  const hints = {
    shorthandHint: (name: string) => didYouMean(name, SHORTHAND_CHECKS),
    typeHint: (name: string) => closestNames(name, CHECK_TYPES),
  };
  for (const item of slot.items) {
    if (item.type === "literal") {
      if (item.value === null || item.value === false) continue;
      if (typeof item.value !== "string") {
        diagnostics.report(
          item.pos,
          `${label}: each check must be a string (e.g. "required") or an object`,
        );
        continue;
      }
      const issue = validateCheckRule(
        { shorthand: item.value, hasArg: () => false, getArg: () => undefined },
        hints,
      );
      if (issue !== null) diagnostics.report(item.pos, `${label}: ${issue.message}`);
      continue;
    }
    if (item.type !== "object") continue;
    const typeEntry = item.entries.find((entry) => entry.key === "type");
    const argsEntry = item.entries.find((entry) => entry.key === "args");
    const argEntries = argsEntry?.value.type === "object" ? argsEntry.value.entries : [];
    const findArg = (keys: readonly string[]) =>
      item.entries.find((entry) => keys.includes(entry.key)) ??
      argEntries.find((entry) => keys.includes(entry.key));
    const typeIsStatic = typeEntry?.value.type === "literal";
    const issue = validateCheckRule(
      {
        type: typeIsStatic ? typeEntry.value.value : undefined,
        typeDynamic: typeEntry !== undefined && !typeIsStatic,
        hasExpr: item.entries.some((entry) => entry.key === "valid" || entry.key === "ok"),
        dynamicArgs: argsEntry !== undefined && argsEntry.value.type !== "object",
        hasArg: (keys) => findArg(keys) !== undefined,
        getArg: (keys) => {
          const found = findArg(keys);
          return found?.value.type === "literal" ? found.value.value : undefined;
        },
      },
      hints,
    );
    if (issue === null) continue;
    const pos =
      issue.target === "type" && typeEntry !== undefined
        ? typeEntry.value.pos
        : issue.target === "pattern"
          ? (findArg(["pattern", "regex", "value"])?.value.pos ?? item.pos)
          : item.pos;
    diagnostics.report(pos, `${label}: ${issue.message}`);
  }
}
