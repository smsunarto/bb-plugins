import type { Label, LabelSummary, Task } from "../shared/contract.js";

/** The labels list as a task's chips read it. */
export interface LabelLookup {
  byId: ReadonlyMap<string, LabelSummary>;
}

export function labelLookup(labels: readonly Label[] | undefined): LabelLookup {
  return { byId: new Map((labels ?? []).map((label) => [label.id, label])) };
}

/**
 * A task's labels for its chips, in `labelIds` order. The names the task brought win: every
 * label rename, recolour, or delete re-reads the tasks of its project, so the task's own are
 * never older than the list's. Only a label the task does not carry yet, as after a local edit,
 * comes from the list.
 */
export function taskLabels(
  task: Pick<Task, "labelIds" | "labels">,
  lookup: LabelLookup,
): LabelSummary[] {
  const own = task.labels;
  return task.labelIds.flatMap((id) => {
    const listed = lookup.byId.get(id);
    const carried = own?.find((label) => label.id === id);
    const label = carried ?? listed;
    return label ? [label] : [];
  });
}
