import { createHash } from "node:crypto";
import { z } from "zod";
import {
  TASKS_PAGE_DEFAULT_LIMIT,
  TASKS_PAGE_MAX_LIMIT,
  type TaskSort,
} from "../shared/pagination.js";
import {
  addInClause,
  createUlid,
  escapeLike,
  nowIso,
  requireNonEmpty,
  TasksStoreError,
  validateDueDate,
  type PluginDatabase,
  type SqlParameter,
} from "./shared";
import type {
  CreateLabelInput,
  CreateTaskInput,
  Label,
  ListTasksFilters,
  ListTasksPage,
  MoveTaskToProjectResult,
  Project,
  Task,
  UpdateTaskInput,
  UpdateTaskPositionInput,
} from "./types";

const POSITION_STEP = 1_024;
const MIN_POSITION_GAP = 0.000_001;

type Neighbor = Pick<Task, "id" | "position">;

function needsRenumbering(before?: Neighbor, after?: Neighbor): boolean {
  if (!after) return before !== undefined && before.position + POSITION_STEP === before.position;
  if (!before) return after.position <= MIN_POSITION_GAP;
  return (
    after.position - before.position <=
    Math.max(MIN_POSITION_GAP, Number.EPSILON * after.position * 2)
  );
}

interface TaskRow {
  id: string;
  project_id: string;
  number: number;
  project_prefix: string;
  title: string;
  description: string;
  status: Task["status"];
  priority: Task["priority"];
  due_date: string | null;
  parent_task_id: string | null;
  position: number;
  created_at: string;
  updated_at: string;
}

interface TaskPageRow extends TaskRow {
  cursor_priority: number;
  cursor_due_null: number;
  cursor_due_date: string;
  cursor_project_id: string;
  cursor_status: string;
  cursor_position: number;
  cursor_id: string;
}

interface TaskListRevisionRow {
  revision: number;
}

const taskCursorSchema = z
  .object({
    version: z.literal(1),
    revision: z.number().int().nonnegative(),
    query: z.string().length(43),
    sort: z.enum(["manual", "priority", "due"]),
    key: z
      .object({
        priority: z.number().int().min(0).max(5),
        dueNull: z.number().int().min(0).max(1),
        dueDate: z.string(),
        projectId: z.string(),
        status: z.string(),
        position: z.number().finite(),
        id: z.string(),
      })
      .strict(),
  })
  .strict();

type TaskCursor = z.infer<typeof taskCursorSchema>;

export class TasksPageCursorError extends Error {
  constructor(
    readonly code: "invalid_cursor" | "cursor_query_mismatch" | "stale_cursor",
    message: string,
  ) {
    super(message);
    this.name = "TasksPageCursorError";
  }
}

interface SortKeyColumn {
  column: string;
  param: string;
}

const MANUAL_TAIL_KEYS: readonly SortKeyColumn[] = [
  { column: "cursor_project_id", param: "@cursorProjectId" },
  { column: "cursor_status", param: "@cursorStatus" },
  { column: "cursor_position", param: "@cursorPosition" },
  { column: "cursor_id", param: "@cursorId" },
];

const PRIORITY_KEY: SortKeyColumn = { column: "cursor_priority", param: "@cursorPriority" };
const DUE_KEYS: readonly SortKeyColumn[] = [
  { column: "cursor_due_null", param: "@cursorDueNull" },
  { column: "cursor_due_date", param: "@cursorDueDate" },
];

const TASK_SORT_KEYS: Record<TaskSort, readonly SortKeyColumn[]> = {
  manual: MANUAL_TAIL_KEYS,
  priority: [PRIORITY_KEY, ...DUE_KEYS, ...MANUAL_TAIL_KEYS],
  due: [...DUE_KEYS, PRIORITY_KEY, ...MANUAL_TAIL_KEYS],
};

function normalizedFilterValues(values: readonly string[] | undefined) {
  return values === undefined ? null : [...new Set(values)].sort();
}

function taskQueryFingerprint(filters: ListTasksFilters, sort: TaskSort): string {
  const normalized = JSON.stringify({
    // Only id-scoped reads carry taskIds, so every other cursor keeps its fingerprint.
    ...(filters.taskIds === undefined ? {} : { taskIds: normalizedFilterValues(filters.taskIds) }),
    projectId: filters.projectId ?? null,
    statuses: normalizedFilterValues(filters.statuses),
    priorities: normalizedFilterValues(filters.priorities),
    labelIds: normalizedFilterValues(filters.labelIds),
    activeOnly: filters.activeOnly === true,
    parentTaskId:
      filters.parentTaskId === undefined
        ? { specified: false, value: null }
        : { specified: true, value: filters.parentTaskId },
    search: filters.search?.trim() || null,
    sort,
  });
  return createHash("sha256").update(normalized).digest("base64url");
}

function decodeTaskCursor(value: string): TaskCursor {
  try {
    const decoded = Buffer.from(value, "base64url").toString("utf8");
    const parsed: unknown = JSON.parse(decoded);
    const result = taskCursorSchema.safeParse(parsed);
    if (result.success) return result.data;
  } catch {}
  throw new TasksPageCursorError(
    "invalid_cursor",
    "invalid task-list cursor; start again without --cursor",
  );
}

function encodeTaskCursor(cursor: TaskCursor): string {
  return Buffer.from(JSON.stringify(cursor), "utf8").toString("base64url");
}

function taskFromRow(row: TaskRow): Task {
  return {
    id: row.id,
    projectId: row.project_id,
    number: row.number,
    key: `${row.project_prefix}-${row.number}`,
    title: row.title,
    description: row.description,
    status: row.status,
    priority: row.priority,
    dueDate: row.due_date,
    parentTaskId: row.parent_task_id,
    position: row.position,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function buildTaskListFilters(filters: ListTasksFilters): {
  clauses: string[];
  parameters: Record<string, SqlParameter>;
} {
  const clauses: string[] = [];
  const parameters: Record<string, SqlParameter> = {};

  addInClause(clauses, parameters, "taskId", filters.taskIds, (ids) => `t.id IN (${ids})`);
  if (filters.projectId !== undefined) {
    clauses.push("t.project_id = @projectId");
    parameters.projectId = filters.projectId;
  }
  addInClause(clauses, parameters, "status", filters.statuses, (ids) => `t.status IN (${ids})`);
  addInClause(
    clauses,
    parameters,
    "priority",
    filters.priorities,
    (ids) => `t.priority IN (${ids})`,
  );
  addInClause(
    clauses,
    parameters,
    "label",
    filters.labelIds,
    (ids) =>
      `EXISTS (SELECT 1 FROM task_labels tl WHERE tl.task_id = t.id AND tl.label_id IN (${ids}))`,
  );
  if (filters.activeOnly === true) {
    clauses.push(`EXISTS (
      SELECT 1 FROM task_threads tt
      WHERE tt.task_id = t.id AND tt.live_status IN ('starting', 'working')
    )`);
  }
  if (filters.parentTaskId === null) {
    clauses.push("t.parent_task_id IS NULL");
  } else if (filters.parentTaskId !== undefined) {
    clauses.push("t.parent_task_id = @parentTaskId");
    parameters.parentTaskId = filters.parentTaskId;
  }
  const search = filters.search?.trim();
  if (search) {
    clauses.push(
      search
        .split(/\s+/)
        .map((term, index) => {
          const name = `search${index}`;
          parameters[name] = `%${escapeLike(term)}%`;
          return `(
            t.title LIKE @${name} ESCAPE '\\'
            OR t.description LIKE @${name} ESCAPE '\\'
            OR (p.prefix || '-' || t.number) LIKE @${name} ESCAPE '\\'
          )`;
        })
        .join(" AND "),
    );
  }
  return { clauses, parameters };
}

function resolveTaskCursor(
  rawCursor: string | undefined,
  sort: TaskSort,
  query: string,
): TaskCursor | null {
  if (rawCursor === undefined) return null;
  const cursor = decodeTaskCursor(rawCursor);
  if (cursor.sort !== sort) {
    throw new TasksPageCursorError(
      "cursor_query_mismatch",
      "task-list cursor does not match --sort; start again without --cursor",
    );
  }
  if (cursor.query !== query) {
    throw new TasksPageCursorError(
      "cursor_query_mismatch",
      "task-list cursor does not match the current filters; start again without --cursor",
    );
  }
  return cursor;
}

function bindCursorParameters(parameters: Record<string, SqlParameter>, cursor: TaskCursor): void {
  parameters.cursorPriority = cursor.key.priority;
  parameters.cursorDueNull = cursor.key.dueNull;
  parameters.cursorDueDate = cursor.key.dueDate;
  parameters.cursorProjectId = cursor.key.projectId;
  parameters.cursorStatus = cursor.key.status;
  parameters.cursorPosition = cursor.key.position;
  parameters.cursorId = cursor.key.id;
}

function buildCursorClauses(
  sort: TaskSort,
  hasCursor: boolean,
): { orderBy: string; cursorWhere: string } {
  const sortKeys = TASK_SORT_KEYS[sort];
  const columns = sortKeys.map((entry) => entry.column).join(", ");
  if (!hasCursor) return { orderBy: columns, cursorWhere: "" };
  const params = sortKeys.map((entry) => entry.param).join(", ");
  return { orderBy: columns, cursorWhere: `WHERE (${columns}) > (${params})` };
}

function cursorFromRow(row: TaskPageRow, revision: number, query: string, sort: TaskSort): string {
  return encodeTaskCursor({
    version: 1,
    revision,
    query,
    sort,
    key: {
      priority: row.cursor_priority,
      dueNull: row.cursor_due_null,
      dueDate: row.cursor_due_date,
      projectId: row.cursor_project_id,
      status: row.cursor_status,
      position: row.cursor_position,
      id: row.cursor_id,
    },
  });
}

interface TaskStoreDeps {
  requireProject: (id: string) => Project;
  createLabel: (input: CreateLabelInput) => Label;
  getLabelByProjectAndName: (projectId: string, name: string) => Label | undefined;
  listLabelsForTask: (taskId: string) => Label[];
}

export function createTaskStore(db: PluginDatabase, deps: TaskStoreDeps) {
  const taskSelect = `
    SELECT t.*, p.prefix AS project_prefix
    FROM tasks t
    JOIN projects p ON p.id = t.project_id
  `;
  const getTaskRow = db.prepare<[string], TaskRow>(`${taskSelect} WHERE t.id = ?`);
  const getTaskByKeyRow = db.prepare<[string, number], TaskRow>(
    `${taskSelect} WHERE p.prefix = ? COLLATE NOCASE AND t.number = ?`,
  );
  // A moved task keeps answering to its old keys. A live key always wins over an alias.
  const getTaskByAliasRow = db.prepare<[string, number], TaskRow>(
    `${taskSelect}
     JOIN task_key_aliases a ON a.task_id = t.id
     WHERE a.prefix = ? AND a.number = ?`,
  );
  const allocateTaskNumbers = db.prepare<[number, string, number]>(
    `UPDATE projects SET next_task_number = next_task_number + ?
     WHERE id = ? AND next_task_number = ?`,
  );
  const nextColumnPosition = db.prepare<[string, Task["status"]], { position: number }>(
    `SELECT COALESCE(MAX(position), 0) + ${POSITION_STEP} AS position
     FROM tasks WHERE project_id = ? AND status = ?`,
  );
  const recordKeyAlias = db.prepare<[string, number, string]>(
    `INSERT INTO task_key_aliases (prefix, number, task_id) VALUES (?, ?, ?)
     ON CONFLICT (prefix, number) DO UPDATE SET task_id = excluded.task_id`,
  );
  const dropKeyAlias = db.prepare<[string, number]>(
    "DELETE FROM task_key_aliases WHERE prefix = ? AND number = ?",
  );
  const moveTaskRow = db.prepare<[string, number, number, string | null, string, string]>(
    `UPDATE tasks SET project_id = ?, number = ?, position = ?, parent_task_id = ?, updated_at = ?
     WHERE id = ?`,
  );
  const clearTaskLabels = db.prepare<[string]>("DELETE FROM task_labels WHERE task_id = ?");
  const linkTaskLabel = db.prepare<[string, string]>(
    `INSERT INTO task_labels (task_id, label_id) VALUES (?, ?)
     ON CONFLICT (task_id, label_id) DO NOTHING`,
  );

  function getTask(id: string): Task | undefined {
    const row = getTaskRow.get(id);
    return row ? taskFromRow(row) : undefined;
  }

  function getTaskByKey(key: string): Task | undefined {
    const match = /^([A-Za-z][A-Za-z0-9]{0,9})-(\d+)$/.exec(key.trim());
    if (!match) return undefined;
    const [, prefix, number] = match;
    if (prefix === undefined || number === undefined) return undefined;
    const row =
      getTaskByKeyRow.get(prefix, Number(number)) ?? getTaskByAliasRow.get(prefix, Number(number));
    return row ? taskFromRow(row) : undefined;
  }

  function requireTask(id: string): Task {
    const task = getTask(id);
    if (!task) throw new Error(`Task not found: ${id}`);
    return task;
  }

  function validateTaskParent(
    projectId: string,
    parentTaskId: string | null,
    ownId?: string,
  ): void {
    if (parentTaskId === null) return;
    if (parentTaskId === ownId) {
      throw new TasksStoreError("task_parent_invalid", "A task cannot be its own parent");
    }
    const parent = requireTask(parentTaskId);
    if (parent.projectId !== projectId) {
      throw new TasksStoreError(
        "subtask_project_mismatch",
        "A sub-task must belong to the same project as its parent",
      );
    }
    if (parent.parentTaskId !== null) {
      throw new TasksStoreError(
        "subtask_depth_exceeded",
        "Tasks support at most one level of sub-tasks",
      );
    }
    if (ownId) {
      const hasChildren = db
        .prepare<[string], { found: number }>(
          "SELECT 1 AS found FROM tasks WHERE parent_task_id = ? LIMIT 1",
        )
        .get(ownId);
      if (hasChildren) {
        throw new TasksStoreError(
          "subtask_depth_exceeded",
          "A task with sub-tasks cannot itself become a sub-task",
        );
      }
    }
  }

  const createTaskTransaction = db.transaction((input: CreateTaskInput): Task => {
    const project = deps.requireProject(input.projectId);
    const id = createUlid();
    const status = input.status ?? "backlog";
    const parentTaskId = input.parentTaskId ?? null;
    validateTaskParent(project.id, parentTaskId, id);
    const position = nextColumnPosition.get(project.id, status)?.position ?? POSITION_STEP;
    const createdAt = nowIso();

    const allocated = allocateTaskNumbers.run(1, project.id, project.nextTaskNumber);
    if (allocated.changes !== 1) {
      throw new Error(`Could not allocate the next task number for ${project.id}`);
    }

    db.prepare<
      [
        string,
        string,
        number,
        string,
        string,
        Task["status"],
        Task["priority"],
        string | null,
        string | null,
        number,
        string,
        string,
        string,
      ]
    >(
      `
      INSERT INTO tasks (
        id, project_id, number, title, description, status, priority, due_date,
        parent_task_id, position, created_at, updated_at, status_changed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `,
    ).run(
      id,
      project.id,
      project.nextTaskNumber,
      requireNonEmpty(input.title, "Task title"),
      input.description ?? "",
      status,
      input.priority ?? "none",
      validateDueDate(input.dueDate ?? null),
      parentTaskId,
      position,
      createdAt,
      createdAt,
      createdAt,
    );
    return requireTask(id);
  });

  function createTask(input: CreateTaskInput): Task {
    return createTaskTransaction(input);
  }

  function listTasksPage(filters: ListTasksFilters = {}): ListTasksPage {
    const limit = filters.limit ?? TASKS_PAGE_DEFAULT_LIMIT;
    if (!Number.isInteger(limit) || limit < 1 || limit > TASKS_PAGE_MAX_LIMIT) {
      throw new Error(`Task page limit must be an integer from 1 to ${TASKS_PAGE_MAX_LIMIT}`);
    }
    const sort = filters.sort ?? "manual";
    const query = taskQueryFingerprint(filters, sort);
    const cursor = resolveTaskCursor(filters.cursor, sort, query);
    const { clauses, parameters } = buildTaskListFilters(filters);
    const { orderBy, cursorWhere } = buildCursorClauses(sort, cursor !== null);
    if (cursor !== null) bindCursorParameters(parameters, cursor);
    parameters.pageLimit = limit + 1;
    const filteredWhere = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";

    const readPage = db.transaction((): ListTasksPage => {
      const revision = db
        .prepare<[], TaskListRevisionRow>("SELECT revision FROM task_list_revision WHERE id = 1")
        .get()?.revision;
      if (revision === undefined) {
        throw new Error("Task-list revision state is unavailable");
      }
      if (cursor !== null && cursor.revision !== revision) {
        throw new TasksPageCursorError(
          "stale_cursor",
          "task-list data changed after this cursor was issued; restart pagination without --cursor",
        );
      }

      const rows = db
        .prepare<Record<string, SqlParameter>, TaskPageRow>(
          `
            WITH filtered_tasks AS (
              SELECT
                t.*,
                p.prefix AS project_prefix,
                CASE t.priority
                  WHEN 'urgent' THEN 0
                  WHEN 'high' THEN 1
                  WHEN 'medium' THEN 2
                  WHEN 'low' THEN 3
                  WHEN 'none' THEN 4
                  ELSE 5
                END AS cursor_priority,
                CASE WHEN t.due_date IS NULL THEN 1 ELSE 0 END AS cursor_due_null,
                COALESCE(t.due_date, '') AS cursor_due_date,
                t.project_id AS cursor_project_id,
                t.status AS cursor_status,
                t.position AS cursor_position,
                t.id AS cursor_id
              FROM tasks t
              JOIN projects p ON p.id = t.project_id
              ${filteredWhere}
            )
            SELECT *
            FROM filtered_tasks
            ${cursorWhere}
            ORDER BY ${orderBy}
            LIMIT @pageLimit
          `,
        )
        .all(parameters);
      const hasMore = rows.length > limit;
      const pageRows = rows.slice(0, limit);
      const last = pageRows.at(-1);
      return {
        tasks: pageRows.map(taskFromRow),
        nextCursor:
          hasMore && last !== undefined ? cursorFromRow(last, revision, query, sort) : null,
      };
    });

    return readPage();
  }

  function listTasks(filters: ListTasksFilters = {}): Task[] {
    const unpagedFilters: ListTasksFilters = { ...filters };
    delete unpagedFilters.limit;
    delete unpagedFilters.cursor;
    const tasks: Task[] = [];
    let cursor: string | undefined;
    do {
      const page = listTasksPage({
        ...unpagedFilters,
        limit: TASKS_PAGE_MAX_LIMIT,
        ...(cursor === undefined ? {} : { cursor }),
      });
      tasks.push(...page.tasks);
      cursor = page.nextCursor ?? undefined;
    } while (cursor !== undefined);
    return tasks;
  }

  function listSubtasks(parentTaskId: string): Task[] {
    requireTask(parentTaskId);
    return db
      .prepare<[string], TaskRow>(
        `
        ${taskSelect}
        WHERE t.parent_task_id = ?
        ORDER BY t.position, t.created_at, t.id
      `,
      )
      .all(parentTaskId)
      .map(taskFromRow);
  }

  const updateTaskTransaction = db.transaction((id: string, input: UpdateTaskInput): Task => {
    const current = requireTask(id);
    const status = input.status ?? current.status;
    const parentTaskId =
      input.parentTaskId === undefined ? current.parentTaskId : input.parentTaskId;
    validateTaskParent(current.projectId, parentTaskId, id);

    const position =
      status !== current.status
        ? (nextColumnPosition.get(current.projectId, status)?.position ?? POSITION_STEP)
        : current.position;

    const updatedAt = nowIso();
    db.prepare<
      [
        string,
        string,
        Task["status"],
        Task["priority"],
        string | null,
        string | null,
        number,
        string,
        Task["status"],
        string,
        string,
      ]
    >(
      `
        UPDATE tasks SET
          title = ?, description = ?, status = ?, priority = ?, due_date = ?,
          parent_task_id = ?, position = ?, updated_at = ?,
          status_changed_at = CASE WHEN status <> ? THEN ? ELSE status_changed_at END
        WHERE id = ?
      `,
    ).run(
      input.title === undefined ? current.title : requireNonEmpty(input.title, "Task title"),
      input.description ?? current.description,
      status,
      input.priority ?? current.priority,
      input.dueDate === undefined ? current.dueDate : validateDueDate(input.dueDate),
      parentTaskId,
      position,
      updatedAt,
      status,
      updatedAt,
      id,
    );
    return requireTask(id);
  });

  function updateTask(id: string, input: UpdateTaskInput): Task {
    return updateTaskTransaction(id, input);
  }

  // Moves a task and its sub-tasks to another project. Each gets a fresh number there, lands at
  // the end of its status column, keeps its old key as an alias, and has its labels remapped by
  // name, creating any the target project lacks. A sub-task moved on its own leaves its parent,
  // because a sub-task must share its parent's project.
  const moveTaskToProjectTransaction = db.transaction(
    (id: string, projectId: string): MoveTaskToProjectResult => {
      const root = requireTask(id);
      const target = deps.requireProject(projectId);
      if (root.projectId === target.id) return { task: root, moved: [] };
      const source = deps.requireProject(root.projectId);
      const moving = [root, ...listSubtasks(root.id)];

      const allocated = allocateTaskNumbers.run(moving.length, target.id, target.nextTaskNumber);
      if (allocated.changes !== 1) {
        throw new Error(`Could not allocate task numbers for ${target.id}`);
      }

      const updatedAt = nowIso();
      const moved = moving.map((task, index) => {
        const number = target.nextTaskNumber + index;
        const sourceLabels = deps.listLabelsForTask(task.id);
        recordKeyAlias.run(source.prefix, task.number, task.id);
        dropKeyAlias.run(target.prefix, number);
        moveTaskRow.run(
          target.id,
          number,
          nextColumnPosition.get(target.id, task.status)?.position ?? POSITION_STEP,
          task.id === root.id ? null : root.id,
          updatedAt,
          task.id,
        );
        clearTaskLabels.run(task.id);
        for (const label of sourceLabels) {
          const targetLabel =
            deps.getLabelByProjectAndName(target.id, label.name) ??
            deps.createLabel({ projectId: target.id, name: label.name, color: label.color });
          linkTaskLabel.run(task.id, targetLabel.id);
        }
        return { previousKey: task.key, task: requireTask(task.id) };
      });
      return { task: requireTask(root.id), moved };
    },
  );

  function moveTaskToProject(id: string, projectId: string): MoveTaskToProjectResult {
    return moveTaskToProjectTransaction(id, projectId);
  }

  function renormalizeColumn(
    projectId: string,
    status: Task["status"],
    excludedTaskId: string,
  ): string[] {
    const rows = db
      .prepare<[string, Task["status"], string], { id: string }>(
        `
        SELECT id FROM tasks
        WHERE project_id = ? AND status = ? AND id <> ?
        ORDER BY position, id
      `,
      )
      .all(projectId, status, excludedTaskId);
    const update = db.prepare<[number, string]>("UPDATE tasks SET position = ? WHERE id = ?");
    rows.forEach((row, index) => update.run((index + 1) * POSITION_STEP, row.id));
    return rows.map((row) => row.id);
  }

  // Use the same tiebreaker as the board when repairing legacy equal positions.
  const adjacent = (side: "before" | "after") =>
    db.prepare<
      [string, Task["status"], string, number, string],
      Neighbor
    >(`SELECT id, position FROM tasks
     WHERE project_id = ? AND status = ? AND id <> ?
       AND (position, id) ${side === "before" ? "<" : ">"} (?, ?)
     ORDER BY ${side === "before" ? "position DESC, id DESC" : "position, id"}
     LIMIT 1`);
  const predecessor = adjacent("before");
  const successor = adjacent("after");
  const lastInColumn = db.prepare<[string, Task["status"], string], Neighbor>(
    `SELECT id, position FROM tasks
     WHERE project_id = ? AND status = ? AND id <> ?
     ORDER BY position DESC, id DESC LIMIT 1`,
  );

  const updatePositionTransaction = db.transaction(
    (id: string, input: UpdateTaskPositionInput): { task: Task; renumberedTaskIds: string[] } => {
      const task = requireTask(id);
      if (input.beforeTaskId === id || input.afterTaskId === id) {
        throw new Error("A task cannot be its own reorder neighbor");
      }

      const readNeighbor = (neighborId: string | null | undefined): Neighbor | undefined => {
        if (neighborId == null) return undefined;
        const neighbor = requireTask(neighborId);
        if (neighbor.projectId !== task.projectId || neighbor.status !== input.status) {
          throw new Error("Reorder neighbors must be in the destination project and status");
        }
        return neighbor;
      };

      let before = readNeighbor(input.beforeTaskId);
      let after = readNeighbor(input.afterTaskId);
      if (
        before &&
        after &&
        (before.position > after.position ||
          (before.position === after.position && before.id >= after.id))
      ) {
        throw new Error("The before neighbor must sort before the after neighbor");
      }

      // Another move can fill this gap before the transaction starts. Insert
      // immediately before the right anchor (or after a lone left anchor).
      if (after) {
        before = predecessor.get(task.projectId, input.status, id, after.position, after.id);
      } else if (before) {
        after = successor.get(task.projectId, input.status, id, before.position, before.id);
      } else {
        before = lastInColumn.get(task.projectId, input.status, id);
      }

      let renumberedTaskIds: string[] = [];
      if (needsRenumbering(before, after)) {
        renumberedTaskIds = renormalizeColumn(task.projectId, input.status, id);
        before = readNeighbor(before?.id);
        after = readNeighbor(after?.id);
      }

      let position: number;
      if (before && after) position = before.position + (after.position - before.position) / 2;
      else if (before) position = before.position + POSITION_STEP;
      else if (after) position = after.position / 2;
      else position = POSITION_STEP;

      const updatedAt = nowIso();
      db.prepare<[Task["status"], number, string, Task["status"], string, string]>(
        `
        UPDATE tasks SET
          status = ?, position = ?, updated_at = ?,
          status_changed_at = CASE WHEN status <> ? THEN ? ELSE status_changed_at END
        WHERE id = ?
      `,
      ).run(input.status, position, updatedAt, input.status, updatedAt, id);
      return { task: requireTask(id), renumberedTaskIds };
    },
  );

  // Renormalizing rewrites every other position in the column, so callers get
  // those ids back to publish alongside the moved task.
  function updatePosition(
    id: string,
    input: UpdateTaskPositionInput,
  ): { task: Task; renumberedTaskIds: string[] } {
    return updatePositionTransaction(id, input);
  }

  function deleteTask(id: string): boolean {
    return db.prepare<[string]>("DELETE FROM tasks WHERE id = ?").run(id).changes > 0;
  }

  function openTaskCount(): number {
    return (
      db
        .prepare<[], { count: number }>(
          `
            SELECT COUNT(*) AS count
            FROM tasks
            WHERE status NOT IN ('done', 'canceled')
          `,
        )
        .get()?.count ?? 0
    );
  }

  return {
    createTask,
    getTask,
    getTaskByKey,
    requireTask,
    listTasksPage,
    listTasks,
    listSubtasks,
    updateTask,
    moveTaskToProject,
    updatePosition,
    deleteTask,
    openTaskCount,
  };
}
