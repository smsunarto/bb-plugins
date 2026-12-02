// Ported from yoji (https://github.com/firecrawl/yoji) at 62f6881, src/renderer/src/integrationsData.ts.
// Copyright 2026 Firecrawl. Licensed under the Apache License 2.0; see LICENSE and NOTICE.
// Changed for bb; PORTING.md says how.
// yoji's Slack, Asana and Google connections. Workspace has none: tasks can't be given an owner here, so the owner
// pickers say so, and links open in a new browser tab.
import { t } from "../../shared/i18n";
import { errorText } from "../../shared/sync";

export interface Person {
  id: string;
  name: string;
  avatar?: string;
}

/** Where owners came from in yoji; always null here, so owner menus explain instead of loading. */
export interface IntegrationsSource {
  owners(): Promise<Person[]>;
}
export const getIntegrationsSource = (): IntegrationsSource | null => null;

/** People whose name has every typed word. */
export function findPeople(people: Person[], q: string): Person[] {
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  return people.filter((p) => words.every((w) => p.name.toLowerCase().includes(w)));
}

export const integrationError = (e: unknown): string =>
  errorText(e) || t("tasks.owner.connectSlack");

export function openExternal(url: string): void {
  if (/^https?:\/\//.test(url)) window.open(url, "_blank", "noopener");
}
