import { ThreadId } from "@t3tools/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  markThreadUnread,
  markThreadVisited,
  parsePersistedState,
  PERSISTED_STATE_KEY,
  type PersistedUiState,
  persistState,
  reorderProjects,
  type UiState,
  useUiStateStore,
} from "./uiStateStore";

function makeUiState(overrides: Partial<UiState> = {}): UiState {
  return {
    projectExpandedById: {},
    projectOrder: [],
    sidebarProjectScopeKeys: [],
    sidebarEnvironmentScopeIds: [],
    sidebarStatusFilterBuckets: [],
    sidebarCustomGroupExpandedById: {},
    sidebarLocalThreadGroups: [],
    sidebarLocalThreadGroupAssignments: {},
    threadLastVisitedAtById: {},
    defaultAdvertisedEndpointKey: null,
    pullRequestMergeMethod: "merge",
    ...overrides,
  };
}

describe("uiStateStore pure functions", () => {
  it("stores server timestamps without moving visit state backwards", () => {
    const threadId = ThreadId.make("thread-1");
    const initialState = makeUiState();
    const visited = markThreadVisited(initialState, threadId, "2026-02-25T12:30:00.700Z");

    expect(visited.threadLastVisitedAtById[threadId]).toBe("2026-02-25T12:30:00.700Z");
    expect(markThreadVisited(visited, threadId, "2026-02-25T12:30:00.000Z")).toBe(visited);
    expect(markThreadVisited(visited, threadId, "not-a-date")).toBe(visited);
  });

  it("marks a completed thread unread using the server completion timestamp", () => {
    const threadId = ThreadId.make("thread-1");
    const initialState = makeUiState({
      threadLastVisitedAtById: {
        [threadId]: "2026-02-25T12:35:00.000Z",
      },
    });

    const next = markThreadUnread(initialState, threadId, "2026-02-25T12:30:00.000Z");

    expect(next.threadLastVisitedAtById[threadId]).toBe("2026-02-25T12:29:59.999Z");
    expect(markThreadUnread(next, threadId, null)).toBe(next);
  });

  it("moves grouped project members together", () => {
    const keyALocal = "env-local:proj-a";
    const keyARemote = "env-remote:proj-a";
    const keyB = "env-local:proj-b";
    const keyC = "env-local:proj-c";
    const currentOrder = [keyALocal, keyARemote, keyB, keyC];

    const next = reorderProjects(makeUiState(), currentOrder, [keyALocal, keyARemote], [keyC]);

    expect(next.projectOrder).toEqual([keyB, keyC, keyALocal, keyARemote]);
  });
});

describe("parsePersistedState", () => {
  it("hydrates raw UI-owned state without server entities", () => {
    const parsed = parsePersistedState({
      projectExpandedById: {
        logical: false,
        invalid: "no" as unknown as boolean,
      },
      projectOrder: ["physical-b", "", "physical-a", "physical-b"],
      threadLastVisitedAtById: {
        "environment:thread-1": "2026-02-25T12:35:00.000Z",
        invalid: "not-a-date",
      },
      defaultAdvertisedEndpointKey: "desktop-core:lan:http",
      sidebarEnvironmentScopeIds: ["env-a", "", "env-b", "env-a"],
      sidebarStatusFilterBuckets: [
        "working",
        "invalid" as unknown as "working",
        "failed",
        "working",
      ],
      sidebarCustomGroupExpandedById: {
        "grp-1": false,
      },
      sidebarLocalThreadGroups: [{ id: "grp-1", name: "Launch" }],
      sidebarLocalThreadGroupAssignments: {
        "env-a:thread-1": "grp-1",
        "env-a:dangling": "missing",
      },
    });

    expect(parsed).toEqual({
      projectExpandedById: {
        logical: false,
      },
      projectOrder: ["physical-b", "physical-a"],
      threadLastVisitedAtById: {
        "environment:thread-1": "2026-02-25T12:35:00.000Z",
      },
      defaultAdvertisedEndpointKey: "desktop-core:lan:http",
      sidebarProjectScopeKeys: [],
      sidebarEnvironmentScopeIds: ["env-a", "env-b"],
      sidebarStatusFilterBuckets: ["working", "failed"],
      sidebarCustomGroupExpandedById: { "grp-1": false },
      sidebarLocalThreadGroups: [{ id: "grp-1", name: "Launch" }],
      sidebarLocalThreadGroupAssignments: { "env-a:thread-1": "grp-1" },
      pullRequestMergeMethod: "merge",
    });
  });
});

function createLocalStorageStub(): Storage {
  const store = new Map<string, string>();
  return {
    clear: () => {
      store.clear();
    },
    getItem: (key) => store.get(key) ?? null,
    key: (index) => [...store.keys()][index] ?? null,
    get length() {
      return store.size;
    },
    removeItem: (key) => {
      store.delete(key);
    },
    setItem: (key, value) => {
      store.set(key, value);
    },
  };
}

describe("uiStateStore persistence", () => {
  let localStorageStub: Storage;

  beforeEach(() => {
    localStorageStub = createLocalStorageStub();
    vi.stubGlobal("window", { localStorage: localStorageStub });
    vi.stubGlobal("localStorage", localStorageStub);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("persists raw UI preferences including thread visit markers", () => {
    const state = makeUiState({
      projectExpandedById: {
        logical: false,
      },
      projectOrder: ["physical-b", "physical-a"],
      threadLastVisitedAtById: {
        "environment:thread-1": "2026-02-25T12:35:00.000Z",
      },
      defaultAdvertisedEndpointKey: "desktop-core:lan:http",
      sidebarEnvironmentScopeIds: ["env-a"],
      sidebarStatusFilterBuckets: ["attention", "failed"],
    });

    persistState(state);

    const persisted = JSON.parse(
      localStorageStub.getItem(PERSISTED_STATE_KEY) ?? "{}",
    ) as PersistedUiState;
    expect(persisted).toEqual({
      projectExpandedById: {
        logical: false,
      },
      projectOrder: ["physical-b", "physical-a"],
      threadLastVisitedAtById: {
        "environment:thread-1": "2026-02-25T12:35:00.000Z",
      },
      defaultAdvertisedEndpointKey: "desktop-core:lan:http",
      sidebarProjectScopeKeys: [],
      sidebarProjectScopeKey: null,
      sidebarEnvironmentScopeIds: ["env-a"],
      sidebarStatusFilterBuckets: ["attention", "failed"],
      sidebarCustomGroupExpandedById: {},
      sidebarLocalThreadGroups: [],
      sidebarLocalThreadGroupAssignments: {},
      pullRequestMergeMethod: "merge",
    });
    expect(parsePersistedState(persisted)).toEqual({
      ...state,
    });
  });

  it("updates and sanitizes sidebar environment and status filters on the store", () => {
    const store = useUiStateStore.getState();
    store.setSidebarEnvironmentScopeIds(["env-1", "", "env-2", "env-1"]);
    store.setSidebarStatusFilterBuckets(["done", "bogus" as unknown as "done", "waiting", "done"]);

    expect(useUiStateStore.getState().sidebarEnvironmentScopeIds).toEqual(["env-1", "env-2"]);
    expect(useUiStateStore.getState().sidebarStatusFilterBuckets).toEqual(["done", "waiting"]);

    const beforeNoop = useUiStateStore.getState();
    store.setSidebarEnvironmentScopeIds(["env-1", "env-2"]);
    store.setSidebarStatusFilterBuckets(["done", "waiting"]);
    expect(useUiStateStore.getState()).toBe(beforeNoop);

    store.setSidebarEnvironmentScopeIds([]);
    store.setSidebarStatusFilterBuckets([]);
    expect(useUiStateStore.getState().sidebarEnvironmentScopeIds).toEqual([]);
    expect(useUiStateStore.getState().sidebarStatusFilterBuckets).toEqual([]);
  });
});
