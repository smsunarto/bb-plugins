/**
 * How a migration block reaches clients: `blocked` names any block, and `readOnly` is set
 * only while edits are refused too (a backup still awaits restore to `source/`).
 */
export type Block = { blocked?: string; readOnly?: boolean };

/** The block fields of a stored state, without its other fields. */
export function blockOf(state: Block): Block {
  return {
    ...(state.blocked === undefined ? {} : { blocked: state.blocked }),
    ...(state.readOnly === undefined ? {} : { readOnly: state.readOnly }),
  };
}

export const sameBlock = (a: Block, b: Block) =>
  a.blocked === b.blocked && (a.readOnly === true) === (b.readOnly === true);

/**
 * The code that marks the store's read-only refusal. bb accepts only four refusal codes, so the
 * refusal is `forbidden` and carries this as its one issue; the app keys on the issue, so another
 * `forbidden` refusal is not mistaken for read-only.
 */
export const READ_ONLY_REFUSAL_CODE = "read_only";

/** The `experimental_PluginRpcRefusal` arguments for refusing an edit as read-only. */
export function readOnlyRefusal(message: string) {
  return { code: "forbidden" as const, message, issues: [{ message: READ_ONLY_REFUSAL_CODE }] };
}

/** True for an edit the store refused because it is read-only. */
export function isReadOnlyRefusal(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  if (Reflect.get(error, "code") !== "forbidden") return false;
  const issues: unknown = Reflect.get(error, "issues");
  return (
    Array.isArray(issues) &&
    issues.some(
      (issue: unknown) =>
        typeof issue === "object" &&
        issue !== null &&
        Reflect.get(issue, "message") === READ_ONLY_REFUSAL_CODE,
    )
  );
}

/** What a refused edit says; the block banner carries the reason. */
export const NOT_SAVED_READ_ONLY = "Not saved: read-only.";

/** A failed edit's message, short when the store refused it as read-only. */
export function failureText(error: unknown): string {
  if (isReadOnlyRefusal(error)) return NOT_SAVED_READ_ONLY;
  return error instanceof Error ? error.message : String(error);
}

/** The heading for a block. */
export const blockTitle = (readOnly: boolean) =>
  readOnly
    ? "Read-only: edits, publishing, and mirror sync are blocked"
    : "Publishing and mirror sync are blocked";
