import { defineRpcContract } from "@get-bb/plugin-sdk";
import { catalogContracts } from "./catalog.ts";
import { documentContracts } from "./documents.ts";
import { duplicateContracts } from "./duplicates.ts";
import { mcpContracts } from "./mcp.ts";
import { previewContracts } from "./preview.ts";
import { projectContracts } from "./projects.ts";
import { promptContracts } from "./prompts.ts";
import { ruleContracts } from "./rules.ts";

/** Every RPC method between the page and the server. The app imports only its type. */
export const contract = defineRpcContract({
  ...documentContracts,
  ...catalogContracts,
  ...previewContracts,
  ...duplicateContracts,
  ...projectContracts,
  ...mcpContracts,
  ...promptContracts,
  ...ruleContracts,
});
