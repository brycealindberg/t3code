import {
  MAX_SIDEBAR_THREAD_GROUPS,
  MAX_SIDEBAR_THREAD_GROUP_NAME_LENGTH,
  type SidebarThreadGroup,
} from "@t3tools/contracts";

import { scopeThreadRef, scopedThreadKey } from "../environment/scoped.ts";
import type { EnvironmentThreadShell } from "./models.ts";
import { toSortableTimestamp } from "./threadSort.ts";
import {
  hasUnseenCompletion,
  resolveEffectiveThreadLastVisitedAt,
  resolveThreadListRowStatus,
  resolveThreadStatusBucket,
  type ThreadStatusBucketInput,
  type ThreadStatusFilterBucket,
} from "./threadStatus.ts";

const SIDEBAR_CUSTOM_GROUP_SECTION_PREFIX = "custom-group:" as const;

export type SidebarCustomGroupSection = `${typeof SIDEBAR_CUSTOM_GROUP_SECTION_PREFIX}${string}`;

export interface SidebarThreadGroupState {
  readonly groups: ReadonlyArray<SidebarThreadGroup>;
  readonly assignments: Readonly<Record<string, string>>;
}

export type CustomGroupStatusDot = "attention" | "failed" | "unread" | "working" | null;

export function sidebarCustomGroupSection(groupId: string): SidebarCustomGroupSection {
  return `${SIDEBAR_CUSTOM_GROUP_SECTION_PREFIX}${groupId}`;
}

export function customGroupIdFromSection(section: string): string | null {
  if (!section.startsWith(SIDEBAR_CUSTOM_GROUP_SECTION_PREFIX)) return null;
  const groupId = section.slice(SIDEBAR_CUSTOM_GROUP_SECTION_PREFIX.length);
  return groupId.length > 0 ? groupId : null;
}

export function normalizeSidebarThreadGroupName(rawName: string): string | null {
  const trimmed = rawName.trim();
  if (trimmed.length === 0) return null;
  return trimmed.slice(0, MAX_SIDEBAR_THREAD_GROUP_NAME_LENGTH).trim() || null;
}

function generateSidebarThreadGroupId(existingIds: ReadonlySet<string>): string {
  if (
    typeof globalThis.crypto !== "undefined" &&
    typeof globalThis.crypto.getRandomValues === "function"
  ) {
    const bytes = new Uint8Array(8);
    globalThis.crypto.getRandomValues(bytes);
    const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
    const candidate = `grp-${hex}`;
    if (!existingIds.has(candidate)) {
      return candidate;
    }
  }
  let suffix = existingIds.size + 1;
  while (existingIds.has(`grp-${suffix}`)) {
    suffix += 1;
  }
  return `grp-${suffix}`;
}

export function sanitizeSidebarThreadGroupState(input: {
  readonly groups: unknown;
  readonly assignments: unknown;
}): SidebarThreadGroupState {
  const groups: SidebarThreadGroup[] = [];
  const seenIds = new Set<string>();
  if (Array.isArray(input.groups)) {
    for (const candidate of input.groups) {
      if (groups.length >= MAX_SIDEBAR_THREAD_GROUPS) break;
      if (typeof candidate !== "object" || candidate === null) continue;
      const rawId = (candidate as { readonly id?: unknown }).id;
      const rawName = (candidate as { readonly name?: unknown }).name;
      if (typeof rawId !== "string" || typeof rawName !== "string") continue;
      const id = rawId.trim().slice(0, 64);
      const name = normalizeSidebarThreadGroupName(rawName);
      if (id.length === 0 || name === null || seenIds.has(id)) continue;
      seenIds.add(id);
      groups.push({ id, name });
    }
  }
  const assignments: Record<string, string> = {};
  if (
    typeof input.assignments === "object" &&
    input.assignments !== null &&
    !Array.isArray(input.assignments)
  ) {
    for (const [threadKey, rawGroupId] of Object.entries(input.assignments)) {
      const normalizedKey = threadKey.trim();
      if (normalizedKey.length === 0 || typeof rawGroupId !== "string") continue;
      const groupId = rawGroupId.trim();
      if (!seenIds.has(groupId)) continue;
      assignments[normalizedKey] = groupId;
    }
  }
  return { groups, assignments };
}

export function createSidebarThreadGroup(
  state: SidebarThreadGroupState,
  input: {
    readonly id?: string | undefined;
    readonly name: string;
    readonly assignThreadKeys?: ReadonlyArray<string> | undefined;
  },
): { readonly state: SidebarThreadGroupState; readonly group: SidebarThreadGroup | null } {
  const name = normalizeSidebarThreadGroupName(input.name);
  if (name === null || state.groups.length >= MAX_SIDEBAR_THREAD_GROUPS) {
    return { state, group: null };
  }
  const existingIds = new Set(state.groups.map((group) => group.id));
  const candidateId = input.id?.trim().slice(0, 64);
  const id =
    candidateId && candidateId.length > 0 && !existingIds.has(candidateId)
      ? candidateId
      : generateSidebarThreadGroupId(existingIds);
  const group: SidebarThreadGroup = { id, name };
  const nextAssignments = { ...state.assignments };
  for (const threadKey of input.assignThreadKeys ?? []) {
    const trimmed = threadKey.trim();
    if (trimmed.length > 0) {
      nextAssignments[trimmed] = id;
    }
  }
  return {
    group,
    state: {
      groups: [...state.groups, group],
      assignments: nextAssignments,
    },
  };
}

export function renameSidebarThreadGroup(
  state: SidebarThreadGroupState,
  groupId: string,
  rawName: string,
): SidebarThreadGroupState {
  const name = normalizeSidebarThreadGroupName(rawName);
  if (name === null) return state;
  let changed = false;
  const groups = state.groups.map((group) => {
    if (group.id !== groupId || group.name === name) return group;
    changed = true;
    return { ...group, name };
  });
  return changed ? { ...state, groups } : state;
}

export function deleteSidebarThreadGroup(
  state: SidebarThreadGroupState,
  groupId: string,
): SidebarThreadGroupState {
  const groups = state.groups.filter((group) => group.id !== groupId);
  if (groups.length === state.groups.length) return state;
  const assignments = Object.fromEntries(
    Object.entries(state.assignments).filter(([, assignedId]) => assignedId !== groupId),
  );
  return { groups, assignments };
}

export function reorderSidebarThreadGroup(
  state: SidebarThreadGroupState,
  groupId: string,
  direction: "up" | "down",
): SidebarThreadGroupState {
  const index = state.groups.findIndex((group) => group.id === groupId);
  if (index === -1) return state;
  const targetIndex = direction === "up" ? index - 1 : index + 1;
  if (targetIndex < 0 || targetIndex >= state.groups.length) return state;
  const groups = [...state.groups];
  const [moved] = groups.splice(index, 1);
  if (!moved) return state;
  groups.splice(targetIndex, 0, moved);
  return { ...state, groups };
}

export function moveSidebarThreadGroupTo(
  state: SidebarThreadGroupState,
  groupId: string,
  targetGroupId: string,
): SidebarThreadGroupState {
  if (groupId === targetGroupId) return state;
  const fromIndex = state.groups.findIndex((group) => group.id === groupId);
  const toIndex = state.groups.findIndex((group) => group.id === targetGroupId);
  if (fromIndex === -1 || toIndex === -1) return state;
  const groups = [...state.groups];
  const [moved] = groups.splice(fromIndex, 1);
  if (!moved) return state;
  groups.splice(toIndex, 0, moved);
  return { ...state, groups };
}

export function assignThreadsToSidebarGroup(
  state: SidebarThreadGroupState,
  threadKeys: ReadonlyArray<string>,
  groupId: string | null,
): SidebarThreadGroupState {
  if (threadKeys.length === 0) return state;
  if (groupId !== null && !state.groups.some((group) => group.id === groupId)) {
    return state;
  }
  const nextAssignments = { ...state.assignments };
  let changed = false;
  for (const rawKey of threadKeys) {
    const threadKey = rawKey.trim();
    if (threadKey.length === 0) continue;
    if (groupId === null) {
      if (Object.hasOwn(nextAssignments, threadKey)) {
        delete nextAssignments[threadKey];
        changed = true;
      }
    } else if (nextAssignments[threadKey] !== groupId) {
      nextAssignments[threadKey] = groupId;
      changed = true;
    }
  }
  return changed ? { ...state, assignments: nextAssignments } : state;
}

export function ungroupAllThreadsInSidebarGroup(
  state: SidebarThreadGroupState,
  groupId: string,
): SidebarThreadGroupState {
  let changed = false;
  const assignments: Record<string, string> = {};
  for (const [threadKey, assignedId] of Object.entries(state.assignments)) {
    if (assignedId === groupId) {
      changed = true;
      continue;
    }
    assignments[threadKey] = assignedId;
  }
  return changed ? { ...state, assignments } : state;
}

export function sidebarThreadGroupStatesEqual(
  left: SidebarThreadGroupState,
  right: SidebarThreadGroupState,
): boolean {
  if (left.groups.length !== right.groups.length) return false;
  for (let index = 0; index < left.groups.length; index += 1) {
    if (
      left.groups[index]?.id !== right.groups[index]?.id ||
      left.groups[index]?.name !== right.groups[index]?.name
    ) {
      return false;
    }
  }
  const leftKeys = Object.keys(left.assignments);
  const rightKeys = Object.keys(right.assignments);
  if (leftKeys.length !== rightKeys.length) return false;
  for (const key of leftKeys) {
    if (left.assignments[key] !== right.assignments[key]) return false;
  }
  return true;
}

export type SortableCustomGroupThread = ThreadStatusBucketInput &
  Pick<
    EnvironmentThreadShell,
    "environmentId" | "id" | "createdAt" | "updatedAt" | "unsettledAt" | "latestRun"
  >;

const CUSTOM_GROUP_BUCKET_RANK: Record<ThreadStatusFilterBucket, number> = {
  attention: 0,
  failed: 1,
  done: 2,
  idle: 3,
  waiting: 4,
  working: 5,
};

export interface SortCustomGroupThreadsOptions<T extends SortableCustomGroupThread> {
  readonly now: string;
  readonly lastVisitedAtByThreadKey?: Readonly<Record<string, string>> | undefined;
  readonly includeSeenFailures?: boolean | undefined;
  readonly isWorking?: ((thread: T) => boolean) | undefined;
  readonly inboxReturnAt?: ((thread: T) => number | undefined) | undefined;
}

export function sortCustomGroupThreads<T extends SortableCustomGroupThread>(
  threads: readonly T[],
  options: SortCustomGroupThreadsOptions<T>,
): T[] {
  if (threads.length <= 1) return [...threads];
  const metadata = new Map<T, { readonly rank: number; readonly timestamp: number }>();
  for (const thread of threads) {
    const key = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
    const lastVisitedAt = resolveEffectiveThreadLastVisitedAt(
      thread.lastVisitedAt,
      options.lastVisitedAtByThreadKey?.[key],
    );
    let bucket = resolveThreadStatusBucket({
      thread,
      lastVisitedAt: lastVisitedAt ?? null,
      now: options.now,
      includeSeenFailures: options.includeSeenFailures ?? true,
    });
    if (
      options.isWorking?.(thread) === true &&
      bucket !== "attention" &&
      bucket !== "failed" &&
      bucket !== "waiting"
    ) {
      bucket = "working";
    }
    const timestamp = Math.max(
      toSortableTimestamp(thread.createdAt) ?? 0,
      toSortableTimestamp(thread.updatedAt) ?? 0,
      toSortableTimestamp(thread.unsettledAt ?? undefined) ?? 0,
      toSortableTimestamp(thread.latestRun?.requestedAt ?? undefined) ?? 0,
      toSortableTimestamp(thread.latestRun?.completedAt ?? undefined) ?? 0,
      options.inboxReturnAt?.(thread) ?? 0,
    );
    metadata.set(thread, {
      rank: CUSTOM_GROUP_BUCKET_RANK[bucket],
      timestamp,
    });
  }
  return [...threads].sort((left, right) => {
    const leftMeta = metadata.get(left)!;
    const rightMeta = metadata.get(right)!;
    return (
      leftMeta.rank - rightMeta.rank ||
      rightMeta.timestamp - leftMeta.timestamp ||
      left.id.localeCompare(right.id) ||
      left.environmentId.localeCompare(right.environmentId)
    );
  });
}

export function resolveCustomGroupStatusDot<
  T extends ThreadStatusBucketInput & Pick<EnvironmentThreadShell, "environmentId" | "id">,
>(
  threads: readonly T[],
  options: {
    readonly lastVisitedAtByThreadKey?: Readonly<Record<string, string>> | undefined;
    readonly now: string;
  },
): CustomGroupStatusDot {
  let hasFailed = false;
  let hasUnread = false;
  let hasWorking = false;
  for (const thread of threads) {
    const key = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
    const lastVisitedAt = resolveEffectiveThreadLastVisitedAt(
      thread.lastVisitedAt,
      options.lastVisitedAtByThreadKey?.[key],
    );
    const bucket = resolveThreadStatusBucket({
      thread,
      lastVisitedAt: lastVisitedAt ?? null,
      now: options.now,
      includeSeenFailures: false,
    });
    if (bucket === "attention") return "attention";
    const rowStatus = resolveThreadListRowStatus({ ...thread, lastVisitedAt });
    if (rowStatus === "limited") return "attention";
    if (rowStatus === "failed") hasFailed = true;
    else if (rowStatus === "ready" && hasUnseenCompletion({ ...thread, lastVisitedAt })) {
      hasUnread = true;
    } else if (rowStatus === "working" || rowStatus === "preparing") {
      hasWorking = true;
    }
  }
  if (hasFailed) return "failed";
  if (hasUnread) return "unread";
  if (hasWorking) return "working";
  return null;
}
