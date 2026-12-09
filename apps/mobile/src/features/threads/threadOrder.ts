import * as ThreadOrder from "@t3tools/client-runtime/state/thread-order";

import { m } from "../../i18n/messages";

export {
  applyPendingThreadOrder,
  computeThreadMoveAvailability,
  createPendingThreadOrder,
  createThreadMovePlanner,
  reconcilePendingThreadOrder,
  threadDropLifecycle,
  threadOrderAfterMove,
  type OrderRow,
  type PendingThreadOrder,
  type ThreadDragSection,
  type ThreadMoveAvailability,
  type ThreadMoveDestination,
} from "@t3tools/client-runtime/state/thread-order";

const rowKey = (row: ThreadOrder.OrderRow) => `${row.environmentId}:${row.id}`;

const sameIds = (left: readonly string[], right: readonly string[]) =>
  left.length === right.length && left.every((id, index) => id === right[index]);

export function createListedPendingThreadOrder(input: {
  readonly section: ThreadOrder.PendingThreadOrder["section"];
  readonly ordered: readonly ThreadOrder.OrderRow[];
  readonly listed: readonly ThreadOrder.OrderRow[];
  readonly movedId: string;
  readonly direction: ThreadOrder.ThreadMoveDestination;
  readonly assignments: readonly { readonly id: string; readonly orderKey: string }[];
}): ThreadOrder.PendingThreadOrder {
  const listedIds = input.listed.map(rowKey);
  // The planner steps over a whole thread group, so the hold takes the listed order from the same step.
  const nextIds = ThreadOrder.createPendingThreadOrder({
    section: input.section,
    ordered: input.listed,
    movedId: input.movedId,
    direction: input.direction,
    assignments: input.assignments,
  }).orderedIds;
  // That step can move the row beside the one asked for, so find the row that moved.
  const movedId = [input.movedId, ...listedIds].find((id) =>
    sameIds(
      listedIds.filter((other) => other !== id),
      nextIds.filter((other) => other !== id),
    ),
  );
  if (movedId === undefined) throw new Error("Cannot begin an invalid thread move");
  const index = nextIds.indexOf(movedId);
  const next = nextIds[index + 1];
  return ThreadOrder.createPendingThreadOrder({
    section: input.section,
    ordered: input.ordered,
    movedId,
    direction:
      next === undefined
        ? { targetId: nextIds[index - 1] ?? null, placement: "after" }
        : { targetId: next, placement: "before" },
    assignments: input.assignments,
  });
}

export function threadDragAction(
  source: ThreadOrder.ThreadDragSection,
  destination: ThreadOrder.ThreadDragSection,
  resolve = m,
) {
  return ThreadOrder.threadDragAction(source, destination, resolve);
}
