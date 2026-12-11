import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  type ModelSelection,
  type OrchestrationV2ProviderCapabilities,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2ProviderThread,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  type RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

const driver = ProviderDriverKind.make("codex");
const providerInstanceId = ProviderInstanceId.make("codex-restart-test");
const initialSelection = {
  instanceId: providerInstanceId,
  model: "restart-model-a",
} satisfies ModelSelection;
const replacementSelection = {
  instanceId: providerInstanceId,
  model: "restart-model-b",
} satisfies ModelSelection;
const modelSwitches = (projection: OrchestrationV2ThreadProjection) =>
  projection.turnItems.flatMap((item) =>
    item.type === "user_message" && item.modelSwitch !== undefined ? [item.modelSwitch] : [],
  );
const pooledCapabilities: OrchestrationV2ProviderCapabilities = CodexProviderCapabilitiesV2;
const exclusiveCapabilities: OrchestrationV2ProviderCapabilities = {
  ...CodexProviderCapabilitiesV2,
  sessions: {
    ...CodexProviderCapabilitiesV2.sessions,
    supportsMultipleProviderThreadsPerSession: false,
    supportsModelSwitchInSession: false,
  },
};

interface ActiveTurn {
  readonly input: ProviderAdapter.ProviderAdapterV2TurnInput;
  readonly providerTurnId: ProviderTurnId;
}

interface RestartAdapterState {
  readonly heldModel?: string;
  readonly activeTurn: ActiveTurn | null;
  readonly opened: ReadonlyArray<{
    readonly model: string | null;
    readonly cwd: string | null;
  }>;
  readonly started: ReadonlyArray<{
    readonly model: string;
    readonly cwd: string | null;
    readonly attemptId: string;
  }>;
  readonly closedSessionCount: number;
  readonly failedReplacementOpen: boolean;
}

function makeRestartAdapter(
  state: Ref.Ref<RestartAdapterState>,
  sessionCapabilities: OrchestrationV2ProviderCapabilities = pooledCapabilities,
  providerInstanceId = initialSelection.instanceId,
): ProviderAdapter.ProviderAdapterV2["Service"] {
  return {
    instanceId: providerInstanceId,
    driver,
    getCapabilities: () => Effect.succeed(sessionCapabilities),
    planSelectionTransition: ({ current, target }) =>
      Effect.succeed(
        current.model === target.model
          ? ({ type: "apply_on_next_turn" } as const)
          : ({ type: "restart_session" } as const),
      ),
    openSession: (sessionInput) =>
      Effect.gen(function* () {
        const failThisOpen = yield* Ref.modify(state, (current) => {
          const shouldFail =
            sessionInput.modelSelection.model === replacementSelection.model &&
            !current.failedReplacementOpen;
          return [
            shouldFail,
            {
              ...current,
              failedReplacementOpen: current.failedReplacementOpen || shouldFail,
              opened: [
                ...current.opened,
                {
                  model: sessionInput.modelSelection.model,
                  cwd: sessionInput.runtimePolicy.cwd,
                },
              ],
            },
          ] as const;
        });
        if (failThisOpen) {
          return yield* new ProviderAdapter.ProviderAdapterOpenSessionError({
            driver,
            providerSessionId: sessionInput.providerSessionId,
            cause: "simulated replacement open failure",
          });
        }

        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        const now = yield* DateTime.now;
        const providerSession: OrchestrationV2ProviderSession = {
          id: sessionInput.providerSessionId,
          driver,
          providerInstanceId,
          status: "ready",
          cwd: sessionInput.runtimePolicy.cwd ?? "/fallback",
          model: sessionInput.modelSelection.model,
          capabilities: sessionCapabilities,
          createdAt: now,
          updatedAt: now,
          lastError: null,
        };
        yield* Effect.addFinalizer(() =>
          Ref.update(state, (current) => ({
            ...current,
            closedSessionCount: current.closedSessionCount + 1,
          })),
        );

        const publishTerminal = (active: ActiveTurn, status: "completed" | "interrupted") =>
          Effect.gen(function* () {
            const occurredAt = yield* DateTime.now;
            yield* Queue.offer(events, {
              type: "provider_turn.updated",
              driver,
              providerTurn: {
                id: active.providerTurnId,
                providerThreadId: active.input.providerThread.id,
                nodeId: active.input.rootNodeId,
                runAttemptId: active.input.attemptId,
                nativeTurnRef: {
                  driver,
                  nativeId: `native:${active.providerTurnId}`,
                  strength: "strong",
                },
                ordinal: active.input.providerTurnOrdinal,
                status,
                startedAt: occurredAt,
                completedAt: occurredAt,
              },
            });
            yield* Queue.offer(events, {
              type: "turn.terminal",
              driver,
              providerThreadId: active.input.providerThread.id,
              providerTurnId: active.providerTurnId,
              runOrdinal: active.input.runOrdinal,
              status,
              failure: null,
              threadDisposition: "reusable",
            });
          });

        return {
          instanceId: providerInstanceId,
          driver,
          providerSessionId: sessionInput.providerSessionId,
          providerSession,
          events: Stream.fromQueue(events),
          ensureThread: (threadInput) =>
            Effect.gen(function* () {
              const createdAt = yield* DateTime.now;
              return {
                id: ProviderThreadId.make(`provider-thread:${threadInput.threadId}`),
                driver,
                providerInstanceId,
                providerSessionId: sessionInput.providerSessionId,
                appThreadId: threadInput.threadId,
                ownerNodeId: null,
                nativeThreadRef: {
                  driver,
                  nativeId: `native-thread:${threadInput.threadId}`,
                  strength: "strong",
                },
                nativeConversationHeadRef: null,
                status: "idle",
                firstRunOrdinal: null,
                lastRunOrdinal: null,
                handoffIds: [],
                forkedFrom: null,
                createdAt,
                updatedAt: createdAt,
              } satisfies OrchestrationV2ProviderThread;
            }),
          resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
          startTurn: (input) =>
            Effect.gen(function* () {
              yield* Ref.update(state, (current) => ({
                ...current,
                started: [
                  ...current.started,
                  {
                    model: input.modelSelection.model,
                    cwd: input.runtimePolicy.cwd,
                    attemptId: input.attemptId,
                  },
                ],
              }));
              const active = {
                input,
                providerTurnId: ProviderTurnId.make(`provider-turn:${input.attemptId}`),
              } satisfies ActiveTurn;
              if (
                input.modelSelection.model ===
                ((yield* Ref.get(state)).heldModel ?? initialSelection.model)
              ) {
                const occurredAt = yield* DateTime.now;
                yield* Ref.update(state, (current) => ({ ...current, activeTurn: active }));
                yield* Queue.offer(events, {
                  type: "provider_turn.updated",
                  driver,
                  providerTurn: {
                    id: active.providerTurnId,
                    providerThreadId: input.providerThread.id,
                    nodeId: input.rootNodeId,
                    runAttemptId: input.attemptId,
                    nativeTurnRef: {
                      driver,
                      nativeId: `native:${active.providerTurnId}`,
                      strength: "strong",
                    },
                    ordinal: input.providerTurnOrdinal,
                    status: "running",
                    startedAt: occurredAt,
                    completedAt: null,
                  },
                });
                return;
              }
              yield* publishTerminal(active, "completed");
            }),
          steerTurn: () => Effect.void,
          interruptTurn: () =>
            Effect.gen(function* () {
              const active = (yield* Ref.get(state)).activeTurn;
              if (active !== null) {
                const updatedAt = yield* DateTime.now;
                yield* Queue.offer(events, {
                  type: "provider_thread.updated",
                  driver,
                  providerThread: {
                    ...active.input.providerThread,
                    status: "idle",
                    updatedAt,
                  },
                });
                yield* publishTerminal(active, "interrupted");
                yield* Ref.update(state, (current) => ({ ...current, activeTurn: null }));
              }
            }),
          respondToRuntimeRequest: () => Effect.void,
          readThreadSnapshot: () => Effect.die("unused readThreadSnapshot"),
          rollbackThread: () => Effect.die("unused rollbackThread"),
          forkThread: () => Effect.die("unused forkThread"),
        };
      }),
  };
}

it.live("retries a failed selection restart session open before completing", () =>
  Effect.gen(function* () {
    const cwd = yield* checkpointWorkspace("selection-restart-lifecycle");
    const threadId = ThreadId.make("thread:selection-restart-lifecycle");
    const state = yield* Ref.make<RestartAdapterState>({
      activeTurn: null,
      opened: [],
      started: [],
      closedSessionCount: 0,
      failedReplacementOpen: false,
    });
    const layerRegistry = ProviderAdapterRegistry.layerSingle(makeRestartAdapter(state));

    const result = yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const eventSink = yield* EventSink.EventSinkV2;

      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("command:selection-restart:create"),
        threadId,
        projectId: ProjectId.make("project:selection-restart"),
        title: "Selection restart",
        modelSelection: initialSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: cwd,
      });
      const running = yield* eventSink
        .stream({
          threadId,
          afterSequence: yield* eventSink.latestSequence({ threadId }),
        })
        .pipe(
          Stream.map((stored) => stored.event),
          Stream.filter(
            (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("command:selection-restart:first"),
        threadId,
        messageId: MessageId.make("message:selection-restart:first"),
        text: "first",
        attachments: [],
        modelSelection: initialSelection,
        dispatchMode: { type: "start_immediately" },
      });
      yield* Fiber.join(running);
      yield* worker.drain();
      const activeProjection = yield* orchestrator.getThreadProjection(threadId);
      assert.isTrue(activeProjection.providerTurns.some((turn) => turn.status === "running"));
      const activeRunId = activeProjection.runs[0]?.id;
      if (activeRunId === undefined) {
        return yield* Effect.die("active restart test run is missing");
      }

      const completed = yield* eventSink
        .stream({
          threadId,
          afterSequence: yield* eventSink.latestSequence({ threadId }),
        })
        .pipe(
          Stream.map((stored) => stored.event),
          Stream.filter(
            (event) => event.type === "run.updated" && event.payload.status === "completed",
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("command:selection-restart:second"),
        threadId,
        messageId: MessageId.make("message:selection-restart:second"),
        text: "second",
        attachments: [],
        modelSelection: replacementSelection,
        dispatchMode: { type: "restart_active", targetRunId: activeRunId },
      });
      yield* Fiber.join(completed);
      yield* worker.drain();
      return {
        projection: yield* orchestrator.getThreadProjection(threadId),
        captured: yield* Ref.get(state),
      };
    }).pipe(
      Effect.provide(
        ProviderReplayHarness.layerWithRegistry(
          { name: "selection-restart-lifecycle" },
          layerRegistry,
        ),
      ),
    );
    const { projection, captured } = result;

    assert.lengthOf(projection.runs, 1);
    assert.lengthOf(projection.attempts, 2);
    assert.deepEqual(
      projection.attempts.map((attempt) => attempt.status),
      ["superseded", "completed"],
    );
    assert.deepEqual(
      projection.providerTurns.map((turn) => turn.status),
      ["interrupted", "completed"],
    );
    assert.isFalse(
      projection.turnItems.some(
        (item) => item.type === "run_interrupt_request" || item.type === "run_interrupt_result",
      ),
      "selection restart supersede must not project hard-Stop interrupt items",
    );
    assert.equal(projection.runs.at(-1)?.modelSelection.model, replacementSelection.model);
    assert.deepEqual(modelSwitches(projection), [
      { from: initialSelection, to: replacementSelection },
    ]);
    assert.equal(projection.runs.at(-1)?.status, "completed");
    assert.isTrue(captured.failedReplacementOpen);
    assert.equal(captured.closedSessionCount, 0);
    assert.deepEqual(
      captured.opened.map((open) => [open.model, open.cwd]),
      [
        [initialSelection.model, cwd],
        [replacementSelection.model, cwd],
        [replacementSelection.model, cwd],
      ],
    );
    assert.deepEqual(
      captured.started.map((turn) => [turn.model, turn.cwd]),
      [
        [initialSelection.model, cwd],
        [replacementSelection.model, cwd],
      ],
    );
    assert.notEqual(
      projection.providerSessions[0]?.id,
      projection.providerThreads[0]?.providerSessionId,
    );
    assert.equal(
      projection.providerThreads[0]?.providerSessionId,
      projection.providerSessions.find((session) => session.model === replacementSelection.model)
        ?.id,
    );
  }),
);

// regression: #22971 an exclusive session closes on detach; that failed the run and held the queue
it.live.each(["pooled", "exclusive"] as const)(
  "a workspace handoff on a %s session completes its run and starts the queued continuation",
  (mode) =>
    Effect.gen(function* () {
      const cwd = yield* checkpointWorkspace(`workspace-handoff-${mode}`);
      const handoffCwd = yield* checkpointWorkspace(`workspace-handoff-${mode}-target`);
      const threadId = ThreadId.make(`thread:workspace-handoff:${mode}`);
      const state = yield* Ref.make<RestartAdapterState>({
        activeTurn: null,
        opened: [],
        started: [],
        closedSessionCount: 0,
        failedReplacementOpen: false,
      });
      const base = makeRestartAdapter(
        state,
        mode === "pooled" ? pooledCapabilities : exclusiveCapabilities,
      );
      const handoffToolId = TurnItemId.make(`turn-item:workspace-handoff:${mode}:tool`);
      // A session that closes on detach is never asked to interrupt: Claude's cannot answer.
      // Its turn is inside the handoff's own tool call, which the closed session never ends.
      const adapter: ProviderAdapter.ProviderAdapterV2["Service"] =
        mode === "pooled"
          ? base
          : {
              ...base,
              openSession: (input) =>
                Effect.gen(function* () {
                  const session = yield* base.openSession(input);
                  const toolEvents =
                    yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
                  return {
                    ...session,
                    events: Stream.merge(session.events, Stream.fromQueue(toolEvents)),
                    startTurn: (turn) =>
                      Effect.gen(function* () {
                        yield* session.startTurn(turn);
                        const now = yield* DateTime.now;
                        yield* Queue.offer(toolEvents, {
                          type: "turn_item.updated",
                          driver,
                          turnItem: {
                            id: handoffToolId,
                            type: "dynamic_tool",
                            threadId: turn.threadId,
                            runId: turn.runId,
                            nodeId: turn.rootNodeId,
                            providerThreadId: turn.providerThread.id,
                            providerTurnId: ProviderTurnId.make(`provider-turn:${turn.attemptId}`),
                            nativeItemRef: null,
                            parentItemId: null,
                            ordinal: 1,
                            status: "running",
                            title: "t3_worktree_handoff",
                            toolName: "t3-code.t3_worktree_handoff",
                            input: {},
                            output: null,
                            startedAt: now,
                            completedAt: null,
                            updatedAt: now,
                          },
                        });
                      }),
                    interruptTurn: () => Effect.die("an exclusive handoff must not interrupt"),
                  };
                }),
            };
      const layerRegistry = ProviderAdapterRegistry.layerSingle(adapter);

      const projection = yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const eventSink = yield* EventSink.EventSinkV2;

        yield* orchestrator.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("command:workspace-handoff:create"),
          threadId,
          projectId: ProjectId.make("project:workspace-handoff"),
          title: "Workspace handoff",
          modelSelection: initialSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: cwd,
        });
        const running = yield* eventSink
          .stream({
            threadId,
            afterSequence: yield* eventSink.latestSequence({ threadId }),
          })
          .pipe(
            Stream.map((stored) => stored.event),
            Stream.filter(
              (event) =>
                event.type === "provider-turn.updated" && event.payload.status === "running",
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped,
          );
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("command:workspace-handoff:first"),
          threadId,
          messageId: MessageId.make("message:workspace-handoff:first"),
          text: "move to a worktree",
          attachments: [],
          modelSelection: initialSelection,
          dispatchMode: { type: "start_immediately" },
        });
        yield* Fiber.join(running);
        yield* worker.drain();

        const settled = yield* eventSink
          .stream({
            threadId,
            afterSequence: yield* eventSink.latestSequence({ threadId }),
          })
          .pipe(
            Stream.map((stored) => stored.event),
            Stream.filter(
              (event) =>
                event.type === "run.updated" &&
                event.payload.status !== "running" &&
                event.payload.status !== "queued" &&
                event.payload.status !== "starting",
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped,
          );
        // The continuation starts from an async run.updated reaction, which drain alone does not await.
        const continuationRunning = yield* eventSink
          .stream({
            threadId,
            afterSequence: yield* eventSink.latestSequence({ threadId }),
          })
          .pipe(
            Stream.map((stored) => stored.event),
            Stream.filter(
              (event) =>
                event.type === "provider-turn.updated" && event.payload.status === "running",
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped,
          );
        // What t3_worktree_handoff dispatches while the calling turn is still running.
        const bound = yield* orchestrator.dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make("command:workspace-handoff:rebind"),
          threadId,
          branch: "repro-handoff",
          worktreePath: handoffCwd,
          continuation: {
            messageId: MessageId.make("message:workspace-handoff:continuation"),
            text: "continue in the worktree",
          },
        });
        // The detach can settle the run at once, so its follow-up must exist in the same commit.
        assert.deepEqual(
          bound.storedEvents.flatMap(({ event }) =>
            event.type === "run.created" ? [event.payload.status] : [],
          ),
          ["queued"],
        );
        yield* Fiber.join(settled);
        yield* Fiber.join(continuationRunning);
        yield* worker.drain();
        return yield* orchestrator.getThreadProjection(threadId);
      }).pipe(
        Effect.provide(
          ProviderReplayHarness.layerWithRegistry(
            { name: `workspace-handoff-${mode}` },
            layerRegistry,
          ),
        ),
      );

      assert.equal(projection.thread.worktreePath, handoffCwd);
      assert.equal(projection.runs[0]?.status, "completed");
      assert.isNotNull(projection.runs[0]?.checkpointId ?? null);
      assert.isFalse(
        projection.turnItems.some(
          (item) => item.type === "run_interrupt_result" || item.type === "error",
        ),
        "an intentional workspace handoff must not project an interrupt result or a failure",
      );
      if (mode === "exclusive") {
        // regression: #39410 the handoff's tool call stayed running after its session closed.
        assert.equal(
          projection.turnItems.find((item) => item.id === handoffToolId)?.status,
          "interrupted",
        );
      }
      assert.deepEqual(
        (yield* Ref.get(state)).started.map((turn) => turn.cwd),
        [cwd, handoffCwd],
      );
    }),
);

it.live("Stop during a restart interrupts the turn the restart could not stop", () =>
  Effect.gen(function* () {
    const cwd = yield* checkpointWorkspace("selection-restart-stop");
    const threadId = ThreadId.make("thread:selection-restart-stop");
    const state = yield* Ref.make<RestartAdapterState>({
      activeTurn: null,
      opened: [],
      started: [],
      closedSessionCount: 0,
      failedReplacementOpen: false,
    });
    const base = makeRestartAdapter(state);
    // A wedged provider ignores the restart's soft cancel; only Stop ends its turn.
    const adapter: ProviderAdapter.ProviderAdapterV2["Service"] = {
      ...base,
      openSession: (input) =>
        base.openSession(input).pipe(
          Effect.map((session) => ({
            ...session,
            interruptTurn: (interrupt: ProviderAdapter.ProviderAdapterV2InterruptInput) =>
              interrupt.requestRuntimeRestart === true
                ? session.interruptTurn(interrupt)
                : Effect.never,
          })),
        ),
    };

    const result = yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const running = yield* orchestrator.streamDomainEvents.pipe(
        Stream.filter(
          (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
        ),
        Stream.take(1),
        Stream.runDrain,
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("command:selection-restart-stop:create"),
        threadId,
        projectId: ProjectId.make("project:selection-restart-stop"),
        title: "Stop during restart",
        modelSelection: initialSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: cwd,
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("command:selection-restart-stop:first"),
        threadId,
        messageId: MessageId.make("message:selection-restart-stop:first"),
        text: "first",
        attachments: [],
        modelSelection: initialSelection,
        dispatchMode: { type: "start_immediately" },
      });
      yield* worker.drain();
      yield* Fiber.join(running);
      const runId = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!.id;

      yield* orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("command:selection-restart-stop:steer"),
        threadId,
        messageId: MessageId.make("message:selection-restart-stop:steer"),
        text: "Are you still going?",
        attachments: [],
        modelSelection: initialSelection,
        dispatchMode: { type: "restart_active", targetRunId: runId },
      });
      yield* orchestrator.dispatch({
        type: "run.interrupt",
        commandId: CommandId.make("command:selection-restart-stop:stop"),
        threadId,
        runId,
      });
      yield* worker.drain();
      return {
        projection: yield* orchestrator.getThreadProjection(threadId),
        captured: yield* Ref.get(state),
      };
    }).pipe(
      Effect.provide(
        ProviderReplayHarness.layerWithRegistry(
          { name: "selection-restart-stop" },
          ProviderAdapterRegistry.layerSingle(adapter),
        ),
      ),
    );

    assert.isNull(result.captured.activeTurn);
    assert.lengthOf(result.captured.started, 1);
    assert.equal(result.projection.runs[0]?.status, "interrupted");
    assert.deepEqual(
      result.projection.providerTurns.map((turn) => turn.status),
      ["interrupted"],
    );
  }),
);

const accountSwitchModes = [
  "active",
  "idle",
  "selection-command",
  "pooled",
  "separate-home",
  "active-separate-home",
] as const;

it.live.each(accountSwitchModes)(
  "preserves native history only for compatible account switches (%s)",
  (mode) =>
    Effect.gen(function* () {
      const name = `shared-home-${mode}`;
      const active = mode === "active" || mode === "active-separate-home";
      const separateHome = mode === "separate-home" || mode === "active-separate-home";
      const cwd = yield* checkpointWorkspace(name);
      const threadId = ThreadId.make(`thread:${name}`);
      const targetId = ProviderInstanceId.make("codex-shadow-account");
      const state = yield* Ref.make<RestartAdapterState>({
        activeTurn: null,
        opened: [],
        started: [],
        closedSessionCount: 0,
        failedReplacementOpen: true,
      });
      const resumes: Array<{
        instanceId: ProviderInstanceId;
        nativeId: string | null | undefined;
      }> = [];
      const messages: string[] = [];
      const capabilities = mode === "pooled" ? pooledCapabilities : exclusiveCapabilities;
      const adapters = [providerInstanceId, targetId].map((instanceId) => {
        const base = makeRestartAdapter(state, capabilities, instanceId);
        return {
          ...base,
          openSession: (input) =>
            base.openSession(input).pipe(
              Effect.map((session) => ({
                ...session,
                resumeThread: (input) =>
                  Effect.gen(function* () {
                    resumes.push({
                      instanceId,
                      nativeId: input.providerThread.nativeThreadRef?.nativeId,
                    });
                    return yield* session.resumeThread(input);
                  }),
                startTurn: (input) =>
                  Effect.gen(function* () {
                    messages.push(input.message.text);
                    yield* session.startTurn(input);
                  }),
              })),
            ),
        } satisfies ProviderAdapter.ProviderAdapterV2["Service"];
      });
      const layerRegistry = Layer.succeed(ProviderAdapterRegistry.ProviderAdapterRegistryV2, {
        get: (instanceId) =>
          Effect.succeed(adapters.find((adapter) => adapter.instanceId === instanceId)!),
        list: () => Effect.succeed([providerInstanceId, targetId]),
        getMetadata: (instanceId) =>
          Effect.succeed({
            driver,
            continuationKey: separateHome ? `codex:home:/${instanceId}` : "codex:home:/shared",
            enabled: true,
            capabilities,
          }),
      });
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const selection = {
          ...initialSelection,
          model: active ? initialSelection.model : "complete",
        };
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make(`${name}:create`),
          threadId,
          projectId: ProjectId.make(`project:${name}`),
          title: name,
          modelSelection: selection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: cwd,
          createdBy: "user",
          creationSource: "web",
        });
        const dispatch = (step: string, modelSelection: ModelSelection, targetRunId?: RunId) =>
          Effect.gen(function* () {
            const terminal = yield* orchestrator.streamDomainEvents.pipe(
              Stream.filter((event) =>
                active && step === "first"
                  ? event.type === "provider-turn.updated" && event.payload.status === "running"
                  : event.type === "run.updated" && event.payload.status === "completed",
              ),
              Stream.take(1),
              Stream.runDrain,
              Effect.forkScoped,
            );
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make(`${name}:${step}`),
              threadId,
              messageId: MessageId.make(`${name}:${step}`),
              text: step,
              attachments: [],
              modelSelection,
              dispatchMode:
                targetRunId === undefined
                  ? { type: "start_immediately" }
                  : { type: "restart_active", targetRunId },
              createdBy: "user",
              creationSource: "web",
            });
            yield* worker.drain();
            yield* Fiber.join(terminal);
            yield* worker.drain();
            return yield* orchestrator.getThreadProjection(threadId);
          });
        const first = yield* dispatch("first", selection);
        const originalThread = first.providerThreads.find(
          (thread) => thread.id === first.thread.activeProviderThreadId,
        )!;
        const targetSelection = { instanceId: targetId, model: "complete" };
        if (mode === "selection-command") {
          yield* orchestrator.dispatch({
            type: "provider.switch",
            commandId: CommandId.make(`${name}:switch`),
            threadId,
            modelSelection: targetSelection,
          });
          yield* worker.drain();
        }
        const second = yield* dispatch(
          "second",
          targetSelection,
          active ? first.runs[0]!.id : undefined,
        );
        const targetThread = second.providerThreads.find(
          (thread) => thread.id === second.thread.activeProviderThreadId,
        )!;
        if (separateHome) {
          assert.notEqual(targetThread.id, originalThread.id);
          assert.lengthOf(second.contextHandoffs, 1);
          assert.deepEqual(
            second.turnItems.flatMap((item) =>
              item.type === "handoff" ? [item.contextHandoffId] : [],
            ),
            [second.contextHandoffs[0]!.id],
          );
          assert.lengthOf(second.contextTransfers, 1);
          assert.isEmpty(resumes);
          assert.notEqual(messages[1], "second");
          return;
        }
        assert.equal(targetThread.id, originalThread.id);
        assert.deepEqual(targetThread.nativeThreadRef, originalThread.nativeThreadRef);
        assert.equal(targetThread.providerInstanceId, targetId);
        assert.notEqual(targetThread.providerSessionId, originalThread.providerSessionId);
        assert.isEmpty(second.contextHandoffs);
        assert.isEmpty(second.contextTransfers);
        assert.deepEqual(resumes, [
          { instanceId: targetId, nativeId: originalThread.nativeThreadRef?.nativeId },
        ]);
        assert.deepEqual(messages, ["first", "second"]);
        assert.equal((yield* Ref.get(state)).closedSessionCount, mode === "pooled" ? 0 : 1);
        if (mode === "pooled") {
          assert.isFalse(
            second.providerSessions.some(
              (session) => session.id === originalThread.providerSessionId,
            ),
          );
        }
        const third = yield* dispatch("third", { ...selection, model: "complete" });
        const returnedThread = third.providerThreads.find(
          (thread) => thread.id === third.thread.activeProviderThreadId,
        )!;
        assert.equal(returnedThread.id, originalThread.id);
        assert.deepEqual(returnedThread.nativeThreadRef, originalThread.nativeThreadRef);
        assert.equal(returnedThread.providerInstanceId, providerInstanceId);
        assert.isEmpty(third.contextHandoffs);
        assert.deepEqual(messages, ["first", "second", "third"]);
      }).pipe(Effect.provide(ProviderReplayHarness.layerWithRegistry({ name }, layerRegistry)));
    }),
);

it.live("starts a fresh session only while the server send still matches its idle snapshot", () =>
  Effect.gen(function* () {
    const cwd = yield* checkpointWorkspace("guarded-server-send");
    const threadId = ThreadId.make("thread:guarded-server-send");
    const state = yield* Ref.make<RestartAdapterState>({
      heldModel: "unused",
      activeTurn: null,
      opened: [],
      started: [],
      closedSessionCount: 0,
      failedReplacementOpen: true,
    });
    const otherInstanceId = ProviderInstanceId.make("other");
    const adapters = [initialSelection.instanceId, otherInstanceId].map((instanceId) =>
      makeRestartAdapter(state, pooledCapabilities, instanceId),
    );
    const layerRegistry = Layer.succeed(ProviderAdapterRegistry.ProviderAdapterRegistryV2, {
      get: (instanceId) =>
        Effect.succeed(adapters.find((adapter) => adapter.instanceId === instanceId)!),
      list: () => Effect.succeed([initialSelection.instanceId, otherInstanceId]),
      getMetadata: (instanceId) =>
        Effect.succeed({
          driver,
          continuationKey: `codex:home:/${instanceId}`,
          enabled: true,
          capabilities: pooledCapabilities,
        }),
    });
    yield* Effect.gen(function* () {
      const orch = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const events = yield* EventSink.EventSinkV2;
      const projectId = ProjectId.make("project:guarded-server-send");
      yield* orch.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create:guarded-server"),
        threadId,
        projectId,
        title: "Main handoff",
        modelSelection: initialSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: cwd,
        createdBy: "user",
        creationSource: "web",
      });
      const snapshot = ({ thread, runs }: OrchestrationV2ThreadProjection) => ({
        modelSelection: thread.modelSelection,
        latestRunId: runs.at(-1)?.id ?? null,
        runtimeMode: thread.runtimeMode,
        interactionMode: thread.interactionMode,
        updatedAt: DateTime.formatIso(thread.updatedAt),
      });
      const send = (id: string, ifIdle: ReturnType<typeof snapshot>, freshContext: boolean) =>
        orch.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(id),
          threadId,
          messageId: MessageId.make(id),
          text: id,
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          modelSelection: ifIdle.modelSelection,
          createdBy: "user",
          creationSource: "server",
          freshContext,
          ifIdle,
        });
      const sendAndComplete = Effect.fnUntraced(function* (id: string, freshContext: boolean) {
        const observed = snapshot(yield* orch.getThreadProjection(threadId));
        const completed = yield* events
          .stream({ threadId, afterSequence: yield* events.latestSequence({ threadId }) })
          .pipe(
            Stream.filter(
              ({ event }) => event.type === "run.updated" && event.payload.status === "completed",
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped,
          );
        yield* send(id, observed, freshContext);
        yield* Fiber.join(completed);
        yield* worker.drain();
        return yield* orch.getThreadProjection(threadId);
      });
      const saved = yield* sendAndComplete("save", false);
      const otherSelection = {
        ...replacementSelection,
        instanceId: otherInstanceId,
      };
      yield* orch.dispatch({
        type: "thread.model-selection.set",
        commandId: CommandId.make("switch"),
        threadId,
        modelSelection: otherSelection,
      });
      const switched = snapshot(yield* orch.getThreadProjection(threadId));
      const wrongProvider = yield* send(
        "stale-provider",
        { ...switched, modelSelection: initialSelection },
        true,
      ).pipe(Effect.flip);
      assert.equal(wrongProvider._tag, "OrchestratorSendPreconditionError");
      yield* orch.dispatch({
        type: "thread.model-selection.set",
        commandId: CommandId.make("switch-back"),
        threadId,
        modelSelection: initialSelection,
      });
      const current = snapshot(yield* orch.getThreadProjection(threadId));
      const wrongRun = yield* send("stale-run", { ...current, latestRunId: null }, true).pipe(
        Effect.flip,
      );
      assert.equal(wrongRun._tag, "OrchestratorSendPreconditionError");
      assert.lengthOf((yield* orch.getThreadProjection(threadId)).runs, 1);
      const reset = yield* sendAndComplete("reset", true);
      assert.lengthOf(reset.runs, 2);
      assert.isTrue(reset.runs.at(-1)?.freshContext);
      assert.notEqual(reset.thread.activeProviderThreadId, saved.thread.activeProviderThreadId);
      assert.deepEqual(reset.thread.modelSelection, initialSelection);
    }).pipe(
      Effect.provide(
        ProviderReplayHarness.layerWithRegistry({ name: "guarded-server-send" }, layerRegistry),
      ),
    );
  }),
);

it.live.each(["native", "queued implicit", "queued explicit"] as const)(
  "an idle-only agent send keeps its pin through a %s restart without changing the picker",
  (restartMode) =>
    Effect.gen(function* () {
      const cwd = yield* checkpointWorkspace("guarded-agent-send");
      const state = yield* Ref.make<RestartAdapterState>({
        heldModel: "gpt-6.2-sol",
        activeTurn: null,
        opened: [],
        started: [],
        closedSessionCount: 0,
        failedReplacementOpen: true,
      });
      const threadId = ThreadId.make("thread:guarded-agent-send");
      const senderThreadId = ThreadId.make("thread:guarded-agent-sender");
      const selected = {
        instanceId: providerInstanceId,
        model: "gpt-6.2-astra",
        options: [{ id: "reasoningEffort", value: "ultra" }],
      };
      const pin = {
        instanceId: providerInstanceId,
        model: "gpt-6.2-sol",
        options: [{ id: "reasoningEffort", value: "high" }],
      };
      yield* Effect.gen(function* () {
        const orch = yield* Orchestrator.OrchestratorV2;
        for (const id of [senderThreadId, threadId]) {
          yield* orch.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create:" + id),
            threadId: id,
            projectId: ProjectId.make("project:guarded-agent"),
            title: "Test",
            modelSelection: selected,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
            createdBy: "user",
            creationSource: "web",
          });
        }
        const observed = (yield* orch.getThreadProjection(threadId)).thread;
        const command = {
          type: "message.dispatch",
          threadId,
          senderThreadId,
          commandId: CommandId.make("send:guarded"),
          messageId: MessageId.make("message:guarded"),
          text: "continue",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          modelSelection: pin,
          createdBy: "agent",
          creationSource: "mcp",
          ifIdle: {
            modelSelection: selected,
            latestRunId: null,
            runtimeMode: observed.runtimeMode,
            interactionMode: observed.interactionMode,
            updatedAt: DateTime.formatIso(observed.updatedAt),
          },
        } as const;
        for (const [id, stale] of [
          [
            "instance",
            { modelSelection: { ...selected, instanceId: ProviderInstanceId.make("other") } },
          ],
          [
            "effort",
            { modelSelection: { ...selected, options: [{ id: "reasoningEffort", value: "low" }] } },
          ],
          ["mode", { interactionMode: "plan" as const }],
          ["invalid expiry", { expiresAt: "no-date" }],
          ["expired", { expiresAt: "1970-01-01T00:00:00.000Z" }],
        ] as const) {
          const refusal = yield* orch
            .dispatch({
              ...command,
              commandId: CommandId.make(id),
              ifIdle: { ...command.ifIdle, ...stale },
            })
            .pipe(Effect.flip);
          assert.equal(refusal._tag, "OrchestratorSendPreconditionError");
        }
        assert.lengthOf((yield* orch.getThreadProjection(threadId)).runs, 0);
        const started = yield* orch.streamDomainEvents.pipe(
          Stream.filter(
            (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
        yield* orch.dispatch(command);
        yield* Fiber.join(started);
        yield* (yield* EffectWorker.OrchestrationEffectWorkerV2).drain();
        assert.deepEqual((yield* Ref.get(state)).activeTurn?.input.modelSelection, pin);
        const replay = yield* orch.dispatch(command);
        assert.isTrue(replay.replayed);
        const run = (yield* orch.getThreadProjection(threadId)).runs[0]!;
        const activeThread = (yield* orch.getThreadProjection(threadId)).thread;
        const busy = yield* orch
          .dispatch({
            ...command,
            commandId: CommandId.make("send:busy"),
            messageId: MessageId.make("message:busy"),
            ifIdle: {
              ...command.ifIdle,
              latestRunId: run.id,
              updatedAt: DateTime.formatIso(activeThread.updatedAt),
            },
          })
          .pipe(Effect.flip);
        assert.equal(busy._tag, "OrchestratorSendPreconditionError");
        const result = yield* orch.getThreadProjection(threadId);
        assert.lengthOf(result.runs, 1);
        assert.equal(run.modelSelectionPinned, "turn");
        assert.deepEqual(run.modelSelection, pin);
        assert.deepEqual(result.thread.modelSelection, selected);
        const message = result.messages.find((m) => m.id === command.messageId);
        assert.equal(message?.senderThreadId, senderThreadId);
        assert.equal(message?.createdBy, "agent");
        const restart = {
          type: "message.dispatch",
          threadId,
          commandId: CommandId.make("idle:restart"),
          messageId: MessageId.make("idle:restart-message"),
          text: "Continue the same work",
          attachments: [],
          dispatchMode: { type: "restart_active", targetRunId: run.id },
          createdBy: "user",
          creationSource: "web",
        } as const;
        const refused = yield* orch
          .dispatch({ ...restart, modelSelection: selected })
          .pipe(Effect.flip);
        assert.equal(refused._tag, "OrchestratorSendPreconditionError");
        assert.lengthOf((yield* orch.getThreadProjection(threadId)).runs, 1);
        assert.lengthOf((yield* Ref.get(state)).started, 1);
        const next = yield* orch.streamDomainEvents.pipe(
          Stream.filter((event) =>
            restartMode === "native"
              ? event.type === "provider-turn.updated" && event.payload.status === "running"
              : event.type === "run.updated" &&
                event.payload.id !== run.id &&
                event.payload.status !== "queued",
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
        yield* orch.dispatch({
          ...restart,
          ...(restartMode === "queued explicit" ? { modelSelection: pin } : {}),
        });
        yield* Fiber.join(next);
        yield* (yield* EffectWorker.OrchestrationEffectWorkerV2).drain();
        const restarted = (yield* orch.getThreadProjection(threadId)).runs.at(-1)!;
        assert.equal(restarted.modelSelectionPinned, "turn");
        assert.deepEqual(restarted.modelSelection, pin);
        assert.deepEqual((yield* Ref.get(state)).activeTurn?.input.modelSelection, pin);
        assert.deepEqual(
          (yield* Ref.get(state)).started.map((turn) => turn.model),
          [pin.model, pin.model],
        );
        assert.deepEqual(
          (yield* orch.getThreadProjection(threadId)).thread.modelSelection,
          selected,
        );
      }).pipe(
        Effect.provide(
          ProviderReplayHarness.layerWithRegistry(
            { name: "guarded-agent-send" },
            ProviderAdapterRegistry.layerSingle(
              makeRestartAdapter(state, {
                ...pooledCapabilities,
                turns: {
                  ...pooledCapabilities.turns,
                  supportsInterrupt: true,
                  supportsQueuedMessages: true,
                  supportsSteeringByInterruptRestart: restartMode === "native",
                },
              }),
            ),
          ),
        ),
      );
    }),
);

it.live(
  "a strict workflow send refuses a changed binding before admission and queues only for its exact model",
  () =>
    Effect.gen(function* () {
      const cwd = yield* checkpointWorkspace("workflow-required-selection");
      const threadId = ThreadId.make("thread:workflow-required-selection");
      const selected = { ...initialSelection, options: [{ id: "reasoningEffort", value: "high" }] };
      const state = yield* Ref.make<RestartAdapterState>({
        activeTurn: null,
        opened: [],
        started: [],
        closedSessionCount: 0,
        failedReplacementOpen: true,
      });
      yield* Effect.gen(function* () {
        const orch = yield* Orchestrator.OrchestratorV2;
        yield* orch.dispatch({
          type: "thread.create",
          threadId,
          commandId: CommandId.make("workflow-required:create"),
          projectId: ProjectId.make("project:workflow"),
          title: "Build",
          modelSelection: selected,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: cwd,
          createdBy: "user",
          creationSource: "web",
        });
        const send = {
          type: "message.dispatch",
          threadId,
          commandId: CommandId.make("workflow-required:send"),
          messageId: MessageId.make("workflow-required:msg"),
          text: "implement",
          attachments: [],
          modelSelection: selected,
          requiredModelSelection: selected,
          dispatchMode: { type: "start_immediately" },
          createdBy: "system",
          creationSource: "server",
        } as const;
        for (const changed of [
          { ...selected, model: "different" },
          { ...selected, options: [{ id: "reasoningEffort", value: "ultra" }] },
          { ...selected, options: [...selected.options, ...selected.options] },
        ]) {
          const denied = yield* orch
            .dispatch({ ...send, modelSelection: changed, requiredModelSelection: changed })
            .pipe(Effect.flip);
          assert.equal(denied._tag, "OrchestratorSendPreconditionError");
        }
        const outside = yield* orch
          .dispatch({ ...send, createdBy: "agent", creationSource: "mcp" })
          .pipe(Effect.flip);
        assert.equal(outside._tag, "OrchestratorSendPreconditionError");
        assert.isEmpty((yield* orch.getThreadProjection(threadId)).messages);
        const started = yield* orch.streamDomainEvents.pipe(
          Stream.filter(
            (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
        yield* orch.dispatch(send);
        yield* Fiber.join(started);
        assert.deepEqual((yield* Ref.get(state)).activeTurn?.input.modelSelection, selected);
        yield* orch.dispatch({
          ...send,
          commandId: CommandId.make("workflow-required:queued"),
          messageId: MessageId.make("workflow-required:queued-msg"),
          dispatchMode: { type: "queue_after_active" },
        });
        const projection = yield* orch.getThreadProjection(threadId);
        assert.deepEqual(
          projection.runs.map((run) => [run.status, run.modelSelectionPinned]),
          [
            ["running", "thread"],
            ["queued", "thread"],
          ],
        );
        assert.deepEqual(projection.thread.modelSelection, selected);
        const ended = yield* orch.streamDomainEvents.pipe(
          Stream.filter(
            (event) =>
              event.type === "run.updated" &&
              event.payload.id === projection.runs[0]!.id &&
              (event.payload.status === "interrupted" || event.payload.status === "cancelled"),
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
        yield* orch.dispatch({
          type: "thread.stop",
          commandId: CommandId.make("workflow:hold"),
          threadId,
        });
        yield* Fiber.join(ended);
        yield* (yield* EffectWorker.OrchestrationEffectWorkerV2).drain();
        const held = (yield* orch.getThreadProjection(threadId)).runs[1]!;
        assert.isTrue(held.queueHeld);
        yield* orch.dispatch({
          ...send,
          commandId: CommandId.make("workflow:next"),
          messageId: MessageId.make("workflow:next-message"),
        });
        const waiting = (yield* orch.getThreadProjection(threadId)).runs.slice(1);
        assert.deepEqual(
          waiting.map((run) => [run.status, run.queueHeld]),
          [
            ["queued", true],
            ["queued", true],
          ],
        );
        yield* orch.dispatch({
          type: "thread.model-selection.set",
          threadId,
          commandId: CommandId.make("workflow:rebind"),
          modelSelection: replacementSelection,
        });
        const release = yield* orch
          .dispatch({
            type: "queued-run.start",
            threadId,
            commandId: CommandId.make("workflow:release"),
            runId: held.id,
          })
          .pipe(Effect.flip);
        assert.equal(release._tag, "OrchestratorSendPreconditionError");
        yield* (yield* EffectWorker.OrchestrationEffectWorkerV2).drain();
        assert.deepEqual(
          (yield* Ref.get(state)).started.map((turn) => turn.model),
          [selected.model],
        );
        assert.deepEqual(
          (yield* orch.getThreadProjection(threadId)).thread.modelSelection,
          replacementSelection,
        );
      }).pipe(
        Effect.provide(
          ProviderReplayHarness.layerWithRegistry(
            { name: "workflow-required-selection" },
            ProviderAdapterRegistry.layerSingle(makeRestartAdapter(state)),
          ),
        ),
      );
    }),
);

const routingSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-6.2-sol",
  options: [{ id: "reasoningEffort", value: "high" }],
};

const routingFixture = Effect.fnUntraced(function* (name: string) {
  const cwd = yield* checkpointWorkspace(name);
  const threadId = ThreadId.make(`thread:${name}`);
  const state = yield* Ref.make<RestartAdapterState>({
    activeTurn: null,
    opened: [],
    started: [],
    closedSessionCount: 0,
    failedReplacementOpen: true,
  });
  const adapter = makeRestartAdapter(state, pooledCapabilities, routingSelection.instanceId);
  let correctLookupsRemaining = Infinity;
  let changedLookupsRemaining = Infinity;
  let wrongOpens = 0;
  const changed = {
    ...adapter,
    driver: ProviderDriverKind.make("test-reconfigured"),
    openSession: (input: ProviderAdapter.ProviderAdapterV2OpenSessionInput) => {
      wrongOpens += 1;
      return Effect.fail(
        new ProviderAdapter.ProviderAdapterOpenSessionError({
          driver: changed.driver,
          providerSessionId: input.providerSessionId,
          cause: "Unexpected open",
        }),
      );
    },
  };
  const layer = ProviderReplayHarness.layerWithRegistry(
    { name },
    Layer.succeed(ProviderAdapterRegistry.ProviderAdapterRegistryV2, {
      get: () =>
        Effect.sync(() =>
          correctLookupsRemaining-- > 0 || changedLookupsRemaining-- <= 0 ? adapter : changed,
        ),
      list: () => Effect.succeed([routingSelection.instanceId]),
    }),
  );
  const create = (orch: Orchestrator.OrchestratorV2Shape) =>
    orch.dispatch({
      type: "thread.create",
      threadId,
      commandId: CommandId.make(`${name}:create`),
      projectId: ProjectId.make(`project:${name}`),
      title: name,
      modelSelection: routingSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: cwd,
      createdBy: "user",
      creationSource: "web",
    });
  const send = (id: string) =>
    ({
      type: "message.dispatch",
      threadId,
      commandId: CommandId.make(id),
      messageId: MessageId.make(id),
      text: id,
      attachments: [],
      modelSelection: routingSelection,
      requiredModelSelection: routingSelection,
      dispatchMode: { type: "start_immediately" },
      createdBy: "system",
      creationSource: "server",
    }) as const;
  return {
    threadId,
    state,
    layer,
    create,
    send,
    wrongOpens: () => wrongOpens,
    changeDriverAfter: (lookups: number, duration = Infinity) => {
      correctLookupsRemaining = lookups;
      changedLookupsRemaining = duration;
    },
  };
});

it.live.each(["start_immediately", "defer_start", "queue_after_active"] as const)(
  "a pinned %s dispatch refuses a driver replaced after admission",
  (mode) =>
    Effect.gen(function* () {
      const fixture = yield* routingFixture(`pinned-driver-${mode}`);
      const { threadId } = fixture;
      yield* Effect.gen(function* () {
        const orch = yield* Orchestrator.OrchestratorV2;
        yield* fixture.create(orch);
        if (mode === "queue_after_active") {
          yield* orch.dispatch({
            ...fixture.send("blocker"),
            dispatchMode: { type: "defer_start" },
          });
        }
        fixture.changeDriverAfter(1);
        const result = yield* orch
          .dispatch({
            ...fixture.send("strict"),
            dispatchMode: { type: mode },
            freshContext: true,
          })
          .pipe(Effect.result);
        if (result._tag === "Success") {
          const projection = yield* orch.getThreadProjection(threadId);
          const run = projection.runs.find((r) => r.userMessageId === MessageId.make("strict"))!;
          const thread = projection.providerThreads.find((t) => t.id === run.providerThreadId)!;
          assert.equal(thread.driver, driver);
          if (mode === "defer_start") {
            yield* orch
              .dispatch({
                type: "prepared-run.release",
                threadId,
                runId: run.id,
                commandId: CommandId.make("release"),
              })
              .pipe(Effect.result);
          }
          if (mode === "queue_after_active") {
            yield* orch
              .dispatch({
                type: "prepared-run.release",
                threadId,
                runId: projection.runs[0]!.id,
                commandId: CommandId.make("release-blocker"),
              })
              .pipe(Effect.result);
          }
          yield* (yield* EffectWorker.OrchestrationEffectWorkerV2).drain();
        } else {
          assert.equal(result.failure._tag, "OrchestratorSendPreconditionError");
        }
        assert.equal(fixture.wrongOpens(), 0);
        assert.isEmpty((yield* Ref.get(fixture.state)).started);
      }).pipe(Effect.provide(fixture.layer));
    }),
);

it.live.each(["model", "driver"] as const)(
  "queue recovery fails only stale unheld pins after a %s change and starts the eligible run",
  (change) =>
    Effect.gen(function* () {
      const fixture = yield* routingFixture(`pinned-queue-${change}`);
      const { threadId } = fixture;
      yield* Effect.gen(function* () {
        const orch = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        yield* fixture.create(orch);
        yield* orch.dispatch({ ...fixture.send("blocker"), dispatchMode: { type: "defer_start" } });
        for (const id of ["stale-a", "stale-b", "held", "eligible"]) {
          yield* orch.dispatch(fixture.send(id));
        }
        const before = yield* orch.getThreadProjection(threadId);
        const [blocker, staleA, staleB, held, eligible] = before.runs;
        const now = yield* DateTime.now;
        const selected = { ...routingSelection, model: "gpt-6.2-astra" };
        if (change === "driver") fixture.changeDriverAfter(0, 2);
        yield* sink.write({
          events: [
            ...(change === "model"
              ? [
                  {
                    id: EventId.make("picker"),
                    type: "thread.model-selection-updated" as const,
                    threadId,
                    occurredAt: now,
                    payload: { ...before.thread, modelSelection: selected, updatedAt: now },
                  },
                ]
              : []),
            ...[blocker!, held!, eligible!].map((run) => ({
              id: EventId.make(`restore:${run.id}`),
              type: "run.updated" as const,
              threadId,
              runId: run.id,
              occurredAt: now,
              payload:
                run === blocker
                  ? { ...run, status: "cancelled" as const, completedAt: now }
                  : run === held
                    ? { ...run, queueHeld: true }
                    : { ...run, modelSelection: change === "model" ? selected : routingSelection },
            })),
          ],
        });
        const completed = yield* orch.streamDomainEvents.pipe(
          Stream.filter(
            (event) =>
              event.type === "run.updated" &&
              event.payload.id === eligible!.id &&
              event.payload.status === "completed",
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
        yield* orch.resumeQueuedRuns;
        let projection = yield* orch.getThreadProjection(threadId);
        for (const stale of [staleA!, staleB!]) {
          assert.equal(projection.runs.find((r) => r.id === stale.id)?.status, "failed");
          assert.equal(projection.nodes.find((n) => n.id === stale.rootNodeId)?.status, "failed");
          assert.equal(
            projection.attempts.find((a) => a.id === stale.activeAttemptId)?.status,
            "failed",
          );
          assert.isTrue(
            projection.turnItems.some(
              (item) =>
                item.runId === stale.id &&
                item.type === "error" &&
                item.failure.class === "validation_error",
            ),
          );
        }
        yield* worker.drain();
        yield* Fiber.join(completed);
        projection = yield* orch.getThreadProjection(threadId);
        assert.isTrue(projection.runs.find((r) => r.id === held!.id)?.queueHeld);
        assert.equal(projection.runs.find((r) => r.id === held!.id)?.status, "queued");
        assert.equal(projection.runs.find((r) => r.id === eligible!.id)?.status, "completed");
        assert.equal(fixture.wrongOpens(), 0);
      }).pipe(Effect.provide(fixture.layer));
    }),
);

it.effect(
  "a guarded commit refuses an intervening event or expired deadline without a receipt",
  () =>
    Effect.gen(function* () {
      const state = yield* Ref.make<RestartAdapterState>({
        activeTurn: null,
        opened: [],
        started: [],
        closedSessionCount: 0,
        failedReplacementOpen: true,
      });
      yield* Effect.gen(function* () {
        const orch = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        const threadId = ThreadId.make("thread:idle-commit");
        const created = yield* orch.dispatch({
          type: "thread.create",
          threadId,
          commandId: CommandId.make("idle:created"),
          projectId: ProjectId.make("project:idle-commit"),
          title: "First",
          modelSelection: initialSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          worktreePath: null,
          branch: null,
          createdBy: "user",
          creationSource: "web",
        });
        const thread = (yield* orch.getThreadProjection(threadId)).thread;
        const e = {
          type: "thread.metadata-updated",
          id: EventId.make("idle:accepted"),
          threadId,
          occurredAt: yield* DateTime.now,
          payload: { ...thread, title: "Accepted" },
        } as const;
        const after = yield* sink.write({
          events: [
            { ...e, id: EventId.make("idle:intervened"), payload: { ...thread, title: "Changed" } },
          ],
        });
        const command = {
          commandId: CommandId.make("idle:compare-and-set"),
          threadId,
          commandType: "message.dispatch",
          acceptedAt: e.occurredAt,
          events: [e],
          effects: [],
        };
        const outdated = { sequence: created.sequence };
        const current = { sequence: after[0]!.sequence };
        for (const guard of [
          outdated,
          { ...current, expiresAt: DateTime.formatIso(e.occurredAt) },
        ]) {
          const error = yield* sink
            .commitCommand({ ...command, idleSnapshot: guard })
            .pipe(Effect.flip);
          assert.equal(error._tag, "EventSinkSendPreconditionError");
          assert.equal((yield* orch.getThreadProjection(threadId)).thread.title, "Changed");
        }
        assert.isTrue((yield* sink.commitCommand({ ...command, idleSnapshot: current })).committed);
        assert.isFalse(
          (yield* sink.commitCommand({ ...command, idleSnapshot: outdated })).committed,
        );
        assert.equal((yield* orch.getThreadProjection(threadId)).thread.title, "Accepted");
      }).pipe(
        Effect.provide(
          ProviderReplayHarness.layerWithRegistry(
            { name: "guarded-commit" },
            ProviderAdapterRegistry.layerSingle(makeRestartAdapter(state)),
          ),
        ),
      );
    }),
);
