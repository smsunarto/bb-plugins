// Run with mixed.py in grouped and flat modes. Expand Rampage, Shelved,
// Studio Captain (beside Recorder), Shared parent and the Next Action project. Keep the pointer off the list for timestamps.
// Repeat during a long press on a uniquely titled remote row to check the lift.
// agent-browser --session <id> eval "$(cat scripts/gtd-sidebar-layout.js)"
(async () => {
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
  function checkHeader() {
    const home = document.querySelector('[data-testid="app-nav-rail"] [aria-label="Home"]');
    const framed = home?.closest("[data-framed]");
    const shelf = document.querySelector(".gtd-shelf-label");
    const target = framed
      ? document.querySelector("[data-sidebar-header-slot] svg.mr-auto")
      : shelf;
    if (
      !home ||
      !target ||
      !shelf ||
      document.querySelector('button[aria-label^="Server ·"],button[aria-label="Threads options"]')
    )
      throw new Error("Check rail Home, header and removed buttons");
    const y = (node) => {
      const rect = node.getBoundingClientRect();
      return rect.top + rect.height / 2;
    };
    if (
      document
        .elementFromPoint(home.getBoundingClientRect().left + home.offsetWidth / 2, y(home))
        ?.closest("button") !== home
    )
      throw new Error("Home is covered");
    const gap = shelf.getBoundingClientRect().left - home.getBoundingClientRect().right;
    const header = { framed: Boolean(framed), home: y(home), target: y(target), gap };
    if (Math.abs(header.home - header.target) > 0.5 || Math.abs(gap - 16) > 0.5)
      throw new Error("Header alignment: " + JSON.stringify(header));
    return header;
  }
  const header = checkHeader();
  function checkFolded(button) {
    if (button.ariaExpanded !== "false") return;
    const row = button.closest("[data-sidebar-rename-row]");
    const copy = (row ?? button).cloneNode(true);
    if (row) copy.querySelectorAll("[data-gtd-needs-you]").forEach((node) => node.remove());
    copy
      .querySelectorAll(
        '.gtd-shelf-label,.gtd-project-group-name,.gtd-thread-title,.gtd-status-slot,[aria-label$=" workflows"],[aria-label$=" background agents"]',
      )
      .forEach((node) => node.remove());
    if (/\d/.test(copy.textContent)) throw new Error("Collapsed counter on " + button.ariaLabel);
  }
  const compact = Boolean(pinned.querySelector(".gtd-disclosure-touch"));
  const center = (box) => box.left + box.width / 2;
  const { project, column, threadRoot } = checkColumns();
  function checkColumns() {
    const labelX = (section) =>
      section.querySelector(".gtd-shelf-label").getBoundingClientRect().left;
    const rootX = labelX(pinned) + (compact ? 28 : 24);
    if (labelX(captains) !== labelX(pinned)) throw new Error("Captains header is indented");
    const project = pinned.querySelector(".gtd-project-group-name");
    if (project && project.getBoundingClientRect().left !== rootX)
      throw new Error("Pinned project moved");

    const folder = pinned.querySelector(".gtd-project-group-icon svg");
    const column = rootX - (compact ? 20 : 16);
    if (project && (!folder || center(folder.getBoundingClientRect()) !== column))
      throw new Error("Pinned folder moved");
    const threadRoot = rootX + (project ? 0 : 10);

    return { project, column, threadRoot };
  }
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
  const geometry = checkShelved();
  function checkShelved() {
    const parent = fixture(shelved, "Studio Captain", false);
    const sibling = fixture(shelved, "Recorder", false);
    const titleX = (row) => row.querySelector(".gtd-thread-title").getBoundingClientRect().left;
    const glyph = parent.querySelector("button.gtd-disclosure svg").getBoundingClientRect();
    const inset =
      glyph.left - parent.querySelector("[data-sidebar-thread-id]").getBoundingClientRect().left;
    const headerStep =
      shelved.querySelector(".gtd-project-group-name").getBoundingClientRect().left -
      captains.querySelector(".gtd-shelf-label").getBoundingClientRect().left;
    const headerChevrons = document.querySelectorAll(
      '.gtd-shelf-toggle [data-icon="ChevronDown"], .gtd-project-group-toggle [data-icon="ChevronDown"]',
    ).length;
    const gap = titleX(parent) - glyph.right;
    const geometry = {
      inset,
      gap,
      headerStep,
      headerChevrons,
      titles: [titleX(parent), titleX(sibling)],
    };
    if (
      inset < 4 ||
      headerStep !== 16 ||
      headerChevrons ||
      gap !== (compact ? 12 : 10) ||
      titleX(parent) !== titleX(sibling) ||
      sibling.querySelector("button.gtd-disclosure")
    )
      throw new Error("Shelved geometry: " + JSON.stringify(geometry));
    return geometry;
  }
  checkFixtures();
  function checkFixtures() {
    if (!fixture(captains, "Rampage", false).querySelector("button.gtd-disclosure"))
      throw new Error("Show a Captain parent");
    fixture(captains, "Personal", false);
    fixture(pinned, "Update docs", true);
    fixture(document, "Shared parent", true);
    fixture(document, "Shared child", true);
    for (const row of [
      fixture(pinned, "Release checklist", true),
      fixture(pinned, "Local parent", false),
    ]) {
      if (!row.querySelector("button.gtd-disclosure")) throw new Error("Show both Pinned parents");
    }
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
  const titleSteps = {};
  const titleAtDepth = [];
  function expectedTitle(depth, level, icon, button, title, x) {
    titleAtDepth[depth] = x;
    if (depth === 0) {
      const machineShift = project && level === 0 && icon && button ? 10 : 0;
      return threadRoot + 16 * level + machineShift;
    }
    const parent = titleAtDepth[depth - 1];
    titleSteps[title.textContent] = x - parent;
    return parent + 16;
  }
  function checkLead(row, title) {
    const x = title.getBoundingClientRect().left;
    const depth = Number(row.style.getPropertyValue("--gtd-depth"));
    const level = depth + Number(Boolean(row.closest(".gtd-project-group-rows")));
    const icon = row.querySelector(".gtd-host-lead svg")?.getBoundingClientRect();
    const button = row.querySelector("button.gtd-disclosure");
    const expected = expectedTitle(depth, level, icon, button, title, x);
    if (x !== expected) throw new Error(`${title.textContent} at ${x}, expected ${expected}`);
    if (icon && (icon.left !== x - iconOffset || icon.right > x))
      throw new Error(`Machine shifted on ${title.textContent}`);
    if (!button) return;
    const glyph = button.querySelector("svg").getBoundingClientRect();
    const bounds = row.querySelector("[data-sidebar-thread-id]").getBoundingClientRect();
    if (
      glyph.left < bounds.left + 4 ||
      glyph.right > bounds.right - 4 ||
      glyph.top < bounds.top + 4 ||
      glyph.bottom > bounds.bottom - 4
    )
      throw new Error(button.ariaLabel + " outside row");
    const expectedCenter =
      shelved.contains(row) && depth === 0
        ? x - (compact ? 20 : 16)
        : project
          ? column + 16 * Math.max(0, level - 1)
          : x - chevronOffset + glyph.width / 2;
    if (center(glyph) !== expectedCenter || glyph.right > (icon?.left ?? x))
      throw new Error(
        `${button.ariaLabel} centered at ${center(glyph)}, expected ${expectedCenter}`,
      );
    if (touch) checkTouchTarget(button);
    chevronsByTitle[x] = center(glyph);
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
  async function checkArms() {
    const list = pinned.closest("[data-gtd-thread-scroll]");
    const top = list.scrollTop;
    // Children first: folding a parent can remount its descendants.
    const buttons = [...list.querySelectorAll("button.gtd-disclosure")].reverse();
    for (const button of buttons) {
      for (const dx of [-2, 2]) {
        button.scrollIntoView({ block: "center", behavior: "instant" });
        const glyph = button.querySelector("svg").getBoundingClientRect();
        const x = center(glyph) + dx;
        const y = glyph.top + glyph.height / 2 - 1;
        const hit = document.elementFromPoint(x, y);
        if (hit?.closest("button") !== button)
          throw new Error(`${button.ariaLabel} missed at ${x},${y}`);
        const before = button.ariaExpanded;
        hit.dispatchEvent(new MouseEvent("click", { bubbles: true, clientX: x, clientY: y }));
        await new Promise((resolve) => setTimeout(resolve, 300));
        checkFolded(button);
        if (button.ariaExpanded === before) throw new Error(`${button.ariaLabel} did not toggle`);
      }
    }
    list.scrollTop = top;
    return buttons.length * 2;
  }
  async function checkHeaders() {
    const headers = [
      ...document.querySelectorAll(".gtd-shelf-toggle, .gtd-project-group-toggle"),
    ].reverse();
    for (const header of headers) {
      if (touch && header.getBoundingClientRect().height < 44)
        throw new Error(header.textContent + " header under 44px");
      for (let i = 0; i < 2; i++) {
        const before = header.ariaExpanded;
        header.click();
        await new Promise((resolve) => setTimeout(resolve, 300));
        checkFolded(header);
        if (header.ariaExpanded === before)
          throw new Error(header.textContent + " failed to toggle");
      }
    }
    return headers.length * 2;
  }
  const { rows, trailing } = checkRows();
  return {
    geometry,
    header,
    armClicks: await checkArms(),
    headerClicks: await checkHeaders(),
    hitWidths,
    grouped: Boolean(project),
    rows,
    threadRoot,
    column,
    chevronsByTitle,
    titleSteps,
    iconOffset,
    trailing,
  };
})();
