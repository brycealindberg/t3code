import { orderPinnedEnvironmentsFirst } from "@t3tools/client-runtime/state/presentation";
import {
  THREAD_STATUS_FILTER_BUCKETS,
  type ThreadStatusFilterBucket,
} from "@t3tools/client-runtime/state/thread-status";
import type { EnvironmentId } from "@t3tools/contracts";
import * as Arr from "effect/Array";
import * as Order from "effect/Order";

import { msg, type Msg } from "gt-react-native";

import type { AppBarMenuItem } from "../../components/ui/AppBar.types";
import { m, type MessageResolver } from "../../i18n/messages";
import type { WorkspaceEnvironment } from "../../state/workspaceModel";

export const THREAD_STATUS_FILTER_BUCKET_LABELS: Readonly<
  Record<ThreadStatusFilterBucket, string | Msg>
> = {
  working: msg({ context: "thread status filter" })`Working`,
  attention: msg({ context: "thread status filter" })`Needs attention`,
  done: msg({ context: "thread status filter" })`Done`,
  failed: msg({ context: "thread status filter" })`Failed`,
  waiting: msg({ context: "thread status filter" })`Waiting`,
  idle: msg({ context: "thread status filter" })`Idle`,
};

export function resolveThreadStatusFilterBucketLabel(
  bucket: ThreadStatusFilterBucket,
  resolve: MessageResolver = m,
): string {
  return resolve(THREAD_STATUS_FILTER_BUCKET_LABELS[bucket]);
}

export interface HomeListFilterMenuEnvironment {
  readonly environmentId: EnvironmentId;
  readonly label: string;
}

export function homeListFilterEnvironments(environments: ReadonlyArray<WorkspaceEnvironment>) {
  return orderPinnedEnvironmentsFirst(
    Arr.sort(
      environments
        .filter((environment) => environment.isEnabled)
        .map((environment) => ({
          environmentId: environment.environmentId,
          label: environment.environmentLabel,
          connectionState: environment.connectionState,
          isPinned: environment.isPinned,
        })),
      Order.mapInput(Order.String, (environment: { readonly label: string }) => environment.label),
    ),
    (environment) => environment.isPinned,
  );
}

export interface HomeListFilterMenuProject {
  readonly key: string;
  readonly label: string;
}

export function buildHomeListFilterMenuItems(
  props: {
    readonly environments: ReadonlyArray<HomeListFilterMenuEnvironment>;
    readonly projects: ReadonlyArray<HomeListFilterMenuProject>;
    readonly selectedEnvironmentId: EnvironmentId | null;
    readonly selectedProjectKey: string | null;
    readonly selectedStatusBuckets: ReadonlyArray<ThreadStatusFilterBucket>;
    readonly onEnvironmentChange: (environmentId: EnvironmentId | null) => void;
    readonly onProjectChange: (projectKey: string | null) => void;
    readonly onToggleStatusBucket: (bucket: ThreadStatusFilterBucket) => void;
    readonly onClearStatusBuckets: () => void;
    readonly onSelectThreads?: () => void;
  },
  resolve: MessageResolver = m,
): AppBarMenuItem[] {
  const selectedStatusSet = new Set(props.selectedStatusBuckets);
  const items: AppBarMenuItem[] = [
    ...(props.onSelectThreads
      ? [
          {
            id: "select-threads",
            title: resolve(msg("Select threads")),
            icon: "checkmark.circle",
            onPress: props.onSelectThreads,
          },
        ]
      : []),
    {
      id: "environment",
      title: resolve(msg({ context: "filter menu heading" })`Environment`),
      items: [
        {
          id: "all-environments",
          title: resolve(msg("All environments")),
          subtitle: resolve(msg("Show threads from every environment")),
          selected: props.selectedEnvironmentId === null,
          onPress: () => props.onEnvironmentChange(null),
        },
        ...props.environments.map((environment) => ({
          id: `environment:${environment.environmentId}`,
          title: environment.label,
          selected: props.selectedEnvironmentId === environment.environmentId,
          onPress: () => props.onEnvironmentChange(environment.environmentId),
        })),
      ],
    },
    {
      id: "status",
      title: resolve(msg({ context: "filter menu heading" })`Status`),
      items: [
        {
          id: "status:all",
          title: resolve(msg("All statuses")),
          subtitle: resolve(msg("Show threads with any status")),
          selected: props.selectedStatusBuckets.length === 0,
          onPress: () => props.onClearStatusBuckets(),
        },
        ...THREAD_STATUS_FILTER_BUCKETS.map((bucket) => ({
          id: `status:${bucket}`,
          title: resolveThreadStatusFilterBucketLabel(bucket, resolve),
          selected: selectedStatusSet.has(bucket),
          onPress: () => props.onToggleStatusBucket(bucket),
        })),
      ],
    },
  ];

  if (props.projects.length > 0) {
    items.push({
      id: "project",
      title: resolve(msg({ context: "filter menu heading" })`Project`),
      items: [
        {
          id: "project:all",
          title: resolve(msg("All projects")),
          subtitle: resolve(msg("Show threads from every project")),
          selected: props.selectedProjectKey === null,
          onPress: () => props.onProjectChange(null),
        },
        ...props.projects.map((project) => ({
          id: `project:${project.key}`,
          title: project.label,
          selected: props.selectedProjectKey === project.key,
          onPress: () => props.onProjectChange(project.key),
        })),
      ],
    });
  }

  return items;
}
