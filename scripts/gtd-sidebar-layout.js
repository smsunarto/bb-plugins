// Run in a test instance with an expanded Pinned project and a Captain with
// expanded crew, both leaf and parent Captains, and remote parents and leaves.
// Include local and remote parents in Pinned and expand Shelved with remote "Crew task" and local "Local crew".
// Repeat during a long press on a uniquely titled remote row to check the lift.
// Keep the pointer off the list so timestamps are visible.
// agent-browser --session <id> eval "$(cat scripts/gtd-sidebar-layout.js)"
(() => {
  const lift = document.querySelector(".gtd-sheet-lift");
  if (lift) return checkLift(lift);
  function checkLift(lift) {
    const title = lift.querySelector(".gtd-thread-title")?.textContent;
    const originals = Array.from(document.querySelectorAll("[data-sidebar-rename-row]")).filter(
      (row) => row.querySelector(".gtd-thread-title")?.textContent === title,
    );
    if (!title || originals.length !== 1) throw new Error("Lift a uniquely titled thread");
    const positions = {};
    for (const selector of ["button.gtd-disclosure svg", ".gtd-host-lead", ".gtd-thread-title"]) {
      const x = originals[0].querySelector(selector)?.getBoundingClientRect().left;
      const lifted = lift.querySelector(selector)?.getBoundingClientRect().left;
      if (x !== lifted) throw new Error(selector + " moved from " + x + " to " + lifted);
      positions[selector] = x;
    }
    return { title, positions };
  }
  const project = document.querySelector('section[aria-label="Pinned"] [data-project-id]');
  const captains = document.querySelector('section[aria-label="Captains"]');
  const name = project?.querySelector(".gtd-project-group-name");
  if (!name || !captains) throw new Error("Show a pinned project and the Captains shelf");
  const projectX = name.getBoundingClientRect().left;
  const headerX = (section) =>
    section.querySelector(".gtd-shelf-label").getBoundingClientRect().left;
  const pinned = project.closest("section");
  if (headerX(captains) !== headerX(pinned)) throw new Error("Captains header is indented");
  const shelved = captains.querySelector("[data-gtd-shelved-group]");
  if (!shelved) throw new Error("Show a shelved Captain and its remote crew");
  const parentKinds = new Set();
  checkMachine(shelved, "Crew task", true);
  checkMachine(shelved, "Local crew", false);
  function checkMachine(group, id, remote) {
    const row = group
      .querySelector(`[data-sidebar-thread-id="${id}"]`)
      ?.closest("[data-sidebar-rename-row]");
    if (!row?.getClientRects().length) throw new Error(`Show ${id} in Shelved`);
    if (remote && !row.querySelector(".gtd-host-lead + .gtd-thread-title"))
      throw new Error(`Missing machine on ${id}`);
    if (!remote && row.querySelector(".gtd-host-lead, [data-machine-id]"))
      throw new Error(`Unexpected machine on ${id}`);
  }
  function checkChevrons() {
    const columns = {};
    for (const button of document.querySelectorAll("button.gtd-disclosure")) {
      if (!button.getClientRects().length) continue;
      const row = button.closest("[data-sidebar-rename-row]");
      const title =
        row.querySelector(".gtd-thread-title") ??
        row.querySelector(".gtd-fading-text").parentElement;
      const x = title.getBoundingClientRect().left;
      const left = button.querySelector("svg").getBoundingClientRect().left;
      const level = 1 + (x - projectX) / 16;
      if (!Number.isInteger(level) || level < 1) throw new Error(`Off-grid title at ${x}`);
      const offset = button.classList.contains("gtd-disclosure-touch") ? 28 : 22;
      const expected = x - offset - (level > 1 ? 10 : 0);
      if (left !== expected || (columns[x] !== undefined && columns[x] !== left))
        throw new Error(
          `${button.ariaLabel} at L${level} has chevron ${left}, expected ${expected} for title ${x}`,
        );
      columns[x] = left;
    }
    return columns;
  }
  const captainKinds = new Set();
  const iconOffset = checkLeads();
  function checkLeads() {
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
    return iconOffset;
  }
  function checkIdentity(title, container, depth) {
    const row = title.closest("[data-sidebar-rename-row]");
    const button = row.querySelector("button.gtd-disclosure");
    if (container === project && depth === 0 && button) {
      parentKinds.add(Boolean(row.querySelector(".gtd-host-lead")));
    }
    if ((container === captains || container === shelved) && depth === 0) {
      if (row.querySelector(".gtd-host-lead, [data-machine-id]"))
        throw new Error("Captain has a machine icon");
      if (container === captains) captainKinds.add(Boolean(button));
    }
  }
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
      checkIdentity(title, container, depth);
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
  const threads = checkRows(project, 0, projectX + 16);
  if (parentKinds.size !== 2) throw new Error("Show local and remote parents in Pinned");
  return {
    chevronsByTitle: checkChevrons(),
    shelvedCaptains: checkRows(shelved, 0, projectX + 16),
    shelvedCrew: checkRows(shelved, 1, projectX + 16),
    iconOffset,
    projectX,
    threads,
    captains: roots,
    crew: checkRows(captains, 1, projectX),
    grandchildren: checkRows(captains, 2, projectX, false),
    trailing,
  };
})();
