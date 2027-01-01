import { describe, expect, it } from "vite-plus/test";
import { cutKeywords, type TypedInput } from "./setting-keywords";
import { TypedText } from "./typed-text";

const input = (text: string, start: number): TypedInput => ({ text, start: () => start });

describe("TypedText", () => {
  it("marks what the person typed, and nothing that was put in", () => {
    const typed = new TypedText();
    typed.note("draft", "", "go ", input("go ", 0));
    typed.note("draft", "go ", "go #high", null);
    typed.note("draft", "go #high", "go #high now", input(" now", 8));
    expect(typed.marks("draft", "go #high now")).toBe("111000001111");
  });

  it("knows nothing of a text it did not see made, or of another draft", () => {
    const typed = new TypedText();
    typed.note("draft", "", "#high", input("#high", 0));
    expect(typed.marks("draft", "#low")).toBeNull();
    expect(typed.marks("other", "#high")).toBeNull();
    typed.note("other", "#high", "#high ", input(" ", 5));
    expect(typed.marks("other", "#high ")).toBe("000001");
  });

  it("keeps the marks through a removal it hears of, and drops them when code replaces the draft", () => {
    const typed = new TypedText();
    typed.note("draft", "", "#high go", input("#high go", 0));
    const cuts = cutKeywords({ text: "#high go", mentions: [], attachments: [] }, [
      { from: 0, to: 5 },
    ]);
    typed.cut("draft", "#high go", cuts);
    typed.forget("draft", "go");
    expect(typed.marks("draft", "go")).toBe("11");
    typed.forget("draft", "something else");
    expect(typed.marks("draft", "go")).toBeNull();
  });
});
