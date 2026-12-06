import {
  THREAD_STATUS_FILTER_BUCKETS,
  isThreadStatusFilterBucket,
  type ThreadStatusFilterBucket,
} from "@t3tools/client-runtime/state/thread-status";
import type { EnvironmentId, SidebarProjectGroupingMode } from "@t3tools/contracts";
import { DEFAULT_SIDEBAR_PROJECT_SORT_ORDER } from "@t3tools/contracts";
import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { Atom } from "effect/reactivity";
import { createContext, createElement, useContext, useState, type PropsWithChildren } from "react";

import type { ThreadListFilters } from "../../persistence/mobile-preferences";
import { saveMobilePreferences } from "../../state/preferences";
import { useAtomCommand } from "../../state/use-atom-command";
import type { HomeProjectSortOrder } from "./homeThreadList";

const EMPTY_STATUS_BUCKETS: ReadonlyArray<ThreadStatusFilterBucket> = [];

function normalizeStatusBuckets(
  buckets: ReadonlyArray<ThreadStatusFilterBucket> | undefined,
): ReadonlyArray<ThreadStatusFilterBucket> {
  if (!buckets || buckets.length === 0) return EMPTY_STATUS_BUCKETS;
  const selected = new Set<ThreadStatusFilterBucket>();
  for (const bucket of buckets) {
    if (isThreadStatusFilterBucket(bucket)) {
      selected.add(bucket);
    }
  }
  if (selected.size === 0) return EMPTY_STATUS_BUCKETS;
  return THREAD_STATUS_FILTER_BUCKETS.filter((bucket) => selected.has(bucket));
}

function statusBucketsEqual(
  left: ReadonlyArray<ThreadStatusFilterBucket>,
  right: ReadonlyArray<ThreadStatusFilterBucket>,
): boolean {
  return left.length === right.length && left.every((bucket, index) => bucket === right[index]);
}

export interface HomeListOptions {
  readonly selectedEnvironmentId: EnvironmentId | null;
  readonly selectedProjectKey: string | null;
  readonly selectedStatusBuckets: ReadonlyArray<ThreadStatusFilterBucket>;
  readonly projectSortOrder: HomeProjectSortOrder;
}

export interface ResolvedHomeListOptions extends HomeListOptions {
  readonly projectGroupingMode: SidebarProjectGroupingMode;
}

function defaultHomeListOptions(filters?: ThreadListFilters): HomeListOptions {
  return {
    selectedEnvironmentId: filters?.environmentId ?? null,
    selectedProjectKey: filters?.projectKey ?? null,
    selectedStatusBuckets: normalizeStatusBuckets(filters?.statusBuckets),
    projectSortOrder:
      DEFAULT_SIDEBAR_PROJECT_SORT_ORDER === "manual"
        ? "updated_at"
        : DEFAULT_SIDEBAR_PROJECT_SORT_ORDER,
  };
}

type HomeListOptionsUpdate =
  | Partial<HomeListOptions>
  | ((current: HomeListOptions) => Partial<HomeListOptions>);

function applyHomeListOptionsUpdate(
  current: HomeListOptions,
  update: HomeListOptionsUpdate,
): HomeListOptions {
  const patch = typeof update === "function" ? update(current) : update;
  return {
    ...current,
    ...patch,
    selectedStatusBuckets:
      patch.selectedStatusBuckets === undefined
        ? current.selectedStatusBuckets
        : normalizeStatusBuckets(patch.selectedStatusBuckets),
  };
}

interface HomeListOptionsContextValue {
  readonly options: HomeListOptions;
  readonly updateOptions: (update: HomeListOptionsUpdate) => void;
  readonly projectGroupingMode: SidebarProjectGroupingMode;
}

const HomeListOptionsContext = createContext<HomeListOptionsContextValue | null>(null);

export function HomeListOptionsProvider({
  children,
  projectGroupingMode,
  savedFilters,
}: PropsWithChildren<{
  readonly projectGroupingMode: SidebarProjectGroupingMode;
  readonly savedFilters?: ThreadListFilters | undefined;
}>) {
  const registry = useContext(RegistryContext);
  const [optionsAtom] = useState(() => Atom.make(defaultHomeListOptions(savedFilters)));
  const options = useAtomValue(optionsAtom);
  const savePreferences = useAtomCommand(saveMobilePreferences);
  // Only the scope persists; the sort order is per session. Updates read the
  // registry, so several in one event each build on the last and save it.
  const updateOptions = (update: HomeListOptionsUpdate) => {
    const current = registry.get(optionsAtom);
    const next = applyHomeListOptionsUpdate(current, update);
    registry.set(optionsAtom, next);
    if (
      next.selectedEnvironmentId !== current.selectedEnvironmentId ||
      next.selectedProjectKey !== current.selectedProjectKey ||
      !statusBucketsEqual(next.selectedStatusBuckets, current.selectedStatusBuckets)
    ) {
      void savePreferences({
        threadListFilters: {
          environmentId: next.selectedEnvironmentId,
          projectKey: next.selectedProjectKey,
          statusBuckets: next.selectedStatusBuckets,
        },
      });
    }
  };
  const value = { options, updateOptions, projectGroupingMode };
  return createElement(HomeListOptionsContext, { value }, children);
}

export function useHomeListOptions(availableEnvironmentIds: ReadonlySet<EnvironmentId>) {
  const shared = useContext(HomeListOptionsContext);
  const [localOptions, setLocalOptions] = useState<HomeListOptions>(defaultHomeListOptions);
  const options = shared?.options ?? localOptions;
  const updateOptions =
    shared?.updateOptions ??
    ((update: HomeListOptionsUpdate) =>
      setLocalOptions((current) => applyHomeListOptionsUpdate(current, update)));
  const selectedEnvironmentId =
    options.selectedEnvironmentId !== null &&
    availableEnvironmentIds.has(options.selectedEnvironmentId)
      ? options.selectedEnvironmentId
      : null;
  const availableOptions =
    selectedEnvironmentId === options.selectedEnvironmentId
      ? options
      : { ...options, selectedEnvironmentId };
  const resolvedOptions: ResolvedHomeListOptions = {
    ...availableOptions,
    projectGroupingMode: shared?.projectGroupingMode ?? "repository",
  };

  const setSelectedEnvironmentId = (value: EnvironmentId | null) => {
    updateOptions({ selectedEnvironmentId: value });
  };
  const setSelectedProjectKey = (value: string | null) => {
    updateOptions({ selectedProjectKey: value });
  };
  const toggleSelectedStatusBucket = (bucket: ThreadStatusFilterBucket) => {
    updateOptions((current) => ({
      selectedStatusBuckets: current.selectedStatusBuckets.includes(bucket)
        ? current.selectedStatusBuckets.filter((candidate) => candidate !== bucket)
        : [...current.selectedStatusBuckets, bucket],
    }));
  };
  const clearSelectedStatusBuckets = () => {
    updateOptions({ selectedStatusBuckets: EMPTY_STATUS_BUCKETS });
  };
  const setProjectSortOrder = (value: HomeProjectSortOrder) => {
    updateOptions({ projectSortOrder: value });
  };
  return {
    options: resolvedOptions,
    setSelectedEnvironmentId,
    setSelectedProjectKey,
    toggleSelectedStatusBucket,
    clearSelectedStatusBuckets,
    setProjectSortOrder,
  } as const;
}
