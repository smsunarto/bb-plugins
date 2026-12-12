import { deferredEditor } from "@bb-plugins/markdown-editor/deferred-editor";

export const TasksEditor = deferredEditor(() =>
  import("./tasks-editor.js").then((module) => module.TasksEditor),
);
