import type { Label, LabelSummary, Task } from "../shared/contract.js";

/** The labels list as a task's chips read it. */
export interface LabelLookup {
  byId: ReadonlyMap<string, LabelSummary>;
  /**
   * Whether the list came from the server in this session. A last-known list painted from the
   * snapshot can be older than the names a task brought with it.
   */
  fresh: boolean;
}

export const NO_LABEL_LOOKUP: LabelLookup = { byId: new Map(), fresh: false };

/** Whether a labels read holds the server's answer rather than the last-known snapshot. */
export function labelsAreFresh(query: { data: unknown; dataUpdatedAt: number }): boolean {
  return query.data !== undefined && query.dataUpdatedAt > 0;
}

export function labelLookup(labels: readonly Label[] | undefined, fresh: boolean): LabelLookup {
  return { byId: new Map((labels ?? []).map((label) => [label.id, label])), fresh };
}

/**
 * A task's labels for its chips, in `labelIds` order. Each name comes from the labels list once
 * the server has answered it (a rename or delete shows at once), and otherwise from the task,
 * which brings its labels' names with it, so chips draw with the task and never wait on the
 * labels read. A label the task does not carry yet, as after a local edit, comes from the list.
 */
export function taskLabels(
  task: Pick<Task, "labelIds" | "labels">,
  lookup: LabelLookup,
): LabelSummary[] {
  const own = task.labels;
  return task.labelIds.flatMap((id) => {
    const listed = lookup.byId.get(id);
    const carried = own?.find((label) => label.id === id);
    // A fresh list is the whole truth: a label missing from it was deleted.
    const label = lookup.fresh ? listed : (carried ?? listed);
    return label ? [label] : [];
  });
}
