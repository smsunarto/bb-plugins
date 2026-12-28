import { experimental_Icon as Icon } from "@get-bb/plugin-sdk/app";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@bb-plugins/ui/alert-dialog";
import { buttonVariants } from "@bb-plugins/ui/button";
import { cn } from "../../lib/utils.ts";
import { answerLeaving, useLeaving } from "./drafts.ts";
import { TOUCH } from "./page.tsx";

/** Asks before something is lost. The safe answer has the focus. */
export function Confirm({
  open,
  title,
  body,
  no,
  yes,
  onAnswer,
}: {
  open: boolean;
  title: string;
  body: string;
  no: { icon: string; label: string };
  yes: { icon: string; label: string };
  onAnswer: (yes: boolean) => void;
}) {
  return (
    <AlertDialog open={open} onOpenChange={(next) => !next && onAnswer(false)}>
      <AlertDialogContent className="max-w-[min(27rem,calc(100%-2rem))] grid-cols-[minmax(0,1fr)]">
        <AlertDialogHeader>
          <AlertDialogTitle className="truncate" title={title}>
            {title}
          </AlertDialogTitle>
          <AlertDialogDescription>{body}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel className={cn("gap-1.5", TOUCH)}>
            <Icon name={no.icon} className="size-3.5" aria-hidden />
            {no.label}
          </AlertDialogCancel>
          <AlertDialogAction
            className={cn(buttonVariants({ variant: "destructive" }), "gap-1.5", TOUCH)}
            onClick={(event) => {
              // Closing answers "no", so the yes goes first and closes it by itself.
              event.preventDefault();
              onAnswer(true);
            }}
          >
            <Icon name={yes.icon} className="size-3.5" aria-hidden />
            {yes.label}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

/** The question every page asks when unsaved edits would be left behind. */
export function LeaveDialog() {
  const leaving = useLeaving();
  return (
    <Confirm
      open={leaving !== null}
      title={`Discard changes to ${leaving?.label ?? "this"}?`}
      body="Your unsaved changes will be lost."
      no={{ icon: "Edit", label: "Keep editing" }}
      yes={{ icon: "Trash2", label: "Discard" }}
      onAnswer={answerLeaving}
    />
  );
}
