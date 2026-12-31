import { adoptStrandedRounds, roundsTables } from "./rounds.ts";
import { recoveryTables } from "./recovery.ts";
import { journal } from "./journal.ts";
import { referenceStore } from "./references.ts";
import { maintenanceTables } from "../maintenance.ts";
import { switchTables } from "./switch.ts";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { asksTables, noticesTables } from "./asks.ts";
import { captainsTables, taskOwnersTables } from "./captains.ts";
import { crewTables } from "./crew.ts";
import { startTables } from "./starts.ts";
import { outcomes } from "./outcomes.ts";
import { issuesTables } from "./issues.ts";
import { itemImageTables } from "./item-images.ts";
import { purgeTables } from "./purges.ts";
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

export function openStore(bb: Pick<BbPluginApi, "storage">) {
  const db: Database = bb.storage.database();
  bb.storage.migrate(db, migrationsFor(db));
  ensureUnnumberedTables(db);

  const store = {
    recovery: recoveryTables(db),
    ...maintenanceTables(db),
    ...journal(db),
    ...referenceStore(db),
    ...captainsTables(db),
    ...switchTables(db),
    ...taskOwnersTables(db),
    ...crewTables(db),
    ...startTables(db),
    ...asksTables(db),
    ...noticesTables(db),
    ...issuesTables(db),
    ...itemImageTables(db),
    ...purgeTables(db),
    ...roundsTables(db),
    ...outcomes(db),
    ...routinesTables(db),
  };
  adoptStrandedRounds(db);
  return store;
}
