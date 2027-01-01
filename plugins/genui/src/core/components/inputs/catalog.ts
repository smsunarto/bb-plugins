// Controls bound to the spec's state, and the ones that stage an answer.
import { checks, children, label, model, type CatalogComponentSpec } from "../spec";

export const INPUTS = {
  Slider: {
    group: "Inputs",
    formField: true,
    params: [
      { name: "value", kind: "binding", holds: "number" },
      { name: "min", kind: "number" },
      { name: "max", kind: "number" },
      { name: "step", kind: "number", optional: true },
      label,
      checks,
      model,
    ],
  },
  Stepper: {
    group: "Inputs",
    formField: true,
    params: [
      { name: "value", kind: "binding", holds: "number" },
      { name: "min", kind: "number", optional: true },
      { name: "max", kind: "number", optional: true },
      { name: "step", kind: "number", optional: true },
      label,
      checks,
      model,
    ],
    summary: "counts",
  },
  Toggle: {
    group: "Inputs",
    formField: true,
    params: [
      { name: "value", kind: "binding", holds: "boolean" },
      { name: "label", kind: "string" },
      checks,
      model,
    ],
  },
  Choice: {
    group: "Inputs",
    formField: true,
    params: [
      { name: "value", kind: "binding", holds: "scalar" },
      { name: "options", kind: "list" },
      label,
      checks,
      model,
    ],
    summary: "short options",
  },
  Radio: {
    group: "Inputs",
    formField: true,
    params: [
      { name: "value", kind: "binding", holds: "scalar" },
      { name: "options", kind: "list" },
      label,
      checks,
      model,
    ],
    summary: "{value,detail} options",
  },
  Select: {
    group: "Inputs",
    formField: true,
    params: [
      { name: "value", kind: "binding", holds: "scalar" },
      { name: "options", kind: "list" },
      label,
      checks,
      model,
    ],
    summary: "many options",
  },
  Checklist: {
    group: "Inputs",
    formField: true,
    params: [
      { name: "value", kind: "binding", holds: "list" },
      { name: "options", kind: "list" },
      label,
      checks,
      model,
    ],
    summary: "multi-select, state []",
  },
  ListEditor: {
    group: "Inputs",
    formField: "typed",
    params: [
      { name: "value", kind: "binding", holds: "list" },
      label,
      { name: "placeholder", kind: "string", optional: true },
      checks,
    ],
    summary: "editable list of strings",
  },
  Input: {
    group: "Inputs",
    formField: "typed",
    params: [
      { name: "value", kind: "binding", holds: "text" },
      label,
      { name: "placeholder", kind: "string", optional: true },
      checks,
    ],
  },
  TextArea: {
    group: "Inputs",
    formField: "typed",
    params: [
      { name: "value", kind: "binding", holds: "text" },
      label,
      { name: "placeholder", kind: "string", optional: true },
      checks,
    ],
  },
  DateInput: {
    group: "Inputs",
    formField: "typed",
    params: [{ name: "value", kind: "binding", holds: "text" }, label, checks, model],
    summary: "yyyy-mm-dd",
  },
  Rating: {
    group: "Inputs",
    formField: true,
    params: [
      { name: "value", kind: "binding", holds: "number" },
      { name: "max", kind: "number", optional: true },
      label,
      checks,
      model,
    ],
  },
  Button: {
    group: "Inputs",
    keyed: true,
    params: [
      { name: "label", kind: "string" },
      { name: "action", kind: "actions", optional: true },
      {
        name: "variant",
        kind: "enum",
        optional: true,
        values: ["primary", "secondary", "destructive"],
      },
      { name: "icon", kind: "string", optional: true },
    ],
    summary:
      "no action: a choice; its label is the answer; primary: the one main action; destructive: deleting or discarding; icon: lucide name",
  },
  Form: {
    group: "Inputs",
    keyed: true,
    params: [children, { name: "submit", kind: "string", optional: true, legacy: true }],
    summary: "one labeled field per question; the answers go into the user's message",
  },
  OptionCards: {
    group: "Inputs",
    formField: true,
    params: [
      { name: "value", kind: "binding" },
      { name: "options", kind: "list" },
      label,
      checks,
      model,
    ],
    summary:
      "picture or detail options {value, title?, detail?, image?, icon?}; a list state picks several",
  },
  Swatches: {
    group: "Inputs",
    formField: true,
    params: [
      { name: "colors", kind: "list" },
      { name: "value", kind: "binding", holds: "text", optional: true },
      label,
      checks,
      model,
    ],
    summary: "CSS colors or {value, name?}; with a $state the user picks one",
  },
  EditableTable: {
    group: "Inputs",
    params: [
      { name: "value", kind: "binding", holds: "list" },
      { name: "columns", kind: "list" },
      label,
      checks,
    ],
    summary:
      "state: list of row objects; columns: keys or {key, label?, type?: text|number|boolean}",
  },
  FollowUps: {
    group: "Inputs",
    keyed: true,
    params: [{ name: "prompts", kind: "list" }],
    summary: "suggested next questions; a tap picks one",
  },
} as const satisfies Record<string, CatalogComponentSpec>;
