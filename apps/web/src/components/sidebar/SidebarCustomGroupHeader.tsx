import { useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { resolveCustomGroupStatusDot } from "@t3tools/client-runtime/state/sidebar-custom-groups";
import type { ContextMenuSource, SidebarThreadGroup } from "@t3tools/contracts";
import { ChevronDownIcon, EllipsisIcon, FolderIcon, PlusIcon } from "lucide-react";
import { msg, useGT, useMessages } from "gt-react";
import { memo, useRef } from "react";

import { cn } from "~/lib/utils";
import { contextMenuSourceOf } from "../../contextMenuSource";
import { useUiStateStore } from "../../uiStateStore";
import {
  animateSidebarLayoutChanges,
  sidebarCustomGroupHeaderMarker,
  sidebarMarkerId,
} from "../Sidebar.logic";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { SIDEBAR_SORTABLE_DRAG_DISABLED } from "./SidebarThreadRow";

const GROUP_DOT_CLASS_NAME = {
  attention: "bg-warning",
  failed: "bg-error",
  unread: "bg-success",
  working: "bg-info",
} as const;

const GROUP_DOT_LABEL = {
  attention: msg({ context: "custom thread group status, read after its name" })`, needs you`,
  failed: msg({ context: "custom thread group status, read after its name" })`, failed`,
  unread: msg({ context: "custom thread group status, read after its name" })`, done`,
  working: msg({ context: "custom thread group status, read after its name" })`, working`,
} as const;

export function sidebarCustomGroupRowId(groupId: string): string {
  return `custom-group:${groupId}`;
}

export const SidebarCustomGroupHeader = memo(function SidebarCustomGroupHeader(props: {
  group: SidebarThreadGroup;
  expanded: boolean;
  threads: readonly EnvironmentThreadShell[];
  now: string;
  dragging?: boolean;
  isSourceGroup?: boolean;
  isDropTarget?: boolean;
  reorderDisabled?: boolean;
  isRenaming?: boolean;
  renamingName?: string;
  onToggle: (groupId: string) => void;
  onNewThread?: (group: SidebarThreadGroup) => void;
  onRenameNameChange: (value: string) => void;
  onCommitRename: (groupId: string, name: string) => void;
  onCancelRename: () => void;
  onContextMenu: (
    group: SidebarThreadGroup,
    position: { x: number; y: number },
    source: ContextMenuSource,
  ) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const {
    group,
    expanded,
    threads,
    now,
    dragging,
    isSourceGroup,
    isDropTarget,
    reorderDisabled,
    isRenaming,
    renamingName,
  } = props;
  const rowId = sidebarCustomGroupRowId(group.id);
  const localLastVisitedAtById = useUiStateStore((state) => state.threadLastVisitedAtById);
  const cancelledRef = useRef(false);
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: sidebarMarkerId(sidebarCustomGroupHeaderMarker(group.id)),
    disabled: isRenaming || reorderDisabled ? SIDEBAR_SORTABLE_DRAG_DISABLED : false,
    animateLayoutChanges: animateSidebarLayoutChanges,
  });
  const attachRenameInput = (node: HTMLInputElement | null) => {
    if (node === null) return;
    cancelledRef.current = false;
    node.focus();
    node.select();
  };

  const dot =
    !expanded && threads.length > 0
      ? resolveCustomGroupStatusDot(threads, {
          lastVisitedAtByThreadKey: localLastVisitedAtById,
          now,
        })
      : null;
  const showActions = !isRenaming && !dragging && !isDragging;
  const showDropHint = Boolean(dragging && !isSourceGroup);

  return (
    <li
      ref={setNodeRef}
      data-thread-selection-safe
      data-testid={`sidebar-custom-group-header-${group.id}`}
      className={cn(
        "group/custom-group relative mx-0.5 mt-1 h-8 list-none first:mt-0",
        isDragging && "z-20",
      )}
      style={{
        transform: CSS.Translate.toString(transform),
        transition,
        visibility: transform?.scaleY === 0 ? "hidden" : undefined,
      }}
    >
      {isRenaming ? (
        <div className="flex h-8 w-full items-center gap-2 rounded-(--control-radius) bg-sidebar-row-hover px-2">
          <FolderIcon aria-hidden className="size-3.5 shrink-0 text-sidebar-muted-foreground" />
          <input
            ref={attachRenameInput}
            type="text"
            value={renamingName ?? ""}
            aria-label={gt`Rename group`}
            maxLength={80}
            onChange={(event) => props.onRenameNameChange(event.currentTarget.value)}
            onKeyDown={(event) => {
              event.stopPropagation();
              if (event.key === "Escape") {
                event.preventDefault();
                cancelledRef.current = true;
                props.onCancelRename();
              } else if (event.key === "Enter") {
                event.preventDefault();
                cancelledRef.current = true;
                props.onCommitRename(group.id, event.currentTarget.value);
              }
            }}
            onBlur={(event) => {
              if (cancelledRef.current) return;
              props.onCommitRename(group.id, event.currentTarget.value);
            }}
            className="min-w-0 flex-1 rounded-sm bg-background px-1.5 py-0.5 text-xs font-medium text-sidebar-foreground outline-none ring-1 ring-ring"
          />
        </div>
      ) : (
        <>
          <button
            type="button"
            {...attributes}
            {...listeners}
            data-sidebar-row={rowId}
            data-testid={`sidebar-custom-group-toggle-${group.id}`}
            data-drop-target={isDropTarget ? "true" : undefined}
            aria-expanded={expanded}
            onClick={() => props.onToggle(group.id)}
            onContextMenu={(event) => {
              event.preventDefault();
              props.onContextMenu(
                group,
                { x: event.clientX, y: event.clientY },
                contextMenuSourceOf(event),
              );
            }}
            className={cn(
              "flex h-8 w-full cursor-pointer items-center gap-2 rounded-(--control-radius) border px-2 text-left text-xs font-medium outline-none transition-colors hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70",
              isDragging
                ? "border-sidebar-border bg-sidebar-row-active text-sidebar-foreground shadow-sm"
                : isDropTarget
                  ? "border-primary/50 bg-primary/15 text-primary ring-1 ring-inset ring-primary/40"
                  : showDropHint
                    ? "border-dashed border-sidebar-foreground/25 bg-sidebar-row-hover/35 text-sidebar-foreground"
                    : "border-transparent text-sidebar-foreground/85",
            )}
          >
            <FolderIcon
              aria-hidden
              className={cn(
                "size-3.5 shrink-0",
                isDropTarget ? "text-primary" : "text-sidebar-muted-foreground",
              )}
            />
            <span className="min-w-0 flex-1 truncate">{group.name}</span>
            {dot ? (
              <span
                data-testid={`sidebar-custom-group-dot-${group.id}`}
                data-status-dot={dot}
                className={cn("size-1.5 shrink-0 rounded-full", GROUP_DOT_CLASS_NAME[dot])}
              >
                <span className="sr-only">{m(GROUP_DOT_LABEL[dot])}</span>
              </span>
            ) : null}
            {showDropHint && isDropTarget ? (
              <span className="shrink-0 rounded-sm bg-primary/15 px-1.5 py-0.5 text-3xs font-medium text-primary">
                {gt`Drop`}
              </span>
            ) : null}
            <span
              className={cn(
                "flex shrink-0 items-center justify-end",
                showActions &&
                  (props.onNewThread
                    ? "group-hover/custom-group:min-w-13 group-has-[[data-sidebar-action-for]:focus]/custom-group:min-w-13 pointer-coarse:min-w-13"
                    : "group-hover/custom-group:min-w-6 group-has-[[data-sidebar-action-for]:focus]/custom-group:min-w-6 pointer-coarse:min-w-6"),
              )}
            >
              <span
                className={cn(
                  "font-normal tabular-nums text-sidebar-muted-foreground",
                  showActions &&
                    "group-hover/custom-group:invisible group-has-[[data-sidebar-action-for]:focus]/custom-group:invisible pointer-coarse:invisible",
                )}
              >
                {threads.length}
              </span>
            </span>
            <ChevronDownIcon
              aria-hidden
              className={cn(
                "size-3 shrink-0 text-sidebar-muted-foreground transition-transform",
                !expanded && "-rotate-90",
              )}
            />
          </button>
          {showActions ? (
            <span className="absolute inset-y-0 right-6 flex items-center gap-0.5 opacity-0 focus-within:opacity-100 group-hover/custom-group:opacity-100 pointer-coarse:opacity-100">
              {props.onNewThread ? (
                <SharedTooltipTrigger
                  render={
                    <Button
                      data-sidebar-action-for={rowId}
                      data-testid={`sidebar-custom-group-new-thread-${group.id}`}
                      size="icon-xs"
                      variant="ghost-muted"
                      aria-label={gt`New thread in ${{ group: group.name }}`}
                      onClick={() => props.onNewThread?.(group)}
                    />
                  }
                  label={gt`New thread in ${{ group: group.name }}`}
                >
                  <PlusIcon aria-hidden />
                </SharedTooltipTrigger>
              ) : null}
              <SharedTooltipTrigger
                render={
                  <Button
                    data-sidebar-action-for={rowId}
                    data-testid={`sidebar-custom-group-menu-${group.id}`}
                    size="icon-xs"
                    variant="ghost-muted"
                    aria-label={gt`Group options for ${{ group: group.name }}`}
                    onClick={(event) => {
                      const rect = event.currentTarget.getBoundingClientRect();
                      props.onContextMenu(
                        group,
                        { x: rect.left, y: rect.bottom + 4 },
                        contextMenuSourceOf(event),
                      );
                    }}
                  />
                }
                label={gt`Group options`}
              >
                <EllipsisIcon aria-hidden />
              </SharedTooltipTrigger>
            </span>
          ) : null}
        </>
      )}
    </li>
  );
});
