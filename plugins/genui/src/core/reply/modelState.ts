import { fieldErrors } from "../language/checks";
import { isBinding, isObject } from "../kit/fields";
import { walkNodes, type Scalar, type UiNode } from "../language/types";

export type ModelState = Readonly<Record<string, Scalar | readonly Scalar[]>>;
export const MAX_STATE_CHARS = 2048;
const scalar = (value: unknown): value is Scalar =>
  value === null ||
  typeof value === "boolean" ||
  (typeof value === "number" && Number.isFinite(value)) ||
  (typeof value === "string" && value.length <= 256);

// The app bridge and the server both check this. No nested data, actions,
// functions or blobs can cross from an untrusted frame.
export function isModelState(value: unknown): value is ModelState {
  if (!isObject(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return false;
  const keys = Object.keys(value);
  if (keys.length > 16) return false;
  for (const key of keys) {
    if (!/^[a-zA-Z_][\w-]{0,47}$/.test(key) || Object.hasOwn(Object.prototype, key)) return false;
    const item = value[key];
    if (!scalar(item) && !(Array.isArray(item) && item.length <= 32 && item.every(scalar)))
      return false;
  }
  return JSON.stringify(value).length <= MAX_STATE_CHARS;
}

/** Only visible, opted-in controls. A Form always owns its answers. */
export function modelSelection(roots: readonly UiNode[]): ModelState {
  const values: Record<string, unknown> = Object.create(null);
  const privateNames = new Set<string>();
  walkNodes(roots, (node) => {
    if (node.type === "Form") {
      walkNodes(node.props.children, ({ props }) => {
        if ("value" in props && isBinding(props.value)) privateNames.add(props.value.name);
      });
      return false;
    }
    const { props } = node;
    if (!("value" in props) || !isBinding(props.value)) return;
    if ("model" in props && props.model === true && fieldErrors(node).length === 0)
      values[props.value.name] = props.value.value;
    else privateNames.add(props.value.name);
  });
  for (const name of privateNames) delete values[name];
  return isModelState(values) ? values : {};
}
