import { EnvironmentId, ProjectId, ProviderInstanceId, RunId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  countThreadsByStatusBucket,
  filterThreadsByStatusBuckets,
  filterVisibleThreadListThreads,
  partitionThreadList,
  type PartitionableThread,
} from "./threadList.ts";
import type { ThreadStatusFilterBucket } from "./threadStatus.ts";

const NOW = "2026-04-10T12:00:00.000Z";
const ENV_A = EnvironmentId.make("env-a");
const ENV_B = EnvironmentId.make("env-b");
const PROJ_1 = ProjectId.make("proj-1");
const PROJ_2 = ProjectId.make("proj-2");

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

describe("filterVisibleThreadListThreads with scopedEnvironmentIds", () => {
  it("filters by multi-select environment ids while treating empty or null as all", () => {
    const a = makeThread("a", { environmentId: ENV_A, projectId: PROJ_1 });
    const b = makeThread("b", { environmentId: ENV_B, projectId: PROJ_2 });

    expect(
      filterVisibleThreadListThreads([a, b], { scopedEnvironmentIds: new Set([ENV_B]) }).map(
        (t) => t.id,
      ),
    ).toEqual(["b"]);
    expect(
      filterVisibleThreadListThreads([a, b], { scopedEnvironmentIds: new Set() }).map((t) => t.id),
    ).toEqual(["a", "b"]);
    expect(
      filterVisibleThreadListThreads([a, b], {
        scopedEnvironmentIds: new Set([ENV_A, ENV_B]),
        scopedProjectKeys: new Set([`${ENV_A}:${PROJ_1}`]),
      }).map((t) => t.id),
    ).toEqual(["a"]);
  });
});

describe("filterThreadsByStatusBuckets and countThreadsByStatusBucket", () => {
  const working = makeThread("working", { runtime: makeRuntime({ status: "running" }) });
  const attention = makeThread("attention", { hasPendingApprovals: true });
  const done = makeThread("done", {
    latestRun: makeRun({ status: "completed", completedAt: "2026-04-10T11:00:00.000Z" }),
    lastVisitedAt: "2026-04-10T10:00:00.000Z",
  });
  const seenFailed = makeThread("failed", {
    runtime: makeRuntime({ status: "failed", lastError: "boom" }),
    latestRun: makeRun({ status: "failed", completedAt: "2026-04-10T11:00:00.000Z" }),
    lastVisitedAt: "2026-04-10T11:30:00.000Z",
  });
  const waiting = makeThread("waiting", { runtime: makeRuntime({ status: "idle" }) });
  const idle = makeThread("idle", {
    latestRun: makeRun({ status: "completed", completedAt: "2026-04-10T11:00:00.000Z" }),
    lastVisitedAt: "2026-04-10T11:30:00.000Z",
  });
  const all = [working, attention, done, seenFailed, waiting, idle];

  it("counts all six buckets and respects local lastVisitedAt fallback when server omits it", () => {
    const legacyDone = makeThread("legacy-done", {
      latestRun: makeRun({ status: "completed", completedAt: "2026-04-10T11:00:00.000Z" }),
    });
    expect(
      countThreadsByStatusBucket([...all, legacyDone], {
        now: NOW,
        lastVisitedAtByThreadKey: {
          [`${ENV_A}:legacy-done`]: "2026-04-10T10:00:00.000Z",
        },
      }),
    ).toEqual({
      working: 1,
      attention: 1,
      done: 2,
      failed: 1,
      waiting: 1,
      idle: 1,
    });
  });

  it("retains the clicked thread when its status bucket changes after visit", () => {
    const visitedDone = makeThread("done", {
      latestRun: makeRun({ status: "completed", completedAt: "2026-04-10T11:00:00.000Z" }),
      lastVisitedAt: "2026-04-10T11:30:00.000Z",
    });
    const buckets = new Set<ThreadStatusFilterBucket>(["done"]);

    expect(
      filterThreadsByStatusBuckets([visitedDone, idle], {
        scopedStatusBuckets: buckets,
        retainedThreadKey: `${ENV_A}:done`,
        now: NOW,
      }).map((t) => t.id),
    ).toEqual(["done"]);
  });

  it("returns all threads when scopedStatusBuckets is null or empty", () => {
    expect(
      filterThreadsByStatusBuckets(all, { scopedStatusBuckets: null, now: NOW }).map((t) => t.id),
    ).toEqual(all.map((t) => t.id));
    expect(
      filterThreadsByStatusBuckets(all, { scopedStatusBuckets: new Set(), now: NOW }).map(
        (t) => t.id,
      ),
    ).toEqual(all.map((t) => t.id));
  });
});

describe("partitionThreadList with environment and status filters", () => {
  it("applies scopedEnvironmentIds, scopedStatusBuckets, and retainedThreadKey to visibleThreads and sections", () => {
    const envAFailedPinned = makeThread("a-failed", {
      environmentId: ENV_A,
      pinnedAt: "2026-04-10T10:00:00.000Z",
      runtime: makeRuntime({ status: "failed" }),
      latestRun: makeRun({ status: "failed" }),
      lastVisitedAt: "2026-04-10T11:30:00.000Z",
    });
    const envAIdleRetained = makeThread("a-retained", {
      environmentId: ENV_A,
      latestRun: makeRun({ status: "completed" }),
      lastVisitedAt: "2026-04-10T11:30:00.000Z",
    });
    const envBFailed = makeThread("b-failed", {
      environmentId: ENV_B,
      runtime: makeRuntime({ status: "failed" }),
      latestRun: makeRun({ status: "failed" }),
    });

    const partition = partitionThreadList({
      threads: [envAFailedPinned, envAIdleRetained, envBFailed],
      now: NOW,
      scopedEnvironmentIds: new Set([ENV_A]),
      scopedStatusBuckets: new Set<ThreadStatusFilterBucket>(["failed"]),
      retainedThreadKey: `${ENV_A}:a-retained`,
    });

    expect(partition.visibleThreads.map((t) => t.id)).toEqual(["a-failed", "a-retained"]);
    expect(partition.pinnedThreads.map((t) => t.id)).toEqual(["a-failed"]);
    expect(partition.activeThreads.map((t) => t.id)).toEqual(["a-retained"]);
  });

  it("gives pinned, snoozed, and settled precedence over custom groups while preserving group assignments", () => {
    const pinned = makeThread("pinned", { pinnedAt: "2026-04-10T10:00:00.000Z" });
    const snoozed = makeThread("snoozed", { snoozedUntil: "2026-04-10T14:00:00.000Z" });
    const settled = makeThread("settled", {
      settledOverride: "settled",
      settledAt: "2026-04-10T11:00:00.000Z",
    });
    const grouped = makeThread("grouped");
    const groups = [{ id: "g1", name: "Focus" }];
    const assignments = {
      [`${ENV_A}:pinned`]: "g1",
      [`${ENV_A}:snoozed`]: "g1",
      [`${ENV_A}:settled`]: "g1",
      [`${ENV_A}:grouped`]: "g1",
    };

    const partition = partitionThreadList({
      threads: [pinned, snoozed, settled, grouped],
      now: NOW,
      customGroups: groups,
      threadGroupByThreadKey: assignments,
    });

    expect(partition.pinnedThreads.map((t) => t.id)).toEqual(["pinned"]);
    expect(partition.snoozedThreads.map((t) => t.id)).toEqual(["snoozed"]);
    expect(partition.settledThreads.map((t) => t.id)).toEqual(["settled"]);
    expect(partition.customGroupSections[0]!.threads.map((t) => t.id)).toEqual(["grouped"]);
    expect(partition.activeThreads).toEqual([]);
  });
});
