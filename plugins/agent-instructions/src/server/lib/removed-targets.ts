import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { isNotFound } from "../../shared/not-found.ts";
import type { SourceStore } from "../../source/store.ts";
import { loadTargets } from "./targets.ts";

const KNOWN_KEY = "known-targets";
const namesById = z.record(z.string(), z.string());
const knownSchema = z.object({ hosts: namesById, projects: namesById });
type Key = "hosts" | "projects";

const KINDS = { hosts: "machine", projects: "project" } as const;

/**
 * Takes removed machines and projects out of the rules. bb announces a removed machine; for a
 * project, and for either while this plugin was off, the names seen earlier are compared with
 * bb's lists. Only an id seen before that bb now answers 404 for counts as removed, so an
 * outage, or an id from another bb, never changes a rule.
 */
export function openRemovedTargets(bb: BbPluginApi, store: SourceStore) {
  let checking: Promise<void> | null = null;

  async function known() {
    return (
      knownSchema.safeParse(await bb.storage.kv.get(KNOWN_KEY)).data ?? { hosts: {}, projects: {} }
    );
  }

  async function remove(key: Key, id: string, name: string): Promise<void> {
    const deleted = await store.removeTarget(
      key,
      id,
      `Its only ${KINDS[key]}, ${name}, was removed`,
    );
    if (deleted.length > 0)
      bb.log.info(`${name} was removed, so ${deleted.length} rule(s) went to Recently deleted`);
  }

  const gone = async (key: Key, id: string): Promise<boolean> => {
    try {
      await (key === "hosts"
        ? bb.sdk.hosts.get({ hostId: id })
        : bb.sdk.projects.get({ projectId: id }));
      return false;
    } catch (error) {
      return isNotFound(error);
    }
  };

  async function check(): Promise<void> {
    if (store.blocked() !== null) return;
    const before = await known();
    const targets = await loadTargets(bb);
    const next = { hosts: { ...before.hosts }, projects: { ...before.projects } };
    for (const key of ["hosts", "projects"] as const) {
      const listed = new Set(targets[key].map(({ id }) => id));
      for (const [id, name] of Object.entries(before[key])) {
        if (listed.has(id) || !(await gone(key, id))) continue;
        await remove(key, id, name);
        delete next[key][id];
      }
      for (const { id, name } of targets[key]) next[key][id] = name;
    }
    if (JSON.stringify(next) !== JSON.stringify(before)) await bb.storage.kv.set(KNOWN_KEY, next);
  }

  function run(): Promise<void> {
    checking ??= check()
      .catch((error: unknown) =>
        bb.log.warn(`could not check for removed machines: ${(error as Error).message}`),
      )
      .finally(() => {
        checking = null;
      });
    return checking;
  }

  bb.events.on("experimental_host.deleted", ({ host }) => {
    void remove("hosts", host.id, host.name).catch((error: unknown) =>
      bb.log.warn(`could not take ${host.name} out of the rules: ${(error as Error).message}`),
    );
  });

  return { check: run };
}
