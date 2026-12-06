import { RegistryContext } from "@effect/atom-react";
import { EnvironmentId } from "@t3tools/contracts";
import { AtomRegistry } from "effect/reactivity";
import { act, useLayoutEffect } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";

import type { ThreadListFilters } from "../../persistence/mobile-preferences";

const savePreferences = vi.hoisted(() => vi.fn(async () => undefined));

vi.mock("../../state/preferences", () => ({
  saveMobilePreferences: {},
}));

vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: () => savePreferences,
}));

import { HomeListOptionsProvider, useHomeListOptions } from "./home-list-options";

function setup(savedFilters?: ThreadListFilters) {
  savePreferences.mockClear();
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const registry = AtomRegistry.make();
  const env1 = EnvironmentId.make("env-1");
  const availableEnvironmentIds = new Set<EnvironmentId>([env1]);
  let latest!: ReturnType<typeof useHomeListOptions>;

  function Probe() {
    const value = useHomeListOptions(availableEnvironmentIds);
    useLayoutEffect(() => {
      latest = value;
    });
    return null;
  }

  const root = createRoot(document.createElement("div"));
  act(() =>
    root.render(
      <RegistryContext.Provider value={registry}>
        <HomeListOptionsProvider projectGroupingMode="repository" savedFilters={savedFilters}>
          <Probe />
        </HomeListOptionsProvider>
      </RegistryContext.Provider>,
    ),
  );

  return {
    env1,
    get current() {
      return latest;
    },
    [Symbol.dispose]() {
      act(() => root.unmount());
      registry.dispose();
    },
  };
}

describe("HomeListOptionsProvider", () => {
  it("hydrates legacy savedFilters without statusBuckets and persists status filter changes", () => {
    using harness = setup({
      environmentId: EnvironmentId.make("env-1"),
      projectKey: "proj-1",
    });

    expect(harness.current.options.selectedEnvironmentId).toBe(harness.env1);
    expect(harness.current.options.selectedProjectKey).toBe("proj-1");
    expect(harness.current.options.selectedStatusBuckets).toEqual([]);

    act(() => {
      harness.current.toggleSelectedStatusBucket("failed");
      harness.current.toggleSelectedStatusBucket("working");
    });

    expect(harness.current.options.selectedStatusBuckets).toEqual(["working", "failed"]);
    expect(savePreferences).toHaveBeenLastCalledWith({
      threadListFilters: {
        environmentId: harness.env1,
        projectKey: "proj-1",
        statusBuckets: ["working", "failed"],
      },
    });

    act(() => {
      harness.current.toggleSelectedStatusBucket("failed");
    });
    expect(harness.current.options.selectedStatusBuckets).toEqual(["working"]);
    expect(savePreferences).toHaveBeenLastCalledWith({
      threadListFilters: {
        environmentId: harness.env1,
        projectKey: "proj-1",
        statusBuckets: ["working"],
      },
    });

    act(() => {
      harness.current.setSelectedProjectKey(null);
    });
    expect(savePreferences).toHaveBeenLastCalledWith({
      threadListFilters: {
        environmentId: harness.env1,
        projectKey: null,
        statusBuckets: ["working"],
      },
    });

    act(() => {
      harness.current.clearSelectedStatusBuckets();
    });
    expect(harness.current.options.selectedStatusBuckets).toEqual([]);
    expect(savePreferences).toHaveBeenLastCalledWith({
      threadListFilters: {
        environmentId: harness.env1,
        projectKey: null,
        statusBuckets: [],
      },
    });

    const callCountAfterClear = savePreferences.mock.calls.length;
    act(() => {
      harness.current.clearSelectedStatusBuckets();
    });
    expect(savePreferences).toHaveBeenCalledTimes(callCountAfterClear);
  });

  it("restores saved statusBuckets in canonical order", () => {
    using harness = setup({
      environmentId: null,
      projectKey: null,
      statusBuckets: ["idle", "attention", "idle"],
    });

    expect(harness.current.options.selectedStatusBuckets).toEqual(["attention", "idle"]);
  });
});
