import { resolveThreadConnectionStatus, type EnvironmentThreadShell } from "./models.ts";
import { hasUnseenRunFailure, threadWokeAt, type ThreadSnoozeShell } from "./threadSettled.ts";

export const THREAD_STATUS_FILTER_BUCKETS = [
  "working",
  "attention",
  "done",
  "failed",
  "waiting",
  "idle",
] as const;

export type ThreadStatusFilterBucket = (typeof THREAD_STATUS_FILTER_BUCKETS)[number];

const THREAD_STATUS_FILTER_BUCKET_SET: ReadonlySet<string> = new Set(THREAD_STATUS_FILTER_BUCKETS);

export function isThreadStatusFilterBucket(value: unknown): value is ThreadStatusFilterBucket {
  return typeof value === "string" && THREAD_STATUS_FILTER_BUCKET_SET.has(value);
}

export function resolveEffectiveThreadLastVisitedAt(
  serverLastVisitedAt: string | null | undefined,
  localLastVisitedAt: string | undefined,
): string | undefined {
  if (serverLastVisitedAt === undefined) return localLastVisitedAt;
  return serverLastVisitedAt ?? undefined;
}

export type ThreadListStatus =
  | "connecting"
  | "reconnecting"
  | "offline"
  | "approval"
  | "input"
  | "request"
  | "preparing"
  | "working"
  | "waiting"
  | "failed"
  | "limited"
  | "ready";

export type ThreadListStatusInput = Pick<
  EnvironmentThreadShell,
  "hasPendingApprovals" | "hasPendingUserInput" | "runtime" | "connectionPhase" | "remoteWorking"
> & {
  readonly pendingSubagentRequest?: EnvironmentThreadShell["pendingSubagentRequest"] | undefined;
  readonly pendingGuestMessageCount?:
    | EnvironmentThreadShell["pendingGuestMessageCount"]
    | undefined;
  readonly blockedOnThreadWait?: EnvironmentThreadShell["blockedOnThreadWait"] | undefined;
  readonly pendingBackgroundTasks?: EnvironmentThreadShell["pendingBackgroundTasks"] | undefined;
};

export type ThreadUnseenCompletionInput = Pick<EnvironmentThreadShell, "latestRun"> & {
  readonly lastVisitedAt?: string | null | undefined;
};

export type ThreadListRowStatusInput = ThreadListStatusInput & ThreadUnseenCompletionInput;

export type ThreadStatusBucketInput = ThreadListRowStatusInput & {
  readonly settledOverride?: EnvironmentThreadShell["settledOverride"] | undefined;
  readonly snoozedAt?: string | null | undefined;
  readonly snoozedUntil?: string | null | undefined;
  readonly latestUserMessageAt?: string | null | undefined;
  readonly pendingUserInputAt?: string | null | undefined;
  readonly source?: Pick<EnvironmentThreadShell["source"], "pendingRuntimeRequest"> | undefined;
};

export function hasUnseenCompletion(thread: ThreadUnseenCompletionInput): boolean {
  const completedAt = thread.latestRun?.completedAt;
  if (!completedAt) return false;
  if (thread.latestRun?.status === "interrupted" || thread.latestRun?.status === "cancelled") {
    return false;
  }
  const completedAtMs = Date.parse(completedAt);
  if (Number.isNaN(completedAtMs)) return false;
  if (!thread.lastVisitedAt) return false;
  const lastVisitedAtMs = Date.parse(thread.lastVisitedAt);
  if (Number.isNaN(lastVisitedAtMs)) return true;
  return completedAtMs > lastVisitedAtMs;
}

export function resolveThreadListStatus(thread: ThreadListStatusInput): ThreadListStatus {
  if (thread.hasPendingApprovals || thread.pendingSubagentRequest === "approval") {
    return "approval";
  }
  if (thread.hasPendingUserInput || thread.pendingSubagentRequest === "user_input") {
    return "input";
  }
  // A guest is waiting on the owner; the agent's own requests come first.
  if ((thread.pendingGuestMessageCount ?? 0) > 0) {
    return "request";
  }
  const connectionStatus = resolveThreadConnectionStatus(thread);
  if (connectionStatus !== null) return connectionStatus;
  if (thread.runtime?.status === "running" && thread.blockedOnThreadWait === true) {
    return "waiting";
  }
  if (thread.runtime?.status === "preparing") {
    return "preparing";
  }
  if (
    thread.runtime !== null &&
    ["queued", "starting", "running", "waiting"].includes(thread.runtime.status)
  ) {
    return "working";
  }
  if (thread.runtime?.status === "idle") {
    return "waiting";
  }
  if (thread.remoteWorking) return "working";
  if (thread.runtime?.status === "failed") {
    return thread.runtime.lastErrorClass === "usage_limit" ? "limited" : "failed";
  }
  return "ready";
}

/** Row status: a failure the user has already opened settles to ready, like Done. */
export function resolveThreadListRowStatus(thread: ThreadListRowStatusInput): ThreadListStatus {
  const status = resolveThreadListStatus(thread);
  // A runtime failure without a failed run has nothing to date it, so it stays.
  if (status !== "failed" || thread.latestRun?.status !== "failed") return status;
  return hasUnseenRunFailure(thread) ? status : "ready";
}

function resolveWokeAt(thread: ThreadStatusBucketInput, now: string): string | null {
  if (thread.snoozedUntil == null) return null;
  const snoozeShell: ThreadSnoozeShell = {
    hasPendingApprovals: thread.hasPendingApprovals,
    hasPendingUserInput: thread.hasPendingUserInput,
    latestRun: thread.latestRun,
    runtime: thread.runtime,
    snoozedUntil: thread.snoozedUntil,
    snoozedAt: thread.snoozedAt ?? null,
    latestUserMessageAt: thread.latestUserMessageAt ?? null,
    pendingUserInputAt: thread.pendingUserInputAt ?? null,
    pendingSubagentRequest: thread.pendingSubagentRequest ?? null,
    ...(thread.pendingGuestMessageCount !== undefined
      ? { pendingGuestMessageCount: thread.pendingGuestMessageCount }
      : {}),
    ...(thread.source !== undefined ? { source: thread.source } : {}),
  };
  return threadWokeAt(snoozeShell, { now });
}

export function resolveThreadStatusBucket(input: {
  readonly thread: ThreadStatusBucketInput;
  readonly lastVisitedAt?: string | null | undefined;
  readonly now: string;
  readonly includeSeenFailures?: boolean | undefined;
}): ThreadStatusFilterBucket {
  const effectiveLastVisitedAt =
    input.lastVisitedAt === undefined ? input.thread.lastVisitedAt : input.lastVisitedAt;
  const rowStatus = resolveThreadListRowStatus({
    ...input.thread,
    lastVisitedAt: effectiveLastVisitedAt,
  });
  switch (rowStatus) {
    case "preparing":
    case "working":
    case "connecting":
    case "reconnecting":
    case "offline":
      return "working";
    case "approval":
    case "input":
    case "request":
      return "attention";
    case "failed":
    case "limited":
      return "failed";
    default:
      break;
  }
  if (
    (input.includeSeenFailures ?? true) &&
    (input.thread.latestRun?.status === "failed" || input.thread.runtime?.status === "failed")
  ) {
    return "failed";
  }
  if (rowStatus === "waiting") {
    return "waiting";
  }
  if (input.thread.settledOverride !== "settled") {
    const wokeAt = resolveWokeAt(input.thread, input.now);
    if (wokeAt !== null) {
      const wokeAtMs = Date.parse(wokeAt);
      if (!Number.isNaN(wokeAtMs)) {
        const lastVisitedAtMs =
          effectiveLastVisitedAt == null ? Number.NaN : Date.parse(effectiveLastVisitedAt);
        if (Number.isNaN(lastVisitedAtMs) || lastVisitedAtMs < wokeAtMs) {
          return "attention";
        }
      }
    }
  }
  if (hasUnseenCompletion({ ...input.thread, lastVisitedAt: effectiveLastVisitedAt })) {
    return "done";
  }
  return "idle";
}

/** Whether a row steps back visually: it is busy, or it is read and has nothing new. */
export function shouldRecedeThreadListRow(input: {
  readonly status: ThreadListStatus;
  readonly isUnread: boolean;
  readonly isWoke: boolean;
  readonly isActive: boolean;
  readonly isSelected: boolean;
}): boolean {
  if (
    input.isActive ||
    input.isSelected ||
    input.status === "input" ||
    input.status === "request"
  ) {
    return false;
  }
  if (input.status === "preparing" || input.status === "working" || input.status === "waiting") {
    return true;
  }
  if (input.status === "ready" || input.status === "approval") {
    return !input.isUnread && !input.isWoke;
  }
  return false;
}
