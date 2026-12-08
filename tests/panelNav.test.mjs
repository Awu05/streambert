import { test } from "node:test";
import assert from "node:assert/strict";
import { itemOutcome, panelBackTarget } from "../src/web/panelNav.js";

const options = [{ id: "quality" }, { id: "subtitles" }];
const episodePanels = [{ id: "episodes" }, { id: "seasons", parent: "episodes" }];
const all = [...options, ...episodePanels];

test("Back from the Options list closes; from an Options submenu returns to the list", () => {
  assert.equal(panelBackTarget("main", all, episodePanels), null);
  assert.equal(panelBackTarget("quality", all, episodePanels), "main");
});

test("Back from seasons returns to episodes, and from episodes closes", () => {
  assert.equal(panelBackTarget("seasons", all, episodePanels), "episodes");
  assert.equal(panelBackTarget("episodes", all, episodePanels), null);
});

test("choosing items", () => {
  assert.deepEqual(itemOutcome({ submenu: "seasons" }), { select: false, go: "seasons" });
  // Another episode plays and the panel closes; the one playing does nothing
  assert.deepEqual(itemOutcome({}), { select: true, go: "close" });
  assert.deepEqual(itemOutcome({ selected: true }), { select: false, go: "stay" });
  // A season shows its episodes; the season already shown runs again (a
  // failed load retries) and goes back to them too
  assert.deepEqual(itemOutcome({ next: "episodes" }), { select: true, go: "episodes" });
  assert.deepEqual(itemOutcome({ selected: true, next: "episodes" }), { select: true, go: "episodes" });
  assert.deepEqual(itemOutcome({ keepOpen: true }), { select: true, go: "stay" });
  assert.deepEqual(itemOutcome({ href: "x" }), { select: true, go: "stay" });
  assert.deepEqual(itemOutcome({ selected: true, toggle: true }), { select: true, go: "close" });
});
