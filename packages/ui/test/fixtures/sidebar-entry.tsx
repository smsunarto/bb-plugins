/** A sidebar list to measure and drive in a real browser (sidebar-list.test.ts). */
import { useState } from "react";
import { createRoot } from "react-dom/client";
import {
  SidebarAction,
  SidebarBranch,
  SidebarFailed,
  SidebarItem,
  SidebarList,
  SidebarLoading,
  SidebarNote,
  SidebarRow,
  SidebarRows,
  SidebarSection,
} from "../../src/sidebar-list";

// oxlint-disable-next-line jsx-a11y/anchor-has-content, jsx-a11y/control-has-associated-label -- the row names its target.
const page = (name: string) => <a href={`#${name}`} data-page={name} />;
const icon = <svg viewBox="0 0 24 24" data-icon="" />;
/** A plugin's own icon, in the box bb draws around it. */
const pluginIcon = (
  <span className="inline-flex size-6 shrink-0" data-icon="" data-icon-root="">
    <svg viewBox="0 0 24 24" data-icon-root="" className="size-full" />
  </span>
);
const LONG = "A name that is much longer than the sidebar is wide, at every size";

function Fixture() {
  const [open, setOpen] = useState<Record<string, boolean>>({ first: true, second: true });
  const fold = (id: string) => ({
    open: open[id] === true,
    onToggle: () => setOpen((all) => ({ ...all, [id]: !all[id] })),
  });
  return (
    <SidebarList aria-label="Fixture">
      <SidebarRows level={0}>
        <SidebarItem icon={icon} label="Top" target={page("top")} />
      </SidebarRows>
      <SidebarSection
        label="First"
        level={1}
        {...fold("first")}
        actions={
          <SidebarAction label="Add">
            <button type="button">{icon}</button>
          </SidebarAction>
        }
      >
        <SidebarBranch icon={pluginIcon} label="Branch" target={page("branch")} {...fold("branch")}>
          {() => (
            <>
              <SidebarItem label="Child" target={page("child")} selected />
              <SidebarBranch icon={icon} label="Folder" {...fold("folder")}>
                {() => <SidebarItem label="Deep" target={page("deep")} />}
              </SidebarBranch>
            </>
          )}
        </SidebarBranch>
        <SidebarItem icon={icon} label={LONG} target={page("long")} end={<b data-end="">9</b>} />
        <SidebarBranch label="Plain" {...fold("plain")}>
          {() => (
            <SidebarBranch label="Inner" target={page("inner")} {...fold("inner")}>
              {() => null}
            </SidebarBranch>
          )}
        </SidebarBranch>
        <SidebarItem
          label={`${LONG} still`}
          title="Its own tooltip"
          target={page("titled")}
          end={
            <SidebarAction reveal label="Remove">
              <button type="button">{icon}</button>
            </SidebarAction>
          }
        />
        <SidebarItem
          label="Off"
          title="Not here yet"
          // oxlint-disable-next-line jsx-a11y/control-has-associated-label -- the row names it.
          target={<button type="button" aria-disabled />}
        />
        {/* oxlint-disable-next-line jsx-a11y/control-has-associated-label -- the row names it. */}
        <SidebarItem quiet label="4 more" target={<button type="button" />} />
      </SidebarSection>
      <SidebarSection label="Second" level={1} {...fold("second")}>
        <SidebarNote>No files yet</SidebarNote>
        <SidebarLoading />
        {open["retried"] ? (
          <SidebarNote>Asked again</SidebarNote>
        ) : (
          <SidebarFailed onRetry={fold("retried").onToggle}>Could not list files</SidebarFailed>
        )}
        {Array.from({ length: 30 }, (_, index) => (
          <SidebarItem
            key={index}
            icon={icon}
            label={`Row ${index}`}
            target={page(`row-${index}`)}
          />
        ))}
      </SidebarSection>
      {/* A field in the list keeps its own arrow keys. */}
      <input aria-label="Field" />
    </SidebarList>
  );
}

/** Rows without `SidebarItem` or `SidebarBranch` around them, as a list that measures its own has. */
function Alone() {
  const fold = { open: false, onToggle: () => {}, panel: "none" };
  return (
    <SidebarList aria-label="Alone">
      {[0, 1].map((level) => (
        <SidebarRows key={level} level={level}>
          <li>
            <SidebarRow icon={icon} label={`Icon ${level}`} target={page(`icon-${level}`)} />
          </li>
          <li>
            <SidebarRow label={`Bare ${level}`} target={page(`bare-${level}`)} fold={fold} />
          </li>
          <li>
            <SidebarRow
              icon={icon}
              label={`Both ${level}`}
              target={page(`both-${level}`)}
              fold={fold}
            />
          </li>
        </SidebarRows>
      ))}
    </SidebarList>
  );
}

const root = document.getElementById("root")!;
createRoot(root).render(root.dataset["alone"] === undefined ? <Fixture /> : <Alone />);
