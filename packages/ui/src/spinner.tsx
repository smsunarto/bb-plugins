import { experimental_Icon as Icon } from "@get-bb/plugin-sdk/app";
import "./controls.css";
import { spinInStep } from "./hooks/use-activity-motion";
import { styles } from "./styles";
import { cn } from "./utils";

/**
 * shadcn's Spinner, drawn with bb's icon. Decorative: the busy control says what is loading.
 * The span turns and fits the icon, which takes `className` and any size a parent gives its svg.
 * Put a margin on an element around the Spinner, or it turns off centre.
 */
function Spinner({ className }: { className?: string }) {
  return (
    <span
      ref={spinInStep}
      data-spinner=""
      className={`flex size-fit shrink-0 ${styles["spin"]}`}
      aria-hidden
    >
      <Icon name="Spinner" className={cn("size-3.5 shrink-0", className)} />
    </span>
  );
}

export { Spinner };
