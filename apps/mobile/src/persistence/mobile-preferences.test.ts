import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { vi } from "vite-plus/test";

vi.mock("expo-secure-store", () => ({
  getItemAsync: vi.fn(),
  setItemAsync: vi.fn(),
  deleteItemAsync: vi.fn(),
}));

import * as MobileDatabase from "./mobile-database";
import * as MobilePreferences from "./mobile-preferences";
import * as MobileSecureStorage from "./mobile-secure-storage";

function makePreferencesLayer(initialStored?: MobileDatabase.StoredPreferencesJson) {
  let stored = initialStored
    ? Option.some(initialStored)
    : Option.none<MobileDatabase.StoredPreferencesJson>();
  const secure = new Map<string, string>();

  const databaseLayer = Layer.succeed(
    MobileDatabase.MobileDatabase,
    MobileDatabase.MobileDatabase.of({
      loadCache: () => Effect.succeedNone,
      listCache: () => Effect.succeed([]),
      saveCache: () => Effect.void,
      removeCache: () => Effect.void,
      clearCacheKind: () => Effect.void,
      clearEnvironmentCache: () => Effect.void,
      clearAllCaches: Effect.void,
      inspectCaches: Effect.succeed([]),
      loadPreferencesJson: Effect.sync(() => stored),
      savePreferencesJson: (payload, updatedAt) =>
        Effect.sync(() => {
          stored = Option.some({ payload, updatedAt });
        }),
    }),
  );

  const secureStorageLayer = Layer.succeed(
    MobileSecureStorage.MobileSecureStorage,
    MobileSecureStorage.MobileSecureStorage.of({
      getItem: (key) => Effect.sync(() => secure.get(key) ?? null),
      setItem: (key, value) =>
        Effect.sync(() => {
          secure.set(key, value);
        }),
      removeItem: (key) =>
        Effect.sync(() => {
          secure.delete(key);
        }),
    }),
  );

  return MobilePreferences.layer.pipe(
    Layer.provide(Layer.merge(databaseLayer, secureStorageLayer)),
  );
}

describe("mobile preferences threadListFilters", () => {
  it.effect("loads legacy threadListFilters without statusBuckets", () =>
    Effect.gen(function* () {
      const store = yield* MobilePreferences.MobilePreferencesStore;
      const loaded = yield* store.load;
      expect(loaded.threadListFilters).toEqual({
        environmentId: EnvironmentId.make("env-1"),
        projectKey: "proj-1",
      });
    }).pipe(
      Effect.provide(
        makePreferencesLayer({
          payload: JSON.stringify({
            threadListFilters: { environmentId: "env-1", projectKey: "proj-1" },
          }),
          updatedAt: 1,
        }),
      ),
    ),
  );

  it.effect("persists and reloads statusBuckets alongside environment and project filters", () =>
    Effect.gen(function* () {
      const store = yield* MobilePreferences.MobilePreferencesStore;
      yield* store.savePatch({
        threadListFilters: {
          environmentId: EnvironmentId.make("env-1"),
          projectKey: "proj-1",
          statusBuckets: ["working", "failed"],
        },
      });
      const loaded = yield* store.load;
      expect(loaded.threadListFilters).toEqual({
        environmentId: EnvironmentId.make("env-1"),
        projectKey: "proj-1",
        statusBuckets: ["working", "failed"],
      });
    }).pipe(Effect.provide(makePreferencesLayer())),
  );

  it.effect(
    "sanitizes invalid or duplicate statusBuckets without dropping environment/project",
    () =>
      Effect.gen(function* () {
        const store = yield* MobilePreferences.MobilePreferencesStore;
        const loaded = yield* store.load;
        expect(loaded.threadListFilters).toEqual({
          environmentId: EnvironmentId.make("env-1"),
          projectKey: "proj-1",
          statusBuckets: ["working", "failed"],
        });
      }).pipe(
        Effect.provide(
          makePreferencesLayer({
            payload: JSON.stringify({
              threadListFilters: {
                environmentId: "env-1",
                projectKey: "proj-1",
                statusBuckets: ["failed", "unknown-bucket", "working", "failed"],
              },
            }),
            updatedAt: 1,
          }),
        ),
      ),
  );
});
