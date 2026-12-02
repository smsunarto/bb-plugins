import { accentColor } from "../shared/colors.js";
import { createUlid, requireNonEmpty, TasksStoreError, type PluginDatabase } from "./shared";
import type {
  CreateLabelInput,
  Label,
  LabelSummary,
  Project,
  TaskLabel,
  UpdateLabelInput,
} from "./types";

interface LabelRow {
  id: string;
  project_id: string;
  name: string;
  color: string;
}

interface TaskLabelRow {
  task_id: string;
  label_id: string;
}

function labelFromRow(row: LabelRow): Label {
  return {
    id: row.id,
    projectId: row.project_id,
    name: row.name,
    color: accentColor(row.color),
  };
}

function taskLabelFromRow(row: TaskLabelRow): TaskLabel {
  return { taskId: row.task_id, labelId: row.label_id };
}

export function createLabelStore(
  db: PluginDatabase,
  deps: { requireProject: (id: string) => Project },
) {
  const getLabelRow = db.prepare<[string], LabelRow>("SELECT * FROM labels WHERE id = ?");
  const getTaskProjectRow = db.prepare<[string], { project_id: string }>(
    "SELECT project_id FROM tasks WHERE id = ?",
  );
  const labelByProjectAndNameRow = db.prepare<[string, string], LabelRow>(
    "SELECT * FROM labels WHERE project_id = ? AND name = ? COLLATE NOCASE",
  );

  function getLabel(id: string): Label | undefined {
    const row = getLabelRow.get(id);
    return row ? labelFromRow(row) : undefined;
  }

  function requireLabel(id: string): Label {
    const label = getLabel(id);
    if (!label) throw new Error(`Label not found: ${id}`);
    return label;
  }

  function getLabelByProjectAndName(projectId: string, name: string): Label | undefined {
    const row = labelByProjectAndNameRow.get(projectId, name);
    return row ? labelFromRow(row) : undefined;
  }

  function createLabel(input: CreateLabelInput): Label {
    const id = createUlid();
    deps.requireProject(input.projectId);
    db.prepare<[string, string, string, string]>(
      `
      INSERT INTO labels (id, project_id, name, color) VALUES (?, ?, ?, ?)
    `,
    ).run(
      id,
      input.projectId,
      requireNonEmpty(input.name, "Label name"),
      accentColor(requireNonEmpty(input.color, "Label color")),
    );
    return requireLabel(id);
  }

  function listLabels(projectId?: string): Label[] {
    if (projectId === undefined) {
      return db
        .prepare<[], LabelRow>("SELECT * FROM labels ORDER BY name COLLATE NOCASE, id")
        .all()
        .map(labelFromRow);
    }
    return db
      .prepare<[string], LabelRow>(
        "SELECT * FROM labels WHERE project_id = ? ORDER BY name COLLATE NOCASE, id",
      )
      .all(projectId)
      .map(labelFromRow);
  }

  function updateLabel(id: string, input: UpdateLabelInput): Label {
    const current = requireLabel(id);
    db.prepare<[string, string, string]>("UPDATE labels SET name = ?, color = ? WHERE id = ?").run(
      input.name === undefined ? current.name : requireNonEmpty(input.name, "Label name"),
      input.color === undefined
        ? current.color
        : accentColor(requireNonEmpty(input.color, "Label color")),
      id,
    );
    return requireLabel(id);
  }

  function deleteLabel(id: string): boolean {
    return db.prepare<[string]>("DELETE FROM labels WHERE id = ?").run(id).changes > 0;
  }

  function addTaskLabel(taskId: string, labelId: string): TaskLabel {
    const task = getTaskProjectRow.get(taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);
    const label = getLabel(labelId);
    if (!label || task.project_id !== label.projectId) {
      throw new TasksStoreError(
        "label_project_mismatch",
        `Task labels must belong to the task project: ${labelId}`,
      );
    }
    db.prepare<[string, string]>(
      `
      INSERT INTO task_labels (task_id, label_id) VALUES (?, ?)
      ON CONFLICT (task_id, label_id) DO NOTHING
    `,
    ).run(taskId, labelId);
    return { taskId, labelId };
  }

  function removeTaskLabel(taskId: string, labelId: string): boolean {
    return (
      db
        .prepare<[string, string]>("DELETE FROM task_labels WHERE task_id = ? AND label_id = ?")
        .run(taskId, labelId).changes > 0
    );
  }

  function listTaskLabels(taskId: string): TaskLabel[] {
    return db
      .prepare<[string], TaskLabelRow>(
        "SELECT task_id, label_id FROM task_labels WHERE task_id = ? ORDER BY label_id",
      )
      .all(taskId)
      .map(taskLabelFromRow);
  }

  function listLabelsForTask(taskId: string): Label[] {
    return db
      .prepare<[string], LabelRow>(
        `
        SELECT l.* FROM labels l
        JOIN task_labels tl ON tl.label_id = l.id
        WHERE tl.task_id = ?
        ORDER BY l.name COLLATE NOCASE, l.id
      `,
      )
      .all(taskId)
      .map(labelFromRow);
  }

  /** Each task's labels, by label id, with the names and colours a chip draws. */
  function taskLabels(taskIds: readonly string[]): Map<string, LabelSummary[]> {
    const labelsByTask = new Map<string, LabelSummary[]>();
    for (const taskId of taskIds) labelsByTask.set(taskId, []);

    for (let offset = 0; offset < taskIds.length; offset += 500) {
      const ids = taskIds.slice(offset, offset + 500);
      if (ids.length === 0) continue;
      const placeholders = ids.map(() => "?").join(", ");
      const rows = db
        .prepare<string[], TaskLabelRow & Pick<LabelRow, "name" | "color">>(
          `
            SELECT tl.task_id, tl.label_id, l.name, l.color
            FROM task_labels tl
            JOIN labels l ON l.id = tl.label_id
            WHERE tl.task_id IN (${placeholders})
            ORDER BY tl.task_id, tl.label_id
          `,
        )
        .all(...ids);
      for (const row of rows) {
        labelsByTask
          .get(row.task_id)
          ?.push({ id: row.label_id, name: row.name, color: accentColor(row.color) });
      }
    }
    return labelsByTask;
  }

  return {
    createLabel,
    getLabel,
    getLabelByProjectAndName,
    listLabels,
    updateLabel,
    deleteLabel,
    addTaskLabel,
    removeTaskLabel,
    listTaskLabels,
    listLabelsForTask,
    taskLabels,
  };
}
