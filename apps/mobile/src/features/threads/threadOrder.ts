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

export function createListedPendingThreadOrder(input: {
  readonly section: ThreadOrder.PendingThreadOrder["section"];
  readonly ordered: readonly ThreadOrder.OrderRow[];
  readonly listed: readonly ThreadOrder.OrderRow[];
  readonly movedId: string;
  readonly direction: ThreadOrder.ThreadMoveDestination;
  readonly assignments: readonly { readonly id: string; readonly orderKey: string }[];
}): ThreadOrder.PendingThreadOrder {
  const nextIds = ThreadOrder.threadOrderAfterMove(
    input.listed.map((row) => `${row.environmentId}:${row.id}`),
    input.movedId,
    input.direction,
  );
  if (nextIds === null) throw new Error("Cannot begin an invalid thread move");
  const index = nextIds.indexOf(input.movedId);
  const next = nextIds[index + 1];
  return ThreadOrder.createPendingThreadOrder({
    section: input.section,
    ordered: input.ordered,
    movedId: input.movedId,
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
