// Run in a test instance with an expanded Pinned project and a Captain with
// expanded crew, both leaf and parent Captains, and remote parents and leaves.
// Keep the pointer off the list so timestamps are visible.
// agent-browser --session <id> eval "$(cat scripts/gtd-sidebar-layout.js)"
(() => {
  const project = document.querySelector('section[aria-label="Pinned"] [data-project-id]');
  const captains = document.querySelector('section[aria-label="Captains"]');
  const name = project?.querySelector(".gtd-project-group-name");
  if (!name || !captains) throw new Error("Show a pinned project and the Captains shelf");
  const projectX = name.getBoundingClientRect().left;
  const headerX = (section) =>
    section.querySelector(".gtd-shelf-label").getBoundingClientRect().left;
  const pinned = project.closest("section");
  if (headerX(captains) !== headerX(pinned)) throw new Error("Captains header is indented");
  const captainKinds = new Set();
  const remoteKinds = new Set();
  let iconOffset;
  for (const lead of document.querySelectorAll(".gtd-host-lead")) {
    if (!lead.getClientRects().length) continue;
    const row = lead.closest("[data-sidebar-rename-row]");
    const chevron = row.querySelector("button.gtd-disclosure svg")?.getBoundingClientRect();
    const icon = lead.querySelector("svg").getBoundingClientRect();
    const title = lead.nextElementSibling.getBoundingClientRect();
    if (
      icon.right > title.left ||
      title.left - icon.right > 10 ||
      (chevron && chevron.right > icon.left)
    ) {
      throw new Error("Expected [chevron] [machine] title");
    }
    iconOffset ??= title.left - icon.left;
    if (title.left - icon.left !== iconOffset) throw new Error("Machine column shifted");
    remoteKinds.add(Boolean(chevron));
  }
  if (remoteKinds.size !== 2) throw new Error("Show remote parent and leaf rows");
  let trailing;
  function checkRows(container, depth, rootX, required = true) {
    const rows = Array.from(container.querySelectorAll(".gtd-thread-title")).filter(
      (title) =>
        title.getClientRects().length &&
        (container !== captains || !title.closest(".gtd-project-group-rows")) &&
        title.closest('[style*="--gtd-depth:"]')?.style.getPropertyValue("--gtd-depth") ===
          String(depth),
    );
    if (required && !rows.length) throw new Error(`No visible rows at depth ${depth}`);
    for (const title of rows) {
      if (container === captains && depth === 0) {
        const row = title.closest("[data-sidebar-rename-row]");
        if (row.querySelector(".gtd-host-lead, [data-machine-id]"))
          throw new Error("Captain has a machine icon");
        captainKinds.add(Boolean(row.querySelector("button.gtd-disclosure")));
      }
      const x = title.getBoundingClientRect().left;
      const expected = rootX + 16 * depth;
      if (x !== expected) throw new Error(`Depth ${depth} starts at ${x}, expected ${expected}`);
      const signals = title.parentElement.querySelector(".gtd-rest-signals");
      if (!signals?.getClientRects().length) throw new Error("Missing trailing signals");
      const right = signals.getBoundingClientRect().right;
      trailing ??= right;
      if (right !== trailing) throw new Error(`Trailing edge at ${right}, expected ${trailing}`);
    }
    return rows.length;
  }
  const roots = checkRows(captains, 0, projectX);
  if (captainKinds.size !== 2) throw new Error("Show parent and leaf Captains");
  return {
    iconOffset,
    projectX,
    threads: checkRows(project, 0, projectX + 16),
    captains: roots,
    crew: checkRows(captains, 1, projectX),
    grandchildren: checkRows(captains, 2, projectX, false),
    trailing,
  };
})();
