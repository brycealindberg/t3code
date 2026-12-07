import { closestCenter, type CollisionDetection, type Modifier } from "@dnd-kit/core";
import type { SortingStrategy } from "@dnd-kit/sortable";
import {
  customGroupIdFromSection,
  sidebarCustomGroupSection,
} from "@t3tools/client-runtime/state/thread-groups";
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
type ThreadItem = Extract<SidebarListItem, { kind: "thread" }>;
type Layout = Parameters<SortingStrategy>[0];
const isShelfHeader = (item: SidebarListItem | undefined) =>
  item?.kind === "marker" &&
  (item.marker === "working-header" ||
    item.marker === "snoozed-header" ||
    item.marker === "settled-header");

export function restrictBelowSidebarLabel(
  { transform, containerNodeRect, draggingNodeRect }: Parameters<Modifier>[0],
  offset: number,
) {
  if (!containerNodeRect || !draggingNodeRect) return transform;
  const minimumY = containerNodeRect.top + offset - draggingNodeRect.top;
  return transform.y < minimumY ? { ...transform, y: minimumY } : transform;
}

export function createSidebarCollisionDetection(
  isValidTarget: (id: string) => boolean,
  options: {
    items?: readonly SidebarListItem[];
    activationY?: number | null;
  } = {},
): CollisionDetection {
  const validity = new Map<string, boolean>();
  const sections = new Map<string, SidebarDropTargetSection | null>();
  const { items, activationY } = options;
  const dividerId = sidebarMarkerId("pinned-divider");
  const divider = items?.findIndex((item) => sidebarListItemId(item) === dividerId) ?? -1;
  const shelf = items?.findIndex(isShelfHeader) ?? -1;
  const shelfId = items && shelf >= 0 ? sidebarListItemId(items[shelf]!) : null;
  const hasCustomGroups =
    items?.some(
      (item) => item.kind === "marker" && customGroupIdFromMarker(item.marker) !== null,
    ) ?? false;
  const hasNewCustomGroupDrop =
    items?.some((item) => item.kind === "marker" && item.marker === "new-custom-group-drop") ??
    false;
  let previousY = activationY;
  let previousTop: number | undefined;
  let section: "pinned" | "active" | undefined;
  let lastPointerSection: SidebarDropTargetSection | null = null;
  let lockedCustomGroup: { readonly groupId: string; readonly enteredBottom: number } | null = null;
  return (args) => {
    const { active, pointerCoordinates: pointer, droppableRects: rects, collisionRect } = args;
    const activeId = String(active.id);
    const activeGroupId = customGroupIdFromListItemId(activeId);
    const containerById = new Map(
      args.droppableContainers.map((container) => [String(container.id), container]),
    );
    const liveRectOf = (id: string) => {
      const container = containerById.get(id);
      const domRect = container?.node.current?.getBoundingClientRect();
      if (domRect) return domRect;
      return rects.get(id);
    };

    if (activeGroupId !== null && items) {
      const groupIds = items.flatMap((item) => {
        if (item.kind !== "marker") return [];
        const groupId = customGroupIdFromMarker(item.marker);
        return groupId === null ? [] : [groupId];
      });
      const groupMarkerIds = new Set(
        groupIds.map((groupId) => sidebarMarkerId(sidebarCustomGroupHeaderMarker(groupId))),
      );
      let collisions = closestCenter(args).filter((collision) =>
        groupMarkerIds.has(String(collision.id)),
      );
      if (pointer && groupIds.length > 0) {
        const groupBands = groupIds
          .map((groupId) => {
            const markerId = sidebarMarkerId(sidebarCustomGroupHeaderMarker(groupId));
            const rect = liveRectOf(markerId);
            return rect ? { markerId, top: rect.top } : null;
          })
          .filter((entry): entry is { markerId: string; top: number } => entry !== null);
        if (groupBands.length > 0) {
          let targetMarkerId = groupBands[0]!.markerId;
          for (let index = 0; index < groupBands.length; index += 1) {
            const nextTop =
              index + 1 < groupBands.length ? groupBands[index + 1]!.top : Number.POSITIVE_INFINITY;
            if (pointer.y < nextTop) {
              targetMarkerId = groupBands[index]!.markerId;
              break;
            }
          }
          const target = collisions.find((collision) => String(collision.id) === targetMarkerId);
          if (target) {
            collisions = [target, ...collisions.filter((collision) => collision !== target)];
          }
        }
      }
      return collisions;
    }

    const source = items?.find((item) => item.kind === "thread" && item.key === activeId);
    let nearest: string | number | undefined;

    if (
      (hasCustomGroups || hasNewCustomGroupDrop) &&
      items &&
      source?.kind === "thread" &&
      pointer
    ) {
      let collisions = closestCenter(args);
      const bandStarts: Array<{
        readonly section: SidebarDropTargetSection;
        readonly top: number;
      }> = [{ section: "pinned", top: Number.NEGATIVE_INFINITY }];
      for (const item of items) {
        if (item.kind !== "marker") continue;
        const markerId = sidebarMarkerId(item.marker);
        const rect = liveRectOf(markerId);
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
        bottom:
          index + 1 < bandStarts.length ? bandStarts[index + 1]!.top : Number.POSITIVE_INFINITY,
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
      if (desiredSection === "working" || desiredSection === "snoozed") {
        return [{ id: active.id }];
      }
      if (desiredSection !== null) {
        const desiredGroupId = customGroupIdFromSection(desiredSection);
        if (desiredSection === "new-custom-group") {
          const markerId = sidebarMarkerId("new-custom-group-drop");
          const target = collisions.find((collision) => String(collision.id) === markerId);
          if (target) {
            collisions = [target, ...collisions.filter((collision) => collision !== target)];
          }
        } else if (desiredGroupId !== null) {
          const markerId = sidebarMarkerId(sidebarCustomGroupHeaderMarker(desiredGroupId));
          const target = collisions.find((collision) => String(collision.id) === markerId);
          if (target) {
            collisions = [target, ...collisions.filter((collision) => collision !== target)];
          }
        } else {
          const matching = collisions.filter((collision) => {
            const id = String(collision.id);
            if (!sections.has(id)) {
              sections.set(id, resolveSidebarDropTarget(items, activeId, id)?.section ?? null);
            }
            return sections.get(id) === desiredSection;
          });
          if (matching.length > 0) {
            const itemById = new Map(items.map((item) => [sidebarListItemId(item), item]));
            const containingThread = matching.find((collision) => {
              const id = String(collision.id);
              const item = itemById.get(id);
              if (item?.kind !== "thread") return false;
              const rect = liveRectOf(id);
              return rect !== undefined && pointer.y >= rect.top && pointer.y <= rect.bottom;
            });
            const target =
              containingThread ??
              matching.reduce((best, candidate) => {
                const bestRect = liveRectOf(String(best.id));
                const candRect = liveRectOf(String(candidate.id));
                if (!candRect) return best;
                if (!bestRect) return candidate;
                const bestDist = Math.abs((bestRect.top + bestRect.bottom) / 2 - pointer.y);
                const candDist = Math.abs((candRect.top + candRect.bottom) / 2 - pointer.y);
                return candDist < bestDist ? candidate : best;
              });
            collisions = [target, ...collisions.filter((collision) => collision !== target)];
          }
        }
      }
      nearest = collisions[0]?.id;
    } else {
      const boundary = args.droppableContainers
        .find((container) => container.id === dividerId)
        ?.node.current?.querySelector(".sidebar-drag-boundary-label")
        ?.getBoundingClientRect();
      if (items && pointer && boundary && source?.kind === "thread" && divider >= 0) {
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
    }
    nearest ??= closestCenter(args)[0]?.id;
    if (nearest === undefined) return [];
    if (nearest === active.id) return [{ id: nearest }];
    const id = String(nearest);
    const valid = validity.get(id) ?? isValidTarget(id);
    validity.set(id, valid);
    return [{ id: valid ? nearest : active.id }];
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
    if (active?.kind !== "thread" || !over || !rects[0]) return [];
    const target = resolveSidebarDropTarget(items, active.key, sidebarListItemId(over));
    if (!target) return [];
    const groups = {
      pinned: [] as ThreadItem[],
      active: [] as ThreadItem[],
      working: [] as ThreadItem[],
      snoozed: [] as ThreadItem[],
      settled: [] as ThreadItem[],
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
      const itemCustomGroupId = customGroupIdFromSection(item.section);
      if (
        item.section === "pinned" ||
        item.section === "active" ||
        item.section === "working" ||
        itemCustomGroupId !== null
      )
        cardHeight ??= rects[index]?.height;
      else slimHeight ??= rects[index]?.height;
      if (item.key !== active.key) {
        if (itemCustomGroupId !== null) {
          customGroupsById.get(itemCustomGroupId)?.push(item);
        } else {
          groups[item.section as keyof typeof groups].push(item);
        }
      }
    }
    const scale =
      slimHeight !== undefined ? slimHeight / 36 : (headerScale ?? (cardHeight ?? 82) / 82);
    cardHeight ??= 82 * scale;
    slimHeight ??= 36 * scale;
    const targetCustomGroupId = customGroupIdFromSection(target.section);
    if (target.section !== "new-custom-group") {
      if (targetCustomGroupId !== null) {
        const targetRows = customGroupsById.get(targetCustomGroupId);
        const isExpandedTarget =
          input.expandedCustomGroupIds?.has(targetCustomGroupId) ??
          (targetRows !== undefined && targetRows.length > 0);
        if (targetRows !== undefined && isExpandedTarget) {
          targetRows.push({
            ...active,
            section: sidebarCustomGroupSection(targetCustomGroupId),
          });
        }
      } else {
        const targetBuiltInSection = target.section as "pinned" | "active" | "settled";
        const group = groups[targetBuiltInSection];
        const order =
          targetBuiltInSection === "pinned"
            ? target.pinnedOrder
            : targetBuiltInSection === "settled"
              ? input.settledOrder
              : target.activeOrder;
        const ranks = new Map(order.map((key, index) => [key, index]));
        const rank = ranks.get(active.key) ?? Number.POSITIVE_INFINITY;
        const index = group.findIndex(
          (item) => (ranks.get(item.key) ?? Number.POSITIVE_INFINITY) > rank,
        );
        group.splice(index < 0 ? group.length : index, 0, {
          ...active,
          section: targetBuiltInSection,
        });
      }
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
    groups.settled = visible.map((key) => ({ kind: "thread", key, section: "settled" }));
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
      return item.kind === "marker" && item.marker === "new-custom-group-drop"
        ? 36 * scale
        : item.kind === "marker" && item.marker.endsWith("placeholder")
          ? slimHeight
          : moved
            ? fallback
            : (rect?.height ?? fallback);
    });
    const firstShelf = items.findIndex(isShelfHeader);
    const shelfRect = rects[firstShelf];
    const beforeShelf = rects[firstShelf - 1];
    const lastRect = rects.at(-1);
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
      if (index !== undefined && rect) result[index] = { ...stationary, y: top - rect.top };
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
