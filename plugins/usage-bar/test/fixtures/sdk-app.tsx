/** What the plugin's footer parts take from `@get-bb/plugin-sdk/app`, which bb supplies at run time. */
import type { ReactNode } from "react";

export const experimental_Icon = ({ name }: { name: string }) => <i data-icon={name} />;
export const UrlLink = ({ href, children }: { href: string; children: ReactNode }) => (
  <a href={href}>{children}</a>
);
