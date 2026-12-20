import { experimental_useRpcMutation as useRpcMutation } from "@get-bb/plugin-sdk/app";
import { templateContract } from "./contract";
export function useTemplateChange() {
  return useRpcMutation({ contract: templateContract, method: "changeTemplates" });
}
