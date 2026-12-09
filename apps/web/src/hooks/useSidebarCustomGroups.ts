import { useAtomValue } from "@effect/atom-react";
import {
  assignThreadsToSidebarGroup,
  createSidebarThreadGroup,
  deleteSidebarThreadGroup,
  moveSidebarThreadGroupTo,
  renameSidebarThreadGroup,
  reorderSidebarThreadGroup,
  sanitizeSidebarThreadGroupState,
  sidebarThreadGroupStatesEqual,
  ungroupAllThreadsInSidebarGroup,
  type SidebarThreadGroupState,
} from "@t3tools/client-runtime/state/sidebar-custom-groups";
import {
  AuthSettingsWriteScope,
  type EnvironmentId,
  type SidebarThreadGroup,
} from "@t3tools/contracts";
import { create } from "zustand";

import { usePrimaryEnvironmentId } from "~/state/environments";
import { primaryServerSettingsAtom, serverEnvironment } from "~/state/server";
import { readEnvironmentScope, useEnvironmentScope } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";
import { useUiStateStore } from "~/uiStateStore";

interface PendingCustomGroupWrite {
  readonly token: number;
  readonly environmentId: EnvironmentId;
  readonly baseServerState: SidebarThreadGroupState;
  readonly nextState: SidebarThreadGroupState;
  readonly inFlight: boolean;
}

interface CustomGroupSyncStoreState {
  readonly pending: PendingCustomGroupWrite | null;
  readonly fallbackEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly nextToken: number;
}

const useCustomGroupSyncStore = create<CustomGroupSyncStoreState>(() => ({
  pending: null,
  fallbackEnvironmentIds: new Set(),
  nextToken: 1,
}));

export function __resetSidebarCustomGroupSyncForTests(): void {
  useCustomGroupSyncStore.setState({
    pending: null,
    fallbackEnvironmentIds: new Set(),
    nextToken: 1,
  });
}

function hasCustomGroupEntries(state: SidebarThreadGroupState): boolean {
  return state.groups.length > 0 || Object.keys(state.assignments).length > 0;
}

export function resolveEffectiveSidebarCustomGroupState(input: {
  readonly primaryEnvironmentId: EnvironmentId | null;
  readonly serverState: SidebarThreadGroupState;
  readonly localState: SidebarThreadGroupState;
  readonly pending: PendingCustomGroupWrite | null;
  readonly fallbackEnvironmentIds: ReadonlySet<EnvironmentId>;
}): SidebarThreadGroupState {
  const { primaryEnvironmentId, serverState, localState, pending, fallbackEnvironmentIds } = input;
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
}

export function useSidebarCustomGroups() {
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  useEnvironmentScope(primaryEnvironmentId, AuthSettingsWriteScope);
  const primarySettings = useAtomValue(primaryServerSettingsAtom);
  const persistServerSettings = useAtomCommand(serverEnvironment.updateSettings, {
    label: "sidebar custom groups update",
    reportFailure: false,
  });
  const localGroups = useUiStateStore((state) => state.sidebarLocalThreadGroups);
  const localAssignments = useUiStateStore((state) => state.sidebarLocalThreadGroupAssignments);
  const expandedById = useUiStateStore((state) => state.sidebarCustomGroupExpandedById);
  const setGroupExpanded = useUiStateStore((state) => state.setSidebarCustomGroupExpanded);
  const setLocalState = useUiStateStore((state) => state.setSidebarLocalThreadGroupState);
  const pending = useCustomGroupSyncStore((state) => state.pending);
  const fallbackEnvironmentIds = useCustomGroupSyncStore((state) => state.fallbackEnvironmentIds);

  const serverState = sanitizeSidebarThreadGroupState({
    groups: primarySettings.sidebarThreadGroups,
    assignments: primarySettings.sidebarThreadGroupAssignments,
  });
  const localState = sanitizeSidebarThreadGroupState({
    groups: localGroups,
    assignments: localAssignments,
  });
  const state = resolveEffectiveSidebarCustomGroupState({
    primaryEnvironmentId,
    serverState,
    localState,
    pending,
    fallbackEnvironmentIds,
  });

  const commitState = (nextRaw: SidebarThreadGroupState) => {
    const nextState = sanitizeSidebarThreadGroupState(nextRaw);
    if (sidebarThreadGroupStatesEqual(state, nextState)) {
      return;
    }
    const canWritePrimary =
      primaryEnvironmentId !== null &&
      !useCustomGroupSyncStore.getState().fallbackEnvironmentIds.has(primaryEnvironmentId) &&
      readEnvironmentScope(primaryEnvironmentId, AuthSettingsWriteScope);
    if (!canWritePrimary || primaryEnvironmentId === null) {
      setLocalState(nextState);
      if (useCustomGroupSyncStore.getState().pending !== null) {
        useCustomGroupSyncStore.setState({ pending: null });
      }
      return;
    }
    const token = useCustomGroupSyncStore.getState().nextToken;
    useCustomGroupSyncStore.setState({
      nextToken: token + 1,
      pending: {
        token,
        environmentId: primaryEnvironmentId,
        baseServerState: serverState,
        nextState,
        inFlight: true,
      },
    });
    void persistServerSettings({
      environmentId: primaryEnvironmentId,
      input: {
        patch: {
          sidebarThreadGroups: [...nextState.groups],
          sidebarThreadGroupAssignments: { ...nextState.assignments },
        },
      },
    }).then((result) => {
      const currentSync = useCustomGroupSyncStore.getState();
      if (currentSync.pending?.token !== token) return;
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
        setLocalState({ groups: [], assignments: {} });
        useCustomGroupSyncStore.setState({
          pending: { ...currentSync.pending, inFlight: false },
        });
        return;
      }
      setLocalState(nextState);
      const nextFallback = new Set(currentSync.fallbackEnvironmentIds);
      nextFallback.add(primaryEnvironmentId);
      useCustomGroupSyncStore.setState({
        pending: null,
        fallbackEnvironmentIds: nextFallback,
      });
    });
  };

  const createGroup = (
    name: string,
    assignThreadKeys?: ReadonlyArray<string>,
  ): SidebarThreadGroup | null => {
    const created = createSidebarThreadGroup(state, { name, assignThreadKeys });
    if (created.group === null) return null;
    setGroupExpanded(created.group.id, true);
    commitState(created.state);
    return created.group;
  };

  const renameGroup = (groupId: string, name: string) => {
    commitState(renameSidebarThreadGroup(state, groupId, name));
  };

  const deleteGroup = (groupId: string) => {
    commitState(deleteSidebarThreadGroup(state, groupId));
  };

  const moveGroup = (groupId: string, direction: "up" | "down") => {
    commitState(reorderSidebarThreadGroup(state, groupId, direction));
  };

  const reorderGroup = (groupId: string, targetGroupId: string) => {
    commitState(moveSidebarThreadGroupTo(state, groupId, targetGroupId));
  };

  const assignThreads = (threadKeys: ReadonlyArray<string>, groupId: string | null) => {
    commitState(assignThreadsToSidebarGroup(state, threadKeys, groupId));
  };

  const ungroupAll = (groupId: string) => {
    commitState(ungroupAllThreadsInSidebarGroup(state, groupId));
  };

  const toggleGroupExpanded = (groupId: string) => {
    setGroupExpanded(groupId, expandedById[groupId] === false);
  };

  return {
    groups: state.groups,
    assignments: state.assignments,
    expandedById,
    createGroup,
    renameGroup,
    deleteGroup,
    moveGroup,
    reorderGroup,
    assignThreads,
    ungroupAll,
    setGroupExpanded,
    toggleGroupExpanded,
  };
}
