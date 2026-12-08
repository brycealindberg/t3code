import {
  THREAD_STATUS_FILTER_BUCKETS,
  isThreadStatusFilterBucket,
  type ThreadStatusFilterBucket,
} from "@t3tools/client-runtime/state/thread-status";
import { useGT, useMessages } from "gt-react-native";
import { Pressable, ScrollView } from "react-native";
import { SymbolView } from "../../components/ui/AppSymbol";
import { Chip } from "../../components/ui/Chip";
import { ListFilterMenu } from "../layout/workspace/ListFilterMenu";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";
import type { EnvironmentId } from "@t3tools/contracts";
import {
  resolveThreadStatusFilterBucketLabel,
  type HomeListFilterMenuEnvironment,
  type HomeListFilterMenuProject,
} from "./home-list-filter-menu";

export function ThreadListFilters(props: {
  readonly environments: ReadonlyArray<HomeListFilterMenuEnvironment>;
  readonly projects: ReadonlyArray<HomeListFilterMenuProject>;
  readonly selectedEnvironmentId: EnvironmentId | null;
  readonly selectedProjectKey: string | null;
  readonly selectedStatusBuckets: ReadonlyArray<ThreadStatusFilterBucket>;
  readonly onEnvironmentChange: (environmentId: EnvironmentId | null) => void;
  readonly onProjectChange: (projectKey: string | null) => void;
  readonly onToggleStatusBucket: (bucket: ThreadStatusFilterBucket) => void;
  readonly onClearStatusBuckets: () => void;
  readonly selectionActive?: boolean;
  readonly onToggleSelectionMode?: () => void;
  /** List padding the scroller bleeds through so pills start where row content does. */
  readonly gutter: number;
}) {
  const gt = useGT();
  const m = useMessages();
  const { themeAppearance } = useAppearancePreferences();
  const selectedEnvironment = props.environments.find(
    (environment) => environment.environmentId === props.selectedEnvironmentId,
  );
  const selectedProject = props.projects.find(
    (project) => project.key === props.selectedProjectKey,
  );
  const selectedStatusSet = new Set(props.selectedStatusBuckets);
  const statusLabel =
    props.selectedStatusBuckets.length === 0
      ? gt`All statuses`
      : props.selectedStatusBuckets.length === 1
        ? resolveThreadStatusFilterBucketLabel(props.selectedStatusBuckets[0]!, m)
        : gt`Status ${{ count: props.selectedStatusBuckets.length }}`;
  const hasAnyFilter =
    props.selectedEnvironmentId !== null ||
    props.selectedProjectKey !== null ||
    props.selectedStatusBuckets.length > 0;
  return (
    <ScrollView
      horizontal
      showsHorizontalScrollIndicator={false}
      style={{ marginHorizontal: -props.gutter, overflow: "visible" }}
      contentContainerStyle={{ paddingHorizontal: 20, paddingTop: 2, paddingBottom: 10, gap: 8 }}
    >
      <ListFilterMenu
        label={selectedEnvironment?.label ?? gt`All environments`}
        accessibilityLabel={gt`Filter threads by environment`}
        active={selectedEnvironment !== undefined}
        actions={[
          {
            id: "all",
            title: gt`All environments`,
            state: props.selectedEnvironmentId === null ? "on" : "off",
          },
          ...props.environments.map((environment) => ({
            id: JSON.stringify(environment.environmentId),
            title: environment.label,
            state:
              environment.environmentId === props.selectedEnvironmentId
                ? ("on" as const)
                : ("off" as const),
          })),
        ]}
        onSelect={(id) => {
          if (id === "all") props.onEnvironmentChange(null);
          else {
            const environment = props.environments.find(
              (candidate) => JSON.stringify(candidate.environmentId) === id,
            );
            if (environment) props.onEnvironmentChange(environment.environmentId);
          }
        }}
      />
      <ListFilterMenu
        label={statusLabel}
        accessibilityLabel={gt`Filter threads by status`}
        active={props.selectedStatusBuckets.length > 0}
        actions={[
          {
            id: "all",
            title: gt`All statuses`,
            state: props.selectedStatusBuckets.length === 0 ? "on" : "off",
          },
          ...THREAD_STATUS_FILTER_BUCKETS.map((bucket) => ({
            id: bucket,
            title: resolveThreadStatusFilterBucketLabel(bucket, m),
            state: selectedStatusSet.has(bucket) ? ("on" as const) : ("off" as const),
          })),
        ]}
        onSelect={(id) => {
          if (id === "all") props.onClearStatusBuckets();
          else if (isThreadStatusFilterBucket(id)) props.onToggleStatusBucket(id);
        }}
      />
      <ListFilterMenu
        label={selectedProject?.label ?? gt`All projects`}
        accessibilityLabel={gt`Filter threads by project`}
        active={selectedProject !== undefined}
        actions={[
          {
            id: "all",
            title: gt`All projects`,
            state: props.selectedProjectKey === null ? "on" : "off",
          },
          ...props.projects.map((project) => ({
            id: JSON.stringify(project.key),
            title: project.label,
            state: project.key === props.selectedProjectKey ? ("on" as const) : ("off" as const),
          })),
        ]}
        onSelect={(id) => {
          if (id === "all") props.onProjectChange(null);
          else {
            const project = props.projects.find(
              (candidate) => JSON.stringify(candidate.key) === id,
            );
            if (project) props.onProjectChange(project.key);
          }
        }}
      />
      {hasAnyFilter ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt`Reset thread filters`}
          className="h-8 w-8 items-center justify-center"
          onPress={() => {
            props.onEnvironmentChange(null);
            props.onProjectChange(null);
            props.onClearStatusBuckets();
          }}
        >
          <SymbolView name="xmark.circle.fill" size={18} tintColorClassName="accent-icon-muted" />
        </Pressable>
      ) : null}
      {props.onToggleSelectionMode ? (
        <Chip
          label={gt({ context: "verb, enters multi-select mode for threads" })`Select`}
          accessibilityLabel={props.selectionActive ? gt`Cancel selection` : gt`Select threads`}
          icon="checkmark.circle"
          selected={props.selectionActive}
          glass
          colorScheme={themeAppearance}
          onPress={props.onToggleSelectionMode}
        />
      ) : null}
    </ScrollView>
  );
}
