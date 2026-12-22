import { z } from "zod";

/**
 * Shared schemas for Worktree Lifecycle Hooks and Live Dev Servers in kitchen-sink.
 * Pure zod + TypeScript so server, host, and app bundles can all import it safely.
 */

export function isValidPreviewUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

export const previewUrlSchema = z
  .string()
  .trim()
  .min(1)
  .max(2048)
  .refine(isValidPreviewUrl, "Preview URL must be a valid http:// or https:// URL.");

export const MAX_DEV_SERVERS = 20;

export const devServerSchema = z.strictObject({
  port: z.number().int().min(1).max(65535),
  url: z.string().min(1).max(2048),
  pid: z.number().int().min(1),
  command: z.string().min(1).max(120),
});
export type DevServer = z.output<typeof devServerSchema>;

export const threadDevServersInputSchema = z.strictObject({
  threadId: z.string().min(1).max(200),
  environmentId: z.string().min(1).max(200).optional(),
});
export type ThreadDevServersInput = z.output<typeof threadDevServersInputSchema>;

export const threadDevServersOutputSchema = z.strictObject({
  servers: z.array(devServerSchema).max(MAX_DEV_SERVERS),
  hostOffline: z.boolean().optional(),
});
export type ThreadDevServersOutput = z.output<typeof threadDevServersOutputSchema>;

export const stopDevServerInputSchema = z.strictObject({
  threadId: z.string().min(1).max(200),
  port: z.number().int().min(1).max(65535),
  pid: z.number().int().min(1).optional(),
  environmentId: z.string().min(1).max(200).optional(),
});
export type StopDevServerInput = z.output<typeof stopDevServerInputSchema>;

export const stopDevServerOutputSchema = z.strictObject({
  stopped: z.boolean(),
  port: z.number().int().min(1).max(65535),
});
export type StopDevServerOutput = z.output<typeof stopDevServerOutputSchema>;

export const recordScriptTerminalInputSchema = z.strictObject({
  threadId: z.string().min(1).max(200),
  scriptId: z.string().min(1).max(64),
  terminalId: z.string().min(1).max(200),
  stopOnSettle: z.boolean(),
});
export type RecordScriptTerminalInput = z.output<typeof recordScriptTerminalInputSchema>;

export const recordScriptTerminalOutputSchema = z.strictObject({
  recorded: z.literal(true),
  settled: z.boolean().optional(),
});
