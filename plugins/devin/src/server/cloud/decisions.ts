import { z } from "zod";
import type { Answer, Interaction } from "./types.ts";
import type { Notification, RpcId } from "./connection.ts";

const field = z.string().trim().min(1);
const option = z.object({ kind: field, optionId: field, name: field });
const permission = z.object({
  title: field.optional(),
  description: z.string().nullish(),
  subject: z
    .object({
      type: field,
      toolCall: z
        .object({ toolCallId: field, title: field.optional(), rawInput: z.unknown().optional() })
        .optional(),
    })
    .nullish(),
  toolCall: z
    .object({ toolCallId: field, title: field.optional(), rawInput: z.unknown().optional() })
    .optional(),
  options: z.array(option).min(1),
});
const shellInput = z.strictObject({ command: z.string().min(1), cwd: z.string().nullish() });
const choices = z.array(z.string().min(1)).min(1).max(4);
const property = z.object({
  type: z.enum(["string", "boolean", "number", "integer", "array"]),
  title: field.optional(),
  description: field.optional(),
  enum: choices.optional(),
  oneOf: z
    .array(z.object({ const: field, title: field }))
    .min(1)
    .max(4)
    .optional(),
  items: z.object({ type: z.literal("string"), enum: choices }).optional(),
  minLength: z.number().optional(),
  maxLength: z.number().optional(),
  minimum: z.number().optional(),
  maximum: z.number().optional(),
});
const form = z.object({
  mode: z.literal("form"),
  message: field,
  requestedSchema: z.object({
    type: z.literal("object"),
    properties: z.record(field, property),
    required: z.array(field).optional(),
  }),
});
export type Decision = {
  payload: Interaction["payload"];
  answer: (value: Answer) => object;
  cancel: object;
};
const cancel = { outcome: { outcome: "cancelled" } };
const choose = (optionId: string) => ({ outcome: { outcome: "selected", optionId } });
function approvalPayload(
  id: RpcId,
  tool: z.infer<typeof permission>["toolCall"],
  name: string,
  description: string | null | undefined,
  detail: string,
): Decision["payload"] {
  const itemId = tool ? "tool:" + tool.toolCallId : "permission-" + id;
  const shell = shellInput.safeParse(tool?.rawInput).data;
  if (shell) {
    return {
      kind: "approval",
      subject: {
        kind: "command",
        itemId,
        command: shell.command,
        cwd: shell.cwd ?? null,
        actions: [],
        sessionGrant: null,
      },
      reason: [name, tool?.title !== name ? tool?.title : null, description]
        .filter(Boolean)
        .join("\n"),
      availableDecisions: ["allow_once", "deny"],
    };
  }
  return {
    kind: "approval",
    subject: {
      kind: "tool_use",
      tool: name,
      itemId,
      presentation: { label: { pending: name, completed: name }, icon: { glyph: "Shield" } },
    },
    reason: detail || null,
    availableDecisions: ["allow_once", "deny"],
  };
}
function permissionDecision(id: RpcId, params: Notification["params"]): Decision | null {
  const parsed = permission.safeParse(params);
  if (!parsed.success) return null;
  const { subject, options, title, description } = parsed.data;
  if (new Set(options.map((o) => o.optionId)).size !== options.length) return null;
  const tool = subject?.toolCall ?? parsed.data.toolCall;
  const name = title ?? tool?.title ?? "Devin requests permission";
  const input = tool?.rawInput == null ? null : JSON.stringify(tool.rawInput);
  if (input && input.length > 3000) return null;
  const detail = [description, tool?.title !== name ? tool?.title : null, input]
    .filter(Boolean)
    .join("\n");
  const once = options.find((o) => o.kind === "allow_once");
  const deny = options.find((o) => o.kind === "reject_once");
  if (once && deny && options.length === 2) {
    return {
      payload: approvalPayload(id, tool, name, description, detail),
      answer: (a) =>
        !("decision" in a)
          ? cancel
          : a.decision === "allow_once"
            ? choose(once.optionId)
            : a.decision === "deny"
              ? choose(deny.optionId)
              : cancel,
      cancel,
    };
  }
  if (options.length > 4) return null;
  return {
    payload: {
      kind: "user_question",
      questions: [
        {
          id: "permission",
          prompt: [name, detail].filter(Boolean).join("\n"),
          required: true,
          multiSelect: false,
          allowFreeText: false,
          options: options.map((o) => ({
            value: o.optionId,
            label: o.name,
            description: o.kind.replaceAll("_", " "),
          })),
        },
      ],
    },
    answer: (a) => {
      if (!("kind" in a) || a.kind !== "user_answer") return cancel;
      const selected = a.answers.permission?.selected;
      const value = selected?.length === 1 ? selected[0] : undefined;
      return value && options.some((o) => o.optionId === value) ? choose(value) : cancel;
    },
    cancel,
  };
}
function formValue(p: z.infer<typeof property>, value: string, selected?: string[]) {
  if (p.type === "array") return selected;
  if (p.type === "boolean") return value === "true";
  if (p.type === "string")
    return value.length >= (p.minLength ?? 0) && value.length <= (p.maxLength ?? Infinity)
      ? value
      : undefined;
  const n = Number(value);
  if (!value.trim() || !Number.isFinite(n) || (p.type === "integer" && !Number.isInteger(n)))
    return;
  return n >= (p.minimum ?? -Infinity) && n <= (p.maximum ?? Infinity) ? n : undefined;
}
function formDecision(params: Notification["params"]): Decision | null {
  const parsed = form.safeParse(params);
  if (!parsed.success) return null;
  const { message, requestedSchema: schema } = parsed.data;
  const fields = Object.entries(schema.properties);
  if (
    fields.length === 0 ||
    fields.length > 10 ||
    fields.some(
      ([key, p]) =>
        ["__proto__", "prototype", "constructor"].includes(key) || (p.type === "array" && !p.items),
    )
  )
    return null;
  const required = new Set(schema.required);
  const questions = fields.map(([id, p]) => {
    const values =
      p.type === "boolean" ? ["true", "false"] : p.type === "array" ? p.items?.enum : p.enum;
    const options =
      p.oneOf?.map((o) => ({ value: o.const, label: o.title })) ??
      values?.map((v) => ({ value: v, label: v }));
    return {
      id,
      prompt: [...new Set([message, p.title ?? id, p.description].filter(Boolean))].join("\n"),
      required: required.has(id),
      multiSelect: p.type === "array",
      allowFreeText: !options,
      options,
    };
  });
  const cancelled = { action: "cancel" };
  return {
    payload: { kind: "user_question", questions },
    cancel: cancelled,
    answer(a) {
      if (!("kind" in a) || a.kind !== "user_answer") return { action: "decline" };
      const content: Record<string, unknown> = Object.create(null);
      for (const q of questions) {
        const result = a.answers[q.id];
        const p = schema.properties[q.id];
        if (!p || (!q.multiSelect && result && result.selected.length > 1)) return cancelled;
        const value = result?.selected[0] ?? result?.freeText;
        if (value === undefined) {
          if (q.required) return cancelled;
          continue;
        }
        if (
          q.options &&
          (!result?.selected.length ||
            result.selected.some((v) => !q.options?.some((o) => o.value === v)))
        )
          return cancelled;
        const answer = formValue(p, value, result?.selected);
        if (answer === undefined) return cancelled;
        content[q.id] = answer;
      }
      return { action: "accept", content };
    },
  };
}
export function decisionFor(request: Notification) {
  if (request.id === undefined) return null;
  if (request.method === "session/request_permission")
    return permissionDecision(request.id, request.params);
  if (request.method === "elicitation/create") return formDecision(request.params);
  return null;
}
