import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { resolveEffectiveSidebarCustomGroupState } from "./useSidebarCustomGroups";

const ENV_PRIMARY = EnvironmentId.make("primary");

describe("resolveEffectiveSidebarCustomGroupState", () => {
  it("prefers synced server state over local fallback when server has data", () => {
    const serverState = {
      groups: [{ id: "g1", name: "Server Group" }],
      assignments: { "primary:t1": "g1" },
    };
    const localState = {
      groups: [{ id: "g2", name: "Local Group" }],
      assignments: {},
    };
    expect(
      resolveEffectiveSidebarCustomGroupState({
        primaryEnvironmentId: ENV_PRIMARY,
        serverState,
        localState,
        pending: null,
        fallbackEnvironmentIds: new Set(),
      }),
    ).toEqual(serverState);
  });

  it("uses local fallback when disconnected, in fallback mode, or older server returns empty", () => {
    const empty = { groups: [], assignments: {} };
    const localState = {
      groups: [{ id: "g-local", name: "Offline Group" }],
      assignments: { "env-a:t1": "g-local" },
    };

    expect(
      resolveEffectiveSidebarCustomGroupState({
        primaryEnvironmentId: null,
        serverState: empty,
        localState,
        pending: null,
        fallbackEnvironmentIds: new Set(),
      }),
    ).toEqual(localState);

    expect(
      resolveEffectiveSidebarCustomGroupState({
        primaryEnvironmentId: ENV_PRIMARY,
        serverState: empty,
        localState,
        pending: null,
        fallbackEnvironmentIds: new Set([ENV_PRIMARY]),
      }),
    ).toEqual(localState);

    expect(
      resolveEffectiveSidebarCustomGroupState({
        primaryEnvironmentId: ENV_PRIMARY,
        serverState: empty,
        localState,
        pending: null,
        fallbackEnvironmentIds: new Set(),
      }),
    ).toEqual(localState);
  });

  it("keeps optimistic state until the server stream catches up or advances", () => {
    const base = { groups: [], assignments: {} };
    const next = { groups: [{ id: "g1", name: "Launch" }], assignments: {} };
    const other = { groups: [{ id: "g2", name: "Remote Edit" }], assignments: {} };

    expect(
      resolveEffectiveSidebarCustomGroupState({
        primaryEnvironmentId: ENV_PRIMARY,
        serverState: base,
        localState: base,
        pending: {
          token: 1,
          environmentId: ENV_PRIMARY,
          baseServerState: base,
          nextState: next,
          inFlight: false,
        },
        fallbackEnvironmentIds: new Set(),
      }),
    ).toEqual(next);

    expect(
      resolveEffectiveSidebarCustomGroupState({
        primaryEnvironmentId: ENV_PRIMARY,
        serverState: other,
        localState: base,
        pending: {
          token: 1,
          environmentId: ENV_PRIMARY,
          baseServerState: base,
          nextState: next,
          inFlight: false,
        },
        fallbackEnvironmentIds: new Set(),
      }),
    ).toEqual(other);
  });
});
