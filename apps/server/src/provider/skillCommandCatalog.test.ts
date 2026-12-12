import { assert, it } from "@effect/vitest";
import { ProviderDriverKind, ProviderInstanceId, type ServerProvider } from "@t3tools/contracts";
import { isSlashCommand } from "@t3tools/shared/composerTrigger";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

import { resolveSlashCommandCatalog } from "./skillCommandCatalog.ts";

const instanceId = ProviderInstanceId.make("codex");
const provider: ServerProvider = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-12-11T00:00:00Z",
  models: [],
  skills: [],
  slashCommands: [],
};
const workspace = {
  cwd: "/work/new-worktree",
  checkedAt: provider.checkedAt,
  skills: [{ name: "review", path: "/work/.agents/skills/review/SKILL.md", enabled: true }],
  slashCommands: [],
};

it.effect("discovers repo-only skills before classifying a new worktree prompt", () =>
  Effect.gen(function* () {
    const refresh = vi.fn(() => Effect.succeed([{ ...provider, workspaceSnapshots: [workspace] }]));
    const catalog = yield* resolveSlashCommandCatalog(
      { getProviders: Effect.succeed([provider]), refreshWorkspaceSnapshot: refresh },
      ["/compact", "/review these changes"],
      instanceId,
      workspace.cwd,
      () => Effect.succeed("/work/repository"),
    );
    assert.deepEqual(refresh.mock.calls, [
      [{ instanceId, cwd: workspace.cwd, scanCwd: "/work/repository" }],
    ]);
    assert.equal(
      isSlashCommand({ text: "/review these changes", attachments: [] }, catalog),
      false,
    );
    assert.equal(isSlashCommand({ text: "/compact", attachments: [] }, catalog), true);
  }),
);

it.effect.each(["ordinary prompt", "Use /review", "/goal", "/tmp/review", "$review"])(
  "does not scan for %s",
  (text) =>
    Effect.gen(function* () {
      const refresh = vi.fn(() => Effect.succeed([provider]));
      yield* resolveSlashCommandCatalog(
        { getProviders: Effect.succeed([provider]), refreshWorkspaceSnapshot: refresh },
        text,
        instanceId,
        workspace.cwd,
      );
      assert.equal(refresh.mock.calls.length, 0);
    }),
);

it.effect("reuses a complete workspace catalog", () =>
  Effect.gen(function* () {
    const refresh = vi.fn(() => Effect.succeed([provider]));
    const catalog = yield* resolveSlashCommandCatalog(
      {
        getProviders: Effect.succeed([{ ...provider, workspaceSnapshots: [workspace] }]),
        refreshWorkspaceSnapshot: refresh,
      },
      "/review",
      instanceId,
      workspace.cwd,
    );
    assert.equal(catalog, workspace);
    assert.equal(refresh.mock.calls.length, 0);
  }),
);

it.effect("discovers exact skill commands ahead of machine-wide builtin aliases", () =>
  Effect.gen(function* () {
    const machine = {
      ...provider,
      slashCommands: [{ name: "status", builtin: true, aliases: ["review"] }],
    };
    const scoped = { ...workspace, slashCommands: [...machine.slashCommands, { name: "review" }] };
    const refresh = vi.fn(() => Effect.succeed([{ ...machine, workspaceSnapshots: [scoped] }]));
    const catalog = yield* resolveSlashCommandCatalog(
      { getProviders: Effect.succeed([machine]), refreshWorkspaceSnapshot: refresh },
      "/review",
      instanceId,
      workspace.cwd,
    );
    assert.equal(refresh.mock.calls.length, 1);
    assert.equal(isSlashCommand({ text: "/review", attachments: [] }, catalog), false);
  }),
);

it.effect("bounds discovery when a provider scan never returns", () =>
  Effect.gen(function* () {
    const fiber = yield* resolveSlashCommandCatalog(
      { getProviders: Effect.succeed([provider]), refreshWorkspaceSnapshot: () => Effect.never },
      "/review",
      instanceId,
      workspace.cwd,
    ).pipe(Effect.forkChild);
    yield* TestClock.adjust("30 seconds");
    assert.equal(yield* Fiber.join(fiber), provider);
  }),
);
