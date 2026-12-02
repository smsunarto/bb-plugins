import { accentColor } from "../shared/colors.js";
import type { SidebarProjectSummary } from "../shared/contract.js";
import {
  createUlid,
  nowIso,
  requireNonEmpty,
  validateLinkedBbProjectId,
  validatePrefix,
  type PluginDatabase,
} from "./shared";
import type { CreateProjectInput, Folder, Project, UpdateProjectInput } from "./types";

interface ProjectRow {
  id: string;
  name: string;
  prefix: string;
  next_task_number: number;
  color: string;
  folder_id: string | null;
  linked_bb_project_id: string | null;
  linked_bb_project_name: string | null;
  created_at: string;
}

interface CountRow {
  count: number;
}

interface PrefixRow {
  found: number;
}

interface SummaryRow {
  project_id: string;
  task_count: number;
  active_agent_count: number;
}

function projectFromRow(row: ProjectRow): Project {
  return {
    id: row.id,
    name: row.name,
    prefix: row.prefix,
    nextTaskNumber: row.next_task_number,
    color: accentColor(row.color),
    folderId: row.folder_id,
    linkedBbProjectId: row.linked_bb_project_id,
    linkedBbProjectName: row.linked_bb_project_id === null ? null : row.linked_bb_project_name,
    createdAt: row.created_at,
  };
}

export function createProjectStore(
  db: PluginDatabase,
  deps: { requireFolder: (id: string) => Folder },
) {
  const getProjectRow = db.prepare<[string], ProjectRow>("SELECT * FROM projects WHERE id = ?");

  function getProject(id: string): Project | undefined {
    const row = getProjectRow.get(id);
    return row ? projectFromRow(row) : undefined;
  }

  function requireProject(id: string): Project {
    const project = getProject(id);
    if (!project) throw new Error(`Project not found: ${id}`);
    return project;
  }

  function createProject(input: CreateProjectInput): Project {
    const id = createUlid();
    const folderId = input.folderId ?? null;
    if (folderId !== null) deps.requireFolder(folderId);
    db.prepare<[string, string, string, string, string | null, string | null, string]>(
      `
      INSERT INTO projects
        (id, name, prefix, next_task_number, color, folder_id, linked_bb_project_id, created_at)
      VALUES (?, ?, ?, 1, ?, ?, ?, ?)
    `,
    ).run(
      id,
      requireNonEmpty(input.name, "Project name"),
      validatePrefix(input.prefix),
      accentColor(requireNonEmpty(input.color, "Project color")),
      folderId,
      validateLinkedBbProjectId(input.linkedBbProjectId ?? null),
      nowIso(),
    );
    return requireProject(id);
  }

  function listProjects(folderId?: string | null): Project[] {
    if (folderId === undefined) {
      return db
        .prepare<[], ProjectRow>("SELECT * FROM projects ORDER BY name COLLATE NOCASE, id")
        .all()
        .map(projectFromRow);
    }
    const rows =
      folderId === null
        ? db
            .prepare<[], ProjectRow>(
              "SELECT * FROM projects WHERE folder_id IS NULL ORDER BY name COLLATE NOCASE, id",
            )
            .all()
        : db
            .prepare<[string], ProjectRow>(
              "SELECT * FROM projects WHERE folder_id = ? ORDER BY name COLLATE NOCASE, id",
            )
            .all(folderId);
    return rows.map(projectFromRow);
  }

  function updateProject(id: string, input: UpdateProjectInput): Project {
    const current = requireProject(id);
    const folderId = input.folderId === undefined ? current.folderId : input.folderId;
    if (folderId !== null) deps.requireFolder(folderId);
    const linkedBbProjectId =
      input.linkedBbProjectId === undefined
        ? current.linkedBbProjectId
        : validateLinkedBbProjectId(input.linkedBbProjectId);
    db.prepare<[string, string, string, string | null, string | null, string | null, string]>(
      `
      UPDATE projects
      SET name = ?, prefix = ?, color = ?, folder_id = ?, linked_bb_project_id = ?,
        linked_bb_project_name = ?
      WHERE id = ?
    `,
    ).run(
      input.name === undefined ? current.name : requireNonEmpty(input.name, "Project name"),
      input.prefix === undefined ? current.prefix : validatePrefix(input.prefix),
      input.color === undefined
        ? current.color
        : accentColor(requireNonEmpty(input.color, "Project color")),
      folderId,
      linkedBbProjectId,
      // A new link's name is looked up again; the old one named another project.
      linkedBbProjectId === current.linkedBbProjectId ? current.linkedBbProjectName : null,
      id,
    );
    return requireProject(id);
  }

  /**
   * Record linked bb projects' names as bb last reported them; returns whether any changed. A
   * project whose link is not in `names` keeps its last name.
   */
  function recordLinkedBbProjectNames(names: ReadonlyMap<string, string>): boolean {
    const update = db.prepare<[string, string, string]>(
      `
      UPDATE projects SET linked_bb_project_name = ?
      WHERE linked_bb_project_id = ? AND linked_bb_project_name IS NOT ?
    `,
    );
    let changed = false;
    for (const [bbProjectId, name] of names) {
      if (update.run(name, bbProjectId, name).changes > 0) changed = true;
    }
    return changed;
  }

  function deleteProject(id: string): boolean {
    return db.prepare<[string]>("DELETE FROM projects WHERE id = ?").run(id).changes > 0;
  }

  function projectTaskCount(projectId: string): number {
    return (
      db
        .prepare<[string], CountRow>("SELECT COUNT(*) AS count FROM tasks WHERE project_id = ?")
        .get(projectId)?.count ?? 0
    );
  }

  function projectPrefixExists(prefix: string, excludingProjectId: string): boolean {
    return Boolean(
      db
        .prepare<[string, string], PrefixRow>(
          `
            SELECT 1 AS found FROM projects
            WHERE prefix = ? COLLATE NOCASE AND id <> ?
            LIMIT 1
          `,
        )
        .get(prefix, excludingProjectId),
    );
  }

  function sidebarSummary(): SidebarProjectSummary[] {
    return db
      .prepare<[], SummaryRow>(
        `
          SELECT
            p.id AS project_id,
            COUNT(DISTINCT t.id) AS task_count,
            COUNT(DISTINCT CASE
              WHEN tt.live_status IN ('starting', 'working') THEN tt.thread_id
            END) AS active_agent_count
          FROM projects p
          LEFT JOIN tasks t
            ON t.project_id = p.id
            AND t.parent_task_id IS NULL
          LEFT JOIN task_threads tt ON tt.task_id = t.id
          GROUP BY p.id
          ORDER BY p.name COLLATE NOCASE, p.id
        `,
      )
      .all()
      .map((row) => ({
        projectId: row.project_id,
        taskCount: row.task_count,
        activeAgentCount: row.active_agent_count,
      }));
  }

  return {
    createProject,
    getProject,
    requireProject,
    listProjects,
    updateProject,
    recordLinkedBbProjectNames,
    deleteProject,
    projectTaskCount,
    projectPrefixExists,
    sidebarSummary,
  };
}
