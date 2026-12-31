import type {
  experimental_PluginServerBridge as Bridge,
  experimental_PluginServerBridgeHost as Host,
} from "@get-bb/plugin-sdk";
import type { Acp, Notification } from "./connection.ts";
import type { Api } from "./api.ts";

export type { Bridge, Host };
export type Turn = Parameters<Bridge["turnStart"]>[0];
export type Delta = Parameters<Host["emit"]>[1][number];
export type Interaction = Parameters<Host["requestInteraction"]>[0];
export type Answer = Awaited<ReturnType<Host["requestInteraction"]>>;
export type Identity = { threadId: string; providerThreadId: string };
export type Transcript = { id: string; createdAt: number } & (
  | { role: "user"; text: string; author?: string }
  | { role: "assistant"; text: string }
  | { role: "tool"; name: string; result: string; status: "failed" | "interrupted" | "completed" }
);

// Core writes in-process. On older servers the same operations cross the SDK.
type Result<T> = T | Promise<T>;
export interface ExternalHost {
  assertOwner(userId?: string): void;
  checkProject?(id: string): Promise<void>;
  compatibility?: boolean;
  project(input: { name: string; projectId?: string }): string;
  bind(input: {
    threadId?: string;
    projectId: string;
    providerThreadId: string;
    title: string;
    createdAt: number;
    archived: boolean;
  }): Result<string>;
  reflect(
    input: Identity & { archived: boolean; title?: string; previousTitle?: string },
  ): Result<void>;
  replay(input: Identity & { entries: readonly Transcript[] }): Result<number>;
  revoke(input: Identity): Result<void>;
}
export type CloudHost = Omit<Host, "externalSessions"> & { externalSessions: ExternalHost };
export function supportsSync(host: Host): host is Host & CloudHost {
  if (!("externalSessions" in host)) return false;
  const port = host.externalSessions;
  return (
    typeof port === "object" &&
    port !== null &&
    "assertOwner" in port &&
    typeof port.assertOwner === "function" &&
    "bind" in port &&
    typeof port.bind === "function" &&
    "replay" in port &&
    typeof port.replay === "function" &&
    "project" in port &&
    typeof port.project === "function" &&
    "revoke" in port &&
    typeof port.revoke === "function" &&
    "reflect" in port &&
    typeof port.reflect === "function"
  );
}
export interface Launch {
  threadId: string;
  projectId: string;
  gitRemoteUrl: string | null;
  input: Turn["input"];
}
export type Connection = Pick<
  Acp,
  | "connected"
  | "draft"
  | "list"
  | "resume"
  | "prompt"
  | "respond"
  | "unsupported"
  | "interrupt"
  | "dispose"
>;
export type Network = {
  api: Pick<Api, "identify" | "sessions" | "automations" | "messages" | "detail" | "setArchived">;
  open: (receive: (packet: Notification) => void, closed: () => void) => Promise<Connection>;
};
