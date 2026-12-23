import { adoptStrandedRounds, roundsTables } from "./rounds.ts";
import { cutoverTables } from "./cutover.ts";
import { journal } from "./journal.ts";
import { referenceStore } from "./references.ts";
import { maintenanceTables } from "../maintenance.ts";
import { switchTables } from "./switch.ts";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { asksTables, noticesTables } from "./asks.ts";
import { captainsTables, taskOwnersTables } from "./captains.ts";
import { crewTables } from "./crew.ts";
import { outcomes } from "./outcomes.ts";
import { issuesTables } from "./issues.ts";
import { itemImageTables } from "./item-images.ts";
import { ensureUnnumberedTables, migrationsFor, type Database } from "./migrations.ts";
import { routinesTables } from "./routines.ts";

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
  type CaptainRow,
  type Repo,
  type RepoFolder,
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
  type OwnedReport,
  type PostedReportInput,
  type ReportDelivery,
} from "./issues.ts";
export { MIGRATIONS } from "./migrations.ts";
export { type Cleanup, type RoutineDefaultSeed } from "./routines.ts";

export type Store = ReturnType<typeof openStore>;

export function openStore(bb: Pick<BbPluginApi, "storage">, override?: boolean) {
  const db: Database = bb.storage.database();
  bb.storage.migrate(db, migrationsFor(db));
  ensureUnnumberedTables(db);

  const cutover = cutoverTables(db);
  const native = override ?? cutover.state().tasksMode === "v2";
  const store = {
    cutover,
    ...maintenanceTables(db),
    ...journal(db),
    ...referenceStore(db, native),
    ...captainsTables(db, native),
    ...switchTables(db),
    ...taskOwnersTables(db, native),
    ...crewTables(db, native),
    ...asksTables(db, native),
    ...noticesTables(db, native),
    ...issuesTables(db, native),
    ...itemImageTables(db),
    ...roundsTables(db, native),
    ...outcomes(db, native),
    ...routinesTables(db),
  };
  adoptStrandedRounds(db);
  return store;
}
