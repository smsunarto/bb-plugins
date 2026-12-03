import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { askDismissTables, asksTables, noticesTables } from "./asks.ts";
import { captainsTables, taskOwnersTables } from "./captains.ts";
import { crewRulesTables, crewTables, fallbacksAndServedTables } from "./crew.ts";
import { issuesTables } from "./issues.ts";
import { migrationTables } from "./migrate.ts";
import { ensureUnnumberedTables, migrationsFor, type Database } from "./migrations.ts";
import { reportsTables } from "./reports.ts";
import { routineMaintenanceTables, routinesTables } from "./routines.ts";

export {
  ASK_KINDS,
  MESSAGE_SEQ_NONE,
  NOTICE,
  visibleMessageSeq,
  type Answerer,
  type Ask,
  type AskKind,
  type Defer,
} from "./asks.ts";
export {
  TASK_OWNER_SOURCES,
  type CaptainInput,
  type RepoFolder,
  type CaptainRow,
  type Repo,
  type TaskOwnerSource,
} from "./captains.ts";
export {
  type CrewRole,
  type CrewRoleInput,
  type CrewRule,
  type Fallback,
  type Served,
} from "./crew.ts";
export {
  DETACHED,
  FINAL_DELIVERY,
  type CrewReport,
  type CrewReportInput,
  type IssueThread,
  type IssueThreadSource,
  type IssueVerdict,
  type ReportDelivery,
} from "./issues.ts";
export { MIGRATIONS } from "./migrations.ts";
export {
  CAPTAIN_KEYED_TABLES,
  type MigrationRoutine,
  type MigrationRow,
  type MigrationState,
} from "./migrate.ts";
export { type OwnedReport, type PostedReportInput } from "./reports.ts";
export { type Cleanup } from "./routines.ts";

export type Store = ReturnType<typeof openStore>;

export function openStore(bb: Pick<BbPluginApi, "storage">) {
  const db: Database = bb.storage.database();
  bb.storage.migrate(db, migrationsFor(db));
  ensureUnnumberedTables(db);

  const notices = noticesTables(db);
  const { oweVerdictCarry, ...issues } = issuesTables(db, notices);
  return {
    ...reportsTables(db),
    ...captainsTables(db),
    ...taskOwnersTables(db, notices, oweVerdictCarry),
    ...crewTables(db),
    ...crewRulesTables(db),
    ...fallbacksAndServedTables(db),
    ...asksTables(db),
    ...askDismissTables(db),
    ...notices,
    ...issues,
    ...routinesTables(db),
    ...routineMaintenanceTables(db),
    ...migrationTables(db),
  };
}
