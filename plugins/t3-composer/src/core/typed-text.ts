import { spliceTyped, type cutKeywords, type TypedInput } from "./setting-keywords";

/**
 * Which characters of one composer's draft the person typed, as far as its editor saw them go in.
 * It holds one mark per character, "1" for a typed one, and only for the text it last heard of.
 */
export class TypedText {
  private last: { key: string; text: string; marks: string } | null = null;

  /**
   * Hears an edit the editor made to the draft under `key`. `input` is null for one the person did
   * not type, such as a paste.
   */
  note(key: string, previous: string, text: string, input: TypedInput | null) {
    const before = this.marks(key, previous) ?? "0".repeat(previous.length);
    this.last = { key, text, marks: spliceTyped(before, previous, text, input) };
  }

  /** The marks of `text`, or null when the editor did not make it. */
  marks(key: string, text: string): string | null {
    return this.last?.key === key && this.last.text === text ? this.last.marks : null;
  }

  /** Code put `text` in the draft. Only a removal that `cut` heard of leaves the rest typed. */
  forget(key: string, text: string) {
    if (this.marks(key, text) === null) this.last = null;
  }

  /** Hears words taken out of `text`, which leaves the rest as typed as it was. */
  cut(key: string, text: string, cuts: ReturnType<typeof cutKeywords>) {
    const marks = this.marks(key, text);
    if (marks !== null) this.last = { key, text: cuts.next.text, marks: cuts.cut(marks) };
  }
}
