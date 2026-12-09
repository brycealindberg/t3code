import { closestCenter, type CollisionDetection, type Modifier } from "@dnd-kit/core";
import type { SortingStrategy } from "@dnd-kit/sortable";
import {
  customGroupIdFromSection,
  sidebarCustomGroupSection,
} from "@t3tools/client-runtime/state/sidebar-custom-groups";
import {
  customGroupIdFromListItemId,
  customGroupIdFromMarker,
  resolveSidebarDropTarget,
  sidebarCustomGroupHeaderMarker,
  sidebarListItemId,
  sidebarMarkerId,
  type SidebarDropTargetSection,
  type SidebarListItem,
  type SidebarListMarker,
} from "./Sidebar.logic";

const stationary = { x: 0, y: 0, scaleX: 1, scaleY: 1 };
const hidden = { ...stationary, scaleY: 0 };
// A row re-renders when its transform is a new object. Most rows keep their offset when the drop
// slot changes, so each offset has one object.
const offsets = new Map<number, typeof stationary>([[0, stationary]]);
function offsetBy(y: number) {
  let offset = offsets.get(y);
  if (!offset) {
    if (offsets.size > 2000) offsets.clear();
    offsets.set(y, (offset = { ...stationary, y }));
  }
  return offset;
}
type Row = Exclude<SidebarListItem, { kind: "marker" }>;
type ThreadItem = Extract<SidebarListItem, { kind: "thread" }>;
type BuiltInSection = "pinned" | "active" | "working" | "snoozed" | "settled";
type Layout = Parameters<SortingStrategy>[0];
const isShelfHeader = (item: SidebarListItem | undefined) =>
  item?.kind === "marker" &&
  (item.marker === "working-header" ||
    item.marker === "snoozed-header" ||
    item.marker === "settled-header");

const endsSection = (item: SidebarListItem) =>
  item.kind === "marker" && (item.marker === "pinned-divider" || isShelfHeader(item));

/**
 * The row a dragged group is over. A heading and its member rows move as one block, which can be
 * taller than the room it has to travel. So its leading edge picks the slot: the top edge on the
 * way up, the bottom edge on the way down. Crossing the middle of a row moves the block past it.
 * The block stays in its section, and its own members are not targets.
 */
function groupDragOver(
  items: readonly SidebarListItem[],
  heading: Extract<Row, { kind: "group" }>,
  { droppableRects: rects, collisionRect }: Parameters<CollisionDetection>[0],
  valid: (id: string) => boolean,
) {
  const home = rects.get(heading.key);
  if (!home) return heading.key;
  const start = items.indexOf(heading);
  let end = start + 1;
  let height = home.height;
  for (let item = items[end]; item?.kind === "thread" && item.group === heading.group;) {
    height = Math.max(height, (rects.get(item.key)?.bottom ?? home.bottom) - home.top);
    item = items[++end];
  }
  const up = collisionRect.top < home.top;
  const edge = collisionRect.top + (up ? 0 : height);
  // The rows whose middle the edge crossed, nearest first.
  const crossed: string[] = [];
  for (let index = up ? start - 1 : end; index >= 0 && index < items.length; index += up ? -1 : 1) {
    const item = items[index]!;
    if (endsSection(item)) break;
    const id = sidebarListItemId(item);
    const rect = rects.get(id);
    if (!rect) continue;
    const middle = rect.top + rect.height / 2;
    if (up ? middle < edge : middle > edge) break;
    crossed.push(id);
  }
  return crossed.findLast(valid) ?? heading.key;
}

export function restrictBelowSidebarLabel(
  { transform, containerNodeRect, draggingNodeRect }: Parameters<Modifier>[0],
  offset: number,
) {
  if (!containerNodeRect || !draggingNodeRect) return transform;
  const minimumY = containerNodeRect.top + offset - draggingNodeRect.top;
  return transform.y < minimumY ? { ...transform, y: minimumY } : transform;
}

type CollisionArgs = Parameters<CollisionDetection>[0];

function liveRectOf(args: CollisionArgs, id: string) {
  const container = args.droppableContainers.find((candidate) => String(candidate.id) === id);
  return container?.node.current?.getBoundingClientRect() ?? args.droppableRects.get(id);
}

/** The custom group heading a dragged custom group heading is over: the band the pointer is in. */
function customGroupHeaderDragOver(
  items: readonly SidebarListItem[],
  args: CollisionArgs,
): string | number | undefined {
  const markerIds = items.flatMap((item) => {
    if (item.kind !== "marker") return [];
    const groupId = customGroupIdFromMarker(item.marker);
    return groupId === null ? [] : [sidebarMarkerId(sidebarCustomGroupHeaderMarker(groupId))];
  });
  const markerIdSet = new Set(markerIds);
  const collisions = closestCenter(args).filter((collision) =>
    markerIdSet.has(String(collision.id)),
  );
  const pointer = args.pointerCoordinates;
  if (pointer) {
    const bands = markerIds
      .map((markerId) => {
        const rect = liveRectOf(args, markerId);
        return rect ? { markerId, top: rect.top } : null;
      })
      .filter((entry): entry is { markerId: string; top: number } => entry !== null);
    const band = bands.find(
      (_, index) => pointer.y < (bands[index + 1]?.top ?? Number.POSITIVE_INFINITY),
    );
    const target = collisions.find((collision) => String(collision.id) === band?.markerId);
    if (target) return target.id;
  }
  return collisions[0]?.id;
}

/**
 * The row a dragged thread is over while custom groups are listed. Each heading starts a band
 * that runs to the next one; the pointer's band picks the section. Entering a group from above
 * locks it until the pointer leaves the band it had when entered, so the group opening under the
 * pointer does not push the drop into the next band.
 */
function createCustomGroupBandOver(items: readonly SidebarListItem[]) {
  const sections = new Map<string, SidebarDropTargetSection | null>();
  let lastPointerSection: SidebarDropTargetSection | null = null;
  let lockedCustomGroup: { readonly groupId: string; readonly enteredBottom: number } | null = null;
  return (args: CollisionArgs, source: Row): string | number | undefined => {
    const pointer = args.pointerCoordinates;
    let collisions = closestCenter(args);
    if (!pointer) return collisions[0]?.id;
    const bandStarts: Array<{ readonly section: SidebarDropTargetSection; readonly top: number }> =
      [{ section: "pinned", top: Number.NEGATIVE_INFINITY }];
    for (const item of items) {
      if (item.kind !== "marker") continue;
      const rect = liveRectOf(args, sidebarMarkerId(item.marker));
      if (!rect) continue;
      const groupId = customGroupIdFromMarker(item.marker);
      if (groupId !== null) {
        bandStarts.push({ section: sidebarCustomGroupSection(groupId), top: rect.top });
      } else if (item.marker === "new-custom-group-drop") {
        bandStarts.push({ section: "new-custom-group", top: rect.top });
      } else if (item.marker === "pinned-divider") {
        bandStarts.push({ section: "active", top: rect.top });
      } else if (item.marker === "working-header") {
        bandStarts.push({ section: "working", top: rect.top });
      } else if (item.marker === "snoozed-header") {
        bandStarts.push({ section: "snoozed", top: rect.top });
      } else if (item.marker === "settled-header") {
        bandStarts.push({ section: "settled", top: rect.top });
      }
    }
    const bands = bandStarts.map((band, index) => ({
      section: band.section,
      top: band.top,
      bottom: bandStarts[index + 1]?.top ?? Number.POSITIVE_INFINITY,
    }));
    let desiredSection: SidebarDropTargetSection | null = null;
    if (lockedCustomGroup !== null) {
      const lockedSection = sidebarCustomGroupSection(lockedCustomGroup.groupId);
      const lockedBand = bands.find((band) => band.section === lockedSection);
      if (
        !lockedBand ||
        pointer.y < lockedBand.top ||
        pointer.y >= lockedCustomGroup.enteredBottom ||
        lockedBand.bottom >= lockedCustomGroup.enteredBottom
      ) {
        lockedCustomGroup = null;
      } else {
        desiredSection = lockedSection;
      }
    }
    if (desiredSection === null) {
      const matchedBand =
        bands.find((band) => pointer.y >= band.top && pointer.y < band.bottom) ?? bands.at(-1);
      if (matchedBand) {
        desiredSection = matchedBand.section;
        const previousIndex =
          lastPointerSection === null
            ? -1
            : bands.findIndex((band) => band.section === lastPointerSection);
        const currentIndex = bands.findIndex((band) => band.section === desiredSection);
        const desiredGroupId = customGroupIdFromSection(desiredSection);
        if (desiredGroupId !== null && previousIndex !== -1 && previousIndex < currentIndex) {
          lockedCustomGroup = { groupId: desiredGroupId, enteredBottom: matchedBand.bottom };
        }
      }
    }
    lastPointerSection = desiredSection;
    if (desiredSection === "working" || desiredSection === "snoozed") return source.key;
    if (desiredSection === null) return collisions[0]?.id;
    const desiredGroupId = customGroupIdFromSection(desiredSection);
    const markerId =
      desiredSection === "new-custom-group"
        ? sidebarMarkerId("new-custom-group-drop")
        : desiredGroupId !== null
          ? sidebarMarkerId(sidebarCustomGroupHeaderMarker(desiredGroupId))
          : null;
    if (markerId !== null) {
      return collisions.find((collision) => String(collision.id) === markerId)?.id ?? markerId;
    }
    collisions = collisions.filter((collision) => {
      const id = String(collision.id);
      if (!sections.has(id)) {
        sections.set(id, resolveSidebarDropTarget(items, source.key, id)?.section ?? null);
      }
      return sections.get(id) === desiredSection;
    });
    if (collisions.length === 0) return closestCenter(args)[0]?.id;
    const itemById = new Map(items.map((item) => [sidebarListItemId(item), item]));
    const containing = collisions.find((collision) => {
      const id = String(collision.id);
      if (itemById.get(id)?.kind === "marker") return false;
      const rect = liveRectOf(args, id);
      return rect !== undefined && pointer.y >= rect.top && pointer.y <= rect.bottom;
    });
    if (containing) return containing.id;
    const middle = (id: string) => {
      const rect = liveRectOf(args, id);
      return rect ? Math.abs((rect.top + rect.bottom) / 2 - pointer.y) : Number.POSITIVE_INFINITY;
    };
    return collisions.reduce((best, candidate) =>
      middle(String(candidate.id)) < middle(String(best.id)) ? candidate : best,
    ).id;
  };
}

export function createSidebarCollisionDetection(
  isValidTarget: (id: string) => boolean,
  options: {
    items?: readonly SidebarListItem[];
    activationY?: number | null;
  } = {},
): CollisionDetection {
  const validity = new Map<string, boolean>();
  const { items, activationY } = options;
  const dividerId = sidebarMarkerId("pinned-divider");
  const divider = items?.findIndex((item) => sidebarListItemId(item) === dividerId) ?? -1;
  const shelf = items?.findIndex(isShelfHeader) ?? -1;
  const shelfId = items && shelf >= 0 ? sidebarListItemId(items[shelf]!) : null;
  let previousY = activationY;
  let previousTop: number | undefined;
  let section: "pinned" | "active" | undefined;
  // Custom sidebar groups sit between Pinned and the divider. With any of them listed, a thread
  // drag picks its section by the band the pointer is in.
  const hasCustomGroupTargets =
    items?.some(
      (item) =>
        item.kind === "marker" &&
        (customGroupIdFromMarker(item.marker) !== null || item.marker === "new-custom-group-drop"),
    ) ?? false;
  const bandOver = items ? createCustomGroupBandOver(items) : undefined;
  return (args) => {
    const { active, pointerCoordinates: pointer, droppableRects: rects, collisionRect } = args;
    const source = items?.find(
      (item): item is Row => item.kind !== "marker" && item.key === active.id,
    );
    // Read only for drags that use it: band drags have no boundary label to measure.
    const boundaryRect = () =>
      args.droppableContainers
        .find((container) => container.id === dividerId)
        ?.node.current?.querySelector(".sidebar-drag-boundary-label")
        ?.getBoundingClientRect();
    let nearest: string | number | undefined;
    const valid = (id: string) => {
      const known = validity.get(id) ?? isValidTarget(id);
      validity.set(id, known);
      return known;
    };
    if (items && source?.kind === "group")
      return [{ id: groupDragOver(items, source, args, valid) }];
    if (items && customGroupIdFromListItemId(String(active.id)) !== null) {
      const target = customGroupHeaderDragOver(items, args);
      if (target === undefined) return [];
      return [{ id: target === active.id || valid(String(target)) ? target : active.id }];
    }
    const boundary =
      items && pointer && bandOver && hasCustomGroupTargets && source?.kind === "thread"
        ? undefined
        : boundaryRect();
    if (items && pointer && bandOver && hasCustomGroupTargets && source?.kind === "thread") {
      nearest = bandOver(args, source);
    } else if (items && pointer && boundary && source && divider >= 0) {
      section ??= source.section === "pinned" ? "pinned" : "active";
      // Scroll moves the pointer through the list too. Opening a gap moves only the label.
      const top = rects.get(sidebarMarkerId("pinned-header"))?.top ?? 0;
      const delta = pointer.y - (previousY ?? pointer.y) - (top - (previousTop ?? top));
      previousY = pointer.y;
      previousTop = top;
      if (delta < 0 && pointer.y <= boundary.bottom) section = "pinned";
      else if (delta > 0 && pointer.y >= boundary.top) section = "active";

      const shelfTop =
        shelfId === null
          ? undefined
          : args.droppableContainers
              .find((container) => container.id === shelfId)
              ?.node.current?.getBoundingClientRect().top;
      // The divider itself is a slot on the far side of the source.
      const firstActive = divider + (source.section === "pinned" ? 0 : 1);
      const from = section === "pinned" ? 0 : firstActive;
      const fromShelf = source.section === "settled" || source.section === "snoozed";
      const to = section === "pinned" ? firstActive : shelf + (fromShelf ? 1 : 0);
      if (section === "pinned" || (shelfTop !== undefined && pointer.y < shelfTop)) {
        const y = collisionRect.top + collisionRect.height / 2;
        let distance = Infinity;
        for (let i = from; i < to; i++) {
          const id = sidebarListItemId(items[i]!);
          const rect = rects.get(id);
          if (!rect) continue;
          const next = Math.abs(rect.top + rect.height / 2 - y);
          if (next > distance) break;
          nearest = id;
          distance = next;
        }
      }
    }
    nearest ??= closestCenter(args)[0]?.id;
    if (nearest === undefined) return [];
    if (nearest === active.id) return [{ id: nearest }];
    return [{ id: valid(String(nearest)) ? nearest : active.id }];
  };
}

export function createSidebarSortingStrategy(input: {
  items: readonly SidebarListItem[];
  enabled?: boolean;
  settledOrder: readonly string[];
  settledExpanded: boolean;
  settledVisibleCount?: number;
  expandedCustomGroupIds?: ReadonlySet<string>;
  routeThreadKey?: string | null;
  snoozedThreadCount?: number;
  cardHeight?: number;
  slimHeight?: number;
}): SortingStrategy {
  if (input.enabled === false) return () => stationary;
  const { items } = input;
  const indices = new Map(items.map((item, index) => [sidebarListItemId(item), index]));
  let previous: Pick<Layout, "rects" | "activeIndex" | "overIndex"> | undefined;
  let transforms: ReturnType<SortingStrategy>[] = [];

  function project({ rects, activeIndex, overIndex }: Layout) {
    const active = items[activeIndex];
    const over = items[overIndex] ?? active;
    if (!active || active.kind === "marker" || !over || !rects[0]) return [];
    const target = resolveSidebarDropTarget(items, active.key, sidebarListItemId(over));
    if (!target) return [];
    // A heading drags its members with it.
    const block: Row[] = [active];
    if (active.kind === "group") {
      for (const item of items.slice(activeIndex + 1)) {
        if (item.kind !== "thread" || item.group !== active.group) break;
        block.push(item);
      }
    }
    const groups: Record<BuiltInSection, Row[]> = {
      pinned: [],
      active: [],
      working: [],
      snoozed: [],
      settled: [],
    };
    const customGroupIds: string[] = [];
    const customGroupsById = new Map<string, ThreadItem[]>();
    let cardHeight = input.cardHeight;
    let slimHeight = input.slimHeight;
    let headerScale: number | undefined;
    for (const [index, item] of items.entries()) {
      if (item.kind === "marker") {
        const customGroupId = customGroupIdFromMarker(item.marker);
        if (customGroupId !== null) {
          customGroupIds.push(customGroupId);
          customGroupsById.set(customGroupId, []);
        }
        if (isShelfHeader(item)) {
          const height = rects[index]?.height;
          if (height) headerScale ??= height / 32;
        }
        continue;
      }
      if (item.kind === "thread" && item.hidden) continue;
      const itemCustomGroupId = customGroupIdFromSection(item.section);
      // Rows under a group heading have their own height.
      if (item.kind === "thread" && item.group === undefined) {
        if (
          item.section === "pinned" ||
          item.section === "active" ||
          item.section === "working" ||
          itemCustomGroupId !== null
        )
          cardHeight ??= rects[index]?.height;
        else slimHeight ??= rects[index]?.height;
      }
      if (itemCustomGroupId !== null) {
        if (item.kind === "thread" && item.key !== active.key)
          customGroupsById.get(itemCustomGroupId)?.push(item);
        continue;
      }
      // A heading whose last listed member is leaving has no row after the drop.
      const emptied =
        item.kind === "group" &&
        active.kind === "thread" &&
        active.group === item.group &&
        active.section === item.section &&
        target.group !== item.group &&
        !items.some(
          (other) =>
            other.kind === "thread" &&
            other !== active &&
            other.group === item.group &&
            other.section === item.section,
        );
      if (!block.includes(item) && !emptied) groups[item.section as BuiltInSection].push(item);
    }
    const scale =
      slimHeight !== undefined ? slimHeight / 36 : (headerScale ?? (cardHeight ?? 82) / 82);
    cardHeight ??= 82 * scale;
    slimHeight ??= 36 * scale;
    const targetCustomGroupId = customGroupIdFromSection(target.section);
    if (targetCustomGroupId !== null) {
      const targetRows = customGroupsById.get(targetCustomGroupId);
      const isExpandedTarget =
        input.expandedCustomGroupIds?.has(targetCustomGroupId) ??
        (targetRows !== undefined && targetRows.length > 0);
      if (targetRows !== undefined && isExpandedTarget && active.kind === "thread") {
        targetRows.push({
          kind: "thread",
          key: active.key,
          section: sidebarCustomGroupSection(targetCustomGroupId),
        });
      }
    } else if (target.section !== "new-custom-group") {
      const targetSection = target.section as "pinned" | "active" | "settled";
      const group = groups[targetSection];
      const order = targetSection === "settled" ? input.settledOrder : target.rows;
      const ranks = new Map(order.map((key, index) => [key, index]));
      const rank = ranks.get(active.key) ?? Number.POSITIVE_INFINITY;
      // The settled order has no headings. There, a thread that sorts first in a group goes above it.
      let index = group.findIndex(
        (item) =>
          (ranks.get(item.key) ?? (item.kind === "group" ? -1 : Number.POSITIVE_INFINITY)) > rank,
      );
      const heading = group[index - 1];
      if (
        targetSection === "settled" &&
        heading?.kind === "group" &&
        heading.group !== target.group
      )
        index -= 1;
      group.splice(
        index < 0 ? group.length : index,
        0,
        ...block.flatMap((item) =>
          item.kind === "thread" && item.hidden ? [] : [{ ...item, section: targetSection }],
        ),
      );
    }
    const settledOrder = (
      input.settledOrder.length > 0 ? input.settledOrder : groups.settled.map((item) => item.key)
    ).filter((key) => key !== active.key || target.section === "settled");
    const visible = input.settledExpanded
      ? settledOrder.slice(0, input.settledVisibleCount ?? settledOrder.length)
      : [];
    const routeKey = input.routeThreadKey;
    if (routeKey && settledOrder.includes(routeKey) && !visible.includes(routeKey)) {
      visible.push(routeKey);
    }
    // The settled order names threads only, so a shelf with group headings keeps its rows as listed.
    if (!groups.settled.some((item) => item.kind === "group")) {
      groups.settled = visible.map((key) => ({ kind: "thread", key, section: "settled" }));
    }
    const projected: SidebarListItem[] = [];
    const marker = (name: SidebarListMarker) => projected.push({ kind: "marker", marker: name });
    const section = (name: "active" | "settled") => {
      if (groups[name].length > 0) projected.push(...groups[name]);
      else marker(`${name}-placeholder`);
    };
    marker("pinned-header");
    projected.push(...groups.pinned);
    for (const groupId of customGroupIds) {
      marker(sidebarCustomGroupHeaderMarker(groupId));
      projected.push(...(customGroupsById.get(groupId) ?? []));
    }
    if (items.some((item) => item.kind === "marker" && item.marker === "new-custom-group-drop")) {
      marker("new-custom-group-drop");
    }
    marker("pinned-divider");
    section("active");
    if (items.some((item) => item.kind === "marker" && item.marker === "working-header")) {
      marker("working-header");
      projected.push(...groups.working);
    }
    if (
      groups.snoozed.length > 0 ||
      ((active.section !== "snoozed" || (input.snoozedThreadCount ?? 0) > 1) &&
        items.some((item) => item.kind === "marker" && item.marker === "snoozed-header"))
    ) {
      marker("snoozed-header");
      projected.push(...groups.snoozed);
    }
    marker("settled-header");
    section("settled");
    const heights = projected.map((item) => {
      const index = indices.get(sidebarListItemId(item));
      const rect = index === undefined ? undefined : rects[index];
      const fallback =
        item.kind === "thread" &&
        item.group === undefined &&
        (item.section === "pinned" ||
          item.section === "active" ||
          item.section === "working" ||
          customGroupIdFromSection(item.section) !== null)
          ? cardHeight
          : item.kind === "marker" && customGroupIdFromMarker(item.marker) !== null
            ? 32 * scale
            : slimHeight;
      const moved =
        item.kind === "thread" && item.key === active.key && active.section !== item.section;
      if (
        item.kind === "marker" &&
        (item.marker === "pinned-header" || item.marker === "pinned-divider")
      ) {
        // Each boundary cancels the list's 1px gap with a negative margin.
        return (rect?.height ?? 0) - 1;
      }
      // The drop zone cancels the list's 1px gap with a negative margin too.
      return item.kind === "marker" && item.marker === "new-custom-group-drop"
        ? 36 * scale - 1
        : item.kind === "marker" && item.marker.endsWith("placeholder")
          ? slimHeight
          : moved
            ? fallback
            : (rect?.height ?? fallback);
    });
    const firstShelf = items.findIndex(isShelfHeader);
    const shelfRect = rects[firstShelf];
    // Collapsed group members mount no row, so their rects are holes.
    const beforeShelf = rects.slice(0, firstShelf).findLast(Boolean);
    const lastRect = rects.findLast(Boolean);
    let shelfSpace =
      shelfRect && beforeShelf && lastRect && shelfRect.top > beforeShelf.bottom + 1
        ? Math.max(
            0,
            lastRect.bottom - rects[0].top - heights.reduce((sum, height) => sum + height + 1, -1),
          )
        : 0;
    const result = items.map(() => hidden);
    let top = rects[0].top;
    for (const [projectedIndex, item] of projected.entries()) {
      if (isShelfHeader(item)) {
        top += shelfSpace;
        shelfSpace = 0;
      }
      const index = indices.get(sidebarListItemId(item));
      const rect = index === undefined ? undefined : rects[index];
      if (index !== undefined && rect) result[index] = offsetBy(top - rect.top);
      top += heights[projectedIndex]! + 1;
    }
    result[activeIndex] = stationary;
    return result;
  }

  return (args) => {
    if (
      previous?.rects !== args.rects ||
      previous.activeIndex !== args.activeIndex ||
      previous.overIndex !== args.overIndex
    ) {
      previous = args;
      transforms = project(args);
    }
    return transforms[args.index] ?? stationary;
  };
}
