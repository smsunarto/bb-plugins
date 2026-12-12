import { deferredEditor } from "./deferred-editor";

export const MarkdownEditor = deferredEditor(() =>
  import("./editor").then((module) => module.MarkdownEditor),
);
