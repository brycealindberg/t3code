import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { ChevronDownIcon, FolderIcon, FolderPlusIcon } from "lucide-react";
import { memo } from "react";

import { cn } from "~/lib/utils";
import { type DraftId, useComposerDraftStore } from "../composerDraftStore";
import { useSidebarCustomGroups } from "../hooks/useSidebarCustomGroups";
import { ComposerControl } from "./chat/ComposerControl";
import { useComposerMenuProps } from "./chat/composerEventScope";
import { ComposerContextLabel } from "./ComposerContextLabel";
import { requestCustomGroupName } from "./sidebar/CustomGroupNameDialog";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  MenuTrigger,
} from "./ui/menu";
import { SharedTooltipTrigger } from "./ui/shared-tooltip";

const NO_GROUP_VALUE = "__none__";

interface BranchToolbarGroupSelectorProps {
  environmentId: EnvironmentId;
  threadId: ThreadId;
  draftId?: DraftId;
  isServerThread: boolean;
}

export const BranchToolbarGroupSelector = memo(function BranchToolbarGroupSelector({
  environmentId,
  threadId,
  draftId,
  isServerThread,
}: BranchToolbarGroupSelectorProps) {
  const gt = useGT();
  const composerFloatingLayerProps = useComposerMenuProps();
  const customGroups = useSidebarCustomGroups();
  const draftSidebarGroupId = useComposerDraftStore((state) =>
    draftId ? (state.draftThreadsByThreadKey[draftId]?.sidebarGroupId ?? null) : null,
  );
  const threadKey = scopedThreadKey(scopeThreadRef(environmentId, threadId));
  const rawSelectedGroupId = isServerThread
    ? (customGroups.assignments[threadKey] ?? null)
    : draftSidebarGroupId;
  const selectedGroup =
    rawSelectedGroupId !== null
      ? (customGroups.groups.find((group) => group.id === rawSelectedGroupId) ?? null)
      : null;

  const applyGroupId = (groupId: string | null) => {
    if (isServerThread) {
      customGroups.assignThreads([threadKey], groupId);
      return;
    }
    if (draftId) {
      useComposerDraftStore.getState().setDraftThreadContext(draftId, { sidebarGroupId: groupId });
    }
  };

  const handleCreateGroup = () => {
    void (async () => {
      const name = await requestCustomGroupName({ mode: "create" });
      if (!name) return;
      const created = customGroups.createGroup(name, isServerThread ? [threadKey] : undefined);
      if (created && !isServerThread && draftId) {
        useComposerDraftStore
          .getState()
          .setDraftThreadContext(draftId, { sidebarGroupId: created.id });
      }
    })();
  };

  const tooltipLabel = selectedGroup
    ? gt`Group: ${{ group: selectedGroup.name }}`
    : gt`Add to a group or create a new group`;

  return (
    <Menu modal={false}>
      <SharedTooltipTrigger
        render={
          <MenuTrigger
            render={
              <ComposerControl
                size="xs"
                data-composer-context-control
                data-testid="composer-group-selector"
                aria-label={tooltipLabel}
                className={cn("min-w-0 shrink", selectedGroup && "text-foreground")}
              />
            }
          />
        }
        label={tooltipLabel}
      >
        {selectedGroup ? (
          <FolderIcon className="size-3 shrink-0 text-primary" />
        ) : (
          <FolderPlusIcon className="size-3 shrink-0" />
        )}
        <ComposerContextLabel>
          {selectedGroup ? selectedGroup.name : <T>Add to group</T>}
        </ComposerContextLabel>
        <ChevronDownIcon className="size-3 shrink-0 opacity-60" data-composer-control-chevron />
      </SharedTooltipTrigger>
      <MenuPopup align="start" side="top" className="min-w-44" {...composerFloatingLayerProps}>
        <MenuGroup>
          <MenuGroupLabel>
            <T>Group</T>
          </MenuGroupLabel>
          {customGroups.groups.length > 0 ? (
            <>
              <MenuRadioGroup
                value={selectedGroup?.id ?? NO_GROUP_VALUE}
                onValueChange={(value) => applyGroupId(value === NO_GROUP_VALUE ? null : value)}
              >
                <MenuRadioItem value={NO_GROUP_VALUE} closeOnClick>
                  <T>No group</T>
                </MenuRadioItem>
                {customGroups.groups.map((group) => (
                  <MenuRadioItem key={group.id} value={group.id} closeOnClick>
                    <span className="truncate">{group.name}</span>
                  </MenuRadioItem>
                ))}
              </MenuRadioGroup>
              <MenuSeparator />
            </>
          ) : null}
          <MenuItem onClick={handleCreateGroup}>
            <FolderPlusIcon className="size-3.5" />
            <T>New group…</T>
          </MenuItem>
        </MenuGroup>
      </MenuPopup>
    </Menu>
  );
});
