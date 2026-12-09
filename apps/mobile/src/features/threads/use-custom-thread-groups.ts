import { useAtomValue } from "@effect/atom-react";
import {
  assignThreadsToSidebarGroup,
  createSidebarThreadGroup,
  deleteSidebarThreadGroup,
  normalizeSidebarThreadGroupName,
  renameSidebarThreadGroup,
  reorderSidebarThreadGroup,
  sanitizeSidebarThreadGroupState,
  sidebarThreadGroupStatesEqual,
  ungroupAllThreadsInSidebarGroup,
  type SidebarThreadGroupState,
} from "@t3tools/client-runtime/state/sidebar-custom-groups";
import {
  type EnvironmentId,
  type ServerSettings,
  type SidebarThreadGroup,
} from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { msg, useMessages } from "gt-react-native";
import { useMemo } from "react";

import * as Dialog from "../../components/ui/Dialog";
import { appAtomRegistry } from "../../state/atom-registry";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { savedConnectionsByIdAtom } from "../../state/use-remote-environment-registry";

interface PendingMobileCustomGroupWrite {
  readonly token: number;
  readonly environmentId: EnvironmentId;
  readonly baseServerState: SidebarThreadGroupState;
  readonly nextState: SidebarThreadGroupState;
  readonly inFlight: boolean;
}

interface MobileCustomGroupSyncState {
  readonly pending: PendingMobileCustomGroupWrite | null;
  readonly fallbackEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly nextToken: number;
}

const syncAtom = Atom.make<MobileCustomGroupSyncState>({
  pending: null,
  fallbackEnvironmentIds: new Set<EnvironmentId>(),
  nextToken: 1,
}).pipe(Atom.keepAlive);

const emptyServerSettingsAtom = Atom.make<ServerSettings | null>(null).pipe(Atom.keepAlive);

function hasCustomGroupEntries(state: SidebarThreadGroupState): boolean {
  return state.groups.length > 0 || Object.keys(state.assignments).length > 0;
}

// Only the first saved environment's id, so host reconnects don't re-render the list.
const primaryEnvironmentIdAtom = Atom.make((get): EnvironmentId | null => {
  const connections = Object.values(get(savedConnectionsByIdAtom));
  return connections[0]?.environmentId ?? null;
}).pipe(Atom.withLabel("mobile:custom-thread-groups-primary-environment"));

export function useMobileCustomThreadGroups() {
  const m = useMessages();
  const primaryEnvironmentId = useAtomValue(primaryEnvironmentIdAtom);

  const primarySettings = useAtomValue(
    primaryEnvironmentId === null
      ? emptyServerSettingsAtom
      : serverEnvironment.settingsValueAtom(primaryEnvironmentId),
  );
  const preferencesResult = useAtomValue(mobilePreferencesAtom);
  const syncState = useAtomValue(syncAtom);
  const savePreferences = useAtomCommand(saveMobilePreferences, { reportFailure: false });
  const updateServerSettings = useAtomCommand(serverEnvironment.updateSettings, {
    label: "mobile custom thread groups update",
    reportFailure: false,
  });

  const preferences = AsyncResult.isSuccess(preferencesResult) ? preferencesResult.value : {};
  const expandedById = preferences.threadListCustomGroupExpandedById ?? {};

  const serverState = useMemo(
    () =>
      sanitizeSidebarThreadGroupState({
        groups: primarySettings?.sidebarThreadGroups,
        assignments: primarySettings?.sidebarThreadGroupAssignments,
      }),
    [primarySettings?.sidebarThreadGroups, primarySettings?.sidebarThreadGroupAssignments],
  );
  const localState = useMemo(
    () =>
      sanitizeSidebarThreadGroupState({
        groups: preferences.threadListLocalCustomGroups,
        assignments: preferences.threadListLocalCustomGroupAssignments,
      }),
    [preferences.threadListLocalCustomGroups, preferences.threadListLocalCustomGroupAssignments],
  );

  const effectiveState = useMemo<SidebarThreadGroupState>(() => {
    const { pending, fallbackEnvironmentIds } = syncState;
    if (
      pending !== null &&
      primaryEnvironmentId !== null &&
      pending.environmentId === primaryEnvironmentId
    ) {
      if (pending.inFlight) {
        return pending.nextState;
      }
      if (
        !sidebarThreadGroupStatesEqual(serverState, pending.nextState) &&
        sidebarThreadGroupStatesEqual(serverState, pending.baseServerState)
      ) {
        return pending.nextState;
      }
    }
    if (primaryEnvironmentId === null || fallbackEnvironmentIds.has(primaryEnvironmentId)) {
      return localState;
    }
    if (hasCustomGroupEntries(serverState)) {
      return serverState;
    }
    if (hasCustomGroupEntries(localState)) {
      return localState;
    }
    return serverState;
  }, [localState, primaryEnvironmentId, serverState, syncState]);

  const persistLocal = (nextState: SidebarThreadGroupState) => {
    void savePreferences({
      threadListLocalCustomGroups: nextState.groups,
      threadListLocalCustomGroupAssignments: nextState.assignments,
    });
  };

  const commitState = (nextRaw: SidebarThreadGroupState) => {
    const nextState = sanitizeSidebarThreadGroupState(nextRaw);
    if (sidebarThreadGroupStatesEqual(effectiveState, nextState)) {
      return;
    }
    const currentSync = appAtomRegistry.get(syncAtom);
    if (
      primaryEnvironmentId === null ||
      currentSync.fallbackEnvironmentIds.has(primaryEnvironmentId)
    ) {
      persistLocal(nextState);
      if (currentSync.pending !== null) {
        appAtomRegistry.set(syncAtom, { ...currentSync, pending: null });
      }
      return;
    }
    const token = currentSync.nextToken;
    appAtomRegistry.set(syncAtom, {
      ...currentSync,
      nextToken: token + 1,
      pending: {
        token,
        environmentId: primaryEnvironmentId,
        baseServerState: serverState,
        nextState,
        inFlight: true,
      },
    });
    void updateServerSettings({
      environmentId: primaryEnvironmentId,
      input: {
        patch: {
          sidebarThreadGroups: [...nextState.groups],
          sidebarThreadGroupAssignments: { ...nextState.assignments },
        },
      },
    }).then((result) => {
      const latestSync = appAtomRegistry.get(syncAtom);
      if (latestSync.pending?.token !== token) return;
      const accepted =
        result._tag === "Success" &&
        sidebarThreadGroupStatesEqual(
          sanitizeSidebarThreadGroupState({
            groups: result.value.sidebarThreadGroups,
            assignments: result.value.sidebarThreadGroupAssignments,
          }),
          nextState,
        );
      if (accepted) {
        persistLocal({ groups: [], assignments: {} });
        appAtomRegistry.set(syncAtom, {
          ...latestSync,
          pending: { ...latestSync.pending, inFlight: false },
        });
        return;
      }
      persistLocal(nextState);
      const nextFallback = new Set(latestSync.fallbackEnvironmentIds);
      nextFallback.add(primaryEnvironmentId);
      appAtomRegistry.set(syncAtom, {
        ...latestSync,
        pending: null,
        fallbackEnvironmentIds: nextFallback,
      });
    });
  };

  const setGroupExpanded = (groupId: string, expanded: boolean) => {
    void savePreferences({
      transform: (current) => ({
        threadListCustomGroupExpandedById: {
          ...current.threadListCustomGroupExpandedById,
          [groupId]: expanded,
        },
      }),
    });
  };

  const toggleGroupExpanded = (groupId: string) => {
    setGroupExpanded(groupId, expandedById[groupId] === false);
  };

  const createGroup = (
    name: string,
    assignThreadKeys?: ReadonlyArray<string>,
  ): SidebarThreadGroup | null => {
    const created = createSidebarThreadGroup(effectiveState, { name, assignThreadKeys });
    if (created.group === null) return null;
    setGroupExpanded(created.group.id, true);
    commitState(created.state);
    return created.group;
  };

  const renameGroup = (groupId: string, name: string) => {
    commitState(renameSidebarThreadGroup(effectiveState, groupId, name));
  };

  const deleteGroup = (groupId: string) => {
    commitState(deleteSidebarThreadGroup(effectiveState, groupId));
  };

  const moveGroup = (groupId: string, direction: "up" | "down") => {
    commitState(reorderSidebarThreadGroup(effectiveState, groupId, direction));
  };

  const assignThread = (threadKey: string, groupId: string | null) => {
    commitState(assignThreadsToSidebarGroup(effectiveState, [threadKey], groupId));
  };

  const ungroupAll = (groupId: string) => {
    commitState(ungroupAllThreadsInSidebarGroup(effectiveState, groupId));
  };

  const promptCreateGroup = (assignThreadKeys?: ReadonlyArray<string>) => {
    Dialog.prompt({
      title: m(msg("New group")),
      initialValue: "",
      confirmText: m(msg({ context: "verb, confirms creating a thread group" })`Create`),
      onConfirm: (value) => {
        const normalized = normalizeSidebarThreadGroupName(value);
        if (normalized === null) {
          Dialog.alert(m(msg("Could not create group")), m(msg("Group name cannot be empty.")));
          return;
        }
        createGroup(normalized, assignThreadKeys);
      },
    });
  };

  const promptRenameGroup = (group: SidebarThreadGroup) => {
    Dialog.prompt({
      title: m(msg("Rename group")),
      initialValue: group.name,
      confirmText: m(msg({ context: "verb, confirms renaming a thread group" })`Rename`),
      onConfirm: (value) => {
        const normalized = normalizeSidebarThreadGroupName(value);
        if (normalized === null) {
          Dialog.alert(m(msg("Could not rename group")), m(msg("Group name cannot be empty.")));
          return;
        }
        renameGroup(group.id, normalized);
      },
    });
  };

  return {
    groups: effectiveState.groups,
    assignments: effectiveState.assignments,
    expandedById,
    toggleGroupExpanded,
    createGroup,
    renameGroup,
    deleteGroup,
    moveGroup,
    assignThread,
    ungroupAll,
    promptCreateGroup,
    promptRenameGroup,
  };
}
