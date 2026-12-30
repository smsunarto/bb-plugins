import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { CloudSync } from "../src/server/cloud/sync.ts";
import { openJournal } from "../src/server/cloud/store.ts";
import type {
  CloudHost,
  Delta,
  Transcript,
  Interaction,
  Answer,
  Identity,
  Turn,
} from "../src/server/cloud/types.ts";
import { TARGET_MIGRATIONS } from "../src/server/lib/targets.ts";
import { DevinService, text, who } from "./devin-service.ts";

export type Row = {
  id: string;
  title: string;
  projectId: string;
  archived: boolean;
  history: Map<string, Transcript>;
  events: Delta[];
};
export function turn(ref: Identity, key = "creq_23456789ab", content = "same words"): Turn {
  return {
    ...ref,
    input: [{ ...text(content), mentions: [] }],
    clientRequestId: key,
    dynamicTools: [],
    options: {
      permissionMode: "accept-edits",
      approvalReviewer: "user",
      permissionScope: "workspace",
      permissionEscalation: "ask",
    },
  };
}

export async function fixture(principal = who) {
  const service = await new DevinService().listen();
  const { bb, harness } = createFakePluginHost({ pluginId: "devin" });
  const db = bb.storage.database();
  bb.storage.migrate(db, TARGET_MIGRATIONS);
  const store = openJournal(db);
  const rows = new Map<string, Row>();
  const questions: {
    request: Interaction;
    signal?: AbortSignal;
    answer: (answer: Answer) => void;
  }[] = [];
  const project = { id: "depot", valid: true, created: 0 };
  function get(id: string) {
    const row = rows.get(id);
    if (!row) throw new Error("Unknown thread " + id);
    return row;
  }
  function ref(id: string) {
    const row = store.get(id);
    if (!row) throw new Error("Missing binding for " + id);
    return { threadId: row.threadId, providerThreadId: id };
  }
  const host: CloudHost = {
    externalSessions: {
      assertOwner() {},
      project({ projectId }) {
        if (!projectId) project.created++;
        if (!project.valid || (projectId && projectId !== project.id))
          throw new Error("Missing project");
        return project.id;
      },
      bind({ threadId, providerThreadId: id, projectId, title, archived }) {
        const target = threadId ?? "thread-" + id;
        if (!rows.has(target))
          rows.set(target, { id, projectId, title, archived, history: new Map(), events: [] });
        return target;
      },
      reflect({ threadId, archived, title, previousTitle }) {
        const row = get(threadId);
        row.archived = archived;
        if (title && row.title === previousTitle) row.title = title;
      },
      revoke({ threadId }) {
        rows.delete(threadId);
      },
      replay({ threadId, entries }) {
        const { history } = get(threadId);
        const count = history.size;
        for (const entry of entries) history.set(entry.id, entry);
        return history.size - count;
      },
    },
    emit(threadId, events) {
      get(threadId).events.push(...events);
    },
    requestInteraction(request: Interaction & { signal?: AbortSignal }) {
      return new Promise((resolve, reject) => {
        questions.push({ request, signal: request.signal, answer: resolve });
        request.signal?.addEventListener("abort", () => reject(new Error("answered elsewhere")), {
          once: true,
        });
      });
    },
    modelsChanged() {},
    async callTool() {
      throw new Error("Unexpected tool injection");
    },
    async readAttachment() {
      throw new Error("Unexpected read");
    },
    async writeAttachment() {
      throw new Error("Unexpected write");
    },
  };
  let lifetime = new AbortController();
  const create = () =>
    new CloudSync({
      network: service.network(lifetime.signal),
      signal: lifetime.signal,
      store,
      who: principal,
      host,
      notify() {},
    });
  let cloud = create();
  return {
    service,
    store,
    rows,
    project,
    questions,
    ref,
    get,
    host,
    get sync() {
      return cloud;
    },
    current(id: string) {
      return get(ref(id).threadId);
    },
    async restart() {
      lifetime.abort();
      lifetime = new AbortController();
      cloud = create();
      await cloud.start();
    },
    async expire() {
      for (const a of store.archives()) store.storeArchive({ ...a, deadline: Date.now() - 10 });
      await cloud.archives.flush();
    },
    async close() {
      lifetime.abort();
      service.close();
      await harness.lifecycle.dispose();
    },
  };
}
export type Fixture = Awaited<ReturnType<typeof fixture>>;
