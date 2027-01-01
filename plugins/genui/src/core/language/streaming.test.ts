import { describe, expect, it } from "vite-plus/test";
import { compileStreaming, evaluate, initialState } from "./index";
import type { UiNode, Value } from "./types";

function render(source: string): UiNode[] | null {
  const { program } = compileStreaming(source);
  return program === null ? null : evaluate(program, initialState(program)).roots;
}

/** `value` as the `type` node it is expected to be, so its props read typed. */
function nodeOf<T extends UiNode["type"]>(
  value: UiNode,
  type: T,
): Extract<UiNode, { readonly type: T }> {
  const is = (candidate: UiNode): candidate is Extract<UiNode, { readonly type: T }> =>
    candidate.type === type;
  if (!is(value)) throw new Error(`expected a ${type} node, got ${value.type}`);
  return value;
}

describe("compileStreaming", () => {
  it("never renders a template or a reference string cut mid-way", () => {
    for (const [source, shown] of [
      ['Card("T", [Text(`hello ${1 + ', []],
      ['Card("T", [Text(`hello ${[1, 2].join(", ")} wor', []],
      [`Card("T", [Text("a"), // a comment with [ and (`, [{ text: "a" }]],
      [`Card("T", [Image("shots/hom`, []],
      [`Card("T", [Map([{name: "Belém To`, [{ places: [{}] }]],
      [`Card("T", [List([{title: "a", icon: "Pl`, [{ items: [{ title: "a" }] }]],
      [`Card("T", [Callout("b", tone: "wa`, [{ text: "b" }]],
      [`Card("T", [Text("a"), Text("line one\nline two`, [{ text: "a" }]],
    ] as const) {
      const [card] = render(source) ?? [];
      expect(card.type, source).toBe("Card");
      expect(
        nodeOf(card, "Card").props.children.map((node) => node.props),
        source,
      ).toEqual(shown);
    }
  });

  it("grows prose as it streams, closing the string and any open ** or code span", () => {
    const text = (source: string): Readonly<Record<string, Value>> =>
      nodeOf((render(source) ?? [])[0], "Card").props.children[0].props;
    expect(text(`Card("T", [Text("hello wor`).text).toBe("hello wor");
    expect(text(`Card("T", [Text('it\\'s a [b`).text).toBe("it's a [b");
    expect(text(`Card("T", [Text("ends in \\`).text).toBe("ends in ");
    expect(text(`Card("T", [Text("the **retry lo`).text).toBe("the **retry lo**");
    expect(text(`Card("T", [Text("the **retry loop*`).text).toBe("the **retry loop**");
    expect(text(`Card("T", [Text("call \`requ`).text).toBe("call `requ`");
    expect(text(`Card("T", [Text("the **`).text).toBe("the **");
    expect(text(`Card("T", [Steps([{title: "Rate limit", detail: "5 tries a mi`).items).toEqual([
      { title: "Rate limit", detail: "5 tries a mi" },
    ]);
  });
});
