/**
 * Whether other threads can work in an environment's checkout, as bb did not
 * make it for one of them. bb also owns the path of a project folder it
 * cloned, which every thread of the project uses.
 */
export const isSharedCheckout = (environment: {
  managed: boolean;
  environmentProviderId: string | null;
}): boolean =>
  environment.managed === false || environment.environmentProviderId === "project-checkout";
