import type { EnvironmentConnectionPhase } from "@t3tools/client-runtime/connection";
import type { EnvironmentId, EnvironmentMachineKind } from "@t3tools/contracts";
import { msg, useGT, useMessages, type Msg } from "gt-react";
import { MonitorIcon } from "lucide-react";

import { cn } from "~/lib/utils";
import { connectionPhaseDotClassName } from "../ConnectionStatusDot";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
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

export interface SidebarEnvironmentScopeOption {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly machineKind: EnvironmentMachineKind;
  readonly connectionState: EnvironmentConnectionPhase;
  readonly isPrimary: boolean;
  readonly count: number;
}

export interface SidebarEnvironmentScopeMenuProps {
  readonly environments: ReadonlyArray<SidebarEnvironmentScopeOption>;
  readonly selectedEnvironmentIds: ReadonlyArray<EnvironmentId>;
  readonly onToggleEnvironment: (environmentId: EnvironmentId) => void;
  readonly onClearEnvironments: () => void;
}

const CONNECTION_PHASE_LABELS: Record<
  Exclude<EnvironmentConnectionPhase, "connected">,
  string | Msg
> = {
  available: msg({ context: "connection status" })`Available`,
  offline: msg({ context: "connection status" })`Offline`,
  connecting: msg({ context: "connection status" })`Connecting`,
  reconnecting: msg({ context: "connection status" })`Reconnecting`,
  error: msg({ context: "connection status" })`Error`,
  unsupported: msg({ context: "connection status" })`Unsupported`,
};

export function SidebarEnvironmentScopeMenu({
  environments,
  selectedEnvironmentIds,
  onToggleEnvironment,
  onClearEnvironments,
}: SidebarEnvironmentScopeMenuProps) {
  const gt = useGT();
  const m = useMessages();

  if (environments.length <= 1 && selectedEnvironmentIds.length === 0) {
    return null;
  }

  const selectedSet = new Set(selectedEnvironmentIds);
  const selectedEnvironments = environments.filter((env) => selectedSet.has(env.environmentId));
  const hasSelection = selectedEnvironmentIds.length > 0;
  const singleSelected =
    selectedEnvironmentIds.length === 1 ? (selectedEnvironments[0] ?? null) : null;
  const triggerLabel =
    selectedEnvironments.length > 0
      ? gt`Environments: ${{
          environments: selectedEnvironments.map((env) => env.label).join(", "),
        }}`
      : gt`Environments`;

  return (
    <Menu>
      <MenuTrigger render={<SidebarHeaderIconButton label={triggerLabel} />}>
        {hasSelection ? (
          <span className="relative grid size-4 place-items-center text-sidebar-foreground">
            {singleSelected ? (
              <EnvironmentMachineIcon
                kind={singleSelected.machineKind}
                aria-hidden="true"
                className="size-4"
              />
            ) : (
              <MonitorIcon aria-hidden="true" className="size-4" />
            )}
            <span
              aria-hidden="true"
              className="pointer-events-none absolute -top-0.5 -right-0.5 size-1.5 rounded-full bg-primary ring-2 ring-sidebar"
            />
          </span>
        ) : (
          <MonitorIcon aria-hidden="true" className="size-4" />
        )}
      </MenuTrigger>
      <MenuPopup
        align="start"
        side="bottom"
        collisionAvoidance={{ side: "flip", align: "shift" }}
        finalFocus={(closeType) => closeType === "keyboard"}
        className="min-w-52 max-w-72"
      >
        <MenuGroup>
          <MenuGroupLabel>{gt`Environments`}</MenuGroupLabel>
          <MenuCheckboxItem
            checked={!hasSelection}
            closeOnClick={false}
            onCheckedChange={() => onClearEnvironments()}
          >
            <span className="flex min-w-0 items-center gap-2">
              <span className="min-w-0 flex-1 truncate">{gt`All environments`}</span>
            </span>
          </MenuCheckboxItem>
          {environments.length > 0 ? <MenuSeparator /> : null}
          {environments.map((env) => (
            <MenuCheckboxItem
              key={env.environmentId}
              checked={selectedSet.has(env.environmentId)}
              closeOnClick={false}
              onCheckedChange={() => onToggleEnvironment(env.environmentId)}
            >
              <span className="flex min-w-0 items-center gap-2">
                <EnvironmentMachineIcon
                  kind={env.machineKind}
                  aria-hidden="true"
                  className="size-3.5 shrink-0 text-muted-foreground"
                />
                <span className="min-w-0 flex-1 truncate">{env.label}</span>
                {env.connectionState !== "connected" ? (
                  <span className="inline-flex shrink-0 items-center gap-1 text-xs text-muted-foreground">
                    <span
                      aria-hidden="true"
                      className={cn(
                        "size-1.5 shrink-0 rounded-full",
                        connectionPhaseDotClassName(env.connectionState),
                      )}
                    />
                    <span>{m(CONNECTION_PHASE_LABELS[env.connectionState])}</span>
                  </span>
                ) : null}
                <span
                  className={cn(
                    "shrink-0 pl-1 text-xs tabular-nums",
                    env.count === 0 ? "text-muted-foreground/60" : "text-muted-foreground",
                  )}
                >
                  {env.count}
                </span>
              </span>
            </MenuCheckboxItem>
          ))}
        </MenuGroup>
      </MenuPopup>
    </Menu>
  );
}
