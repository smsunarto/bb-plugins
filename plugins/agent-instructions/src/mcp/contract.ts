import { z } from "zod";

/** The MCP pages' RPC methods. No answer carries a header value or a token. */

const id = z.string().min(1);

export const mcpServerSchema = z.object({
  id: z.string(),
  slug: z.string(),
  name: z.string(),
  /**
   * The address without its query, and with anything that looks like a key masked. Null for a
   * server that runs a command.
   */
  address: z.string().nullable(),
  /** The program it runs, without its arguments. Absent for a server with an address. */
  command: z.string().optional(),
  /** Its command waits for a person's approval, also when the last check still found it running. */
  needsApproval: z.boolean().optional(),
  enabled: z.boolean(),
  signedIn: z.boolean(),
  needsMoreAccess: z.boolean(),
  /** The one project that has it, or null for every project. */
  projectId: z.string().nullable(),
});
export type McpServer = z.infer<typeof mcpServerSchema>;

export const mcpServersSchema = z.object({
  /** Why bb's MCP connections can't be read, or null when they can. */
  unavailable: z.string().nullable(),
  servers: z.array(mcpServerSchema),
});

export const mcpHealthSchema = z.object({
  /** `approval` is a command bb runs only once a person approves it in bb's settings. */
  state: z.enum(["ok", "sign-in", "approval", "unreachable"]),
  message: z.string().nullable(),
});
export type McpHealth = z.infer<typeof mcpHealthSchema>;

export const mcpToolSchema = z.object({
  name: z.string(),
  title: z.string().nullable(),
  description: z.string().nullable(),
  enabled: z.boolean(),
});
export type McpTool = z.infer<typeof mcpToolSchema>;

/** One server as one agent's own settings file defines it on one machine. */
export const localServerSchema = z.object({
  hostId: z.string(),
  key: z.string(),
  name: z.string(),
  /** The agent's provider id, such as `claude-code`. */
  agent: z.string(),
  agentName: z.string(),
  path: z.string(),
  address: z.string().nullable(),
  /** The same for every definition of one server, or null for a local command. */
  serverKey: z.string().nullable(),
  /** Headers whose values bb must be given, since it never copies them. */
  needsValues: z.array(z.string()),
  /** Why bb can't take it, or null when it can. */
  reason: z.string().nullable(),
  /** The bb connection with the same address, or null when bb has none. */
  connection: z.string().nullable(),
});
export type LocalServer = z.infer<typeof localServerSchema>;

export const mcpScanSchema = z.object({
  hostId: z.string(),
  found: z.array(localServerSchema),
  unreadable: z.array(z.object({ path: z.string(), error: z.string() })),
});

const place = z.object({ hostId: id, key: id }).strict();

export const moveResultSchema = z.object({
  /** `kept` means bb has it, but a copy stayed because bb's own is not working yet. */
  outcome: z.enum(["moved", "kept", "failed"]),
  connection: z.string().nullable(),
  /** What is left to do, or why it failed. */
  message: z.string().nullable(),
  next: z.enum(["sign-in", "values"]).nullable(),
});
export type MoveResult = z.infer<typeof moveResultSchema>;

/** How a sign-in went on from the click. */
export const signInStartSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("open"), url: z.string() }),
  /** bb signed in by itself. */
  z.object({ status: z.literal("signed-in") }),
  /** bb asks for something only its own MCP settings can take, and says what. */
  z.object({ status: z.literal("settings"), message: z.string() }),
]);
export type SignInStart = z.infer<typeof signInStartSchema>;

const connection = z.object({ connection: id }).strict();

export const mcpContracts = {
  mcpServers: { input: z.null(), output: mcpServersSchema },
  mcpMachines: {
    input: z.null(),
    output: z.array(z.object({ id: z.string(), name: z.string(), connected: z.boolean() })),
  },
  mcpHealth: {
    input: connection.extend({ fresh: z.boolean().optional() }),
    output: mcpHealthSchema,
  },
  mcpTools: { input: connection, output: z.object({ tools: z.array(mcpToolSchema) }) },
  mcpScan: {
    input: z.object({ hostId: id, fresh: z.boolean().optional() }).strict(),
    output: mcpScanSchema,
  },
  mcpAdd: {
    input: z
      .object({
        name: z.string().trim().min(1).max(80),
        url: z.string().trim().min(1).max(2048),
        token: z.string().trim().min(1).max(8192).optional(),
      })
      .strict(),
    output: z.object({ connection: z.string(), health: mcpHealthSchema }),
  },
  mcpSetEnabled: { input: connection.extend({ enabled: z.boolean() }), output: z.null() },
  mcpSetTool: {
    input: connection.extend({ tool: id, enabled: z.boolean() }),
    output: z.null(),
  },
  mcpRemove: { input: connection, output: z.null() },
  mcpSignIn: {
    input: connection.extend({ origin: z.string().max(2048).optional() }),
    output: signInStartSchema,
  },
  mcpSignOut: { input: connection, output: z.null() },
  /** Copies one server to bb, then takes it out of every settings file in `places`. */
  mcpMove: {
    input: z
      .object({
        places: z.array(place).min(1).max(50),
        values: z.record(z.string(), z.string().trim().min(1).max(8192)).optional(),
      })
      .strict(),
    output: moveResultSchema,
  },
  /** Takes copies bb already has out of the settings files, once bb's own copy answers. */
  mcpRemoveCopies: {
    input: z.object({ connection: id, places: z.array(place).min(1).max(50) }).strict(),
    output: z.object({ removed: z.number(), failed: z.array(z.string()) }),
  },
};
