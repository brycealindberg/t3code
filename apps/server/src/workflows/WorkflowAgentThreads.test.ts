import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  type ModelSelection,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import { modelSelectionsEqual } from "@t3tools/shared/model";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { ServerEnvironment } from "../environment/ServerEnvironment.ts";
import { ThreadIssueService } from "../orchestration-v2/ThreadIssueService.ts";
import {
  ThreadLaunchService,
  type ThreadLaunchInput,
} from "../orchestration-v2/ThreadLaunchService.ts";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import { PeerLinks } from "../peer/PeerLinks.ts";
import { PeerMcpClient } from "../peer/PeerMcpClient.ts";
import { ProjectService } from "../project/ProjectService.ts";
import { ProviderRegistry } from "../provider/ProviderRegistry.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { WorkflowAgents } from "./WorkflowAgents.ts";
import * as WorkflowAgentThreads from "./WorkflowAgentThreads.ts";
import { unavailable, WorkflowForge } from "./WorkflowForge.ts";

const selection = (model: string, effort: string, instance = "codex"): ModelSelection => ({
  instanceId: ProviderInstanceId.make(instance),
  model,
  options: [{ id: "reasoningEffort", value: effort }],
});

const local = (
  threads: Partial<ThreadManagementService["Service"]>,
  launches: Partial<ThreadLaunchService["Service"]> = {},
  driverKind = "codex",
) =>
  WorkflowAgentThreads.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        NodeCrypto.layer,
        Layer.mock(ServerEnvironment)({
          getEnvironmentId: Effect.succeed(EnvironmentId.make("here")),
        }),
        Layer.mock(PeerMcpClient)({}),
        Layer.mock(PeerLinks)({}),
        Layer.succeed(WorkflowForge, unavailable),
        Layer.mock(ThreadIssueService)({}),
        Layer.mock(ThreadLaunchService)(launches),
        Layer.mock(ProjectService)({ getById: (id) => Effect.succeedSome({ id } as never) }),
        ServerSettingsService.layerTest({
          defaultModelSelection: selection("unrelated", "low", "other"),
        }),
        Layer.mock(ProviderRegistry)({
          getProviders: Effect.succeed([
            {
              instanceId: ProviderInstanceId.make("codex"),
              driver: ProviderDriverKind.make(driverKind),
              enabled: true,
              installed: true,
              version: null,
              status: "ready",
              auth: { status: "authenticated" },
              checkedAt: "2026-11-29T00:00:00Z",
              models: [],
              skills: [],
              slashCommands: [],
            } satisfies ServerProvider,
          ]),
        }),
        Layer.mock(ThreadManagementService)({
          hasReceipt: () => Effect.succeed(false),
          ...threads,
        }),
      ),
    ),
  );

const job = {
  key: "run/review/0",
  origin: { runId: "run", workflow: "fix", step: "review" },
  title: "review",
  prompt: "Review the fix",
  outputSchema: { type: "object" },
  project: "p",
  environment: undefined,
  thread: undefined,
  model: selection("gpt-6.2-astra", "xhigh"),
  pinModel: true as const,
};

it.effect(
  "a pinned initial launch carries its selection into the first turn and refuses a different driver behind the instance",
  () =>
    Effect.gen(function* () {
      for (const driver of ["codex", "legacy"]) {
        const launched: ThreadLaunchInput[] = [];
        const layer = local(
          {},
          {
            launch: (input) =>
              Effect.sync(() => {
                launched.push(input);
                return {
                  threadId: input.threadId,
                  projection: {
                    runs: [{ id: "first", userMessageId: input.initialMessage?.messageId }],
                  },
                } as never;
              }),
          },
          driver,
        );
        const result = yield* Effect.provide(
          Effect.flatMap(WorkflowAgents, (agents) => agents.start(job)),
          layer,
        ).pipe(Effect.result);
        assert.equal(result._tag, driver === "codex" ? "Success" : "Failure");
        assert.deepStrictEqual(
          launched.map((call) => [
            call.modelSelection,
            call.initialMessage?.requiredModelSelection,
          ]),
          driver === "codex" ? [[job.model, job.model]] : [],
        );
      }
    }),
);

it.effect(
  "a pinned schema correction refuses an incompatible or rebound thread and keeps a stronger compatible effort",
  () =>
    Effect.gen(function* () {
      const required = selection("gpt-6.2-astra", "xhigh");
      const stronger = selection("gpt-6.2-astra", "ultra");
      const wrong = selection("gpt-6.2-sol", "ultra");
      for (const [snapshot, current, accepts] of [
        [stronger, stronger, true],
        [wrong, wrong, false],
        [selection("gpt-6.2-astra", "high"), selection("gpt-6.2-astra", "high"), false],
        [required, wrong, false],
        [required, selection("original", "high", "legacy"), false],
      ] as const) {
        const deliveries: ModelSelection[] = [];
        const layer = local({
          getThreadShell: () =>
            Effect.succeed({
              projectId: ProjectId.make("p"),
              providerInstanceId: snapshot.instanceId,
              modelSelection: snapshot,
              deletedAt: null,
            } as never),
          sendToThread: (message) =>
            Effect.suspend(() => {
              if (
                message.requiredModelSelection &&
                !modelSelectionsEqual(message.requiredModelSelection, current)
              ) {
                return Effect.fail(new Error("The thread selection changed") as never);
              }
              deliveries.push(message.modelSelection ?? current);
              return Effect.succeed({ run: { id: "corrected" } } as never);
            }),
        });
        const result = yield* Effect.provide(
          Effect.flatMap(WorkflowAgents, (agents) =>
            agents.start({
              ...job,
              key: "run/review/0/correct/0",
              prompt: "Submit the result",
              thread: "original-thread",
            }),
          ),
          layer,
        ).pipe(Effect.result);
        assert.equal(result._tag, accepts ? "Success" : "Failure");
        assert.deepStrictEqual(deliveries, accepts ? [stronger] : []);
      }
    }),
);
