import { useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { resolveCustomGroupStatusDot } from "@t3tools/client-runtime/state/thread-groups";
import type { ContextMenuSource, SidebarThreadGroup } from "@t3tools/contracts";
import { ChevronDownIcon, FolderIcon } from "lucide-react";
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
  isDropTarget?: boolean;
  reorderDisabled?: boolean;
  isRenaming?: boolean;
  renamingName?: string;
  onToggle: (groupId: string) => void;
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
    isDropTarget,
    reorderDisabled,
    isRenaming,
    renamingName,
  } = props;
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

  return (
    <li
      ref={setNodeRef}
      data-thread-selection-safe
      data-testid={`sidebar-custom-group-header-${group.id}`}
      className={cn("relative mx-0.5 mt-1 h-8 list-none first:mt-0", isDragging && "z-20")}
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
        <button
          type="button"
          {...attributes}
          {...listeners}
          data-sidebar-row={sidebarCustomGroupRowId(group.id)}
          data-testid={`sidebar-custom-group-toggle-${group.id}`}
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
            "flex h-8 w-full cursor-pointer items-center gap-2 rounded-(--control-radius) px-2 text-left text-xs font-medium outline-none transition-colors hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70",
            isDragging
              ? "bg-sidebar-row-active text-sidebar-foreground shadow-sm ring-1 ring-inset ring-sidebar-border"
              : isDropTarget
                ? "bg-primary/10 text-primary ring-1 ring-inset ring-primary/40"
                : dragging
                  ? "text-sidebar-foreground/85"
                  : "text-sidebar-foreground/85",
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
          <span className="shrink-0 font-normal tabular-nums text-sidebar-muted-foreground">
            {threads.length}
          </span>
          <ChevronDownIcon
            aria-hidden
            className={cn(
              "size-3 shrink-0 text-sidebar-muted-foreground transition-transform",
              !expanded && "-rotate-90",
            )}
          />
        </button>
      )}
    </li>
  );
});
