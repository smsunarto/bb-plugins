import { describe, expect, it } from "vite-plus/test";
import { compile, initialState, type Program } from "./index";

const warnings = (src: string) =>
  compile(src)
    .diagnostics.filter((d) => d.severity === "warning")
    .map((d) => d.message);
const errors = (src: string) =>
  compile(src)
    .diagnostics.filter((d) => d.severity === "error")
    .map((d) => d.message);

function tabsCall(program: Program): { args: unknown[] } {
  // Card("t", [Tabs(…)]) → descend to the Tabs call.
  const card = program.roots[0] as unknown as { args: { type: string; items: unknown[] }[] };
  return card.args[1].items[0] as { args: unknown[] };
}

describe("Tabs given as one list of {title, children}", () => {
  it("splits tab cards into parallel labels and children", () => {
    const src =
      'Card("t", [Tabs([{title: "ПК", children: [Text("a")]}, {label: "Консоль", children: [Text("b")]}])])';
    const { program, diagnostics } = compile(src);
    expect(program).not.toBeNull();
    expect(diagnostics.filter((d) => d.severity === "error")).toHaveLength(0);
    expect(
      diagnostics.some((d) => d.severity === "warning" && d.message.includes("parallel")),
    ).toBe(true);
    const args = tabsCall(program!).args as unknown as {
      type: string;
      items: { value?: string }[];
    }[];
    expect(args).toHaveLength(2);
    expect(args[0].items.map((item) => item.value)).toEqual(["ПК", "Консоль"]);
    expect(args[1].items).toHaveLength(2);
  });

  it("keeps the parallel-list form untouched", () => {
    const src = 'Tabs(["A", "B"], [Text("a"), Text("b")])';
    const { program, diagnostics } = compile(src);
    expect(program).not.toBeNull();
    expect(warnings(src)).toHaveLength(0);
    expect(diagnostics.filter((d) => d.severity === "error")).toHaveLength(0);
  });

  it("keeps its errors for items it cannot split safely", () => {
    // An extra key makes the intended layout a guess.
    expect(warnings('Tabs([{title: "A", children: [Text("x")], tone: "good"}])')).toHaveLength(0);
    expect(
      errors('Tabs([{title: "A", children: [Text("x")], tone: "good"}])').length,
    ).toBeGreaterThanOrEqual(1);
    // A missing children key leaves nothing to split.
    expect(warnings('Tabs([{title: "A"}])')).toHaveLength(0);
    expect(errors('Tabs([{title: "A"}])').length).toBeGreaterThanOrEqual(1);
  });
});

describe("inputs bound to states that are never declared", () => {
  it("declares the state an input binds to, with the kind's neutral initial", () => {
    const src =
      'Card("t", [Form([Input($addr, "Адрес"), Choice($proto, ["SSH", "SMB"], label: "Как"), TextArea($note, "Заметки")])])';
    const { program, diagnostics } = compile(src);
    expect(program).not.toBeNull();
    expect(diagnostics.filter((d) => d.severity === "error")).toHaveLength(0);
    expect(warnings(src).filter((w) => w.includes("$addr")).length).toBe(1);
    expect(initialState(program!)).toMatchObject({ addr: "", proto: "", note: "" });
  });

  it("accepts the bare spelling and rewrites it to a state", () => {
    const src = 'Form([Input(addr, "Адрес")])';
    const { program, diagnostics } = compile(src);
    expect(program).not.toBeNull();
    expect(diagnostics.filter((d) => d.severity === "error")).toHaveLength(0);
    expect(warnings(src).some((w) => w.includes("$addr"))).toBe(true);
    expect(initialState(program!)).toMatchObject({ addr: "" });
  });

  it("picks the initial from the state kind: number slider, list checklist", () => {
    expect(initialState(compile("Slider($level, 0, 100)").program!)).toMatchObject({ level: 0 });
    expect(initialState(compile('Checklist($picked, ["a", "b"])').program!)).toMatchObject({
      picked: [],
    });
  });

  it("starts an undeclared slider at its minimum", () => {
    expect(initialState(compile("Slider($level, 5, 50)").program!)).toMatchObject({ level: 5 });
    expect(initialState(compile("Slider($level, min: -5, max: 50)").program!)).toMatchObject({
      level: -5,
    });
    expect(warnings("Slider($level, -5, 50)")[0]).toContain("$level = -5");
  });

  it("lets the block read the state before the input that declares it", () => {
    for (const src of [
      'Card("t", [Text($mode), Radio($mode, ["a", "b"])])',
      'shown = Text($mode)\npick = Radio($mode, ["a", "b"])\nCard("t", [shown, pick])',
    ]) {
      expect(errors(src)).toEqual([]);
      expect(initialState(compile(src).program!)).toMatchObject({ mode: "" });
    }
    expect(errors("Text($nope)")[0]).toContain("unknown state `$nope`");
  });

  it("asks about a name close to a declared one, and still renders", () => {
    const src = '$mode = ""\nRadio($mod, ["a", "b"])';
    expect(errors(src)).toEqual([]);
    expect(warnings(src)[0]).toContain("Did you mean `$mode`?");
  });

  it("leaves declared states and named-value mixups alone", () => {
    expect(warnings('$addr = "x"\nInput($addr, "Адрес")')).toHaveLength(0);
    // `$addr` where `addr` is a named value is a genuine mixup: keep the error
    // (the named value itself going unused is just its own quiet warning).
    expect(warnings('addr = "x"\nInput($addr, "Адрес")').some((w) => w.includes("binds"))).toBe(
      false,
    );
    expect(errors('addr = "x"\nInput($addr, "Адрес")').length).toBeGreaterThanOrEqual(1);
  });
});

describe("binding named arguments rewritten to states (regression)", () => {
  it("rewrites a bare ident inside a named binding argument", () => {
    const src = 'Form([Checklist(value: picked, options: ["a", "b"])])';
    const { program, diagnostics } = compile(src);
    expect(program).not.toBeNull();
    expect(diagnostics.filter((d) => d.severity === "error")).toHaveLength(0);
    expect(initialState(program!)).toMatchObject({ picked: [] });
  });
});
