import { createHmac } from "node:crypto";

export const localPath = "/local";
export const signatureHeader = "x-nanocode-signature";

export function localSignature(key: Buffer, path: string, ticket: string, thread: string) {
  return createHmac("sha256", key)
    .update(JSON.stringify([path, ticket, thread]))
    .digest("hex");
}
