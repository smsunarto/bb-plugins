import { sqlOps, type Database } from "./sql.ts";

export const TASK_OWNER_SOURCES = ["created", "dispatched", "claimed", "inferred"] as const;
export type TaskOwnerSource = (typeof TASK_OWNER_SOURCES)[number];

export type Repo = {
  bbProjectId: string;
  /** The bound Linear team; all three are null for a repo added without one. */
  linearOrganizationId: string | null;
  linearTeamId: string | null;
  linearTeamKey: string | null;
};

/** A repo's folder on its Captain's project: the path, and the project source it was added to. */
export type RepoFolder = { path: string; sourceId: string | null };

export type CaptainRow = {
  threadId: string;
  name: string;
  homeProjectId: string;
  createdAt: number;
  archivedAt: number | null;
  repos: Repo[];
  /** Whether the home project is this Captain's alone, as from BBP-292 to BBP-205: its Drive and repos are its folders. */
  ownProject: boolean;
};

/** What `putCaptain` writes; `ownProject` defaults to false, the shared project. */
export type CaptainInput = Omit<CaptainRow, "archivedAt" | "ownProject"> & { ownProject?: boolean };

const CAPTAIN_COLS = `active_thread_id AS threadId, name, home_project_id AS homeProjectId,
  created_at AS createdAt, archived_at AS archivedAt, own_project AS ownProject`;
type RawCaptain = Omit<CaptainRow, "repos" | "ownProject"> & { ownProject: number };

export function captainsTables(db: Database) {
  const { run, get, all, owner } = sqlOps(db);
  const reposSql = `SELECT bb_project_id AS bbProjectId, linear_organization_id AS linearOrganizationId,
      linear_team_id AS linearTeamId, linear_team_key AS linearTeamKey
    FROM captain_repos WHERE captain_id = ? ORDER BY rowid`;
  const liveSql = `SELECT ${CAPTAIN_COLS} FROM captains WHERE archived_at IS NULL ORDER BY created_at, active_thread_id`;
  const toCaptain = (row: RawCaptain): CaptainRow => ({
    ...row,
    ownProject: row.ownProject === 1,
    repos: all<Repo>(reposSql, [owner(row.threadId)]),
  });
  function putRepo(captainId: string, r: Repo): void {
    run(
      `INSERT INTO captain_repos (captain_id,bb_project_id,linear_organization_id,linear_team_id,linear_team_key)
       VALUES (?,?,?,?,?) ON CONFLICT (captain_id,bb_project_id) DO UPDATE SET
       linear_organization_id=excluded.linear_organization_id,linear_team_id=excluded.linear_team_id,linear_team_key=excluded.linear_team_key`,
      [owner(captainId), r.bbProjectId, r.linearOrganizationId, r.linearTeamId, r.linearTeamKey],
    );
  }

  return {
    /** Every Captain not archived, oldest first. */
    liveCaptains: (): CaptainRow[] => all<RawCaptain>(liveSql).map(toCaptain),
    /** Same order without loading every Captain's repos for menus and membership checks. */
    liveCaptainIdentities: (): Pick<CaptainRow, "threadId" | "name" | "homeProjectId">[] =>
      all<RawCaptain>(liveSql),
    captain(threadId: string): CaptainRow | null {
      const row = get<RawCaptain>(
        `SELECT ${CAPTAIN_COLS} FROM captains WHERE active_thread_id = ?`,
        [threadId],
      );
      return row === undefined ? null : toCaptain(row);
    },
    /** Insert a Captain and its repos, or converge an existing row to them. */
    putCaptain(c: CaptainInput): void {
      db.transaction(() => {
        run(
          `INSERT INTO captains (captain_id, active_thread_id, name, home_project_id, created_at, own_project)
           VALUES ('cap_' || lower(hex(randomblob(10))), ?, ?, ?, ?, ?)
           ON CONFLICT (active_thread_id) DO UPDATE SET name = excluded.name, home_project_id = excluded.home_project_id, own_project = excluded.own_project`,
          [c.threadId, c.name, c.homeProjectId, c.createdAt, c.ownProject === true ? 1 : 0],
        );
        for (const repo of c.repos) putRepo(c.threadId, repo);
      })();
    },
    /** Change a Captain's home project, and with it each routine's automation. */
    rehome(
      threadId: string,
      projectId: string,
      ownProject: boolean,
      automations: ReadonlyMap<string, string | null>,
    ): void {
      run("UPDATE captains SET home_project_id = ?, own_project = ? WHERE active_thread_id = ?", [
        projectId,
        ownProject ? 1 : 0,
        threadId,
      ]);
      for (const [routineId, automationId] of automations)
        run("UPDATE routines SET automation_id = ? WHERE id = ?", [automationId, routineId]);
    },
    /** Live Captains the user hid into the sidebar's Shelved group, oldest first. */
    hiddenCaptainIds: (): string[] =>
      all<{ id: string }>(
        "SELECT active_thread_id AS id FROM captains WHERE archived_at IS NULL AND hidden_at IS NOT NULL ORDER BY created_at, active_thread_id",
      ).map((row) => row.id),
    /** Hide a live Captain at `at`, or show it again with null; an existing hide keeps its time. */
    setCaptainHidden(threadId: string, at: number | null): void {
      if (at === null)
        run("UPDATE captains SET hidden_at = NULL WHERE active_thread_id = ?", [threadId]);
      else
        run(
          "UPDATE captains SET hidden_at = COALESCE(hidden_at, ?) WHERE active_thread_id = ? AND archived_at IS NULL",
          [at, threadId],
        );
    },
    /** Archive a Captain. Its open starts go too. */
    archiveCaptain(threadId: string, at: number): void {
      db.transaction(() => {
        run(
          "UPDATE captains SET archived_at = ? WHERE active_thread_id = ? AND archived_at IS NULL",
          [at, threadId],
        );
        // A deleted source can only be recovered by archive. Release the dispatch
        // hold and its steps atomically with the record, without queuing delivery.
        run(
          "DELETE FROM model_move_steps WHERE source IN (SELECT source FROM model_moves WHERE source=? OR successor=?)",
          [threadId, threadId],
        );
        run("DELETE FROM model_moves WHERE source=? OR successor=?", [threadId, threadId]);
        run("DELETE FROM crew_starts WHERE captain_id = ?", [owner(threadId)]);
      })();
    },
    putRepo,
    /** The bb projects any Captain, archived ones too, has bound to a team, newest first. */
    projectsOfTeam: (team: string): string[] =>
      all<{ id: string }>(
        "SELECT bb_project_id AS id FROM captain_repos WHERE linear_team_key = ? OR linear_team_id = ? ORDER BY rowid DESC",
        [team, team],
      ).map((row) => row.id),
    /** The folder `repo add` put on the Captain's project for a repo, and its source; null when none. */
    repoFolder(captainId: string, bbProjectId: string): RepoFolder | null {
      const row = get<{ folder_path: string | null; folder_source_id: string | null }>(
        "SELECT folder_path, folder_source_id FROM captain_repos WHERE captain_id = ? AND bb_project_id = ?",
        [owner(captainId), bbProjectId],
      );
      return row?.folder_path == null
        ? null
        : { path: row.folder_path, sourceId: row.folder_source_id };
    },
    setRepoFolder(captainId: string, bbProjectId: string, folder: RepoFolder | null): void {
      run(
        "UPDATE captain_repos SET folder_path = ?, folder_source_id = ? WHERE captain_id = ? AND bb_project_id = ?",
        [folder?.path ?? null, folder?.sourceId ?? null, owner(captainId), bbProjectId],
      );
    },
    removeRepo(captainId: string, bbProjectId: string): void {
      run("DELETE FROM captain_repos WHERE captain_id = ? AND bb_project_id = ?", [
        owner(captainId),
        bbProjectId,
      ]);
    },
    roleExecution: () =>
      get<{ settings: string }>("SELECT settings FROM role_execution") ?? { settings: "{}" },
    saveRoleExecution(settings: string) {
      run(
        "INSERT INTO role_execution (singleton, settings) VALUES (1, ?) ON CONFLICT (singleton) DO UPDATE SET settings = excluded.settings",
        [settings],
      );
    },
    /** A role's saved ladder as stored JSON, or null for the default. */
    ladderJson: (role: string): string | null =>
      get<{ rungs: string }>("SELECT rungs FROM role_ladders WHERE role = ?", [role])?.rungs ??
      null,
    /** Save a role's ladder; null goes back to the default. */
    setLadderJson(role: string, rungs: string | null, at: number): void {
      if (rungs === null) run("DELETE FROM role_ladders WHERE role = ?", [role]);
      else
        run(
          "INSERT INTO role_ladders (role, rungs, updated_at) VALUES (?, ?, ?) ON CONFLICT (role) DO UPDATE SET rungs = excluded.rungs, updated_at = excluded.updated_at",
          [role, rungs, at],
        );
    },
  };
}

export function taskOwnersTables(db: Database) {
  const { run, all, get, owner } = sqlOps(db);
  return {
    /** Record that a Captain owns a task; an existing row keeps its source and time. */
    recordTaskOwner(o: {
      captainId: string;
      taskId: string;
      taskKey: string;
      source: TaskOwnerSource;
      at: number;
    }): void {
      run(
        `INSERT INTO task_owners (captain_id, linear_issue_id, linear_issue_key, source, recorded_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (captain_id, linear_issue_id) WHERE linear_issue_id IS NOT NULL DO NOTHING`,
        [owner(o.captainId), o.taskId, o.taskKey, o.source, o.at],
      );
    },
    ownsTask: (captainId: string, taskId: string) =>
      Boolean(
        get(
          `SELECT 1 FROM task_owners WHERE linear_issue_id IS NOT NULL AND captain_id = ? AND linear_issue_id = ? LIMIT 1`,
          [owner(captainId), taskId],
        ),
      ),
    hasLiveTaskOwner: (taskId: string) =>
      Boolean(
        get(
          `SELECT 1 FROM captains c WHERE c.archived_at IS NULL AND EXISTS (
             SELECT 1 FROM task_owners o WHERE o.captain_id=c.captain_id AND o.linear_issue_id=?
           ) LIMIT 1`,
          [taskId],
        ),
      ),
    /** The ids of the tasks a Captain owns. */
    ownedTaskIds: (captainId: string): Set<string> =>
      new Set(
        all<{ ownerId: string }>(
          `SELECT linear_issue_id AS ownerId FROM task_owners WHERE linear_issue_id IS NOT NULL AND captain_id = ?`,
          [owner(captainId)],
        ).map((row) => row.ownerId),
      ),
    /** Each task a Captain owns: its id and the key it had when it was recorded. */
    ownedTaskKeys: (captainId: string): Map<string, string> =>
      new Map(
        all<{ id: string; key: string }>(
          `SELECT linear_issue_id AS id, linear_issue_key AS key FROM task_owners
           WHERE linear_issue_id IS NOT NULL AND linear_issue_key IS NOT NULL AND captain_id = ?`,
          [owner(captainId)],
        ).map(({ id, key }) => [id, key]),
      ),
    /** Drop a Captain's ownership of a task; false when it had none. */
    releaseTaskOwner: (captainId: string, taskId: string): boolean =>
      run(
        `DELETE FROM task_owners WHERE linear_issue_id IS NOT NULL AND captain_id = ? AND linear_issue_id = ?`,
        [owner(captainId), taskId],
      ).changes > 0,
  };
}
