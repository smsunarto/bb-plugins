import { lazy, Suspense, useState, type ComponentProps, type ComponentType } from "react";

const forms = () => import("./new-dialogs.tsx");
const NewSkill = lazy(async () => ({ default: (await forms()).NewSkillDialog }));
const Name = lazy(async () => ({ default: (await forms()).NameDialog }));

/** Loads a form the first time it opens, and keeps it so that it can close with its motion. */
function OnceOpen<P extends { open: boolean }>({
  form: Form,
  props,
}: {
  form: ComponentType<P>;
  props: P;
}) {
  const [used, setUsed] = useState(props.open);
  if (props.open && !used) setUsed(true);
  return used ? (
    <Suspense fallback={null}>
      <Form {...props} />
    </Suspense>
  ) : null;
}

/** A new skill, in your own folder or in one project's checkout. */
export function NewSkillDialog(props: ComponentProps<typeof NewSkill>) {
  return <OnceOpen form={NewSkill} props={props} />;
}

/** One name to type, then a change to the global folder. */
export function NameDialog(props: ComponentProps<typeof Name>) {
  return <OnceOpen form={Name} props={props} />;
}
