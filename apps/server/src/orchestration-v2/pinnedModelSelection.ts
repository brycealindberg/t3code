import type {
  ModelSelection,
  OrchestrationV2AppThread,
  OrchestrationV2Run,
} from "@t3tools/contracts";
import { modelSelectionsEqual } from "@t3tools/shared/model";

export function unambiguousSelection(selection: ModelSelection): boolean {
  const ids = selection.options?.map((option) => option.id) ?? [];
  return new Set(ids).size === ids.length;
}

export function exactSelection(left: ModelSelection, right: ModelSelection): boolean {
  return (
    unambiguousSelection(left) && unambiguousSelection(right) && modelSelectionsEqual(left, right)
  );
}

export function matchesPinnedThread(
  run: Pick<OrchestrationV2Run, "modelSelection" | "modelSelectionPinned">,
  thread: Pick<OrchestrationV2AppThread, "modelSelection" | "providerInstanceId">,
): boolean {
  if (run.modelSelectionPinned === undefined) return true;
  return (
    thread.providerInstanceId === run.modelSelection.instanceId &&
    thread.modelSelection.instanceId === run.modelSelection.instanceId &&
    (run.modelSelectionPinned === "turn" ||
      exactSelection(run.modelSelection, thread.modelSelection))
  );
}
