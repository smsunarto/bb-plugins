import { createAttachmentStore } from "./attachments";
import { createCommentStore } from "./comments";
import { createCrewSnapshotReader } from "./crew-snapshot";
import { createFieldStore } from "./fields";
import { createFolderStore } from "./folders";
import { createLabelStore } from "./labels";
import { createParentNotificationStore } from "./parent-notifications";
import { createPresetStore } from "./presets";
import { createProjectStore } from "./projects";
import { initializeTasksSchema } from "./schema";
import { escapeLike, nowIso, TasksStoreError, type PluginDatabase } from "./shared";
import { createTaskThreadStore } from "./task-threads";
import { createTaskStore, TasksPageCursorError } from "./tasks";

export { escapeLike, TasksPageCursorError, TasksStoreError };
export type { TasksStoreErrorCode } from "./shared";

export function createTasksStore(db: PluginDatabase) {
  initializeTasksSchema(db);

  const { requireFolder, ...folders } = createFolderStore(db);
  const { requireProject, ...projects } = createProjectStore(db, { requireFolder });
  const { getLabelByProjectAndName, ...labels } = createLabelStore(db, { requireProject });
  const { requireTask, ...tasks } = createTaskStore(db, {
    requireProject,
    createLabel: labels.createLabel,
    getLabelByProjectAndName,
    listLabelsForTask: labels.listLabelsForTask,
  });
  const { requireComment, ...comments } = createCommentStore(db, { requireTask });
  const attachments = createAttachmentStore(db, { requireTask, requireComment });
  const taskThreads = createTaskThreadStore(db, { requireTask });
  const presets = createPresetStore(db);
  const fields = createFieldStore(db, nowIso);
  const parentNotifications = createParentNotificationStore(db, nowIso);
  const crewSnapshot = createCrewSnapshotReader(db, {
    listTaskFields: fields.listTaskFields,
    getParentNotification: parentNotifications.getParentNotification,
  });

  return {
    ...fields,
    ...parentNotifications,
    crewSnapshot,
    ...folders,
    ...projects,
    ...tasks,
    ...labels,
    ...comments,
    ...attachments,
    ...taskThreads,
    ...presets,
  };
}

export type TasksStore = ReturnType<typeof createTasksStore>;
