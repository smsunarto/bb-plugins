import { useState, type ComponentProps } from "react";
import * as Forms from "./new-dialogs.tsx";

// The page already needs the form controls. Open synchronously on the
// first press, then keep the dialog mounted for transitions and focus return.
function useOpened(open: boolean) {
  const [opened, setOpened] = useState(open);
  if (open && !opened) setOpened(true);
  return open || opened;
}

export function NewSkillDialog(props: ComponentProps<typeof Forms.NewSkillDialog>) {
  return useOpened(props.open) ? <Forms.NewSkillDialog {...props} /> : null;
}

export function NameDialog(props: ComponentProps<typeof Forms.NameDialog>) {
  return useOpened(props.open) ? <Forms.NameDialog {...props} /> : null;
}
