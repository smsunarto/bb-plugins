// Run with mixed.py in grouped and flat modes. Expand Rampage, Shelved,
// Studio Captain and Core. Keep the pointer off the list for timestamps.
// Repeat during a long press on a uniquely titled remote row to check the lift.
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
  const pinned = document.querySelector('section[aria-label="Pinned"]');
  const captains = document.querySelector('section[aria-label="Captains"]');
  const shelved = captains?.querySelector("[data-gtd-shelved-group]");
  if (!pinned || !shelved) throw new Error("Show Pinned, Captains and Shelved");
  const compact = Boolean(pinned.querySelector(".gtd-disclosure-touch"));
  const labelX = (section) =>
    section.querySelector(".gtd-shelf-label").getBoundingClientRect().left;
  const rootX = labelX(pinned) + (compact ? 28 : 24);
  if (labelX(captains) !== labelX(pinned)) throw new Error("Captains header is indented");
  const project = pinned.querySelector(".gtd-project-group-name");
  if (project && project.getBoundingClientRect().left !== rootX)
    throw new Error("Pinned project moved");

  function fixture(group, id, remote) {
    const row = group
      .querySelector(`[data-sidebar-thread-id="${id}"]`)
      ?.closest("[data-sidebar-rename-row]");
    if (!row?.getClientRects().length) throw new Error(`Show ${id}`);
    if (remote && !row.querySelector(".gtd-host-lead + .gtd-thread-title"))
      throw new Error(`Missing machine on ${id}`);
    if (!remote && row.querySelector(".gtd-host-lead, [data-machine-id]"))
      throw new Error(`Unexpected machine on ${id}`);
    return row;
  }
  fixture(shelved, "Crew task", true);
  fixture(shelved, "Local crew", false);
  fixture(shelved, "Studio Captain", false);
  fixture(captains, "Rampage", false);
  fixture(captains, "Personal", false);
  fixture(pinned, "Update docs", true);
  for (const row of [
    fixture(pinned, "Release checklist", true),
    fixture(pinned, "Local parent", false),
  ]) {
    if (!row.querySelector("button.gtd-disclosure")) throw new Error("Show both Pinned parents");
  }

  const chevronsByTitle = {};
  const iconOffset = compact ? 22 : 18;
  const chevronOffset = compact ? 38 : 32;
  const touch = compact || matchMedia("(pointer: coarse)").matches;
  const scrollport = pinned.closest("[data-gtd-thread-scroll]").getBoundingClientRect();
  const hitWidths = [];
  function checkTouchTarget(button) {
    const box = button.getBoundingClientRect();
    const y = box.top + box.height / 2;
    if (y < scrollport.top || y >= scrollport.bottom) return;
    // Hit-test through pseudo-elements and clipping, counting only a continuous span.
    const hits = (x) => document.elementFromPoint(x, y)?.closest("button") === button;
    let left = Math.floor(box.left + box.width / 2);
    let right = left;
    while (hits(left - 1)) left--;
    while (hits(right)) right++;
    const width = right - left;
    if (width < 44 || box.height < 44)
      throw new Error(`${button.ariaLabel} hit area is ${width}×${box.height}`);
    hitWidths.push(width);
  }
  function checkLead(row, title) {
    const x = title.getBoundingClientRect().left;
    const depth = Number(row.style.getPropertyValue("--gtd-depth"));
    const expected = rootX + 16 * (depth + Number(Boolean(row.closest(".gtd-project-group-rows"))));
    if (x !== expected) throw new Error(`${title.textContent} at ${x}, expected ${expected}`);
    const icon = row.querySelector(".gtd-host-lead svg")?.getBoundingClientRect();
    if (icon && (icon.left !== x - iconOffset || icon.right > x))
      throw new Error(`Machine shifted on ${title.textContent}`);
    const button = row.querySelector("button.gtd-disclosure");
    if (!button) return;
    const glyph = button.querySelector("svg").getBoundingClientRect();
    if (glyph.left !== x - chevronOffset || glyph.right > (icon?.left ?? x))
      throw new Error(`${button.ariaLabel} at ${glyph.left}, expected ${x - chevronOffset}`);
    if (touch) checkTouchTarget(button);
    chevronsByTitle[x] = glyph.left;
  }

  function checkRows() {
    let trailing;
    let rows = 0;
    for (const row of document.querySelectorAll("[data-sidebar-rename-row]")) {
      if (!row.getClientRects().length) continue;
      const title =
        row.querySelector(".gtd-thread-title") ??
        row.querySelector(".gtd-fading-text").parentElement;
      checkLead(row, title);
      rows++;
      if (
        captains.contains(row) &&
        row.style.getPropertyValue("--gtd-depth") === "0" &&
        row.querySelector(".gtd-host-lead, [data-machine-id]")
      )
        throw new Error("Captain has a machine icon");
      if (!title.classList.contains("gtd-thread-title")) continue;
      const signals = title.parentElement.querySelector(".gtd-rest-signals");
      if (!signals?.getClientRects().length) throw new Error("Missing trailing signals");
      const right = signals.getBoundingClientRect().right;
      trailing ??= right;
      if (right !== trailing) throw new Error(`Trailing edge at ${right}, expected ${trailing}`);
    }
    if (touch && !hitWidths.length) throw new Error("Show a disclosure to check its hit area");
    return { rows, trailing };
  }
  const { rows, trailing } = checkRows();
  return {
    hitWidths,
    grouped: Boolean(project),
    rows,
    rootX,
    chevronsByTitle,
    iconOffset,
    trailing,
  };
})();
