import { Refusal, refuseWith } from "../output.ts";
import type { Database } from "./migrations.ts";
import { sqlOps } from "./references.ts";

// Every table with a Captain id column moves here. switch-model.test.ts lists the
// deliberate exceptions and fails on a table that is in neither place.
export const OWNER_TABLES = [
  "captain_predecessors",
  "captain_repos",
  "crew_roles",
  "asks",
  "notes",
  "last_seen",
  "crew_rules",
  "fallbacks",
  "served_instructions",
  "routines",
  "task_owners",
  "issue_threads",
  "crew_reports",
  "pending_adoptions",
  "write_intents",
  "captain_comments",
  "review_rounds",
  "item_images",
] as const;

type Forward = { from: string; id: string; before: string[]; copy?: string };
type Move = { source: string; successor: string; settings: string; message: string | null };

/** Which project a move takes a Captain from and to; kept in the move's `settings`. */
export type HomeMove = {
  from: string;
  ownProject: boolean;
  to: string;
  /** The old project's folder: the Captain's files stay there. */
  folder: string;
  /** The bb server's machine, where both folders and every Drive are. */
  hostId: string;
};
export type MoveSettings = {
  providerId: string;
  model: string;
  reasoningLevel: string;
  home?: HomeMove;
};
export const moveSettings = (settings: string): MoveSettings => JSON.parse(settings);

/** A project change with the automation each routine has after it. */
type Rehome = { home: HomeMove; automations: ReadonlyMap<string, string | null> };

const HOME = "json_extract(settings,'$.home') IS NOT NULL";
const AUTOMATION = "automation:";

function moveJournalTables(db: Database, { run, get, all }: ReturnType<typeof sqlOps>) {
  const moveStep = (source: string, step: string) =>
    Boolean(get("SELECT 1 FROM model_move_steps WHERE source=? AND step=?", [source, step]));
  const replacePrefix = (source: string, prefix: string, value: string | null) => {
    db.transaction(() => {
      run("DELETE FROM model_move_steps WHERE source=? AND step GLOB ?", [source, `${prefix}*`]);
      if (value !== null)
        run("INSERT INTO model_move_steps VALUES(?,?)", [source, `${prefix}${value}`]);
    })();
  };
  /** The project half of `bindMove`: the home, and each routine's automation with its old one journaled. */
  const rebindHome = (
    journal: string,
    captainId: string,
    forward: boolean,
    { home, automations }: Rehome,
  ) => {
    run("UPDATE captains SET home_project_id=?, own_project=? WHERE thread_id=?", [
      forward ? home.to : home.from,
      !forward && home.ownProject ? 1 : 0,
      captainId,
    ]);
    for (const [routineId, automationId] of automations) {
      if (forward)
        run(
          "INSERT INTO model_move_steps SELECT ?, ? || json_array(id,automation_id) FROM routines WHERE id=?",
          [journal, AUTOMATION, routineId],
        );
      run("UPDATE routines SET automation_id=? WHERE id=?", [automationId, routineId]);
    }
  };
  return {
    moveStep,
    predecessorIds: (id: string) =>
      all<{ former_id: string }>("SELECT former_id FROM captain_predecessors WHERE captain_id=?", [
        id,
      ]).map((row) => row.former_id),
    markMoveStep: (source: string, step: string) => {
      run("INSERT OR IGNORE INTO model_move_steps VALUES(?,?)", [source, step]);
    },
    startMove(source: string, successor: string, settings: string, enabled: string[]) {
      db.transaction(() => {
        run("INSERT INTO model_moves(source,successor,settings) VALUES(?,?,?)", [
          source,
          successor,
          settings,
        ]);
        for (const id of enabled)
          run("INSERT INTO model_move_steps VALUES(?,?)", [source, `resume:${id}`]);
      })();
    },
    forwarding(source: string): Forward | null {
      const row = get<{ step: string }>(
        "SELECT step FROM model_move_steps WHERE source=? AND step GLOB 'forward:*'",
        [source],
      );
      return row ? JSON.parse(row.step.slice("forward:".length)) : null;
    },
    recordForward: (source: string, entry: Forward | null) =>
      replacePrefix(source, "forward:", entry ? JSON.stringify(entry) : null),
    mutedChildren: (source: string) =>
      all<{ id: string }>(
        "SELECT substr(step,6) AS id FROM model_move_steps WHERE source=? AND step GLOB 'auto:*'",
        [source],
      ).map((row) => row.id),
    clearMutedChild: (source: string, child: string) => {
      run("DELETE FROM model_move_steps WHERE source=? AND step=?", [source, `auto:${child}`]);
    },
    heldMessage: (source: string) =>
      get<{ id: string }>(
        "SELECT substr(step,6) AS id FROM model_move_steps WHERE source=? AND step GLOB 'held:*'",
        [source],
      )?.id,
    recordHeld: (source: string, id: string) => replacePrefix(source, "held:", id),
    /** Each routine's automation from before a move between projects, from its journal. */
    movedAutomations: (source: string) =>
      all<{ entry: string }>(
        "SELECT substr(step,?) AS entry FROM model_move_steps WHERE source=? AND step GLOB ?",
        [AUTOMATION.length + 1, source, `${AUTOMATION}*`],
      ).map(({ entry }) => {
        const [routineId, automationId]: [string, string | null] = JSON.parse(entry);
        return { routineId, automationId };
      }),
    /** When a paused routine was due next; null when the pause cost it nothing. */
    dueStep(source: string, routineId: string): number | null {
      const prefix = `due:${routineId}:`;
      const row = get<{ at: string }>(
        "SELECT substr(step,?) AS at FROM model_move_steps WHERE source=? AND step GLOB ?",
        [prefix.length + 1, source, `${prefix}*`],
      );
      return row ? Number(row.at) : null;
    },
    clearDueStep: (source: string, routineId: string) =>
      replacePrefix(source, `due:${routineId}:`, null),
    // A null message reverses the same ownership transaction during abort.
    // `rehome` also changes the project, and with it each routine's automation.
    bindMove(
      source: string,
      successor: string,
      message: string | null,
      drive: string,
      rehome?: Rehome,
    ) {
      const journal = message === null ? successor : source;
      db.transaction(() => {
        db.exec("PRAGMA defer_foreign_keys = ON");
        if (
          run("UPDATE captains SET thread_id=? WHERE thread_id=? AND archived_at IS NULL", [
            successor,
            source,
          ]).changes !== 1
        )
          throw new Error("Captain changed during switch");
        if (rehome) rebindHome(journal, successor, message !== null, rehome);
        for (const table of OWNER_TABLES)
          run(`UPDATE ${table} SET captain_id=? WHERE captain_id=?`, [successor, source]);
        // Abort transferred the history back to its original owner. Drop only its self-entry.
        if (message === null)
          run("DELETE FROM captain_predecessors WHERE captain_id=? AND former_id=?", [
            successor,
            successor,
          ]);
        else
          run("INSERT INTO captain_predecessors(captain_id,former_id) VALUES(?,?)", [
            successor,
            source,
          ]);
        for (const table of ["captain_icons", "served_instructions"])
          run(`UPDATE ${table} SET thread_id=? WHERE thread_id=?`, [successor, source]);
        // Running crew get the new Drive path through the normal instruction diff.
        run(
          "UPDATE served_instructions SET spec=json_set(spec, '$.drive', ?) WHERE captain_id=? AND json_valid(spec)",
          [drive, successor],
        );
        // Timeline sequence numbers are local to the predecessor. Use the task fallback.
        for (const table of ["asks", "notes"]) {
          if (message !== null) {
            run(
              `INSERT INTO model_move_steps SELECT ?, 'seq:${table}:' || json_array(id,message_seq) FROM ${table} WHERE captain_id=?`,
              [journal, successor],
            );
            run(`UPDATE ${table} SET message_seq=-1 WHERE captain_id=?`, [successor]);
          } else {
            const prefix = `seq:${table}:`;
            run(
              `UPDATE ${table} SET message_seq=json_extract(saved,'$[1]') FROM
               (SELECT substr(step,?) AS saved FROM model_move_steps WHERE source=? AND step GLOB ?) WHERE captain_id=? AND id=json_extract(saved,'$[0]')`,
              [prefix.length + 1, journal, `${prefix}*`, successor],
            );
          }
        }
        for (const prefix of ["health", "default-routine"]) {
          const before = `${prefix}:${source}:`;
          run("UPDATE notices SET key=? || substr(key,length(?)+1) WHERE instr(key,?)=1", [
            `${prefix}:${successor}:`,
            before,
            before,
          ]);
        }
        if (
          run("UPDATE model_moves SET message=? WHERE source=? AND successor=?", [
            message,
            journal,
            message === null ? source : successor,
          ]).changes !== 1
        )
          throw new Error("Missing model move");
      })();
    },
    /** `also` runs in the same transaction, while the journal is still there. */
    finishMove(source: string, outcome: "commit" | "abort", also?: () => void) {
      db.transaction(() => {
        also?.();
        // Older versions released before reparenting. Never resend on upgrade.
        if (
          outcome === "commit" &&
          !moveStep(source, "sent") &&
          run(
            "INSERT INTO model_deliveries SELECT source,successor,settings,message FROM model_moves WHERE source=?",
            [source],
          ).changes !== 1
        )
          throw new Error("Missing model move");
        run("DELETE FROM model_move_steps WHERE source=?", [source]);
        run("DELETE FROM model_moves WHERE source=?", [source]);
      })();
    },
  };
}

export function switchTables(db: Database) {
  // Delivery survives a restart without keeping the successor's commands locked.
  db.exec(`CREATE TABLE IF NOT EXISTS model_moves (
    source TEXT PRIMARY KEY, successor TEXT UNIQUE NOT NULL, settings TEXT NOT NULL, message TEXT);
   CREATE TABLE IF NOT EXISTS model_move_steps (
    source TEXT NOT NULL REFERENCES model_moves(source) ON DELETE CASCADE,
    step TEXT NOT NULL, PRIMARY KEY(source,step));
   CREATE TABLE IF NOT EXISTS captain_predecessors (
    captain_id TEXT NOT NULL, former_id TEXT NOT NULL, PRIMARY KEY(captain_id,former_id));
   CREATE TABLE IF NOT EXISTS model_deliveries (
    source TEXT PRIMARY KEY, successor TEXT UNIQUE NOT NULL, settings TEXT NOT NULL, message TEXT NOT NULL);`);
  const ops = sqlOps(db);
  const { run, get, all } = ops;
  const moveRow = <T>(table: string, id: string) =>
    get<T>(`SELECT * FROM ${table} WHERE source=? OR successor=?`, [id, id]) ?? null;
  const modelMove = (id: string) => moveRow<Move>("model_moves", id);
  const pendingDelivery = (id: string) =>
    moveRow<Move & { message: string }>("model_deliveries", id);
  const moving = new Set<string>();
  const changingHome = new Set<string>();
  const activity = new Map<string, number>();
  const maintenanceBlockers = (id: string) => {
    const counts = get<{ write_intents: number; crew_reports: number }>(
      `SELECT
      (SELECT COUNT(*) FROM write_intents WHERE captain_id=? AND status='pending') AS write_intents,
      (SELECT COUNT(*) FROM crew_reports WHERE captain_id=? AND delivery_state='pending') AS crew_reports`,
      [id, id],
    )!;
    return Object.entries({ activity: activity.get(id) ?? 0, ...counts })
      .filter(([, count]) => count > 0)
      .map(([key, count]) => ({
        reason: `Captain ${id} in flight: ${key}=${count}`,
        fix: "Wait for delivery and retry",
      }));
  };
  const isChangingHome = (id: string) =>
    changingHome.has(id) ||
    Boolean(get(`SELECT 1 FROM model_moves WHERE (source=? OR successor=?) AND ${HOME}`, [id, id]));
  const isMoving = (id: string) => moving.has(id) || modelMove(id) !== null;
  const requireAvailable = (id: string) => {
    if (isMoving(id)) refuseWith("Captain is moving; retry", "wait for switch-model to finish");
  };
  return {
    modelMove,
    /** Moves between projects that a failure or a reload left unfinished, delivery included. */
    unfinishedHomeMoves: () =>
      all<{ source: string }>(
        `SELECT source FROM model_moves WHERE ${HOME} UNION SELECT source FROM model_deliveries WHERE ${HOME}`,
      ).map((row) => row.source),
    isChangingHome,
    maintenanceBlockers,
    pendingDelivery,
    holdsDispatch: (id: string) =>
      Boolean(
        get(
          "SELECT 1 FROM model_moves WHERE source=? OR successor=? UNION ALL SELECT 1 FROM model_deliveries WHERE successor=? LIMIT 1",
          [id, id, id],
        ),
      ),
    replaceDelivery: (source: string, message: string) => {
      run("UPDATE model_deliveries SET message=? WHERE source=?", [message, source]);
    },
    delivered: (source: string) => {
      run("DELETE FROM model_deliveries WHERE source=?", [source]);
    },
    isMoving,
    requireAvailable,
    // Take a shared lease synchronously before any operation that can write or wake.
    async withActivity<T>(id: string, work: () => Promise<T>): Promise<T> {
      requireAvailable(id);
      if (!get("SELECT 1 FROM captains WHERE thread_id=?", [id]))
        refuseWith("Captain changed; retry", "resolve the current Captain");
      activity.set(id, (activity.get(id) ?? 0) + 1);
      try {
        return await work();
      } finally {
        const count = (activity.get(id) ?? 1) - 1;
        if (count) activity.set(id, count);
        else activity.delete(id);
      }
    },
    async withMaintenance<T>(id: string, work: () => Promise<T>, home = false): Promise<T> {
      const blockers = maintenanceBlockers(id);
      if (blockers.length) throw new Refusal(blockers);
      moving.add(id);
      if (home) changingHome.add(id);
      try {
        return await work();
      } finally {
        moving.delete(id);
        changingHome.delete(id);
      }
    },
    ...moveJournalTables(db, ops),
  };
}
