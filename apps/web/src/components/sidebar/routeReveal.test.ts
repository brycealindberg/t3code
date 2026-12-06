import { EnvironmentId, ProjectId, ProviderInstanceId, RunId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import type { ThreadStatusFilterBucket } from "@t3tools/client-runtime/state/thread-status";

import { makeThreadFixture } from "../../test-fixtures";
import { resolveSidebarRouteReveal } from "./routeReveal";

const NOW = "2026-04-10T12:00:00.000Z";
const ENV_A = EnvironmentId.make("environment-a");
const ENV_B = EnvironmentId.make("environment-b");
const PROJ_1 = ProjectId.make("project-1");
const PROJ_2 = ProjectId.make("project-2");

describe("resolveSidebarRouteReveal", () => {
  const thread = makeThreadFixture({
    environmentId: ENV_B,
    projectId: PROJ_2,
    latestRun: {
      runId: RunId.make("run-1"),
      status: "completed",
      requestedAt: "2026-04-10T10:55:00.000Z",
      startedAt: "2026-04-10T10:56:00.000Z",
      completedAt: "2026-04-10T11:00:00.000Z",
      assistantMessageId: null,
    },
    lastVisitedAt: "2026-04-10T11:30:00.000Z",
  });
  const routeKey = `${ENV_B}:${thread.id}`;
  const findThread = (key: string) => (key === routeKey ? thread : undefined);

  it("reports per-dimension widening only for filters that hide the target thread", () => {
    expect(
      resolveSidebarRouteReveal({
        reveal: { observedKey: `${ENV_A}:other`, pendingKey: null },
        routeKey,
        routeKeyInPlace: false,
        isSearching: false,
        scopedProjectKeys: new Set([`${ENV_B}:${PROJ_2}`]),
        scopedEnvironmentIds: new Set([ENV_A]),
        scopedStatusBuckets: new Set<ThreadStatusFilterBucket>(["working"]),
        now: NOW,
        delegatedUnderParent: new Set(),
        findThread,
      }),
    ).toEqual({
      pendingKey: routeKey,
      widensScope: true,
      widensProjectScope: false,
      widensEnvironmentScope: true,
      widensStatusFilter: true,
    });
  });

  it("keeps status filter intact when the navigated thread matches it", () => {
    const failedThread = makeThreadFixture({
      environmentId: ENV_B,
      projectId: PROJ_2,
      runtime: {
        status: "failed",
        activeRunId: null,
        providerInstanceId: ProviderInstanceId.make("codex"),
        providerName: "Codex",
        lastError: "boom",
        updatedAt: "2026-04-10T11:00:00.000Z",
      },
      latestRun: {
        runId: RunId.make("run-2"),
        status: "failed",
        requestedAt: "2026-04-10T10:55:00.000Z",
        startedAt: "2026-04-10T10:56:00.000Z",
        completedAt: "2026-04-10T11:00:00.000Z",
        assistantMessageId: null,
      },
      lastVisitedAt: "2026-04-10T11:30:00.000Z",
    });

    expect(
      resolveSidebarRouteReveal({
        reveal: { observedKey: `${ENV_A}:other`, pendingKey: null },
        routeKey,
        routeKeyInPlace: false,
        isSearching: false,
        scopedProjectKeys: new Set([`${ENV_A}:${PROJ_1}`]),
        scopedEnvironmentIds: new Set([ENV_A]),
        scopedStatusBuckets: new Set<ThreadStatusFilterBucket>(["failed"]),
        now: NOW,
        delegatedUnderParent: new Set(),
        findThread: (key) => (key === routeKey ? failedThread : undefined),
      }),
    ).toEqual({
      pendingKey: routeKey,
      widensScope: true,
      widensProjectScope: true,
      widensEnvironmentScope: true,
      widensStatusFilter: false,
    });
  });

  it("does not widen any scope when the thread is archived or while searching", () => {
    const archived = makeThreadFixture({
      environmentId: ENV_B,
      projectId: PROJ_2,
      archivedAt: "2026-04-10T10:00:00.000Z",
    });
    expect(
      resolveSidebarRouteReveal({
        reveal: { observedKey: `${ENV_A}:other`, pendingKey: null },
        routeKey,
        routeKeyInPlace: false,
        isSearching: false,
        scopedProjectKeys: new Set([`${ENV_A}:${PROJ_1}`]),
        scopedEnvironmentIds: new Set([ENV_A]),
        scopedStatusBuckets: new Set<ThreadStatusFilterBucket>(["working"]),
        now: NOW,
        delegatedUnderParent: new Set(),
        findThread: (key) => (key === routeKey ? archived : undefined),
      }),
    ).toEqual({
      pendingKey: routeKey,
      widensScope: false,
      widensProjectScope: false,
      widensEnvironmentScope: false,
      widensStatusFilter: false,
    });

    expect(
      resolveSidebarRouteReveal({
        reveal: { observedKey: `${ENV_A}:other`, pendingKey: null },
        routeKey,
        routeKeyInPlace: false,
        isSearching: true,
        scopedProjectKeys: new Set([`${ENV_A}:${PROJ_1}`]),
        scopedEnvironmentIds: new Set([ENV_A]),
        scopedStatusBuckets: new Set<ThreadStatusFilterBucket>(["working"]),
        now: NOW,
        delegatedUnderParent: new Set(),
        findThread,
      }),
    ).toEqual({
      pendingKey: routeKey,
      widensScope: false,
      widensProjectScope: false,
      widensEnvironmentScope: false,
      widensStatusFilter: false,
    });
  });

  it("remains backward-compatible when only scopedProjectKeys is provided", () => {
    expect(
      resolveSidebarRouteReveal({
        reveal: { observedKey: `${ENV_A}:other`, pendingKey: null },
        routeKey,
        routeKeyInPlace: false,
        isSearching: false,
        scopedProjectKeys: new Set([`${ENV_A}:${PROJ_1}`]),
        delegatedUnderParent: new Set(),
        findThread,
      }),
    ).toEqual({
      pendingKey: routeKey,
      widensScope: true,
      widensProjectScope: true,
      widensEnvironmentScope: false,
      widensStatusFilter: false,
    });
  });
});
