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
});

describe("inputs bound to states that are never declared", () => {
  it("starts an undeclared slider at its minimum", () => {
    expect(initialState(compile("Slider($level, 5, 50)").program!)).toMatchObject({ level: 5 });
    expect(initialState(compile("Slider($level, min: -5, max: 50)").program!)).toMatchObject({
      level: -5,
    });
    expect(warnings("Slider($level, -5, 50)")[0]).toContain("$level = -5");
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
