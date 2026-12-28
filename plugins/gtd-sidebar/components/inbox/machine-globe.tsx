import { Icon } from "../hugeicon";
import type { SidebarMachine } from "../../lib/machines";
import { cn } from "@bb-plugins/ui/utils";
import { machineColor } from "../../lib/machine-colors";
import { useIsBoatMachine } from "./machine-appearance";

export function MachineGlobe({
  machine,
  className,
}: {
  machine: SidebarMachine | null;
  className?: string;
}) {
  const isBoat = useIsBoatMachine(machine?.id);
  return (
    <span
      className={cn("inline-flex shrink-0 items-center", className)}
      style={
        isBoat
          ? { color: "var(--muted-foreground)" }
          : machine
            ? { color: machineColor(machine.id) }
            : undefined
      }
      aria-hidden="true"
      data-machine-id={machine?.id}
    >
      {/* An empty place until the kind of machine is known. */}
      {isBoat === undefined ? (
        <span className="size-3" />
      ) : (
        <Icon name={isBoat ? "Bot" : "Globe"} className="size-3" aria-hidden="true" />
      )}
    </span>
  );
}
