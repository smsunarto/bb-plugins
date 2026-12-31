import type { ParamSpec } from "../components/spec";
import type { Decl, Expr } from "./ast";
import type { Pos } from "./diagnostics";

/** The names one program declares, and the states a rewrite adds to them (slips.ts). */
export class Declarations {
  readonly named = new Map<string, Decl>();
  readonly states = new Map<string, { readonly index: number; readonly decl: Decl }>();
  /** `$state` declarations in source order, then the added ones. */
  readonly stateList: Decl[] = [];
  /** Local (bb-plugins): config-object field names (`{name: "…"}`) and the states they bind. */
  private readonly fieldStates = new Map<string, string>();
  /** Local (bb-plugins): states a rewrite declared; a field name never binds one. */
  private readonly synthesized = new Set<string>();

  addState(decl: Decl): void {
    this.states.set(decl.name, { index: this.stateList.length, decl });
    this.stateList.push(decl);
  }

  /** A fresh `$state`, unique across the program, for a synthesized binding. */
  freshState(component: string, pos: Pos, initial: Expr): string {
    const base = component.toLowerCase();
    let name = base;
    let n = 1;
    while (this.states.has(name) || this.named.has(name)) name = `${base}${++n}`;
    this.addState({ name, value: initial, pos });
    this.synthesized.add(name);
    return name;
  }

  /**
   * Local (bb-plugins): the state for a config-object field name. The same
   * field name always gets the same state, and distinct field names never
   * share one: `x-y` and `x y` both spell `x_y`, so the second becomes
   * `x_y2`, and a name with no ASCII letters (`имя`) is named after its
   * component (`input`, `input2`). A field name that is already an
   * identifier keeps its spelling (`_work`, `work_`), and binds the state the
   * block declares under that name; a normalized one never does.
   */
  fieldState(field: string, component: string): string {
    const known = this.fieldStates.get(field);
    if (known !== undefined) return known;
    // A field name that is already an identifier (`_work`, `work_`) is the state's name as written.
    const valid = /^[A-Za-z_][A-Za-z0-9_]*$/.test(field);
    const slug = valid
      ? field
      : field
          .replace(/[^A-Za-z0-9_]+/g, "_")
          .replace(/^_+|_+$/g, "")
          .replace(/^(?=\d)/, "_");
    const claimed = new Set(this.fieldStates.values());
    const own = valid || /[A-Za-z0-9]/.test(slug);
    const base = own ? slug : component.toLowerCase();
    // Only a field spelled exactly like a declared state binds it; a normalized one never lands on one.
    const taken = (name: string) =>
      claimed.has(name) ||
      this.named.has(name) ||
      this.synthesized.has(name) ||
      (!(valid && name === field) && this.states.has(name));
    let name = base;
    let n = 1;
    while (taken(name)) name = `${base}${++n}`;
    this.fieldStates.set(field, name);
    return name;
  }
}

/** The neutral initial for a state kind: `[]` for a list, `""` for text/scalar. */
export function initialFor(holds: ParamSpec["holds"], pos: Pos): Expr {
  return holds === "list"
    ? { type: "list", items: [], pos }
    : { type: "literal", value: holds === "number" ? 0 : holds === "boolean" ? false : "", pos };
}
