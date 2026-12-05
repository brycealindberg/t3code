import {
  THREAD_STATUS_FILTER_BUCKETS,
  type ThreadStatusFilterBucket,
} from "@t3tools/client-runtime/state/thread-status";
import { msg, useGT, useMessages, type Msg } from "gt-react";
import {
  CircleAlertIcon,
  CircleCheckIcon,
  CircleDashedIcon,
  CircleDotDashedIcon,
  CircleIcon,
  ListFilterIcon,
  ShieldQuestionIcon,
  type LucideIcon,
} from "lucide-react";

import { cn } from "~/lib/utils";
import {
  Menu,
  MenuCheckboxItem,
  MenuGroup,
  MenuGroupLabel,
  MenuPopup,
  MenuSeparator,
  MenuTrigger,
} from "../ui/menu";
import { SidebarHeaderIconButton } from "./SidebarThreadHeader";

export interface SidebarStatusFilterMenuProps {
  readonly selectedBuckets: ReadonlyArray<ThreadStatusFilterBucket>;
  readonly countsByBucket: Readonly<Record<ThreadStatusFilterBucket, number>>;
  readonly onToggleBucket: (bucket: ThreadStatusFilterBucket) => void;
  readonly onClearBuckets: () => void;
}

const STATUS_BUCKET_PRESENTATION: Record<
  ThreadStatusFilterBucket,
  {
    readonly label: string | Msg;
    readonly icon: LucideIcon;
    readonly iconClassName: string;
  }
> = {
  working: {
    label: msg({ context: "thread status" })`Working`,
    icon: CircleDashedIcon,
    iconClassName: "text-info-foreground",
  },
  attention: {
    label: msg({ context: "thread status" })`Needs attention`,
    icon: ShieldQuestionIcon,
    iconClassName: "text-warning-foreground",
  },
  done: {
    label: msg({ context: "thread status" })`Done`,
    icon: CircleCheckIcon,
    iconClassName: "text-success-foreground",
  },
  failed: {
    label: msg({ context: "thread status" })`Failed`,
    icon: CircleAlertIcon,
    iconClassName: "text-error-foreground",
  },
  waiting: {
    label: msg({ context: "thread status" })`Waiting`,
    icon: CircleDotDashedIcon,
    iconClassName: "text-muted-foreground",
  },
  idle: {
    label: msg({ context: "thread status" })`Idle`,
    icon: CircleIcon,
    iconClassName: "text-muted-foreground",
  },
};

export function SidebarStatusFilterMenu({
  selectedBuckets,
  countsByBucket,
  onToggleBucket,
  onClearBuckets,
}: SidebarStatusFilterMenuProps) {
  const gt = useGT();
  const m = useMessages();

  const selectedSet = new Set(selectedBuckets);
  const orderedSelected = THREAD_STATUS_FILTER_BUCKETS.filter((bucket) => selectedSet.has(bucket));
  const hasSelection = orderedSelected.length > 0;
  const singleBucket = orderedSelected.length === 1 ? (orderedSelected[0] ?? null) : null;
  const singlePresentation = singleBucket ? STATUS_BUCKET_PRESENTATION[singleBucket] : null;
  const SingleBucketIcon = singlePresentation?.icon ?? null;

  const triggerLabel =
    orderedSelected.length > 0
      ? gt`Status: ${{
          statuses: orderedSelected
            .map((bucket) => m(STATUS_BUCKET_PRESENTATION[bucket].label))
            .join(", "),
        }}`
      : gt({ context: "thread status filter" })`Status`;

  return (
    <Menu>
      <MenuTrigger render={<SidebarHeaderIconButton label={triggerLabel} />}>
        {hasSelection ? (
          <span
            className={cn(
              "relative grid size-4 place-items-center",
              SingleBucketIcon === null && "text-sidebar-foreground",
            )}
          >
            {SingleBucketIcon && singlePresentation ? (
              <SingleBucketIcon
                aria-hidden="true"
                className={cn("size-4", singlePresentation.iconClassName)}
              />
            ) : (
              <ListFilterIcon aria-hidden="true" className="size-4" />
            )}
            <span
              aria-hidden="true"
              className="pointer-events-none absolute -top-0.5 -right-0.5 size-1.5 rounded-full bg-primary ring-2 ring-sidebar"
            />
          </span>
        ) : (
          <ListFilterIcon aria-hidden="true" className="size-4" />
        )}
      </MenuTrigger>
      <MenuPopup
        align="start"
        side="bottom"
        collisionAvoidance={{ side: "flip", align: "shift" }}
        finalFocus={(closeType) => closeType === "keyboard"}
        className="min-w-52 max-w-64"
      >
        <MenuGroup>
          <MenuGroupLabel>{gt({ context: "thread status filter" })`Status`}</MenuGroupLabel>
          <MenuCheckboxItem
            checked={!hasSelection}
            closeOnClick={false}
            onCheckedChange={() => onClearBuckets()}
          >
            <span className="flex min-w-0 items-center gap-2">
              <span className="min-w-0 flex-1 truncate">{gt`All statuses`}</span>
            </span>
          </MenuCheckboxItem>
          <MenuSeparator />
          {THREAD_STATUS_FILTER_BUCKETS.map((bucket) => {
            const presentation = STATUS_BUCKET_PRESENTATION[bucket];
            const Icon = presentation.icon;
            const count = countsByBucket[bucket];
            return (
              <MenuCheckboxItem
                key={bucket}
                checked={selectedSet.has(bucket)}
                closeOnClick={false}
                onCheckedChange={() => onToggleBucket(bucket)}
              >
                <span className="flex min-w-0 items-center gap-2">
                  <Icon
                    aria-hidden="true"
                    className={cn("size-3.5 shrink-0", presentation.iconClassName)}
                  />
                  <span className="min-w-0 flex-1 truncate">{m(presentation.label)}</span>
                  <span
                    className={cn(
                      "shrink-0 pl-1 text-xs tabular-nums",
                      count === 0 ? "text-muted-foreground/60" : "text-muted-foreground",
                    )}
                  >
                    {count}
                  </span>
                </span>
              </MenuCheckboxItem>
            );
          })}
        </MenuGroup>
      </MenuPopup>
    </Menu>
  );
}
