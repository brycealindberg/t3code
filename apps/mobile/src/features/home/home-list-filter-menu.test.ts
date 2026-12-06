import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import type { AppBarMenuItem } from "../../components/ui/AppBar.types";
import { buildHomeListFilterMenuItems } from "./home-list-filter-menu";

function findSection(items: ReadonlyArray<AppBarMenuItem>, id: string) {
  const section = items.find((item) => item.id === id);
  if (!section || !("items" in section)) {
    throw new Error(`Expected submenu section "${id}"`);
  }
  return section;
}

function findAction(items: ReadonlyArray<AppBarMenuItem>, id: string) {
  const item = items.find((candidate) => candidate.id === id);
  if (!item || "items" in item) {
    throw new Error(`Expected menu action "${id}"`);
  }
  return item;
}

describe("buildHomeListFilterMenuItems", () => {
  const environments = [{ environmentId: EnvironmentId.make("env-1"), label: "MacBook" }];
  const projects = [{ key: "proj-1", label: "t3code" }];

  it("includes a status section with All statuses and all six buckets", () => {
    const onToggleStatusBucket = vi.fn();
    const onClearStatusBuckets = vi.fn();

    const items = buildHomeListFilterMenuItems({
      environments,
      projects: [],
      selectedEnvironmentId: null,
      selectedProjectKey: null,
      selectedStatusBuckets: [],
      onEnvironmentChange: vi.fn(),
      onProjectChange: vi.fn(),
      onToggleStatusBucket,
      onClearStatusBuckets,
    });

    expect(items.map((item) => item.id)).toEqual(["environment", "status"]);
    const status = findSection(items, "status");
    expect(status.title).toBe("Status");
    expect(
      status.items.map((item) => ({
        id: item.id,
        title: item.title,
        selected: "selected" in item ? item.selected : undefined,
      })),
    ).toEqual([
      { id: "status:all", title: "All statuses", selected: true },
      { id: "status:working", title: "Working", selected: false },
      { id: "status:attention", title: "Needs attention", selected: false },
      { id: "status:done", title: "Done", selected: false },
      { id: "status:failed", title: "Failed", selected: false },
      { id: "status:waiting", title: "Waiting", selected: false },
      { id: "status:idle", title: "Idle", selected: false },
    ]);

    findAction(status.items, "status:failed").onPress();
    expect(onToggleStatusBucket).toHaveBeenCalledWith("failed");
    findAction(status.items, "status:all").onPress();
    expect(onClearStatusBuckets).toHaveBeenCalledTimes(1);
  });

  it("marks multi-selected status buckets and clears All statuses selection", () => {
    const onToggleStatusBucket = vi.fn();
    const onClearStatusBuckets = vi.fn();

    const items = buildHomeListFilterMenuItems({
      environments,
      projects,
      selectedEnvironmentId: EnvironmentId.make("env-1"),
      selectedProjectKey: "proj-1",
      selectedStatusBuckets: ["working", "failed"],
      onEnvironmentChange: vi.fn(),
      onProjectChange: vi.fn(),
      onToggleStatusBucket,
      onClearStatusBuckets,
    });

    expect(items.map((item) => item.id)).toEqual(["environment", "status", "project"]);
    const status = findSection(items, "status");
    expect(findAction(status.items, "status:all").selected).toBe(false);
    expect(findAction(status.items, "status:working").selected).toBe(true);
    expect(findAction(status.items, "status:attention").selected).toBe(false);
    expect(findAction(status.items, "status:done").selected).toBe(false);
    expect(findAction(status.items, "status:failed").selected).toBe(true);
    expect(findAction(status.items, "status:waiting").selected).toBe(false);
    expect(findAction(status.items, "status:idle").selected).toBe(false);

    findAction(status.items, "status:working").onPress();
    expect(onToggleStatusBucket).toHaveBeenCalledWith("working");
    findAction(status.items, "status:all").onPress();
    expect(onClearStatusBuckets).toHaveBeenCalledTimes(1);
  });
});
