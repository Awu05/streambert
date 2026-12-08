// Where the player's panel goes on Back: a menu's parent, the Options list,
// or null to close. Panels opened from their own button (`ownButton`, e.g.
// Episodes) close from their first menu instead of showing Options.
export function panelBackTarget(panel, menus, ownButton = []) {
  if (panel === "main") return null;
  const parent = menus.find((menu) => menu.id === panel)?.parent;
  if (parent) return parent;
  return ownButton.some((menu) => menu.id === panel) ? null : "main";
}

// What choosing an item does: { select } whether to run its onSelect, and
// { go } the panel to show next ("close", "stay" or a menu id).
export function itemOutcome(item) {
  if (item.submenu) return { select: false, go: item.submenu };
  // A `next` item runs again when chosen while selected, e.g. to retry
  if (item.next) return { select: true, go: item.next };
  const select = !item.selected || !!item.toggle;
  if (!select) return { select, go: "stay" };
  return { select, go: item.keepOpen || item.href ? "stay" : "close" };
}
