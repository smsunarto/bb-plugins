import { cn } from "@bb-plugins/ui/utils";
import { Queries, useDevCloud } from "./query.tsx";

export const FOOTER_ICON = "dev-cloud/state";

const CLOUD = "M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z";

function Cloud({ className }: { className?: string }) {
  const { data, isError } = useDevCloud();
  const state = isError ? "unknown" : (data?.state ?? "checking");
  const isMoving = state === "checking" || state === "waking" || state === "sleeping";
  const isWrong =
    state === "unknown" || state === "unreachable" || (!isMoving && data?.problem != null);
  return (
    <span
      data-bb-plugin="dev-cloud"
      data-dev-cloud={isWrong ? "problem" : state}
      className={cn("flex size-full", className)}
    >
      <svg
        viewBox="0 0 24 24"
        aria-hidden="true"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
        className={cn(
          "size-full",
          isMoving && "animate-pulse motion-reduce:animate-none",
          isWrong && "text-warning-text",
        )}
      >
        <path d={CLOUD} fill={state === "awake" && !isWrong ? "currentColor" : "none"} />
        {isWrong ? (
          <path d="M9.5 9v3.5M9.5 15.5h.01" />
        ) : state === "asleep" ? (
          <path d="M7.5 10.5h4l-4 4.5h4" />
        ) : null}
      </svg>
    </span>
  );
}

/**
 * A full cloud is on and costs money, an empty one with a Z sleeps, and one that
 * pulses is on its way. An exclamation mark asks for a look at the panel.
 */
export const FooterIcon = (props: { className?: string }) => (
  <Queries>
    <Cloud {...props} />
  </Queries>
);
