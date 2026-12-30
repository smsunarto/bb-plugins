import { describe, expect, test } from "vite-plus/test";
import { DROPDOWN_ALPHABET, HINT_ALPHABET } from "./hint-labels.ts";
import {
  activeTransition,
  isEditableProbe,
  isForceChord,
  opensDropdown,
  type DropdownProbe,
  type EditableProbe,
} from "./link-hints.ts";

function probe(overrides: Partial<EditableProbe> = {}): EditableProbe {
  return {
    tagName: "DIV",
    isContentEditable: false,
    getAttribute: () => null,
    closest: () => null,
    ...overrides,
  };
}

describe("isEditableProbe", () => {
  test("form fields are editable", () => {
    expect(isEditableProbe(probe({ tagName: "INPUT" }))).toBe(true);
    expect(isEditableProbe(probe({ tagName: "TEXTAREA" }))).toBe(true);
    expect(isEditableProbe(probe({ tagName: "SELECT" }))).toBe(true);
  });

  test("contenteditable and role=textbox are editable", () => {
    expect(isEditableProbe(probe({ isContentEditable: true }))).toBe(true);
    expect(
      isEditableProbe(probe({ getAttribute: (name) => (name === "role" ? "textbox" : null) })),
    ).toBe(true);
  });

  test("a descendant of a rich-text editor is editable", () => {
    expect(
      isEditableProbe(
        probe({
          closest: (selectors) => (selectors.includes("contenteditable") ? {} : null),
        }),
      ),
    ).toBe(true);
    expect(
      isEditableProbe(
        probe({ closest: (selectors) => (selectors.includes("textbox") ? {} : null) }),
      ),
    ).toBe(true);
  });

  test("a plain element is not editable", () => {
    expect(isEditableProbe(probe())).toBe(false);
    expect(isEditableProbe(probe({ tagName: "BUTTON" }))).toBe(false);
  });
});

describe("isForceChord", () => {
  const chord = { code: "KeyF", metaKey: true, shiftKey: true, ctrlKey: false, altKey: false };

  test("matches exactly Cmd+Shift+F", () => {
    expect(isForceChord(chord)).toBe(true);
    expect(isForceChord({ ...chord, metaKey: false })).toBe(false);
    expect(isForceChord({ ...chord, shiftKey: false })).toBe(false);
    expect(isForceChord({ ...chord, altKey: true })).toBe(false);
    expect(isForceChord({ ...chord, ctrlKey: true })).toBe(false);
    expect(isForceChord({ ...chord, code: "KeyG" })).toBe(false);
  });
});

describe("opensDropdown", () => {
  function dropdownProbe(attributes: Record<string, string>, tagName = "BUTTON"): DropdownProbe {
    return { tagName, getAttribute: (name) => attributes[name] ?? null };
  }

  test("aria-haspopup menu, listbox, dialog, and true open a dropdown", () => {
    expect(opensDropdown(dropdownProbe({ "aria-haspopup": "menu" }))).toBe(true);
    expect(opensDropdown(dropdownProbe({ "aria-haspopup": "listbox" }))).toBe(true);
    expect(opensDropdown(dropdownProbe({ "aria-haspopup": "true" }))).toBe(true);
    // bb's model selector is a popover dialog and must reprompt.
    expect(opensDropdown(dropdownProbe({ "aria-haspopup": "dialog" }))).toBe(true);
    expect(opensDropdown(dropdownProbe({ "aria-haspopup": "grid" }))).toBe(false);
  });

  test("a combobox opens a dropdown", () => {
    expect(opensDropdown(dropdownProbe({ role: "combobox" }))).toBe(true);
  });

  test("a plain button and a native select do not", () => {
    expect(opensDropdown(dropdownProbe({}))).toBe(false);
    expect(opensDropdown(dropdownProbe({ "aria-haspopup": "menu" }, "SELECT"))).toBe(false);
  });
});

describe("DROPDOWN_ALPHABET", () => {
  test("reorders the hint alphabet without changing its character set", () => {
    expect([...DROPDOWN_ALPHABET].sort()).toEqual([...HINT_ALPHABET].sort());
    expect(DROPDOWN_ALPHABET.startsWith("fjdk")).toBe(true);
  });
});

describe("activeTransition", () => {
  const labels = ["sa", "sd", "fa"];

  test("modifier-only keydowns are ignored", () => {
    for (const key of ["Shift", "Control", "Alt", "Meta"]) {
      expect(activeTransition(labels, "", key)).toEqual({ kind: "ignore" });
    }
  });

  test("Escape exits", () => {
    expect(activeTransition(labels, "s", "Escape")).toEqual({ kind: "exit" });
  });

  test("Backspace drops the last typed character", () => {
    expect(activeTransition(labels, "s", "Backspace")).toEqual({ kind: "retype", typed: "" });
    expect(activeTransition(labels, "", "Backspace")).toEqual({ kind: "retype", typed: "" });
  });

  test("a key no label starts with exits", () => {
    expect(activeTransition(labels, "", "q")).toEqual({ kind: "exit" });
    expect(activeTransition(labels, "", "1")).toEqual({ kind: "exit" });
    expect(activeTransition(labels, "", "Enter")).toEqual({ kind: "exit" });
    expect(activeTransition(labels, "", "ArrowDown")).toEqual({ kind: "exit" });
  });

  test("digit labels activate like letter labels", () => {
    expect(activeTransition(["1", "2", "sa"], "", "2")).toEqual({ kind: "activate", label: "2" });
  });

  test("a matching prefix narrows, case-insensitively", () => {
    expect(activeTransition(labels, "", "s")).toEqual({ kind: "retype", typed: "s" });
    expect(activeTransition(labels, "", "S")).toEqual({ kind: "retype", typed: "s" });
  });

  test("a prefix nothing matches exits", () => {
    expect(activeTransition(labels, "f", "d")).toEqual({ kind: "exit" });
  });

  test("an exact label activates", () => {
    expect(activeTransition(labels, "s", "d")).toEqual({ kind: "activate", label: "sd" });
    expect(activeTransition(["s"], "", "s")).toEqual({ kind: "activate", label: "s" });
  });
});
