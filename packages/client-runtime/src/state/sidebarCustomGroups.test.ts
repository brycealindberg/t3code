import { EnvironmentId, ProjectId, ProviderInstanceId, RunId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  assignThreadsToSidebarGroup,
  createSidebarThreadGroup,
  deleteSidebarThreadGroup,
  moveSidebarThreadGroupTo,
  reorderSidebarThreadGroup,
  renameSidebarThreadGroup,
  resolveCustomGroupStatusDot,
  sanitizeSidebarThreadGroupState,
  sortCustomGroupThreads,
  ungroupAllThreadsInSidebarGroup,
  type SidebarThreadGroupState,
} from "./sidebarCustomGroups.ts";
import { partitionThreadList, type PartitionableThread } from "./threadList.ts";

const NOW = "2026-04-10T12:00:00.000Z";
const ENV_A = EnvironmentId.make("env-a");
const ENV_B = EnvironmentId.make("env-b");
const PROJ_1 = ProjectId.make("proj-1");

function makeRuntime(
  overrides: Partial<NonNullable<PartitionableThread["runtime"]>> = {},
): NonNullable<PartitionableThread["runtime"]> {
  return {
    status: "running",
    activeRunId: null,
    providerInstanceId: ProviderInstanceId.make("codex"),
    providerName: "Codex",
    lastError: null,
    updatedAt: "2026-04-10T11:00:00.000Z",
    ...overrides,
  };
}

function makeRun(
  overrides: Partial<NonNullable<PartitionableThread["latestRun"]>> = {},
): NonNullable<PartitionableThread["latestRun"]> {
  return {
    runId: RunId.make("run-1"),
    status: "completed",
    requestedAt: "2026-04-10T10:55:00.000Z",
    startedAt: "2026-04-10T10:56:00.000Z",
    completedAt: "2026-04-10T11:00:00.000Z",
    assistantMessageId: null,
    ...overrides,
  };
}

function makeThread(id: string, overrides: Partial<PartitionableThread> = {}): PartitionableThread {
  const threadId = ThreadId.make(id);
  return {
    id: threadId,
    environmentId: ENV_A,
    projectId: PROJ_1,
    archivedAt: null,
    createdAt: "2026-04-10T09:00:00.000Z",
    updatedAt: "2026-04-10T11:00:00.000Z",
    handoff: null,
    hasActionableProposedPlan: false,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    interactionMode: "default",
    latestRun: null,
    latestUserAuthoredMessageAt: null,
    latestUserMessageAt: null,
    lineage: {
      rootThreadId: threadId,
      parentThreadId: null,
      relationshipToParent: null,
    },
    pendingGuestMessageCount: 0,
    pendingSubagentRequest: null,
    pendingUserInputAt: null,
    pinOrderKey: null,
    pinnedAt: null,
    remoteWorking: false,
    runtime: null,
    settledAt: null,
    settledOverride: null,
    snoozedAt: null,
    snoozedUntil: null,
    unsettledAt: null,
    activeOrderKey: null,
    ...overrides,
  };
}

describe("day-one breaker: custom group working retention, sorting, settle round-trip, and safe delete", () => {
  it("keeps cross-environment Working and Needs attention threads in their custom group, sorts attention above working, survives settle/unsettle, and ungroups cleanly on delete", () => {
    const empty: SidebarThreadGroupState = { groups: [], assignments: {} };
    const created = createSidebarThreadGroup(empty, { id: "grp-1", name: "Launch" });
    expect(created.group).toEqual({ id: "grp-1", name: "Launch" });

    const workingEnvA = makeThread("working-a", {
      environmentId: ENV_A,
      runtime: makeRuntime({ status: "running" }),
      updatedAt: "2026-04-10T11:55:00.000Z",
    });
    const attentionEnvB = makeThread("attention-b", {
      environmentId: ENV_B,
      hasPendingApprovals: true,
      updatedAt: "2026-04-10T11:10:00.000Z",
    });
    const ungroupedWorking = makeThread("working-other", {
      environmentId: ENV_A,
      runtime: makeRuntime({ status: "running" }),
    });

    const assigned = assignThreadsToSidebarGroup(
      created.state,
      [`${ENV_A}:working-a`, `${ENV_B}:attention-b`],
      "grp-1",
    );

    const partitioned = partitionThreadList({
      threads: [workingEnvA, attentionEnvB, ungroupedWorking],
      now: NOW,
      workingShelfEnabled: true,
      customGroups: assigned.groups,
      threadGroupByThreadKey: assigned.assignments,
    });

    expect(partitioned.customGroupSections).toHaveLength(1);
    expect(partitioned.customGroupSections[0]!.threads.map((t) => t.id)).toEqual([
      "attention-b",
      "working-a",
    ]);
    expect(partitioned.workingThreads.map((t) => t.id)).toEqual(["working-other"]);
    expect(partitioned.activeThreads).toEqual([]);
    expect(partitioned.searchableThreads.map((t) => t.id)).toEqual([
      "attention-b",
      "working-a",
      "working-other",
    ]);

    const settledAttention = makeThread("attention-b", {
      environmentId: ENV_B,
      hasPendingApprovals: true,
      settledOverride: "settled",
      settledAt: "2026-04-10T11:58:00.000Z",
    });
    const whileSettled = partitionThreadList({
      threads: [workingEnvA, settledAttention],
      now: NOW,
      workingShelfEnabled: true,
      customGroups: assigned.groups,
      threadGroupByThreadKey: assigned.assignments,
    });
    expect(whileSettled.settledThreads.map((t) => t.id)).toEqual(["attention-b"]);
    expect(whileSettled.customGroupSections[0]!.threads.map((t) => t.id)).toEqual(["working-a"]);

    const unsettledAttention = makeThread("attention-b", {
      environmentId: ENV_B,
      hasPendingApprovals: true,
      settledOverride: "active",
      unsettledAt: "2026-04-10T11:59:00.000Z",
    });
    const afterUnsettle = partitionThreadList({
      threads: [workingEnvA, unsettledAttention],
      now: NOW,
      workingShelfEnabled: true,
      customGroups: assigned.groups,
      threadGroupByThreadKey: assigned.assignments,
    });
    expect(afterUnsettle.settledThreads).toEqual([]);
    expect(afterUnsettle.customGroupSections[0]!.threads.map((t) => t.id)).toEqual([
      "attention-b",
      "working-a",
    ]);

    const afterDelete = deleteSidebarThreadGroup(assigned, "grp-1");
    expect(afterDelete.groups).toEqual([]);
    expect(afterDelete.assignments).toEqual({});

    const ungroupedPartition = partitionThreadList({
      threads: [workingEnvA, unsettledAttention],
      now: NOW,
      workingShelfEnabled: true,
      customGroups: afterDelete.groups,
      threadGroupByThreadKey: afterDelete.assignments,
    });
    expect(ungroupedPartition.customGroupSections).toEqual([]);
    expect(ungroupedPartition.activeThreads.map((t) => t.id)).toEqual(["attention-b"]);
    expect(ungroupedPartition.workingThreads.map((t) => t.id)).toEqual(["working-a"]);
    expect(ungroupedPartition.searchableThreads).toHaveLength(2);
  });
});

describe("sidebar thread group CRUD and sorting", () => {
  it("creates, renames, reorders, moves between groups, ungroups, and deletes without duplicates", () => {
    const initial: SidebarThreadGroupState = { groups: [], assignments: {} };
    const first = createSidebarThreadGroup(initial, {
      id: "g1",
      name: "  Alpha  ",
      assignThreadKeys: ["env-a:t1"],
    });
    const second = createSidebarThreadGroup(first.state, {
      id: "g2",
      name: "Beta",
    });
    expect(second.state.groups).toEqual([
      { id: "g1", name: "Alpha" },
      { id: "g2", name: "Beta" },
    ]);
    expect(second.state.assignments).toEqual({ "env-a:t1": "g1" });

    const moved = assignThreadsToSidebarGroup(second.state, ["env-a:t1", "env-b:t2"], "g2");
    expect(moved.assignments).toEqual({ "env-a:t1": "g2", "env-b:t2": "g2" });

    const renamed = renameSidebarThreadGroup(moved, "g2", "Urgent 🔥");
    expect(renamed.groups[1]).toEqual({ id: "g2", name: "Urgent 🔥" });

    const reordered = reorderSidebarThreadGroup(renamed, "g2", "up");
    expect(reordered.groups.map((g) => g.id)).toEqual(["g2", "g1"]);

    const ungrouped = ungroupAllThreadsInSidebarGroup(reordered, "g2");
    expect(ungrouped.assignments).toEqual({});
    expect(ungrouped.groups).toHaveLength(2);
  });

  it("sorts intra-group threads as attention -> failed -> done -> idle -> waiting -> working", () => {
    const working = makeThread("working", {
      runtime: makeRuntime({ status: "running" }),
      updatedAt: "2026-04-10T11:59:00.000Z",
    });
    const waiting = makeThread("waiting", {
      runtime: makeRuntime({ status: "idle" }),
      updatedAt: "2026-04-10T11:58:00.000Z",
    });
    const idle = makeThread("idle", {
      latestRun: makeRun({ status: "completed", completedAt: "2026-04-10T11:57:00.000Z" }),
      lastVisitedAt: "2026-04-10T11:58:00.000Z",
    });
    const done = makeThread("done", {
      latestRun: makeRun({ status: "completed", completedAt: "2026-04-10T11:50:00.000Z" }),
      lastVisitedAt: "2026-04-10T11:00:00.000Z",
    });
    const failed = makeThread("failed", {
      runtime: makeRuntime({ status: "failed", lastError: "err" }),
      latestRun: makeRun({ status: "failed", completedAt: "2026-04-10T11:40:00.000Z" }),
    });
    const attention = makeThread("attention", {
      hasPendingUserInput: true,
      updatedAt: "2026-04-10T11:00:00.000Z",
    });

    const sorted = sortCustomGroupThreads([working, waiting, idle, done, failed, attention], {
      now: NOW,
    });
    expect(sorted.map((t) => t.id)).toEqual([
      "attention",
      "failed",
      "done",
      "idle",
      "waiting",
      "working",
    ]);
  });

  it("computes collapsed group status dot precedence and sanitizes dangling assignments", () => {
    const working = makeThread("w", { runtime: makeRuntime({ status: "running" }) });
    const done = makeThread("d", {
      latestRun: makeRun({ status: "completed", completedAt: "2026-04-10T11:30:00.000Z" }),
      lastVisitedAt: "2026-04-10T11:00:00.000Z",
    });
    const failed = makeThread("f", {
      runtime: makeRuntime({ status: "failed" }),
      latestRun: makeRun({ status: "failed", completedAt: "2026-04-10T11:30:00.000Z" }),
    });
    const attention = makeThread("a", { hasPendingApprovals: true });

    expect(resolveCustomGroupStatusDot([working], { now: NOW })).toBe("working");
    expect(resolveCustomGroupStatusDot([working, done], { now: NOW })).toBe("unread");
    expect(resolveCustomGroupStatusDot([working, done, failed], { now: NOW })).toBe("failed");
    expect(resolveCustomGroupStatusDot([working, done, failed, attention], { now: NOW })).toBe(
      "attention",
    );

    const sanitized = sanitizeSidebarThreadGroupState({
      groups: [
        { id: "g1", name: "Valid" },
        { id: "g1", name: "Duplicate" },
        { id: " ", name: "Bad id" },
        { id: "g2", name: "   " },
      ],
      assignments: {
        "env-a:t1": "g1",
        "env-a:t2": "missing",
      },
    });
    expect(sanitized).toEqual({
      groups: [{ id: "g1", name: "Valid" }],
      assignments: { "env-a:t1": "g1" },
    });

    const multi: SidebarThreadGroupState = {
      groups: [
        { id: "g1", name: "First" },
        { id: "g2", name: "Second" },
        { id: "g3", name: "Third" },
      ],
      assignments: {},
    };
    expect(moveSidebarThreadGroupTo(multi, "g1", "g3").groups.map((g) => g.id)).toEqual([
      "g2",
      "g3",
      "g1",
    ]);
    expect(moveSidebarThreadGroupTo(multi, "g3", "g1").groups.map((g) => g.id)).toEqual([
      "g3",
      "g1",
      "g2",
    ]);
  });
});
