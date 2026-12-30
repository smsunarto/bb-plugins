import type {
  StandardSchemaV1,
  StandardSchemaV1InferInput,
  StandardSchemaV1InferOutput,
} from "@get-bb/plugin-sdk";
import type { cloudContract as server } from "../server/rpc/cloud.ts";
export type { Notice } from "../server/rpc/cloud.ts";

export const CLOUD_PROVIDER_ID = "devin-cloud";
export const STATUS_TAG = "cloud-status";
export const sessionTag = (threadId: string) => "devin-session-" + threadId;

export const cloudStatusTags = () => [STATUS_TAG];
export const sessionTags = ({ threadId }: { threadId: string }) => [sessionTag(threadId)];

// The server validates both directions. BB's tagged browser reads need the
// input and tag functions, and infer the result from the server definition.
type Schema<M extends keyof typeof server> = (typeof server)[M];
function rpc<M extends keyof typeof server>(accept: (input: unknown) => boolean) {
  type Input = StandardSchemaV1InferInput<Schema<M>["input"]>;
  type Result = StandardSchemaV1InferOutput<Schema<M>["output"]>;
  const input: StandardSchemaV1<Input, Input> = {
    "~standard": {
      version: 1,
      vendor: "devin",
      validate: (value) =>
        accept(value) ? { value: value as Input } : { issues: [{ message: "Invalid request" }] },
    },
  };
  const output: StandardSchemaV1<Result, Result> = {
    "~standard": { version: 1, vendor: "devin", validate: (value) => ({ value: value as Result }) },
  };
  return { input, output };
}
const empty = (value: unknown) => value === null;
const thread = (value: unknown) =>
  typeof value === "object" &&
  value !== null &&
  "threadId" in value &&
  typeof value.threadId === "string" &&
  !!value.threadId;
const archive = (value: unknown) =>
  typeof value === "object" &&
  value !== null &&
  "operationId" in value &&
  typeof value.operationId === "string" &&
  "action" in value &&
  ["undo", "dismiss", "retry"].includes(String(value.action));
export const cloudContract = {
  cloudStatus: { ...rpc<"cloudStatus">(empty), tags: cloudStatusTags },
  synchronized: { ...rpc<"synchronized">(thread), tags: sessionTags },
  refreshCloud: rpc<"refreshCloud">(empty),
  resolveArchive: rpc<"resolveArchive">(archive),
  acknowledgeDelivery: rpc<"acknowledgeDelivery">(thread),
} satisfies Record<keyof typeof server, unknown>;
