import { describe, expect, it } from "vite-plus/test";
import { type CollisionDetection } from "@dnd-kit/core";
import type { SortingStrategy } from "@dnd-kit/sortable";
import {
  createSidebarCollisionDetection,
  createSidebarSortingStrategy,
  restrictBelowSidebarLabel,
} from "./Sidebar.drag";
import {
  resolveSidebarDropTarget,
  sidebarListItemId,
  sidebarMarkerId,
  type SidebarListItem,
  type SidebarListMarker,
  type SidebarSection,
} from "./Sidebar.logic";

const thread = (key: string, section: SidebarSection): SidebarListItem => ({
  kind: "thread",
  key,
  section,
});
const marker = (marker: SidebarListMarker): SidebarListItem => ({ kind: "marker", marker });
const pinnedHeader = marker("pinned-header");
const divider = marker("pinned-divider");
const settledHeader = marker("settled-header");
const stationary = { x: 0, y: 0, scaleX: 1, scaleY: 1 };

function layout(
  items: readonly SidebarListItem[],
  active: string,
  over: string,
  scale = 1,
  cardHeight = 82,
) {
  let top = 100;
  const rects = items.map((item) => {
    const boundary =
      item.kind === "marker" &&
      (item.marker === "pinned-header" || item.marker === "pinned-divider");
    const height =
      item.kind === "group" || (item.kind === "thread" && item.group !== undefined)
        ? 36 * scale
        : item.kind === "thread"
          ? (item.section === "pinned" ||
            item.section === "active" ||
            item.section.startsWith("custom-group:")
              ? cardHeight
              : 36) * scale
          : boundary
            ? 24 * scale
            : item.marker === "new-custom-group-drop"
              ? 0
              : (item.marker.endsWith("placeholder") ? 0 : 32) * scale;
    const rect = { top, height, bottom: top + height, left: 0, right: 260, width: 260 };
    top += height + (boundary || height === 0 ? 0 : 1);
    return rect;
  });
  const activeIndex = items.findIndex((item) => sidebarListItemId(item) === active);
  return {
    activeIndex,
    overIndex: items.findIndex((item) => sidebarListItemId(item) === over),
    activeNodeRect: rects[activeIndex]!,
    rects,
    index: 0,
  } satisfies Parameters<SortingStrategy>[0];
}

function preview(
  input: Parameters<typeof createSidebarSortingStrategy>[0],
  active: string,
  over: string,
  scale = 1,
) {
  const strategy = createSidebarSortingStrategy(input);
  const args = layout(input.items, active, over, scale);
  return new Map(
    input.items.map((item, index) => [sidebarListItemId(item), strategy({ ...args, index })]),
  );
}

describe("sidebar collision detection", () => {
  function collisionArgs(blockedAboveSource = false) {
    const rows = [thread("source", "active"), thread("blocked", "active")];
    const items = [
      pinnedHeader,
      divider,
      ...(blockedAboveSource ? rows.toReversed() : rows),
      settledHeader,
      marker("settled-placeholder"),
    ];
    const { rects, activeIndex, overIndex } = layout(items, "source", "blocked");
    const collisionRect = rects[overIndex]!;
    return {
      active: {
        id: "source",
        data: { current: {} },
        rect: { current: { initial: rects[activeIndex]!, translated: collisionRect } },
      },
      collisionRect,
      droppableRects: new Map(items.map((item, index) => [sidebarListItemId(item), rects[index]!])),
      droppableContainers: items.map((item, index) => ({
        id: sidebarListItemId(item),
        key: sidebarListItemId(item),
        disabled: false,
        data: { current: {} },
        node: { current: null },
        rect: { current: rects[index]! },
      })),
      pointerCoordinates: null,
    } satisfies Parameters<CollisionDetection>[0];
  }

  // regression: a group taller than the rows above it could not reach the first slot, because
  // the label clamp stops its heading before the middle of the block gets near the first row.
  it("moves a group by its leading edge and skips its own members", () => {
    const items: SidebarListItem[] = [
      pinnedHeader,
      divider,
      marker("active-placeholder"),
      thread("a", "active"),
      thread("b", "active"),
      { kind: "group", key: "heading", section: "active", group: "G" },
      ...["g1", "g2", "g3", "g4"].map((key): SidebarListItem => ({
        kind: "thread",
        key,
        section: "active",
        group: "G",
      })),
      thread("c", "active"),
      settledHeader,
    ];
    const { rects, activeIndex } = layout(items, "heading", "heading");
    const home = rects[activeIndex]!;
    const rectOf = (id: string) =>
      rects[items.findIndex((item) => sidebarListItemId(item) === id)]!;
    const checked: string[] = [];
    const detect = createSidebarCollisionDetection(
      (id) => {
        checked.push(id);
        return true;
      },
      { items },
    );
    const over = (top: number) => {
      const collisionRect = { ...home, top, bottom: top + home.height };
      return detect({
        active: {
          id: "heading",
          data: { current: {} },
          rect: { current: { initial: home, translated: collisionRect } },
        },
        collisionRect,
        droppableRects: new Map(
          items.map((item, index) => [sidebarListItemId(item), rects[index]!]),
        ),
        droppableContainers: [],
        pointerCoordinates: null,
      })[0]?.id;
    };
    expect(over(home.top + 20)).toBe("heading");
    expect(checked).toEqual([]);
    // The top edge passes the middle of the row above: one row up.
    expect(over(rectOf("b").top + 40)).toBe("b");
    // The heading rests on the first row while the middle of the block is still far below it.
    expect(over(rectOf("a").top)).toBe(sidebarMarkerId("active-placeholder"));
    // The bottom edge passes the middle of the row below the last member.
    expect(over(home.top + 42)).toBe("c");
    expect(checked).not.toContain("g1");
  });

  it.each([
    { sourceSection: "active", pins: 0 },
    { sourceSection: "active", pins: 1 },
    { sourceSection: "pinned", pins: 1 },
    { sourceSection: "settled", pins: 1 },
  ] as const)(
    "switches on crossing the divider row from $sourceSection with $pins pins",
    ({ sourceSection, pins }) => {
      const items = [
        pinnedHeader,
        ...(pins ? [thread("p", "pinned")] : []),
        ...(sourceSection === "pinned" ? [thread("source", "pinned")] : []),
        divider,
        thread("a", "active"),
        ...(sourceSection === "active" ? [thread("source", "active")] : []),
        settledHeader,
        ...(sourceSection === "settled" ? [thread("source", "settled")] : []),
      ];
      const { rects, activeIndex } = layout(items, "source", "a");
      const sourceRect = rects[activeIndex]!;
      let boundaryTop = 300;
      const boundaryNode = {
        querySelector: () => ({
          getBoundingClientRect: () => ({
            top: boundaryTop,
            bottom: boundaryTop + 16,
            left: 0,
            right: 260,
          }),
        }),
      } as unknown as HTMLElement;
      const detector = createSidebarCollisionDetection(() => true, {
        items,
        activationY: sourceSection === "pinned" ? 200 : 600,
      });
      const at = (center: number) => {
        const collisionRect = {
          ...sourceRect,
          top: center - sourceRect.height / 2,
          bottom: center + sourceRect.height / 2,
        };
        const args = {
          ...collisionArgs(),
          active: {
            id: "source",
            data: { current: {} },
            rect: { current: { initial: sourceRect, translated: collisionRect } },
          },
          collisionRect,
          pointerCoordinates: { x: 130, y: center },
          droppableRects: new Map(
            items.map((item, index) => [sidebarListItemId(item), rects[index]!]),
          ),
          droppableContainers: items.map((item, index) => ({
            id: sidebarListItemId(item),
            key: sidebarListItemId(item),
            disabled: false,
            data: { current: {} },
            node: {
              current:
                item === divider
                  ? boundaryNode
                  : item === settledHeader
                    ? ({ getBoundingClientRect: () => ({ top: 600 }) } as unknown as HTMLElement)
                    : null,
            },
            rect: { current: rects[index]! },
          })),
        };
        const over = detector(args)[0];
        return over ? resolveSidebarDropTarget(items, "source", String(over.id))?.section : null;
      };
      expect(at(330)).toBe("active");
      expect(at(317)).toBe("active");
      expect(at(316)).toBe("pinned");
      boundaryTop = 400;
      expect(at(316)).toBe("pinned");
      expect(at(399)).toBe("pinned");
      expect(at(400)).toBe("active");
      boundaryTop = 300;
      expect(at(400)).toBe("active");
      expect(at(317)).toBe("active");
      // Autoscroll carries the divider past a stationary pointer.
      for (const rect of rects) rect.top += 10;
      boundaryTop += 10;
      expect(at(317)).toBe("pinned");
    },
  );

  function dragThroughProjection(
    items: readonly SidebarListItem[],
    expandedCustomGroupIds: ReadonlySet<string> = new Set(),
  ) {
    const { rects, activeIndex } = layout(items, "source", "source");
    const sourceRect = rects[activeIndex]!;
    const startY = sourceRect.top + sourceRect.height / 2;
    const strategy = createSidebarSortingStrategy({
      items,
      settledOrder: [],
      settledExpanded: false,
      expandedCustomGroupIds,
    });
    const detector = createSidebarCollisionDetection(() => true, { items, activationY: startY });
    let overIndex = activeIndex;
    const liveTop = (index: number, pointerY: number) =>
      index === activeIndex
        ? sourceRect.top + pointerY - startY
        : rects[index]!.top +
          (strategy({ rects, activeIndex, overIndex, activeNodeRect: sourceRect, index })?.y ?? 0);
    const topOf = (id: string) =>
      liveTop(
        items.findIndex((item) => sidebarListItemId(item) === id),
        startY,
      );
    const moveTo = (pointerY: number) => {
      const collisionRect = {
        ...sourceRect,
        top: sourceRect.top + pointerY - startY,
        bottom: sourceRect.bottom + pointerY - startY,
      };
      const over = detector({
        active: {
          id: "source",
          data: { current: {} },
          rect: { current: { initial: sourceRect, translated: collisionRect } },
        },
        collisionRect,
        pointerCoordinates: { x: 130, y: pointerY },
        droppableRects: new Map(
          items.map((item, index) => [sidebarListItemId(item), rects[index]!]),
        ),
        droppableContainers: items.map((item, index) => {
          const id = sidebarListItemId(item);
          const top = liveTop(index, pointerY);
          const height = rects[index]!.height;
          return {
            id,
            key: id,
            disabled: false,
            data: { current: {} },
            node: {
              current: {
                getBoundingClientRect: () => ({
                  top,
                  bottom: top + height,
                  left: 0,
                  right: 260,
                  width: 260,
                  height,
                }),
              } as unknown as HTMLElement,
            },
            rect: { current: rects[index]! },
          };
        }),
      })[0];
      const overId = String(over?.id ?? "source");
      overIndex = items.findIndex((item) => sidebarListItemId(item) === overId);
      return resolveSidebarDropTarget(items, "source", overId)?.section;
    };
    return {
      moveTo,
      labelCenter: () => topOf(sidebarMarkerId("pinned-divider")) + 12,
      newGroupBoxCenter: () => topOf(sidebarMarkerId("new-custom-group-drop")) + 20,
      rowCenter: (key: string) => topOf(key) + 41,
    };
  }

  it("resolves the Active label to Active, the New group box to New group and the rows above to Pinned in both directions with the New group marker and no custom groups", () => {
    const drag = dragThroughProjection([
      pinnedHeader,
      thread("p1", "pinned"),
      marker("new-custom-group-drop"),
      divider,
      thread("a1", "active"),
      thread("source", "active"),
      settledHeader,
      marker("settled-placeholder"),
    ]);

    expect(drag.moveTo(drag.labelCenter())).toBe("active");
    expect(drag.moveTo(drag.newGroupBoxCenter())).toBe("new-custom-group");
    expect(drag.moveTo(drag.rowCenter("p1"))).toBe("pinned");
    expect(drag.moveTo(drag.newGroupBoxCenter())).toBe("new-custom-group");
    expect(drag.moveTo(drag.rowCenter("p1"))).toBe("pinned");
    expect(drag.moveTo(drag.labelCenter())).toBe("active");
  });

  it("resolves the Active label to Active, the New group box to New group, group rows to the group and the rows above to Pinned in both directions with the New group marker and one custom group", () => {
    const drag = dragThroughProjection(
      [
        pinnedHeader,
        thread("p1", "pinned"),
        marker("custom-group-header:grp-1"),
        thread("g1", "custom-group:grp-1"),
        marker("new-custom-group-drop"),
        divider,
        thread("a1", "active"),
        thread("source", "active"),
        settledHeader,
        marker("settled-placeholder"),
      ],
      new Set(["grp-1"]),
    );

    expect(drag.moveTo(drag.labelCenter())).toBe("active");
    expect(drag.moveTo(drag.newGroupBoxCenter())).toBe("new-custom-group");
    expect(drag.moveTo(drag.rowCenter("g1"))).toBe("custom-group:grp-1");
    expect(drag.moveTo(drag.rowCenter("p1"))).toBe("pinned");
    expect(drag.moveTo(drag.rowCenter("g1"))).toBe("custom-group:grp-1");
    expect(drag.moveTo(drag.rowCenter("p1"))).toBe("pinned");
    expect(drag.moveTo(drag.newGroupBoxCenter())).toBe("new-custom-group");
    expect(drag.moveTo(drag.rowCenter("p1"))).toBe("pinned");
    expect(drag.moveTo(drag.labelCenter())).toBe("active");
  });

  it("targets Pinned, each custom group, Active, and Settled by pointer position even when the dragged card is clamped below the top label", () => {
    const items = [
      pinnedHeader,
      marker("custom-group-header:grp-1"),
      marker("custom-group-header:grp-2"),
      thread("g2", "custom-group:grp-2"),
      divider,
      marker("active-placeholder"),
      thread("source", "active"),
      settledHeader,
      marker("settled-placeholder"),
    ];
    const { rects, activeIndex } = layout(items, "source", "source");
    const sourceRect = rects[activeIndex]!;
    const liveTopById: Record<string, number> = {
      [sidebarMarkerId("pinned-header")]: 100,
      [sidebarMarkerId("custom-group-header:grp-1")]: 125,
      [sidebarMarkerId("custom-group-header:grp-2")]: 158,
      g2: 191,
      [sidebarMarkerId("pinned-divider")]: 274,
      [sidebarMarkerId("active-placeholder")]: 274,
      source: 274,
      [sidebarMarkerId("settled-header")]: 600,
      [sidebarMarkerId("settled-placeholder")]: 633,
    };
    const detector = createSidebarCollisionDetection(() => true, {
      items,
      activationY: 315,
    });
    const at = (pointerY: number) => {
      const clampedTop = Math.max(124, pointerY - sourceRect.height / 2);
      const collisionRect = {
        ...sourceRect,
        top: clampedTop,
        bottom: clampedTop + sourceRect.height,
      };
      const args = {
        ...collisionArgs(),
        active: {
          id: "source",
          data: { current: {} },
          rect: { current: { initial: sourceRect, translated: collisionRect } },
        },
        collisionRect,
        pointerCoordinates: { x: 130, y: pointerY },
        droppableRects: new Map(
          items.map((item, index) => [sidebarListItemId(item), rects[index]!]),
        ),
        droppableContainers: items.map((item, index) => {
          const id = sidebarListItemId(item);
          const top = liveTopById[id] ?? rects[index]!.top;
          const height = rects[index]!.height;
          return {
            id,
            key: id,
            disabled: false,
            data: { current: {} },
            node: {
              current: {
                querySelector: () => null,
                getBoundingClientRect: () => ({
                  top,
                  bottom: top + height,
                  left: 0,
                  right: 260,
                  width: 260,
                  height,
                }),
              } as unknown as HTMLElement,
            },
            rect: { current: rects[index]! },
          };
        }),
      };
      const over = detector(args)[0];
      return over ? resolveSidebarDropTarget(items, "source", String(over.id))?.section : null;
    };

    expect(at(290)).toBe("active");
    expect(at(210)).toBe("custom-group:grp-2");
    expect(at(168)).toBe("custom-group:grp-2");
    expect(at(135)).toBe("custom-group:grp-1");
    expect(at(112)).toBe("pinned");
    expect(at(620)).toBe("settled");
  });

  it("keeps a single empty collapsed custom group targeted without bouncing when entered from Pinned", () => {
    const items = [
      pinnedHeader,
      marker("custom-group-header:grp-only"),
      divider,
      marker("active-placeholder"),
      thread("source", "active"),
      settledHeader,
      marker("settled-placeholder"),
    ];
    const { rects, activeIndex } = layout(items, "source", "source");
    const sourceRect = rects[activeIndex]!;
    let groupTop = 125;
    let dividerTop = 158;
    const detector = createSidebarCollisionDetection(() => true, {
      items,
      activationY: 200,
    });
    const at = (pointerY: number) => {
      const clampedTop = Math.max(124, pointerY - sourceRect.height / 2);
      const collisionRect = {
        ...sourceRect,
        top: clampedTop,
        bottom: clampedTop + sourceRect.height,
      };
      const liveTopById: Record<string, number> = {
        [sidebarMarkerId("pinned-header")]: 100,
        [sidebarMarkerId("custom-group-header:grp-only")]: groupTop,
        [sidebarMarkerId("pinned-divider")]: dividerTop,
        [sidebarMarkerId("active-placeholder")]: dividerTop,
        source: dividerTop,
        [sidebarMarkerId("settled-header")]: 600,
        [sidebarMarkerId("settled-placeholder")]: 633,
      };
      const args = {
        ...collisionArgs(),
        active: {
          id: "source",
          data: { current: {} },
          rect: { current: { initial: sourceRect, translated: collisionRect } },
        },
        collisionRect,
        pointerCoordinates: { x: 130, y: pointerY },
        droppableRects: new Map(
          items.map((item, index) => [sidebarListItemId(item), rects[index]!]),
        ),
        droppableContainers: items.map((item, index) => {
          const id = sidebarListItemId(item);
          const top = liveTopById[id] ?? rects[index]!.top;
          const height = rects[index]!.height;
          return {
            id,
            key: id,
            disabled: false,
            data: { current: {} },
            node: {
              current: {
                querySelector: () => null,
                getBoundingClientRect: () => ({
                  top,
                  bottom: top + height,
                  left: 0,
                  right: 260,
                  width: 260,
                  height,
                }),
              } as unknown as HTMLElement,
            },
            rect: { current: rects[index]! },
          };
        }),
      };
      const over = detector(args)[0];
      return over ? resolveSidebarDropTarget(items, "source", String(over.id))?.section : null;
    };

    expect(at(140)).toBe("custom-group:grp-only");
    expect(at(112)).toBe("pinned");
    groupTop = 208;
    dividerTop = 241;
    expect(at(112)).toBe("pinned");
    expect(at(220)).toBe("custom-group:grp-only");
    groupTop = 125;
    dividerTop = 158;
    expect(at(224)).toBe("custom-group:grp-only");
    expect(at(245)).toBe("active");
  });

  it("targets the new-custom-group-drop zone by pointer position between custom groups and Active", () => {
    const items = [
      pinnedHeader,
      marker("custom-group-header:grp-1"),
      marker("new-custom-group-drop"),
      divider,
      thread("a1", "active"),
      settledHeader,
      marker("settled-placeholder"),
    ];
    const { rects, activeIndex } = layout(items, "a1", "a1");
    const sourceRect = rects[activeIndex]!;
    const liveTopById: Record<string, number> = {
      [sidebarMarkerId("pinned-header")]: 0,
      [sidebarMarkerId("custom-group-header:grp-1")]: 24,
      [sidebarMarkerId("new-custom-group-drop")]: 58,
      [sidebarMarkerId("pinned-divider")]: 95,
      a1: 120,
      [sidebarMarkerId("settled-header")]: 240,
      [sidebarMarkerId("settled-placeholder")]: 272,
    };
    const droppableRects = new Map(
      items.map((item, index) => [sidebarListItemId(item), rects[index]!]),
    );
    const droppableContainers = items.map((item, index) => {
      const id = sidebarListItemId(item);
      const top = liveTopById[id] ?? rects[index]!.top;
      const height = rects[index]!.height;
      return {
        id,
        data: { current: {} },
        disabled: false,
        rect: { current: { ...rects[index]!, top, bottom: top + height } },
        node: {
          current: {
            getBoundingClientRect: () => ({
              ...rects[index]!,
              top,
              bottom: top + height,
              x: rects[index]!.left,
              y: top,
            }),
          },
        },
      };
    });
    const detect = createSidebarCollisionDetection(() => true, { items, activationY: 160 });
    const hitAt = (pointerY: number) => {
      const clampedTop = Math.max(24, pointerY - sourceRect.height / 2);
      const collisionRect = {
        ...sourceRect,
        top: clampedTop,
        bottom: clampedTop + sourceRect.height,
      };
      return detect({
        ...collisionArgs(),
        active: {
          id: "a1",
          data: { current: {} },
          rect: { current: { initial: sourceRect, translated: collisionRect } },
        },
        collisionRect,
        droppableRects,
        droppableContainers,
        pointerCoordinates: { x: 100, y: pointerY },
      } as unknown as Parameters<typeof detect>[0])[0]?.id;
    };

    expect(hitAt(10)).toBe(sidebarMarkerId("pinned-header"));
    expect(hitAt(40)).toBe(sidebarMarkerId("custom-group-header:grp-1"));
    expect(hitAt(72)).toBe(sidebarMarkerId("new-custom-group-drop"));
    expect(hitAt(150)).toBe("a1");
  });
});

describe("sidebar drag projection", () => {
  it.each([["a2", "a1"]])(
    "restores every row and marker when dragging %s out after hovering %s",
    (active, over) => {
      const items = [
        pinnedHeader,
        thread("p", "pinned"),
        divider,
        marker("active-placeholder"),
        thread("a1", "active"),
        thread("a2", "active"),
        marker("snoozed-header"),
        thread("z", "snoozed"),
        settledHeader,
        marker("settled-placeholder"),
        thread("s", "settled"),
      ];
      const input = {
        items,
        settledOrder: ["z", "s"],
        settledExpanded: true,
        snoozedThreadCount: 1,
      };
      const reordered = preview(input, active, over);
      expect([...reordered.values()].some((transform) => transform?.y !== 0)).toBe(true);

      const restored = preview({ ...input, enabled: false }, active, over);
      for (const transform of restored.values()) expect(transform).toEqual(stationary);

      expect(preview({ ...input, enabled: true }, active, over)).toEqual(reordered);
    },
  );

  const pinned = [
    pinnedHeader,
    thread("p1", "pinned"),
    thread("p2", "pinned"),
    divider,
    thread("a1", "active"),
    settledHeader,
    thread("s1", "settled"),
  ];

  it("keeps the pinned header above the gap when a lower pin moves to the top", () => {
    const result = preview(
      { items: pinned, settledOrder: [], settledExpanded: true },
      "p2",
      sidebarMarkerId("pinned-header"),
    );
    expect(result.get(sidebarMarkerId("pinned-header"))).toEqual(stationary);
    expect(result.get("p1")).toEqual({ ...stationary, y: 83 });
    expect(result.get(sidebarMarkerId("pinned-divider"))).toEqual(stationary);
    expect(result.get("a1")).toEqual(stationary);
  });

  it.each([["a1", -83, 0]] as const)(
    "opens the active pointer slot over %s without adding an empty pinned row",
    (over, a1Offset, a2Offset) => {
      const items = [
        pinnedHeader,
        thread("p", "pinned"),
        divider,
        thread("a1", "active"),
        thread("a2", "active"),
        settledHeader,
        thread("s", "settled"),
      ];
      const result = preview({ items, settledOrder: [], settledExpanded: true }, "p", over);
      expect(result.get(sidebarMarkerId("pinned-header"))).toEqual(stationary);
      expect(result.get(sidebarMarkerId("pinned-divider"))?.y).toBe(-83);
      expect(result.get("a1")?.y).toBe(a1Offset);
      expect(result.get("a2")?.y).toBe(a2Offset);
      expect(result.get(sidebarMarkerId("settled-header"))?.y).toBe(0);
    },
  );

  it("uses the canonical settled rank and the destination's slim height", () => {
    const items = [
      pinnedHeader,
      thread("p", "pinned"),
      divider,
      thread("a", "active"),
      settledHeader,
      thread("s1", "settled"),
      thread("s2", "settled"),
    ];
    const result = preview(
      { items, settledOrder: ["s1", "a", "s2"], settledExpanded: true },
      "a",
      "s2",
    );
    expect(result.get(sidebarMarkerId("settled-header"))?.y).toBe(-46);
    expect(result.get("s1")?.y).toBe(-46);
    expect(result.get("s2")?.y).toBe(-9);
  });

  it.each([["a1", 83]] as const)(
    "reserves a full card at the pointer slot over %s when a slim row enters Active",
    (over, firstOffset) => {
      const items = [
        pinnedHeader,
        thread("p", "pinned"),
        divider,
        thread("a1", "active"),
        thread("a2", "active"),
        settledHeader,
        thread("s", "settled"),
      ];
      const result = preview({ items, settledOrder: [], settledExpanded: true }, "s", over);
      expect(result.get("a1")?.y).toBe(firstOffset);
      expect(result.get("a2")?.y).toBe(83);
      expect(result.get(sidebarMarkerId("settled-header"))?.y).toBe(83);
    },
  );

  it.each(["active", "settled"] as const)(
    "keeps bottom-pinned shelves in place when %s ends with a collapsed group",
    (section) => {
      const collapsed: SidebarListItem[] = [
        { kind: "group", key: "heading", section, group: "G" },
        { kind: "thread", key: "g1", section, group: "G", hidden: true },
      ];
      const items = [
        pinnedHeader,
        divider,
        thread("a1", "active"),
        thread("a2", "active"),
        ...(section === "active" ? collapsed : []),
        settledHeader,
        marker("settled-placeholder"),
        thread("s1", "settled"),
        ...(section === "settled" ? collapsed : []),
      ];
      const isHidden = (item: SidebarListItem) => item.kind === "thread" && item.hidden === true;
      const mounted = layout(
        items.filter((item) => !isHidden(item)),
        "a1",
        "a2",
      );
      // Collapsed members mount no row, so dnd-kit leaves holes; the shelf sits 200px lower.
      const rects: typeof mounted.rects = Array(items.length);
      let next = 0;
      for (const [index, item] of items.entries()) {
        if (isHidden(item)) continue;
        const rect = mounted.rects[next++]!;
        rects[index] =
          index >= items.indexOf(settledHeader)
            ? { ...rect, top: rect.top + 200, bottom: rect.bottom + 200 }
            : rect;
      }
      const strategy = createSidebarSortingStrategy({
        items,
        settledOrder: [],
        settledExpanded: true,
      });
      const args = { ...mounted, rects, activeIndex: 2, overIndex: 3 };
      expect(strategy({ ...args, index: 3 })?.y).toBe(-83);
      for (const id of [sidebarMarkerId("settled-header"), "s1", "heading"]) {
        expect(
          strategy({ ...args, index: items.findIndex((item) => sidebarListItemId(item) === id) }),
        ).toEqual(stationary);
      }
    },
  );

  it("updates the projection when the target or measured geometry changes", () => {
    const strategy = createSidebarSortingStrategy({
      items: pinned,
      settledOrder: [],
      settledExpanded: true,
    });
    const args = layout(pinned, "p1", "p1");
    expect(strategy({ ...args, index: 2 })?.y).toBe(0);
    const moved = strategy({ ...args, index: 2, overIndex: 4 });
    expect(moved?.y).toBe(-83);
    // A row that keeps its offset keeps its transform object, so the row does not render again.
    expect(strategy({ ...args, index: 2, overIndex: 2 })).toBe(moved);
    const smaller = layout(pinned, "p1", "a1", 0.75);
    expect(strategy({ ...smaller, index: 2 })?.y).toBe(-62.5);
  });

  it("keeps a group heading with its members while a thread or the group moves", () => {
    const items: SidebarListItem[] = [
      pinnedHeader,
      divider,
      thread("a", "active"),
      { kind: "group", key: "heading", section: "active", group: "G" },
      { kind: "thread", key: "g1", section: "active", group: "G" },
      { kind: "thread", key: "g2", section: "active", group: "G" },
      settledHeader,
      marker("settled-placeholder"),
    ];
    const input = { items, settledOrder: [], settledExpanded: true };
    // The card drops between the members: the heading and the first member close its gap.
    const joined = preview(input, "a", "g1");
    expect(["heading", "g1", "g2"].map((id) => joined.get(id)?.y)).toEqual([-83, -83, 0]);
    // The heading drags both members above the card.
    const lifted = preview(input, "heading", "a");
    expect(["a", "g1", "g2"].map((id) => lifted.get(id)?.y)).toEqual([111, -83, -83]);
  });
});

describe("lifted card clearance", () => {
  const rect = (top: number, height: number) => ({
    top,
    bottom: top + height,
    height,
    left: 0,
    right: 260,
    width: 260,
  });
  const apply = (cardTop: number, cardHeight: number, y: number, listTop = 136, offset = 32) =>
    restrictBelowSidebarLabel(
      {
        transform: { ...stationary, y },
        containerNodeRect: rect(listTop, 500),
        draggingNodeRect: rect(cardTop, cardHeight),
        activatorEvent: null,
        active: null,
        activeNodeRect: null,
        over: null,
        overlayNodeRect: null,
        scrollableAncestors: [],
        scrollableAncestorRects: [],
        windowRect: null,
      },
      offset,
    );

  // regression: #10453 the label clamp must not swallow drags that are already below it
  it("preserves pointer movement below the label", () => {
    expect(apply(511, 36, -200).y).toBe(-200);
  });
});

describe("custom group drag projection", () => {
  it("projects expanded custom groups without inflating collapsed group headers", () => {
    const items = [
      pinnedHeader,
      marker("custom-group-header:collapsed"),
      marker("custom-group-header:expanded"),
      thread("g1", "custom-group:expanded"),
      divider,
      thread("a1", "active"),
      settledHeader,
      marker("settled-placeholder"),
    ];
    const overCollapsed = preview(
      {
        items,
        settledOrder: [],
        settledExpanded: false,
        expandedCustomGroupIds: new Set(["expanded"]),
      },
      "a1",
      sidebarMarkerId("custom-group-header:collapsed"),
    );
    expect(overCollapsed.get(sidebarMarkerId("custom-group-header:collapsed"))).toEqual(stationary);
    expect(overCollapsed.get(sidebarMarkerId("custom-group-header:expanded"))).toEqual(stationary);

    const overExpanded = preview(
      {
        items,
        settledOrder: [],
        settledExpanded: false,
        expandedCustomGroupIds: new Set(["expanded"]),
      },
      "a1",
      sidebarMarkerId("custom-group-header:expanded"),
    );
    expect(overExpanded.get(sidebarMarkerId("pinned-divider"))?.y).toBe(83);
  });

  it("projects the new-custom-group-drop zone without shifting other sections", () => {
    const items = [
      pinnedHeader,
      marker("custom-group-header:grp-1"),
      marker("new-custom-group-drop"),
      divider,
      thread("a1", "active"),
      settledHeader,
      marker("settled-placeholder"),
    ];
    const overNewGroup = preview(
      {
        items,
        settledOrder: [],
        settledExpanded: false,
        expandedCustomGroupIds: new Set(),
      },
      "a1",
      sidebarMarkerId("new-custom-group-drop"),
    );
    expect(overNewGroup.get(sidebarMarkerId("custom-group-header:grp-1"))).toEqual(stationary);
    expect(overNewGroup.get(sidebarMarkerId("pinned-divider"))?.y).toBe(37);
  });
});
