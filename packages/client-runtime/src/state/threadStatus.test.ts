import { ProviderInstanceId, RunId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  isThreadStatusFilterBucket,
  resolveEffectiveThreadLastVisitedAt,
  resolveThreadStatusBucket,
  THREAD_STATUS_FILTER_BUCKETS,
  type ThreadStatusBucketInput,
} from "./threadStatus.ts";

const NOW = "2026-04-10T12:00:00.000Z";

function makeRuntime(
  overrides: Partial<NonNullable<ThreadStatusBucketInput["runtime"]>> = {},
): NonNullable<ThreadStatusBucketInput["runtime"]> {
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
  overrides: Partial<NonNullable<ThreadStatusBucketInput["latestRun"]>> = {},
): NonNullable<ThreadStatusBucketInput["latestRun"]> {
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

function makeThread(overrides: Partial<ThreadStatusBucketInput> = {}): ThreadStatusBucketInput {
  return {
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    latestRun: null,
    runtime: null,
    ...overrides,
  };
}

describe("isThreadStatusFilterBucket", () => {
  it("accepts only the six status filter buckets", () => {
    for (const bucket of THREAD_STATUS_FILTER_BUCKETS) {
      expect(isThreadStatusFilterBucket(bucket)).toBe(true);
    }
    expect(isThreadStatusFilterBucket("ready")).toBe(false);
    expect(isThreadStatusFilterBucket("limited")).toBe(false);
    expect(isThreadStatusFilterBucket("")).toBe(false);
    expect(isThreadStatusFilterBucket(null)).toBe(false);
    expect(isThreadStatusFilterBucket(42)).toBe(false);
  });
});

describe("resolveEffectiveThreadLastVisitedAt", () => {
  it("uses local watermark only when the server does not track visits", () => {
    expect(resolveEffectiveThreadLastVisitedAt(undefined, "2026-04-10T10:00:00.000Z")).toBe(
      "2026-04-10T10:00:00.000Z",
    );
    expect(resolveEffectiveThreadLastVisitedAt(null, "2026-04-10T10:00:00.000Z")).toBeUndefined();
    expect(
      resolveEffectiveThreadLastVisitedAt("2026-04-10T09:00:00.000Z", "2026-04-10T10:00:00.000Z"),
    ).toBe("2026-04-10T09:00:00.000Z");
  });
});

describe("resolveThreadStatusBucket", () => {
  it.each([
    { label: "preparing", thread: makeThread({ runtime: makeRuntime({ status: "preparing" }) }) },
    { label: "running", thread: makeThread({ runtime: makeRuntime({ status: "running" }) }) },
    {
      label: "connecting",
      thread: makeThread({
        runtime: makeRuntime({ status: "running" }),
        connectionPhase: "connecting",
      }),
    },
    {
      label: "reconnecting",
      thread: makeThread({
        runtime: makeRuntime({ status: "running" }),
        connectionPhase: "reconnecting",
      }),
    },
    {
      label: "offline",
      thread: makeThread({
        runtime: makeRuntime({ status: "running" }),
        connectionPhase: "offline",
      }),
    },
    { label: "remoteWorking", thread: makeThread({ remoteWorking: true }) },
  ])("maps $label to working", ({ thread }) => {
    expect(resolveThreadStatusBucket({ thread, now: NOW })).toBe("working");
  });

  it.each([
    {
      label: "approval",
      thread: makeThread({
        hasPendingApprovals: true,
        runtime: makeRuntime({ status: "running" }),
      }),
    },
    {
      label: "input",
      thread: makeThread({
        hasPendingUserInput: true,
        runtime: makeRuntime({ status: "failed" }),
      }),
    },
    { label: "guest request", thread: makeThread({ pendingGuestMessageCount: 1 }) },
    {
      label: "unseen wake",
      thread: makeThread({
        snoozedAt: "2026-04-10T08:00:00.000Z",
        snoozedUntil: "2026-04-10T10:00:00.000Z",
        lastVisitedAt: "2026-04-10T09:00:00.000Z",
      }),
    },
    {
      label: "wake with invalid lastVisitedAt",
      thread: makeThread({
        snoozedAt: "2026-04-10T08:00:00.000Z",
        snoozedUntil: "2026-04-10T10:00:00.000Z",
        lastVisitedAt: "not-a-date",
      }),
    },
  ])("maps $label to attention", ({ thread }) => {
    expect(resolveThreadStatusBucket({ thread, now: NOW })).toBe("attention");
  });

  it("maps waiting statuses including runtime idle to waiting, not idle", () => {
    expect(
      resolveThreadStatusBucket({
        thread: makeThread({
          runtime: makeRuntime({ status: "running" }),
          blockedOnThreadWait: true,
        }),
        now: NOW,
      }),
    ).toBe("waiting");
    expect(
      resolveThreadStatusBucket({
        thread: makeThread({ runtime: makeRuntime({ status: "idle" }) }),
        now: NOW,
      }),
    ).toBe("waiting");
  });

  it("maps failed, limited, and seen failures according to includeSeenFailures", () => {
    const seenFailure = makeThread({
      runtime: makeRuntime({ status: "failed", lastError: "boom" }),
      latestRun: makeRun({ status: "failed", completedAt: "2026-04-10T11:00:00.000Z" }),
      lastVisitedAt: "2026-04-10T11:30:00.000Z",
    });
    expect(resolveThreadStatusBucket({ thread: seenFailure, now: NOW })).toBe("failed");
    expect(
      resolveThreadStatusBucket({ thread: seenFailure, now: NOW, includeSeenFailures: false }),
    ).toBe("idle");

    const seenLatestRunFailureOnly = makeThread({
      runtime: makeRuntime({ status: "completed" }),
      latestRun: makeRun({ status: "failed", completedAt: "2026-04-10T11:00:00.000Z" }),
      lastVisitedAt: "2026-04-10T11:30:00.000Z",
    });
    expect(resolveThreadStatusBucket({ thread: seenLatestRunFailureOnly, now: NOW })).toBe(
      "failed",
    );

    const limited = makeThread({
      runtime: makeRuntime({ status: "failed", lastErrorClass: "usage_limit" }),
      latestRun: makeRun({ status: "failed" }),
      lastVisitedAt: "2026-04-10T11:30:00.000Z",
    });
    expect(
      resolveThreadStatusBucket({ thread: limited, now: NOW, includeSeenFailures: false }),
    ).toBe("failed");
  });

  it("maps unseen completions to done and seen/settled/unvisited ready threads to idle", () => {
    const completed = makeThread({
      latestRun: makeRun({ status: "completed", completedAt: "2026-04-10T11:00:00.000Z" }),
      lastVisitedAt: "2026-04-10T10:00:00.000Z",
    });
    expect(resolveThreadStatusBucket({ thread: completed, now: NOW })).toBe("done");
    expect(
      resolveThreadStatusBucket({
        thread: completed,
        lastVisitedAt: "2026-04-10T11:05:00.000Z",
        now: NOW,
      }),
    ).toBe("idle");
    expect(
      resolveThreadStatusBucket({
        thread: completed,
        lastVisitedAt: null,
        now: NOW,
      }),
    ).toBe("idle");

    const settledWake = makeThread({
      settledOverride: "settled",
      snoozedAt: "2026-04-10T08:00:00.000Z",
      snoozedUntil: "2026-04-10T10:00:00.000Z",
      lastVisitedAt: "2026-04-10T09:00:00.000Z",
    });
    expect(resolveThreadStatusBucket({ thread: settledWake, now: NOW })).toBe("idle");

    const seenWake = makeThread({
      snoozedAt: "2026-04-10T08:00:00.000Z",
      snoozedUntil: "2026-04-10T10:00:00.000Z",
      lastVisitedAt: "2026-04-10T10:30:00.000Z",
    });
    expect(resolveThreadStatusBucket({ thread: seenWake, now: NOW })).toBe("idle");
  });
});
