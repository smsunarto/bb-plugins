import { useFocusReturn } from "@bb-plugins/ui/hooks/use-focus-return";
import { useEffect, useState, type ComponentProps, type ReactNode } from "react";
import type * as Forms from "./new-dialogs.tsx";
import { setNotice } from "./notice.tsx";

let loaded: typeof Forms | null = null;

export function forgetFormsForTest(): void {
  loaded = null;
}

/**
 * The forms, loaded the first time one opens. Not `lazy`: React holds what a Suspense boundary
 * reveals for 300ms, which a click would feel. A form that can't load says so and closes.
 */
function Late({
  open,
  onClose,
  children,
}: {
  open: boolean;
  onClose: () => void;
  children: (forms: typeof Forms) => ReactNode;
}) {
  const [forms, setForms] = useState(loaded);
  const waiting = open && forms === null;
  const focusBack = useFocusReturn(open);
  useEffect(() => {
    if (!waiting) return;
    let gone = false;
    setNotice(null);
    void (async () => {
      try {
        loaded = await import("./new-dialogs.tsx");
        if (gone) return;
        // The menu that asked has closed meanwhile. The form returns the focus to what has it now.
        focusBack();
        setForms(loaded);
      } catch {
        if (gone) return;
        setNotice({
          page: null,
          text: "The form didn't load. Check your connection and try again.",
        });
        onClose();
        focusBack();
      }
    })();
    return () => {
      gone = true;
    };
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- a new onClose is no reason to load again.
  }, [waiting]);
  return forms && children(forms);
}

/** A new skill, in your own folder or in one project's checkout. */
export function NewSkillDialog(props: ComponentProps<typeof Forms.NewSkillDialog>) {
  return <Late {...props}>{({ NewSkillDialog: Form }) => <Form {...props} />}</Late>;
}

/** One name to type, then a change to the global folder. */
export function NameDialog(props: ComponentProps<typeof Forms.NameDialog>) {
  return <Late {...props}>{({ NameDialog: Form }) => <Form {...props} />}</Late>;
}
