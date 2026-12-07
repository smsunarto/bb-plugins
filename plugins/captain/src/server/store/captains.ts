import { captainIconSchema, type CaptainIcon, type IconChoice } from "../../contract/icon.ts";
import { NOTICE } from "./asks.ts";
import type { Database } from "./migrations.ts";

export const TASK_OWNER_SOURCES = ["created", "dispatched", "claimed", "inferred"] as const;
export type TaskOwnerSource = (typeof TASK_OWNER_SOURCES)[number];

export type Repo = { bbProjectId: string; tasksProjectKey: string };

/** A repo's folder on its Captain's project: the path, and the project source it was added to. */
export type RepoFolder = { path: string; sourceId: string | null };

export type CaptainRow = {
  threadId: string;
  name: string;
  homeProjectId: string;
  createdAt: number;
  archivedAt: number | null;
  repos: Repo[];
  /** Whether the home project is this Captain's alone, so its Drive and repos are its folders. */
  ownProject: boolean;
};

/** What `putCaptain` writes; `ownProject` defaults to false, the shared project. */
export type CaptainInput = Omit<CaptainRow, "archivedAt" | "ownProject"> & {
  ownProject?: boolean;
};

type CaptainRecord = {
  thread_id: string;
  name: string;
  home_project_id: string;
  created_at: number;
  archived_at: number | null;
  own_project: number;
};
type RepoRecord = { captain_id: string; bb_project_id: string; tasks_project_key: string };

function putRepoRow(db: Database, captainId: string, repo: Repo): void {
  db.prepare(
    `INSERT INTO captain_repos (captain_id, bb_project_id, tasks_project_key) VALUES (?, ?, ?)
     ON CONFLICT (captain_id, bb_project_id) DO UPDATE SET tasks_project_key = excluded.tasks_project_key`,
  ).run(captainId, repo.bbProjectId, repo.tasksProjectKey);
}

export function captainsTables(db: Database) {
  const reposOf = db.prepare<[string], RepoRecord>(
    "SELECT * FROM captain_repos WHERE captain_id = ? ORDER BY rowid",
  );
  const selectCaptain = db.prepare<[string], CaptainRecord>(
    "SELECT * FROM captains WHERE thread_id = ?",
  );
  const selectIcon = db.prepare<[string], { kind: "icon" | "image"; value: string }>(
    "SELECT kind, value FROM captain_icons WHERE thread_id = ?",
  );
  const toCaptain = (row: CaptainRecord): CaptainRow => ({
    threadId: row.thread_id,
    name: row.name,
    homeProjectId: row.home_project_id,
    createdAt: row.created_at,
    archivedAt: row.archived_at,
    ownProject: row.own_project === 1,
    repos: reposOf.all(row.thread_id).map((repo) => ({
      bbProjectId: repo.bb_project_id,
      tasksProjectKey: repo.tasks_project_key,
    })),
  });

  return {
    /** Every Captain not archived, oldest first. */
    liveCaptains(): CaptainRow[] {
      return db
        .prepare<[], CaptainRecord>(
          "SELECT * FROM captains WHERE archived_at IS NULL ORDER BY created_at, thread_id",
        )
        .all()
        .map(toCaptain);
    },
    captain(threadId: string): CaptainRow | null {
      const row = selectCaptain.get(threadId);
      return row === undefined ? null : toCaptain(row);
    },
    /** Every Captain ever registered, archived ones included, oldest first. */
    allCaptains(): CaptainRow[] {
      return db
        .prepare<[], CaptainRecord>("SELECT * FROM captains ORDER BY created_at, thread_id")
        .all()
        .map(toCaptain);
    },
    /** Insert a Captain and its repos, or converge an existing row to them. */
    putCaptain(captain: CaptainInput): void {
      db.transaction(() => {
        db.prepare(
          `INSERT INTO captains (thread_id, name, home_project_id, created_at, own_project)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT (thread_id) DO UPDATE SET name = excluded.name,
             home_project_id = excluded.home_project_id, own_project = excluded.own_project`,
        ).run(
          captain.threadId,
          captain.name,
          captain.homeProjectId,
          captain.createdAt,
          captain.ownProject === true ? 1 : 0,
        );
        for (const repo of captain.repos) putRepoRow(db, captain.threadId, repo);
      })();
    },
    /** Live Captains the user hid into the sidebar's Shelved group, oldest first. */
    hiddenCaptainIds(): string[] {
      return db
        .prepare<[], { thread_id: string }>(
          `SELECT thread_id FROM captains WHERE archived_at IS NULL AND hidden_at IS NOT NULL
           ORDER BY created_at, thread_id`,
        )
        .all()
        .map((row) => row.thread_id);
    },
    /** Hide a live Captain at `at`, or show it again with null; an existing hide keeps its time. */
    setCaptainHidden(threadId: string, at: number | null): void {
      if (at === null) {
        db.prepare("UPDATE captains SET hidden_at = NULL WHERE thread_id = ?").run(threadId);
        return;
      }
      db.prepare(
        "UPDATE captains SET hidden_at = COALESCE(hidden_at, ?) WHERE thread_id = ? AND archived_at IS NULL",
      ).run(at, threadId);
    },
    /** Archive a Captain; its icon goes with it, since only live Captains draw one. */
    archiveCaptain(threadId: string, at: number): void {
      db.transaction(() => {
        db.prepare(
          "UPDATE captains SET archived_at = ? WHERE thread_id = ? AND archived_at IS NULL",
        ).run(at, threadId);
        db.prepare("DELETE FROM captain_icons WHERE thread_id = ?").run(threadId);
      })();
    },
    putRepo(captainId: string, repo: Repo): void {
      putRepoRow(db, captainId, repo);
    },
    /** The folder `repo add` put on the Captain's project for a repo, and its source; null when none. */
    repoFolder(captainId: string, bbProjectId: string): RepoFolder | null {
      const row = db
        .prepare<[string, string], { folder_path: string | null; folder_source_id: string | null }>(
          "SELECT folder_path, folder_source_id FROM captain_repos WHERE captain_id = ? AND bb_project_id = ?",
        )
        .get(captainId, bbProjectId);
      return row?.folder_path == null
        ? null
        : { path: row.folder_path, sourceId: row.folder_source_id };
    },
    setRepoFolder(captainId: string, bbProjectId: string, folder: RepoFolder | null): void {
      db.prepare(
        "UPDATE captain_repos SET folder_path = ?, folder_source_id = ? WHERE captain_id = ? AND bb_project_id = ?",
      ).run(folder?.path ?? null, folder?.sourceId ?? null, captainId, bbProjectId);
    },
    removeRepo(captainId: string, bbProjectId: string): void {
      db.prepare("DELETE FROM captain_repos WHERE captain_id = ? AND bb_project_id = ?").run(
        captainId,
        bbProjectId,
      );
    },
    /** Record that a client last had this Captain open at `at`. */
    setLastSeen(captainId: string, client: string, at: number): void {
      db.prepare(
        `INSERT INTO last_seen (captain_id, client, at) VALUES (?, ?, ?)
         ON CONFLICT (captain_id, client) DO UPDATE SET at = MAX(last_seen.at, excluded.at)`,
      ).run(captainId, client, at);
    },
    /** The newest time any client last had this Captain open, or null before the first. */
    lastSeen(captainId: string): number | null {
      return (
        db
          .prepare<[string], { at: number | null }>(
            "SELECT MAX(at) AS at FROM last_seen WHERE captain_id = ?",
          )
          .get(captainId)?.at ?? null
      );
    },
    /** A role's saved ladder as stored JSON, or null for the default. */
    ladderJson(role: string): string | null {
      return (
        db
          .prepare<[string], { rungs: string }>("SELECT rungs FROM role_ladders WHERE role = ?")
          .get(role)?.rungs ?? null
      );
    },
    /** Save a role's ladder; null goes back to the default. */
    setLadderJson(role: string, rungs: string | null, at: number): void {
      if (rungs === null) {
        db.prepare("DELETE FROM role_ladders WHERE role = ?").run(role);
        return;
      }
      db.prepare(
        `INSERT INTO role_ladders (role, rungs, updated_at) VALUES (?, ?, ?)
         ON CONFLICT (role) DO UPDATE SET rungs = excluded.rungs, updated_at = excluded.updated_at`,
      ).run(role, rungs, at);
    },
    /** The Captain's own icon; the default glyph when it has none. */
    captainIcon(threadId: string): CaptainIcon {
      const row = selectIcon.get(threadId);
      if (row === undefined) return { kind: "default" };
      const icon =
        row.kind === "icon" ? { kind: "icon", name: row.value } : { kind: "image", src: row.value };
      // A row an earlier build stored, such as an SVG, reads as no icon: never a failed read.
      const parsed = captainIconSchema.safeParse(icon);
      return parsed.success ? parsed.data : { kind: "default" };
    },
    /** Set the Captain's icon; null goes back to the default glyph. */
    setCaptainIcon(threadId: string, icon: IconChoice, at: number): void {
      if (icon === null) {
        db.prepare("DELETE FROM captain_icons WHERE thread_id = ?").run(threadId);
        return;
      }
      db.prepare(
        `INSERT INTO captain_icons (thread_id, kind, value, updated_at) VALUES (?, ?, ?, ?)
         ON CONFLICT (thread_id) DO UPDATE SET kind = excluded.kind, value = excluded.value,
           updated_at = excluded.updated_at`,
      ).run(threadId, icon.kind, icon.kind === "icon" ? icon.name : icon.src, at);
    },
  };
}

export function taskOwnersTables(
  db: Database,
  notices: {
    noticeSentAt(key: string): number | null;
    markNoticeSent(key: string, at: number): void;
  },
  oweVerdictCarry: (taskId: string, taskKey: string) => void,
) {
  return {
    /** Record that a Captain owns a task; an existing row keeps its source and time. */
    recordTaskOwner(owner: {
      captainId: string;
      taskId: string;
      taskKey: string;
      source: TaskOwnerSource;
      at: number;
    }): void {
      db.prepare(
        `INSERT INTO task_owners (captain_id, task_id, task_key, source, recorded_at)
         VALUES (?, ?, ?, ?, ?) ON CONFLICT (captain_id, task_id) DO NOTHING`,
      ).run(owner.captainId, owner.taskId, owner.taskKey, owner.source, owner.at);
      // A task Captain comes to own may hold verdicts from before; it owes a read of them.
      oweVerdictCarry(owner.taskId, owner.taskKey);
    },
    /** The ids of the tasks a Captain owns. */
    ownedTaskIds(captainId: string): Set<string> {
      return new Set(
        db
          .prepare<[string], { task_id: string }>(
            "SELECT task_id FROM task_owners WHERE captain_id = ?",
          )
          .all(captainId)
          .map((row) => row.task_id),
      );
    },
    /** Every recorded owner, for the backfill's own inference. */
    allTaskOwners(): { captainId: string; taskId: string; taskKey: string }[] {
      return db
        .prepare<[], { captain_id: string; task_id: string; task_key: string }>(
          "SELECT captain_id, task_id, task_key FROM task_owners ORDER BY rowid",
        )
        .all()
        .map((row) => ({ captainId: row.captain_id, taskId: row.task_id, taskKey: row.task_key }));
    },
    /** Whether the one-time owner backfill has run to the end: a `notices` marker. */
    taskOwnerBackfilled(): boolean {
      return notices.noticeSentAt(NOTICE.ownerBackfill) !== null;
    },
    setTaskOwnerBackfilled(at: number): void {
      notices.markNoticeSent(NOTICE.ownerBackfill, at);
    },
    /** Drop a Captain's ownership of a task; false when it had none. */
    releaseTaskOwner(captainId: string, taskId: string): boolean {
      return (
        db
          .prepare("DELETE FROM task_owners WHERE captain_id = ? AND task_id = ?")
          .run(captainId, taskId).changes > 0
      );
    },
  };
}
