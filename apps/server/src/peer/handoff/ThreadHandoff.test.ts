import { NodeHttpServer } from "@effect/platform-node";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CommandId,
  EnvironmentId,
  EventId,
  NodeId,
  linkOriginIsFenced,
  MessageId,
  OrchestratorMcpFailure,
  OrchestrationV2TurnItem,
  type OrchestrationV2ThreadProjection,
  type Project,
  type TaskFolder,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Context from "effect/Context";
import * as Queue from "effect/Queue";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { FetchHttpClient } from "effect/http";

import { ATTACHMENT_UPLOAD_ROUTE_PREFIX } from "../../assets/AttachmentUpload.ts";
import * as AssetSigner from "../../assets/AssetSigner.ts";
import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as ServerConfig from "../../config.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as ServerHttp from "../../http.ts";
import * as McpHttpServer from "../../mcp/McpHttpServer.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as EventStore from "../../orchestration-v2/EventStore.ts";
import * as CommandReceiptStore from "../../orchestration-v2/CommandReceiptStore.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadImportService from "../../orchestration-v2/ThreadImportService.ts";
import * as ThreadLaunch from "../../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import {
  type CapturedTurn,
  makeCapturingCodexAdapter,
} from "../../orchestration-v2/testkit/CapturingCodexAdapter.ts";
import * as ProviderReplayHarness from "../../orchestration-v2/testkit/ProviderReplayHarness.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ManagedProjectFolders from "../../project/ManagedProjectFolders.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../../project/RepositoryIdentityResolver.ts";
import * as DocumentText from "../../provider/DocumentText.ts";
import * as ProviderRegistry from "../../provider/ProviderRegistry.ts";
import * as ScheduledTaskService from "../../scheduledTasks/ScheduledTaskService.ts";
import * as SecretRequests from "../../secrets/SecretRequests.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as SourceControlRepositoryService from "../../sourceControl/SourceControlRepositoryService.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../../vcs/VcsProcess.ts";
import * as TaskFolders from "../../workspace/TaskFolders.ts";
import {
  layerTaskFoldersWithGit,
  taskFoldersTestProjectId,
  type TaskFoldersTestState,
} from "../../workspace/TaskFolders.testkit.ts";
import * as PeerForwarding from "../PeerForwarding.ts";
import * as PeerLinks from "../PeerLinks.ts";
import { descriptorOf, layerLinkingEnvironment, linkTo, servePeer } from "../PeerLinks.testkit.ts";
import * as RemoteDelegation from "../RemoteDelegation.ts";
import * as HandoffGit from "./HandoffGit.ts";
import * as HandoffImport from "./HandoffImport.ts";
import * as ThreadHandoff from "./ThreadHandoff.ts";
import * as PeerLinkRequests from "../PeerLinkRequests.ts";

// A thread on the laptop moves to the box: both are real orchestrators, the
// box behind its real /mcp, OAuth and upload route, the laptop linked to it,
// and both with a real clone of the same repository. The thread arrives with
// its conversation and its git work, and only one copy stays live.

const laptop = descriptorOf("environment-laptop", "Laptop");
const box = descriptorOf("environment-box", "Box", { threadImportRepositories: true });
const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };

const git = (cwd: string, args: ReadonlyArray<string>) =>
  VcsProcess.VcsProcess.pipe(
    Effect.flatMap((processes) =>
      processes.run({
        operation: "ThreadHandoff.test",
        command: "git",
        cwd,
        args,
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "Test",
          GIT_AUTHOR_EMAIL: "test@example.com",
          GIT_COMMITTER_NAME: "Test",
          GIT_COMMITTER_EMAIL: "test@example.com",
        },
      }),
    ),
    Effect.map((result) => result.stdout),
    Effect.orDie,
  );

/** An origin and the laptop's and the box's clones of it. */
const makeRepos = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-thread-handoff-" });
  const origin = path.join(root, "origin.git");
  const seed = path.join(root, "seed");
  yield* fileSystem.makeDirectory(seed);
  yield* git(root, ["init", "--quiet", "--bare", "--initial-branch=main", origin]);
  yield* git(seed, ["init", "--quiet", "--initial-branch=main"]);
  yield* fileSystem.writeFileString(path.join(seed, "app.ts"), "export const version = 1;\n");
  yield* git(seed, ["add", "."]);
  yield* git(seed, ["commit", "--quiet", "-m", "start"]);
  yield* git(seed, ["remote", "add", "origin", origin]);
  yield* git(seed, ["push", "--quiet", "origin", "main"]);
  const laptopRepo = path.join(root, "laptop");
  const boxRepo = path.join(root, "box");
  yield* git(root, ["clone", "--quiet", origin, laptopRepo]);
  yield* git(root, ["clone", "--quiet", origin, boxRepo]);
  // A local remote names no repository to match on, so each clone knows the origin by a
  // forge address that git rewrites to the local one.
  const forgeUrl = "https://github.com/acme/handoff-app.git";
  for (const repo of [laptopRepo, boxRepo]) {
    yield* git(repo, ["remote", "set-url", "origin", forgeUrl]);
    yield* git(repo, ["config", `url.${origin}.insteadOf`, forgeUrl]);
  }
  return { root, laptopRepo, boxRepo, origin, forgeUrl };
});

const projectAt = (id: string, workspaceRoot: string): Project => ({
  id: ProjectId.make(id),
  title: "app",
  workspaceRoot,
  // Blank, as a cold enrichment cache leaves it: both sides resolve the
  // clones' shared origin themselves.
  repositoryIdentity: null,
  defaultModelSelection: null,
  scripts: [],
  createdAt: "2026-10-01T00:00:00.000Z",
  updatedAt: "2026-10-01T00:00:00.000Z",
  deletedAt: null,
});

/** Projects whose repository identity is read from their real checkouts, as the service does. */
const layerProjects = (projects: ReadonlyArray<Project>) =>
  Layer.effect(
    ProjectService.ProjectService,
    Effect.gen(function* () {
      const identities = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
      return ProjectService.ProjectService.of({
        getById: (id: ProjectId) =>
          Effect.succeed(Option.fromNullishOr(projects.find((project) => project.id === id))),
        snapshot: Effect.succeed({ projects, updatedAt: projects[0]!.updatedAt }),
        listPage: () =>
          Effect.forEach(projects, (project) =>
            identities
              .resolve(project.workspaceRoot)
              .pipe(Effect.map((repositoryIdentity) => ({ ...project, repositoryIdentity }))),
          ).pipe(Effect.map((listed) => ({ projects: listed, nextCursor: null }))),
      } as unknown as ProjectService.ProjectService["Service"]);
    }),
  );

const layerNoTaskFolders = Layer.mock(TaskFolders.TaskFolders)({
  find: () => Effect.succeed(null),
  plan: () => Effect.succeed(null),
});

const layerTaskFoldersFor = (state: TaskFoldersTestState) =>
  layerTaskFoldersWithGit(state).pipe(
    Layer.provide(
      GitVcsDriver.layer.pipe(
        Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-handoff-tf-" })),
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
    Layer.orDie,
  );

/** What each test runs on: a test HTTP server, git, and Node. */
const layerTestHost = Layer.mergeAll(NodeHttpServer.layerTest, VcsProcess.layer).pipe(
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

/** A real orchestrator on an in-memory database, with a capturing provider. */
const layerOrchestration = (
  name: string,
  workspace: string,
  captured: Ref.Ref<ReadonlyArray<CapturedTurn>>,
  holdTurn?: Effect.Effect<void>,
) => {
  const layerDatabase = SqlitePersistence.layerMemory;
  const layerStores = Layer.mergeAll(
    layerDatabase,
    EventStore.layer.pipe(Layer.provideMerge(layerDatabase)),
    ProjectionStore.layer.pipe(Layer.provideMerge(layerDatabase)),
  );
  const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
    {
      name,
      runtimePolicyOverride: {
        cwd: workspace,
        approvalPolicy: "never",
        sandboxPolicy: { type: "readOnly", access: { type: "fullAccess" }, networkAccess: false },
      },
    },
    ProviderAdapterRegistry.layerSingle(
      makeCapturingCodexAdapter(captured, {
        response: `${name} replied.`,
        modelSelection,
        ...(holdTurn === undefined ? {} : { holdTurn }),
      }),
    ),
    { databaseLayer: layerDatabase },
  );
  return ThreadManagement.layer.pipe(
    Layer.provide(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
    Layer.provideMerge(Layer.merge(layerOrchestrator, ServerSettings.layerTest())),
    Layer.provideMerge(EventSink.layer.pipe(Layer.provide(layerStores))),
    Layer.provideMerge(layerStores),
  );
};

const unusedServices = Layer.mergeAll(
  Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
  Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({ list: () => Effect.succeed([]) }),
  Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
  Layer.mock(SecretRequests.SecretRequests)({}),
  Layer.mock(ThreadLaunch.ThreadLaunchService)({}),
  Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({ namedProjectsRoot: "/p" }),
  Layer.mock(SourceControlRepositoryService.SourceControlRepositoryService)({}),
  Layer.mock(RemoteDelegation.RemoteDelegation)({}),
  Layer.mock(PeerForwarding.PeerForwarding)({}),
  Layer.mock(PeerLinkRequests.PeerLinkRequests)({}),
  Layer.mock(PeerLinks.PeerLinks)({}),
  // The box takes moves; it never starts one.
  Layer.mock(ThreadHandoff.ThreadHandoff)({}),
);

/** The box: its real tools on a real /mcp, with uploads, on its own repo. */
const serveBox = (
  boxRepo: string,
  stateDir: string,
  captured: Ref.Ref<ReadonlyArray<CapturedTurn>>,
  projects: ReadonlyArray<Project> = [projectAt("project:box", boxRepo)],
  layerTaskFolders: Layer.Layer<TaskFolders.TaskFolders> = layerNoTaskFolders,
  descriptor = box,
) =>
  Effect.gen(function* () {
    const core = yield* Layer.mergeAll(
      ThreadImportService.layer.pipe(
        Layer.provideMerge(layerOrchestration("box", boxRepo, captured)),
      ),
      VcsProcess.layer,
    ).pipe(
      Layer.provide(NodeCrypto.layer),
      // Not merged out: uploads are signed, stored and read with the served peer's own.
      Layer.provide(
        ServerSecretStore.layer.pipe(
          Layer.provideMerge(ServerConfig.layerTest(process.cwd(), stateDir)),
        ),
      ),
      Layer.provideMerge(NodeServices.layer),
      Layer.build,
    );
    const layerCore = Layer.succeedContext(core);
    // One signer for the tool that signs an upload URL and the route that checks it.
    const layerUploads = Layer.succeedContext(
      yield* Layer.mergeAll(AssetSigner.layer, DocumentText.layer).pipe(
        Layer.provide(
          ServerSecretStore.layer.pipe(
            Layer.provideMerge(ServerConfig.layerTest(process.cwd(), stateDir)),
          ),
        ),
        Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        Layer.build,
      ),
    );
    const tools = Layer.mergeAll(
      McpHttpServer.layerOrchestratorToolkit,
      McpHttpServer.layerProjectRegistration,
      McpHttpServer.layerAttachmentToolkit,
    ).pipe(
      Layer.provide(
        HandoffImport.layer.pipe(Layer.provide(HandoffGit.layer), Layer.provide(layerTaskFolders)),
      ),
      Layer.provide(
        layerProjects(projects).pipe(Layer.provideMerge(RepositoryIdentityResolver.layer)),
      ),
      Layer.provide(
        Layer.mock(GitVcsDriver.GitVcsDriver)({
          listWorktreePaths: () => Effect.succeed([]),
        }),
      ),
      Layer.provide(unusedServices),
      Layer.provide(layerCore),
      Layer.provide(layerUploads),
      Layer.provide(NodeCrypto.layer),
    );
    const served = yield* servePeer(descriptor, tools, ServerHttp.layerAttachmentUploadRoute).pipe(
      Effect.provide(Layer.merge(layerCore, layerUploads)),
    );
    return {
      ...served,
      orchestrator: Context.get(core, Orchestrator.OrchestratorV2),
      settings: Context.get(core, ServerSettings.ServerSettingsService),
    };
  });

/** The laptop: a real orchestrator with a thread mid-conversation, linked to the box. */
const makeLaptop = (
  laptopRepo: string,
  captured: Ref.Ref<ReadonlyArray<CapturedTurn>>,
  holdTurn?: Effect.Effect<void>,
  lostImportReplies?: Ref.Ref<number>,
  pauseFirstPack?: Effect.Effect<void>,
  layerTaskFolders: Layer.Layer<TaskFolders.TaskFolders> = layerNoTaskFolders,
  unknownThere?: string,
  laptopProjects: ReadonlyArray<Project> = [projectAt("project:laptop", laptopRepo)],
  taskFolder?: TaskFolder,
  // Runs after each settle reads a thread's turns, before it acts on them.
  afterSettleReadsTurns?: Effect.Effect<void>,
) =>
  Effect.gen(function* () {
    const linking = yield* layerLinkingEnvironment(laptop).pipe(Layer.build);
    const core = yield* layerOrchestration("laptop", laptopRepo, captured, holdTurn).pipe(
      Layer.provideMerge(
        ServerSecretStore.layer.pipe(
          Layer.provideMerge(
            ServerConfig.layerTest(process.cwd(), { prefix: "t3-handoff-laptop-" }),
          ),
        ),
      ),
      Layer.provideMerge(NodeServices.layer),
      Layer.build,
    );
    const forwarding =
      lostImportReplies === undefined && unknownThere === undefined
        ? PeerForwarding.layer
        : Layer.effect(
            PeerForwarding.PeerForwarding,
            Effect.gen(function* () {
              const peer = yield* PeerForwarding.PeerForwarding;
              return PeerForwarding.PeerForwarding.of({
                ...peer,
                call: (scope, tool, environmentId, input) =>
                  peer
                    .call(
                      scope,
                      tool.name === unknownThere ? { ...tool, name: `${tool.name}-unknown` } : tool,
                      environmentId,
                      input,
                    )
                    .pipe(
                      Effect.tap(() =>
                        lostImportReplies !== undefined && tool.name === "t3_thread_import"
                          ? Ref.getAndUpdate(lostImportReplies, (count) =>
                              Math.max(0, count - 1),
                            ).pipe(
                              Effect.flatMap((count) =>
                                count > 0
                                  ? Effect.fail(
                                      new OrchestratorMcpFailure({
                                        code: "orchestration_error",
                                        message: "The linked environment stopped answering.",
                                      }),
                                    )
                                  : Effect.void,
                              ),
                            )
                          : Effect.void,
                      ),
                    ),
              });
            }),
          ).pipe(Layer.provide(PeerForwarding.layer));
    const handoffGit =
      pauseFirstPack === undefined
        ? HandoffGit.layer
        : Layer.effect(
            HandoffGit.HandoffGit,
            Effect.gen(function* () {
              const git = yield* HandoffGit.HandoffGit;
              const first = yield* Ref.make(true);
              return HandoffGit.HandoffGit.of({
                ...git,
                pack: (input) =>
                  Ref.getAndSet(first, false).pipe(
                    Effect.flatMap((pause) => (pause ? pauseFirstPack : Effect.void)),
                    Effect.andThen(git.pack(input)),
                  ),
              });
            }),
          ).pipe(Layer.provide(HandoffGit.layer));
    const threadsHere =
      afterSettleReadsTurns === undefined
        ? Layer.empty
        : Layer.effect(
            ThreadManagement.ThreadManagementService,
            Effect.gen(function* () {
              const threads = yield* ThreadManagement.ThreadManagementService;
              return ThreadManagement.ThreadManagementService.of({
                ...threads,
                getThreadRecords: (id, kinds, options) => {
                  const read: ReadonlyArray<string> = kinds;
                  return threads
                    .getThreadRecords(id, kinds, options)
                    .pipe(
                      Effect.tap(() =>
                        read.includes("runs") && read.includes("messages")
                          ? afterSettleReadsTurns
                          : Effect.void,
                      ),
                    );
                },
              });
            }),
          ).pipe(Layer.provide(Layer.succeedContext(core)));
    const layerHere = ThreadHandoff.layer.pipe(
      Layer.provideMerge(forwarding),
      Layer.provide(handoffGit),
      Layer.provide(
        taskFolder === undefined
          ? layerTaskFolders
          : Layer.mock(TaskFolders.TaskFolders)({
              find: (target) =>
                Effect.succeed(target.startsWith(taskFolder.root) ? taskFolder : null),
              plan: () => Effect.succeed(null),
            }),
      ),
      Layer.provide(
        layerProjects(laptopProjects).pipe(Layer.provideMerge(RepositoryIdentityResolver.layer)),
      ),
      Layer.provide(
        Layer.succeed(ServerEnvironment.ServerEnvironment, {
          getEnvironmentId: Effect.succeed(laptop.environmentId),
          getDescriptor: Effect.succeed(laptop),
        }),
      ),
      Layer.provide(Layer.succeedContext(linking)),
      Layer.provide(threadsHere),
      Layer.provide(Layer.succeedContext(core)),
      Layer.provide(VcsProcess.layer),
      Layer.provide(NodeCrypto.layer),
      // Uploads go to the box's own address, not the test server's.
      Layer.provide(FetchHttpClient.layer),
      Layer.provideMerge(NodeServices.layer),
      Layer.fresh,
    );
    const here = yield* Layer.build(layerHere);
    return {
      links: Context.get(linking, PeerLinks.PeerLinks),
      sink: Context.get(core, EventSink.EventSinkV2),
      orchestrator: Context.get(core, Orchestrator.OrchestratorV2),
      threads: Context.get(core, ThreadManagement.ThreadManagementService),
      handoff: Context.get(here, ThreadHandoff.ThreadHandoff),
    };
  });

const threadId = ThreadId.make("thread:laptop-login");

/** The laptop's thread: one finished turn about the bug, on the laptop's checkout. */
const createThread = (
  laptopEnv: Effect.Success<ReturnType<typeof makeLaptop>>,
  laptopRepo: string,
  id = threadId,
) =>
  laptopEnv.orchestrator.dispatch({
    type: "thread.create",
    createdBy: "user",
    creationSource: "web",
    commandId: CommandId.make(`command:create:${id}`),
    threadId: id,
    projectId: ProjectId.make("project:laptop"),
    title: "Flaky login test",
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: laptopRepo,
  });

const seedThread = (
  laptopEnv: Effect.Success<ReturnType<typeof makeLaptop>>,
  laptopRepo: string | null,
) =>
  Effect.gen(function* () {
    yield* laptopEnv.orchestrator.dispatch({
      type: "thread.create",
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make("command:create:laptop-login"),
      threadId,
      projectId: ProjectId.make("project:laptop"),
      title: "Flaky login test",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: laptopRepo,
    });
    yield* laptopEnv.orchestrator.dispatch({
      type: "message.dispatch",
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make("command:send:laptop-login"),
      threadId,
      messageId: MessageId.make("message:laptop-login:1"),
      text: "LAPTOP_QUESTION: why does the login test flake?",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
    });
    yield* idle(laptopEnv.orchestrator, threadId);
  });

/** The thread's projection once `done` holds, read after each of its events. */
const until = (
  orchestrator: Orchestrator.OrchestratorV2["Service"],
  id: ThreadId,
  done: (projection: OrchestrationV2ThreadProjection) => boolean,
) =>
  orchestrator.streamStoredEvents.pipe(
    Stream.filter((stored) => stored.event.threadId === id),
    Stream.mapEffect(() => orchestrator.getThreadProjection(id)),
    Stream.filter(done),
    Stream.runHead,
    Effect.flatMap(Effect.fromOption),
    Effect.orDie,
  );

const idle = (orchestrator: Orchestrator.OrchestratorV2["Service"], id: ThreadId) =>
  until(
    orchestrator,
    id,
    (projection) =>
      projection.runs.length > 0 &&
      projection.runs.every(
        (run) => !["queued", "starting", "running", "waiting", "preparing"].includes(run.status),
      ),
  );

it.live("finishes the original thread move after disconnecting during packaging", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns);
      const packaging = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      const a = yield* makeLaptop(
        laptopRepo,
        turns,
        undefined,
        undefined,
        Deferred.succeed(packaging, undefined).pipe(Effect.andThen(Deferred.await(resume))),
      );
      yield* linkTo(a.links, b, "full-access");
      yield* seedThread(a, laptopRepo);

      const request = yield* a.handoff
        .start({
          threadId,
          environmentId: box.environmentId,
          projectId: ProjectId.make("project:box"),
        })
        .pipe(Effect.forkScoped);
      yield* Deferred.await(packaging);
      const source = yield* a.orchestrator.getThreadProjection(threadId);
      // A WebSocket disconnect interrupts its outstanding request.
      const disconnect = yield* Fiber.interrupt(request).pipe(
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* Deferred.succeed(resume, undefined);
      yield* Fiber.join(disconnect);

      const after = yield* until(
        a.orchestrator,
        threadId,
        ({ thread }) => thread.handoff?.state === "departed",
      );
      expect(after.thread.handoff?.handoffId).toBe(source.thread.handoff?.handoffId);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live.each([
  { lost: 0, checkoutRemoved: false },
  { lost: 2, checkoutRemoved: false },
  { lost: 2, checkoutRemoved: true },
])(
  "a thread moves with its conversation and work after $lost lost import replies (checkout removed: $checkoutRemoved)",
  ({ lost, checkoutRemoved }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { root, laptopRepo, boxRepo } = yield* makeRepos;
        const boxTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const laptopTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const b = yield* serveBox(boxRepo, path.join(root, "box-state"), boxTurns);
        const dropped = yield* Ref.make(lost);
        const a = yield* makeLaptop(laptopRepo, laptopTurns, undefined, dropped);
        yield* linkTo(a.links, b, "full-access");
        yield* seedThread(a, laptopRepo);

        // The thread's work on the laptop: an unpushed commit, then uncommitted edits.
        yield* git(laptopRepo, ["checkout", "--quiet", "-b", "fix/login"]);
        yield* fileSystem.writeFileString(
          path.join(laptopRepo, "app.ts"),
          "export const version = 2;\n",
        );
        yield* git(laptopRepo, ["commit", "--quiet", "-am", "unpushed fix"]);
        yield* fileSystem.writeFileString(
          path.join(laptopRepo, "app.ts"),
          "export const version = 3;\n",
        );
        yield* fileSystem.writeFileString(path.join(laptopRepo, "notes.md"), "# findings\n");

        expect(yield* a.handoff.options(threadId)).toEqual([
          {
            environmentId: box.environmentId,
            label: "Box",
            projectId: "project:box",
            reason: null,
          },
        ]);
        const start = a.handoff.start({ threadId, environmentId: box.environmentId });
        if (lost > 0) {
          yield* Effect.flip(start);
          const before = yield* a.orchestrator.getThreadProjection(threadId);
          expect(before.thread.handoff?.state).toBe("departing");
          if (checkoutRemoved) {
            expect((yield* b.orchestrator.getShellSnapshot()).threads).toHaveLength(1);
            yield* fileSystem.remove(laptopRepo, { recursive: true });
          }
          yield* a.handoff.settle(threadId);
        } else {
          yield* start;
        }
        const source = yield* a.orchestrator.getThreadProjection(threadId);
        const moved = source.thread.handoff;
        expect(moved?.state).toBe("departed");
        if (moved?.state !== "departed") return;

        // On the box: the thread, its history, its first run with that context.
        const there = yield* idle(b.orchestrator, moved.threadId);
        expect(there.thread.historyOrigin).toBe("v1_import");
        expect(there.messages.some((message) => message.text.includes("LAPTOP_QUESTION"))).toBe(
          true,
        );
        const [firstTurn] = yield* Ref.get(boxTurns);
        expect(firstTurn?.text).toContain("LAPTOP_QUESTION");
        expect(firstTurn?.text).toContain("Continue where it left off.");
        // ...in a new worktree on the branch, with the commit and the edits.
        const worktree = there.thread.worktreePath!;
        expect(there.thread.branch).toBe("fix/login");
        expect((yield* git(worktree, ["log", "-1", "--format=%s"])).trim()).toBe("unpushed fix");
        expect(yield* fileSystem.readFileString(path.join(worktree, "app.ts"))).toBe(
          "export const version = 3;\n",
        );
        expect(yield* fileSystem.readFileString(path.join(worktree, "notes.md"))).toBe(
          "# findings\n",
        );

        // On the laptop: read-only, pointing at the box.
        const here = yield* a.orchestrator.getThreadProjection(threadId);
        expect(here.thread.handoff).toMatchObject({ state: "departed", threadId: moved.threadId });
        const refused = yield* a.orchestrator
          .dispatch({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make("command:send:after-move"),
            threadId,
            messageId: MessageId.make("message:after-move"),
            text: "Still here?",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
          })
          .pipe(Effect.flip);
        expect(refused.message).toBe("This thread moved to Box. Continue it there.");
      }),
    ).pipe(Effect.provide(layerTestHost)),
);

it.live("a thread whose subagents were stopped moves with their task and their work", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns);
      const releases = yield* Queue.unbounded<void>();
      const a = yield* makeLaptop(laptopRepo, turns, Queue.take(releases));
      yield* linkTo(a.links, b, "full-access");
      const seeding = yield* seedThread(a, laptopRepo).pipe(Effect.forkScoped);
      const asked = (yield* until(a.orchestrator, threadId, (projection) =>
        projection.runs.some((run) => run.status === "running"),
      )).runs.at(-1)!;
      yield* a.orchestrator.dispatch({
        type: "delegated_task.request",
        commandId: CommandId.make("command:delegate:laptop-login"),
        parentThreadId: threadId,
        parentRunId: asked.id,
        parentNodeId: asked.rootNodeId!,
        task: "SUBAGENT_TASK: bisect the flake",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        completionWake: "always",
        createdBy: "agent",
        creationSource: "mcp",
      });
      // The thread's own turn ends; its subagent is still at work.
      yield* Queue.offer(releases, undefined);
      yield* Fiber.join(seeding);
      const refused = yield* a.handoff
        .start({ threadId, environmentId: box.environmentId })
        .pipe(Effect.flip);
      expect(refused.message).toContain("subagents are still working");

      yield* a.threads.stopDelegatedTasks({
        threadId,
        commandId: CommandId.make("command:delegate:laptop-login:stop"),
      });
      // The subagent worked in a checkout of its own, and left a file there.
      const child = (yield* a.orchestrator.getThreadProjection(threadId)).subagents[0]!
        .childThreadId!;
      const own = path.join(root, "laptop-subagent");
      yield* git(laptopRepo, ["worktree", "add", "--quiet", "-b", "sub/bisect", own]);
      // Only the subagent branch uses LFS.
      yield* fileSystem.writeFileString(
        path.join(own, "asset.bin"),
        `version https://git-lfs.github.com/spec/v1\noid sha256:${"a".repeat(64)}\nsize 123\n`,
      );
      yield* git(own, ["add", "asset.bin"]);
      yield* git(own, ["commit", "--quiet", "-m", "Add LFS asset"]);
      yield* git(own, ["push", "--quiet", "--no-verify", "origin", "HEAD"]);
      yield* fileSystem.writeFileString(path.join(own, "bisect.md"), "# first bad commit\n");
      yield* a.orchestrator.dispatch({
        type: "thread.metadata.update",
        commandId: CommandId.make("command:delegate:laptop-login:checkout"),
        threadId: child,
        branch: "sub/bisect",
        worktreePath: own,
      });
      const [stopped] = (yield* until(a.orchestrator, threadId, (projection) =>
        ["cancelled", "interrupted"].includes(projection.subagents[0]?.status ?? ""),
      )).subagents;
      // Nothing here delivers the stop note to the thread, which is what clears the task.
      yield* a.orchestrator.dispatch({
        type: "delegated_task.completion-delivery.dispose",
        commandId: CommandId.make("command:delegate:laptop-login:dispose"),
        parentThreadId: threadId,
        taskId: stopped!.id,
      });
      // The newest result alone exceeds one report chunk. Older reports exhaust both budgets.
      const newest = "結果".repeat(3900) + " NEWEST_RESULT";
      yield* a.sink.write({
        events: [
          {
            type: "subagent.updated",
            threadId,
            id: EventId.make("event:report:latest"),
            occurredAt: stopped!.updatedAt,
            payload: { ...stopped!, startedAt: stopped!.updatedAt, result: newest },
          },
          ...Array.from({ length: 21 }, (_, index) => ({
            type: "subagent.updated" as const,
            threadId,
            id: EventId.make(`event:report:${index}`),
            occurredAt: stopped!.updatedAt,
            payload: {
              ...stopped!,
              id: NodeId.make(`node:report:${index}`),
              childThreadId: null,
              startedAt: null,
              origin: "provider_native" as const,
              status: "completed" as const,
              prompt: `Check log ${index} for retries`,
              result: `LOG_RESULT ${index} found retries ` + "x".repeat(7900),
            },
          })),
        ],
      });
      yield* a.handoff.start({ threadId, environmentId: box.environmentId });
      const moved = (yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff;
      if (moved?.state !== "departed") return yield* Effect.die("the thread did not move");
      const there = yield* idle(b.orchestrator, moved.threadId);
      const reports = there.messages.find((message) =>
        message.text.includes("Task: SUBAGENT_TASK: bisect the flake"),
      );
      expect(reports?.role).toBe("assistant");
      expect(reports?.text).toContain("(interrupted)");
      const branch = `t3code/moved/${moved.handoffId.slice(0, 8)}/1-sub-bisect`;
      expect(there.thread.movedSubagentBranches).toEqual([branch]);
      const first = (yield* Ref.get(turns)).find((turn) => turn.threadId === moved.threadId);
      expect(first?.text).toContain(`${branch} (Git LFS pointers)`);
      expect(first?.text).toContain("LFS endpoint already trusted on this machine");
      expect(first?.text).toContain("LOG_RESULT");
      expect(first?.text).toContain("SUBAGENT_TASK");
      expect(first?.text).toContain("NEWEST_RESULT");
      const history = there.messages.map((message) => message.text).join("\n");
      expect(history).toContain("Check log 0 for retries");
      expect(history).toContain("LOG_RESULT 0 found retries");
      expect(reports?.text).toContain(`here as the branch ${branch}, whose last commit holds`);
      expect((yield* git(boxRepo, ["show", `${branch}:bisect.md`])).trim()).toBe(
        "# first bad commit",
      );
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a thread outside git does not arrive without its files", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-thread-handoff-" });
      const laptopFolder = path.join(root, "laptop-scratch");
      const boxFolder = path.join(root, "box-scratch");
      yield* fileSystem.makeDirectory(laptopFolder);
      yield* fileSystem.makeDirectory(boxFolder);
      yield* fileSystem.writeFileString(path.join(laptopFolder, "notes.md"), "# findings\n");
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(boxFolder, path.join(root, "box-state"), turns);
      const a = yield* makeLaptop(laptopFolder, turns);
      yield* linkTo(a.links, b, "full-access");
      yield* seedThread(a, laptopFolder);

      // The picker offers no destination it would refuse once accepted.
      expect(yield* a.handoff.options(threadId)).toEqual([
        {
          environmentId: box.environmentId,
          label: "Box",
          projectId: null,
          reason: "This thread's folder is not a Git repository with a commit, so it cannot move.",
        },
      ]);
      const started = yield* Effect.result(
        a.handoff.start({
          threadId,
          environmentId: box.environmentId,
          projectId: ProjectId.make("project:box"),
        }),
      );
      const moved = (yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff;
      // Either the move is refused, or the thread arrives with the folder's files.
      if (moved?.state !== "departed") {
        expect(started._tag).toBe("Failure");
        return;
      }
      const there = yield* idle(b.orchestrator, moved.threadId);
      const cwd = there.thread.worktreePath ?? boxFolder;
      expect(yield* fileSystem.exists(path.join(cwd, "notes.md"))).toBe(true);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

const linkFoldersHoldingApp = (
  boxDescriptor: typeof box,
  unbornOnLaptop?: string,
  unknownThere?: string,
  onAnotherDrive?: string,
  cloneWhereSubmoduleWas?: string,
  appAt = "app",
) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { root, laptopRepo, boxRepo } = yield* makeRepos;
    const laptopFolder = path.join(root, "laptop-folder");
    const boxFolder = path.join(root, "box-folder");
    const laptopApp = path.join(laptopFolder, ...appAt.split("/"));
    const boxApp = path.join(boxFolder, ...appAt.split("/"));
    for (const [folder, repo, app] of [
      [laptopFolder, laptopRepo, laptopApp],
      [boxFolder, boxRepo, boxApp],
    ] as const) {
      yield* fileSystem.makeDirectory(path.dirname(app), { recursive: true });
      yield* fileSystem.rename(repo, app);
      yield* fileSystem.writeFileString(path.join(folder, "notes.md"), "# shared notes\n");
    }
    yield* git(laptopApp, ["checkout", "--quiet", "-b", "fix/login"]);
    yield* fileSystem.writeFileString(
      path.join(laptopApp, "app.ts"),
      "export const version = 2;\n",
    );
    const laptopTracked = [{ path: laptopApp, name: "app" }];
    if (unbornOnLaptop !== undefined) {
      const unborn = path.join(laptopFolder, unbornOnLaptop);
      yield* fileSystem.makeDirectory(unborn);
      yield* git(unborn, ["init", "--quiet"]);
      yield* fileSystem.writeFileString(path.join(unborn, "draft.md"), "# draft\n");
      laptopTracked.push({ path: unborn, name: unbornOnLaptop });
    }
    if (cloneWhereSubmoduleWas !== undefined) {
      const origin = path.join(root, "origin.git");
      const clone = path.join(laptopApp, cloneWhereSubmoduleWas);
      yield* fileSystem.writeFileString(
        path.join(laptopApp, ".gitmodules"),
        `[submodule "${cloneWhereSubmoduleWas}"]\n\tpath = ${cloneWhereSubmoduleWas}\n\turl = ${origin}\n`,
      );
      yield* fileSystem.writeFileString(
        path.join(laptopApp, ".gitignore"),
        `/${cloneWhereSubmoduleWas}/\n`,
      );
      yield* git(laptopApp, ["add", ".gitmodules", ".gitignore"]);
      yield* git(laptopApp, ["commit", "--quiet", "-m", "Keep lib out"]);
      yield* git(root, ["clone", "--quiet", origin, clone]);
      yield* fileSystem.writeFileString(path.join(clone, "app.ts"), "export const version = 3;\n");
      laptopTracked.push({ path: clone, name: cloneWhereSubmoduleWas });
    }

    const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
    const b = yield* serveBox(
      boxFolder,
      path.join(root, "box-state"),
      turns,
      [
        {
          ...projectAt("project:box", boxFolder),
          trackedFolders: [{ path: boxApp, name: "app" }],
        },
      ],
      layerTaskFoldersFor({
        workspaceRoot: boxFolder,
        trackedFolders: [{ path: boxApp, name: "app" }],
        thread: null,
      }),
      boxDescriptor,
    );
    const laptopFolders = layerTaskFoldersFor({
      workspaceRoot: laptopFolder,
      trackedFolders: laptopTracked,
      thread: null,
    });
    const a = yield* makeLaptop(
      laptopFolder,
      turns,
      undefined,
      undefined,
      undefined,
      onAnotherDrive === undefined
        ? laptopFolders
        : Layer.effect(
            TaskFolders.TaskFolders,
            Effect.map(TaskFolders.TaskFolders, (folders) =>
              TaskFolders.TaskFolders.of({
                ...folders,
                plan: (input) =>
                  folders
                    .plan(input)
                    .pipe(
                      Effect.map((plan) =>
                        plan === null
                          ? null
                          : { ...plan, unreachableRepositories: [onAnotherDrive] },
                      ),
                    ),
              }),
            ),
          ).pipe(Layer.provide(laptopFolders)),
      unknownThere,
    );
    yield* linkTo(a.links, b, "full-access");
    yield* seedThread(a, null);
    return { a, b, boxFolder, boxApp };
  });

it.live("a thread in a folder of repositories moves with each repository's work", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { a, b, boxFolder, boxApp } = yield* linkFoldersHoldingApp(box);

      expect(yield* a.handoff.options(threadId)).toEqual([
        { environmentId: box.environmentId, label: "Box", projectId: "project:box", reason: null },
      ]);
      const moved = yield* a.handoff.start({ threadId, environmentId: box.environmentId });
      if (moved.state !== "departed") return yield* Effect.die(`not departed: ${moved.state}`);

      const there = yield* idle(b.orchestrator, moved.threadId);
      const cwd = there.thread.worktreePath!;
      expect(cwd).not.toBe(boxFolder);
      expect(yield* fileSystem.readFileString(path.join(cwd, "notes.md"))).toBe("# shared notes\n");
      expect(yield* fileSystem.readFileString(path.join(cwd, "app", "app.ts"))).toBe(
        "export const version = 2;\n",
      );
      expect((yield* git(path.join(cwd, "app"), ["branch", "--show-current"])).trim()).toBe(
        "fix/login",
      );
      expect(yield* fileSystem.readFileString(path.join(boxApp, "app.ts"))).toBe(
        "export const version = 1;\n",
      );
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live.each([
  "a worktree of the original",
  "a clone whose original is gone",
  "a clone while every original is gone",
] as const)(
  "a task folder moves with a repository checked out in it after it was made, as %s",
  (laterCheckout) =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { root, laptopRepo, boxRepo } = yield* makeRepos;
        const origin = path.join(root, "origin.git");
        const forgeUrl = "https://github.com/acme/handoff-app.git";
        const laptopFolder = path.join(root, "laptop-folder");
        const boxFolder = path.join(root, "box-folder");
        for (const [folder, repo] of [
          [laptopFolder, laptopRepo],
          [boxFolder, boxRepo],
        ] as const) {
          const lib = path.join(folder, "lib");
          yield* fileSystem.makeDirectory(folder);
          yield* fileSystem.rename(repo, path.join(folder, "app"));
          yield* git(root, ["clone", "--quiet", origin, lib]);
          yield* git(lib, ["remote", "set-url", "origin", forgeUrl]);
          yield* git(lib, ["config", `url.${origin}.insteadOf`, forgeUrl]);
        }
        const trackedIn = (folder: string) => [
          { path: path.join(folder, "app"), name: "app" },
          { path: path.join(folder, "lib"), name: "lib" },
        ];
        const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const b = yield* serveBox(
          boxFolder,
          path.join(root, "box-state"),
          turns,
          [{ ...projectAt("project:box", boxFolder), trackedFolders: trackedIn(boxFolder) }],
          layerTaskFoldersFor({
            workspaceRoot: boxFolder,
            trackedFolders: trackedIn(boxFolder),
            thread: null,
          }),
        );
        const taskFolders = Context.get(
          yield* Layer.build(
            layerTaskFoldersFor({
              workspaceRoot: laptopFolder,
              trackedFolders: trackedIn(laptopFolder),
              thread: null,
            }),
          ),
          TaskFolders.TaskFolders,
        );
        const laptopApp = path.join(laptopFolder, "app");
        if (laterCheckout === "a clone while every original is gone") {
          yield* git(laptopApp, [
            "init",
            "--quiet",
            "--separate-git-dir",
            path.join(root, "laptop-app.git"),
          ]);
        }
        const plan = yield* taskFolders.plan({
          projectId: taskFoldersTestProjectId,
          repositories: [{ path: laptopApp }],
        });
        if (plan === null) return yield* Effect.die("The laptop folder has no plan.");
        const { taskFolder } = yield* taskFolders.create({
          plan,
          branch: "fix/login",
          projectStart: { refName: "main", baseRefName: "main" },
          startFromOrigin: false,
          projectCommands: "permitted",
        });
        const laterLib = path.join(taskFolder.root, "lib");
        const laptopLib = path.join(laptopFolder, "lib");
        if (laterCheckout === "a worktree of the original") {
          yield* git(laptopLib, ["worktree", "add", "--quiet", "-b", "fix/login", laterLib]);
        } else {
          yield* git(root, ["clone", "--quiet", origin, laterLib]);
          yield* git(laterLib, ["remote", "set-url", "origin", forgeUrl]);
          yield* git(laterLib, ["config", `url.${origin}.insteadOf`, forgeUrl]);
          yield* git(laterLib, ["checkout", "--quiet", "-b", "fix/login"]);
          yield* fileSystem.remove(laptopLib, { recursive: true });
          if (laterCheckout === "a clone while every original is gone") {
            yield* fileSystem.remove(laptopApp, { recursive: true });
          }
        }
        yield* fileSystem.writeFileString(
          path.join(laterLib, "app.ts"),
          "export const version = 3;\n",
        );
        const a = yield* makeLaptop(
          laptopFolder,
          turns,
          undefined,
          undefined,
          undefined,
          Layer.succeed(TaskFolders.TaskFolders, taskFolders),
        );
        yield* linkTo(a.links, b, "full-access");
        yield* seedThread(a, taskFolder.projectPath);

        const moved = yield* a.handoff.start({ threadId, environmentId: box.environmentId });
        if (moved.state !== "departed") return yield* Effect.die(`not departed: ${moved.state}`);

        const cwd = (yield* idle(b.orchestrator, moved.threadId)).thread.worktreePath!;
        expect(yield* fileSystem.readFileString(path.join(cwd, "lib", "app.ts"))).toBe(
          "export const version = 3;\n",
        );
        expect((yield* git(path.join(cwd, "lib"), ["branch", "--show-current"])).trim()).toBe(
          "fix/login",
        );
      }),
    ).pipe(Effect.provide(layerTestHost)),
);

it.live(
  "a task folder moves a separate clone where the project lists a link to another repository",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { root, laptopRepo, boxRepo } = yield* makeRepos;
        const origin = path.join(root, "origin.git");
        const forgeUrl = "https://github.com/acme/handoff-app.git";
        const laptopFolder = path.join(root, "laptop-folder");
        const boxFolder = path.join(root, "box-folder");
        const cloneAt = (place: string) =>
          Effect.gen(function* () {
            yield* git(root, ["clone", "--quiet", origin, place]);
            yield* git(place, ["remote", "set-url", "origin", forgeUrl]);
            yield* git(place, ["config", `url.${origin}.insteadOf`, forgeUrl]);
          });
        for (const [folder, repo] of [
          [laptopFolder, laptopRepo],
          [boxFolder, boxRepo],
        ] as const) {
          yield* fileSystem.makeDirectory(folder);
          yield* fileSystem.rename(repo, path.join(folder, "app"));
        }
        yield* fileSystem.symlink(path.join(laptopFolder, "app"), path.join(laptopFolder, "alias"));
        yield* cloneAt(path.join(boxFolder, "alias"));
        const trackedIn = (folder: string) => [
          { path: path.join(folder, "app"), name: "app" },
          { path: path.join(folder, "alias"), name: "alias" },
        ];
        const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const b = yield* serveBox(
          boxFolder,
          path.join(root, "box-state"),
          turns,
          [{ ...projectAt("project:box", boxFolder), trackedFolders: trackedIn(boxFolder) }],
          layerTaskFoldersFor({
            workspaceRoot: boxFolder,
            trackedFolders: trackedIn(boxFolder),
            thread: null,
          }),
        );
        const taskFolders = Context.get(
          yield* Layer.build(
            layerTaskFoldersFor({
              workspaceRoot: laptopFolder,
              trackedFolders: trackedIn(laptopFolder),
              thread: null,
            }),
          ),
          TaskFolders.TaskFolders,
        );
        const plan = yield* taskFolders.plan({
          projectId: taskFoldersTestProjectId,
          repositories: [{ path: path.join(laptopFolder, "app") }],
        });
        if (plan === null) return yield* Effect.die("The laptop folder has no plan.");
        const { taskFolder } = yield* taskFolders.create({
          plan,
          branch: "fix/login",
          projectStart: { refName: "main", baseRefName: "main" },
          startFromOrigin: false,
          projectCommands: "permitted",
        });
        const laterAlias = path.join(taskFolder.root, "alias");
        yield* fileSystem.remove(laterAlias, { recursive: true, force: true });
        yield* cloneAt(laterAlias);
        yield* git(laterAlias, ["checkout", "--quiet", "-b", "fix/login"]);
        yield* fileSystem.writeFileString(
          path.join(laterAlias, "app.ts"),
          "export const version = 3;\n",
        );
        const a = yield* makeLaptop(
          laptopFolder,
          turns,
          undefined,
          undefined,
          undefined,
          Layer.succeed(TaskFolders.TaskFolders, taskFolders),
        );
        yield* linkTo(a.links, b, "full-access");
        yield* seedThread(a, taskFolder.projectPath);

        const moved = yield* a.handoff.start({ threadId, environmentId: box.environmentId });
        if (moved.state !== "departed") return yield* Effect.die(`not departed: ${moved.state}`);

        const cwd = (yield* idle(b.orchestrator, moved.threadId)).thread.worktreePath!;
        expect(yield* fileSystem.readFileString(path.join(cwd, "alias", "app.ts"))).toBe(
          "export const version = 3;\n",
        );
      }),
    ).pipe(Effect.provide(layerTestHost)),
);

it.live(
  "a task folder does not move a repository whose checkout is gone, as the one around it",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { root, laptopRepo, boxRepo } = yield* makeRepos;
        const origin = path.join(root, "origin.git");
        const laptopFolder = path.join(root, "laptop-folder");
        const boxFolder = path.join(root, "box-folder");
        for (const [folder, repo] of [
          [laptopFolder, laptopRepo],
          [boxFolder, boxRepo],
        ] as const) {
          const app = path.join(folder, "app");
          yield* fileSystem.makeDirectory(folder);
          yield* fileSystem.rename(repo, app);
          yield* fileSystem.writeFileString(path.join(app, ".git", "info", "exclude"), "/lib/\n");
          yield* git(root, ["clone", "--quiet", origin, path.join(app, "lib")]);
        }
        const trackedIn = (folder: string) => [
          { path: path.join(folder, "app"), name: "app" },
          { path: path.join(folder, "app", "lib"), name: "lib" },
        ];
        const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const b = yield* serveBox(
          boxFolder,
          path.join(root, "box-state"),
          turns,
          [{ ...projectAt("project:box", boxFolder), trackedFolders: trackedIn(boxFolder) }],
          layerTaskFoldersFor({
            workspaceRoot: boxFolder,
            trackedFolders: trackedIn(boxFolder),
            thread: null,
          }),
        );
        const taskFolders = Context.get(
          yield* Layer.build(
            layerTaskFoldersFor({
              workspaceRoot: laptopFolder,
              trackedFolders: trackedIn(laptopFolder),
              thread: null,
            }),
          ),
          TaskFolders.TaskFolders,
        );
        const plan = yield* taskFolders.plan({
          projectId: taskFoldersTestProjectId,
          repositories: trackedIn(laptopFolder).map((folder) => ({ path: folder.path })),
        });
        if (plan === null) return yield* Effect.die("The laptop folder has no plan.");
        const { taskFolder } = yield* taskFolders.create({
          plan,
          branch: "fix/login",
          projectStart: { refName: "main", baseRefName: "main" },
          startFromOrigin: false,
          projectCommands: "permitted",
        });
        expect(taskFolder.repositories.map((repository) => repository.name).toSorted()).toEqual([
          "app",
          "lib",
        ]);
        const laterLib = path.join(taskFolder.root, "app", "lib");
        yield* fileSystem.remove(laterLib, { recursive: true });
        yield* fileSystem.makeDirectory(laterLib);
        yield* fileSystem.writeFileString(path.join(laterLib, "notes.md"), "# left here\n");
        const a = yield* makeLaptop(
          laptopFolder,
          turns,
          undefined,
          undefined,
          undefined,
          Layer.succeed(TaskFolders.TaskFolders, taskFolders),
        );
        yield* linkTo(a.links, b, "full-access");
        yield* seedThread(a, taskFolder.projectPath);

        const failure = yield* a.handoff
          .start({ threadId, environmentId: box.environmentId })
          .pipe(Effect.flip);
        expect(failure).toMatchObject({ reason: "refused" });
        expect(failure.message).toMatch(/[\\/]app[\\/]lib is not a Git checkout of its own/);
        expect((yield* b.orchestrator.getShellSnapshot()).threads).toEqual([]);
      }),
    ).pipe(Effect.provide(layerTestHost)),
);

it.live("a task folder does not move while it holds a file outside its repositories", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const laptopFolder = path.join(root, "laptop-folder");
      const boxFolder = path.join(root, "box-folder");
      for (const [folder, repo] of [
        [laptopFolder, laptopRepo],
        [boxFolder, boxRepo],
      ] as const) {
        yield* fileSystem.makeDirectory(folder);
        yield* fileSystem.rename(repo, path.join(folder, "app"));
      }
      const trackedIn = (folder: string) => [{ path: path.join(folder, "app"), name: "app" }];
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(
        boxFolder,
        path.join(root, "box-state"),
        turns,
        [{ ...projectAt("project:box", boxFolder), trackedFolders: trackedIn(boxFolder) }],
        layerTaskFoldersFor({
          workspaceRoot: boxFolder,
          trackedFolders: trackedIn(boxFolder),
          thread: null,
        }),
      );
      const taskFolders = Context.get(
        yield* Layer.build(
          layerTaskFoldersFor({
            workspaceRoot: laptopFolder,
            trackedFolders: trackedIn(laptopFolder),
            thread: null,
          }),
        ),
        TaskFolders.TaskFolders,
      );
      const plan = yield* taskFolders.plan({ projectId: taskFoldersTestProjectId });
      if (plan === null) return yield* Effect.die("The laptop folder has no plan.");
      const { taskFolder } = yield* taskFolders.create({
        plan,
        branch: "fix/login",
        projectStart: { refName: "main", baseRefName: "main" },
        startFromOrigin: false,
        projectCommands: "permitted",
      });
      yield* fileSystem.writeFileString(path.join(taskFolder.projectPath, ".DS_Store"), "");
      yield* fileSystem.writeFileString(
        path.join(taskFolder.projectPath, "notes.md"),
        "# only here\n",
      );
      const a = yield* makeLaptop(
        laptopFolder,
        turns,
        undefined,
        undefined,
        undefined,
        Layer.succeed(TaskFolders.TaskFolders, taskFolders),
      );
      yield* linkTo(a.links, b, "full-access");
      yield* seedThread(a, taskFolder.projectPath);

      const failure = yield* a.handoff
        .start({ threadId, environmentId: box.environmentId })
        .pipe(Effect.flip);
      expect(failure).toMatchObject({ reason: "refused" });
      expect(failure.message).toMatch(
        /^notes\.md is in the task folder outside every repository, so a move would leave it behind/,
      );
      expect((yield* b.orchestrator.getShellSnapshot()).threads).toEqual([]);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a task folder does not move while it holds a file beside the project folder", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const laptopSite = path.join(root, "laptop-top", "site");
      const boxSite = path.join(root, "box-top", "site");
      for (const [site, repo] of [
        [laptopSite, laptopRepo],
        [boxSite, boxRepo],
      ] as const) {
        yield* fileSystem.makeDirectory(site, { recursive: true });
        yield* fileSystem.rename(repo, path.join(site, "app"));
      }
      const laptopLib = path.join(root, "laptop-top", "lib");
      yield* git(root, ["init", "--quiet", "--initial-branch=main", laptopLib]);
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const boxTracked = [{ path: path.join(boxSite, "app"), name: "app" }];
      const b = yield* serveBox(
        boxSite,
        path.join(root, "box-state"),
        turns,
        [{ ...projectAt("project:box", boxSite), trackedFolders: boxTracked }],
        layerTaskFoldersFor({ workspaceRoot: boxSite, trackedFolders: boxTracked, thread: null }),
      );
      const taskFolders = Context.get(
        yield* Layer.build(
          layerTaskFoldersFor({
            workspaceRoot: laptopSite,
            trackedFolders: [
              { path: path.join(laptopSite, "app"), name: "app" },
              { path: laptopLib, name: "lib" },
            ],
            thread: null,
          }),
        ),
        TaskFolders.TaskFolders,
      );
      const plan = yield* taskFolders.plan({
        projectId: taskFoldersTestProjectId,
        repositories: [{ path: path.join(laptopSite, "app") }],
      });
      if (plan === null) return yield* Effect.die("The laptop folder has no plan.");
      const { taskFolder } = yield* taskFolders.create({
        plan,
        branch: "fix/login",
        projectStart: { refName: "main", baseRefName: "main" },
        startFromOrigin: false,
        projectCommands: "permitted",
      });
      expect(taskFolder.projectPath).toBe(path.join(taskFolder.root, "site"));
      yield* fileSystem.writeFileString(path.join(taskFolder.root, "stray.md"), "# only here\n");
      const a = yield* makeLaptop(
        laptopSite,
        turns,
        undefined,
        undefined,
        undefined,
        Layer.succeed(TaskFolders.TaskFolders, taskFolders),
      );
      yield* linkTo(a.links, b, "full-access");
      yield* seedThread(a, taskFolder.projectPath);

      const failure = yield* a.handoff
        .start({ threadId, environmentId: box.environmentId })
        .pipe(Effect.flip);
      expect(failure).toMatchObject({ reason: "refused" });
      expect(failure.message).toMatch(/^stray\.md is in the task folder outside every repository/);
      expect((yield* b.orchestrator.getShellSnapshot()).threads).toEqual([]);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a task folder does not move while two of its checkouts are one and the same", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const laptopFolder = path.join(root, "laptop-folder");
      const boxFolder = path.join(root, "box-folder");
      for (const [folder, repo] of [
        [laptopFolder, laptopRepo],
        [boxFolder, boxRepo],
      ] as const) {
        yield* fileSystem.makeDirectory(folder);
        yield* fileSystem.rename(repo, path.join(folder, "app"));
      }
      yield* git(root, [
        "clone",
        "--quiet",
        path.join(laptopFolder, "app"),
        path.join(laptopFolder, "lib"),
      ]);
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const boxTracked = [{ path: path.join(boxFolder, "app"), name: "app" }];
      const b = yield* serveBox(
        boxFolder,
        path.join(root, "box-state"),
        turns,
        [{ ...projectAt("project:box", boxFolder), trackedFolders: boxTracked }],
        layerTaskFoldersFor({ workspaceRoot: boxFolder, trackedFolders: boxTracked, thread: null }),
      );
      const taskFolders = Context.get(
        yield* Layer.build(
          layerTaskFoldersFor({
            workspaceRoot: laptopFolder,
            trackedFolders: [
              { path: path.join(laptopFolder, "app"), name: "app" },
              { path: path.join(laptopFolder, "lib"), name: "lib" },
            ],
            thread: null,
          }),
        ),
        TaskFolders.TaskFolders,
      );
      const plan = yield* taskFolders.plan({ projectId: taskFoldersTestProjectId });
      if (plan === null) return yield* Effect.die("The laptop folder has no plan.");
      const { taskFolder } = yield* taskFolders.create({
        plan,
        branch: "fix/login",
        projectStart: { refName: "main", baseRefName: "main" },
        startFromOrigin: false,
        projectCommands: "permitted",
      });
      expect(taskFolder.repositories).toHaveLength(2);
      yield* fileSystem.remove(path.join(taskFolder.projectPath, "lib"), { recursive: true });
      yield* fileSystem.symlink(
        path.join(taskFolder.projectPath, "app"),
        path.join(taskFolder.projectPath, "lib"),
      );
      const a = yield* makeLaptop(
        laptopFolder,
        turns,
        undefined,
        undefined,
        undefined,
        Layer.succeed(TaskFolders.TaskFolders, taskFolders),
      );
      yield* linkTo(a.links, b, "full-access");
      yield* seedThread(a, taskFolder.projectPath);

      const failure = yield* a.handoff
        .start({ threadId, environmentId: box.environmentId })
        .pipe(Effect.flip);
      expect(failure).toMatchObject({ reason: "refused" });
      expect(failure.message).toMatch(
        /app and \S+lib are the same checkout, so a move would send it twice/,
      );
      expect((yield* b.orchestrator.getShellSnapshot()).threads).toEqual([]);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

const notPinned = (place: string) =>
  new RegExp(
    `^app[\\\\/]${place}[\\\\/]?lib is where the project keeps a submodule, but no repository in this move pins it there`,
  );

it.live.each([
  ["an uncommitted change", "lib", /Submodule lib has uncommitted changes/],
  [
    "an unpushed commit",
    "lib",
    /Submodule lib is at commit \w+, which is not on any remote tracking branch/,
  ],
  ["an uncommitted change, where app ignores lib", "lib", notPinned("")],
  [
    "an uncommitted change, where a repository that app ignores pins lib",
    "vendor/lib",
    notPinned("vendor"),
  ],
  [
    "an uncommitted change in a submodule of a submodule",
    "vendor/lib",
    /Submodule vendor\/lib has uncommitted changes/,
  ],
] as const)(
  "a task folder with a separate clone where a submodule belongs does not move with %s in it",
  ([work, pin, refusal]) =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { root, laptopRepo, boxRepo } = yield* makeRepos;
        const origin = path.join(root, "origin.git");
        const laptopFolder = path.join(root, "laptop-folder");
        const boxFolder = path.join(root, "box-folder");
        for (const [folder, repo] of [
          [laptopFolder, laptopRepo],
          [boxFolder, boxRepo],
        ] as const) {
          yield* fileSystem.makeDirectory(folder);
          yield* fileSystem.rename(repo, path.join(folder, "app"));
        }
        const laptopApp = path.join(laptopFolder, "app");
        const nested = work.includes("submodule of a submodule");
        const addSubmodule = (cwd: string, url: string, place: string) =>
          git(cwd, ["-c", "protocol.file.allow=always", "submodule", "add", "--quiet", url, place]);
        if (nested) {
          const vendorSource = path.join(root, "vendor-source");
          yield* git(root, ["init", "--quiet", "--initial-branch=main", vendorSource]);
          yield* addSubmodule(vendorSource, origin, "lib");
          yield* git(vendorSource, ["commit", "--quiet", "-m", "Add lib"]);
          yield* addSubmodule(laptopApp, vendorSource, "vendor");
        } else {
          yield* addSubmodule(laptopApp, origin, pin);
        }
        yield* git(laptopApp, ["commit", "--quiet", "-m", "Add lib"]);
        const trackedIn = (folder: string) => [
          { path: path.join(folder, "app"), name: "app" },
          { path: path.join(folder, "app", ...pin.split("/")), name: "lib" },
        ];
        const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const b = yield* serveBox(
          boxFolder,
          path.join(root, "box-state"),
          turns,
          [{ ...projectAt("project:box", boxFolder), trackedFolders: trackedIn(boxFolder) }],
          layerTaskFoldersFor({
            workspaceRoot: boxFolder,
            trackedFolders: trackedIn(boxFolder),
            thread: null,
          }),
        );
        const taskFolders = Context.get(
          yield* Layer.build(
            layerTaskFoldersFor({
              workspaceRoot: laptopFolder,
              trackedFolders: trackedIn(laptopFolder),
              thread: null,
            }),
          ),
          TaskFolders.TaskFolders,
        );
        const plan = yield* taskFolders.plan({
          projectId: taskFoldersTestProjectId,
          repositories: [{ path: laptopApp }],
        });
        if (plan === null) return yield* Effect.die("The laptop folder has no plan.");
        const { taskFolder } = yield* taskFolders.create({
          plan,
          branch: "fix/login",
          projectStart: { refName: "main", baseRefName: "main" },
          startFromOrigin: false,
          projectCommands: "permitted",
        });
        const laterApp = path.join(taskFolder.root, "app");
        const laterLib = path.join(laterApp, ...pin.split("/"));
        const ignored = path.join(laterApp, pin.split("/")[0]!);
        yield* fileSystem.remove(ignored, { recursive: true, force: true });
        if (work.includes("ignores")) {
          yield* git(laterApp, ["rm", "--quiet", "--cached", pin, ".gitmodules"]);
          yield* fileSystem.remove(path.join(laterApp, ".gitmodules"));
          yield* fileSystem.writeFileString(
            path.join(laterApp, ".gitignore"),
            `/${pin.split("/")[0]}/\n`,
          );
          yield* git(laterApp, ["add", ".gitignore"]);
          yield* git(laterApp, ["commit", "--quiet", "-m", "Keep lib out"]);
        }
        if (nested) {
          yield* git(laterApp, [
            "-c",
            "protocol.file.allow=always",
            "submodule",
            "update",
            "--init",
            "--recursive",
            "--quiet",
          ]);
        } else if (pin === "vendor/lib") {
          yield* git(root, ["init", "--quiet", ignored]);
          yield* git(ignored, [
            "-c",
            "protocol.file.allow=always",
            "submodule",
            "add",
            "--quiet",
            origin,
            "lib",
          ]);
        } else {
          yield* git(root, ["clone", "--quiet", origin, laterLib]);
        }
        yield* git(laterLib, ["checkout", "--quiet", "-b", "fix/login"]);
        yield* fileSystem.writeFileString(
          path.join(laterLib, "app.ts"),
          "export const version = 3;\n",
        );
        if (work === "an unpushed commit")
          yield* git(laterLib, ["commit", "--quiet", "-am", "Work"]);
        const a = yield* makeLaptop(
          laptopFolder,
          turns,
          undefined,
          undefined,
          undefined,
          Layer.succeed(TaskFolders.TaskFolders, taskFolders),
        );
        yield* linkTo(a.links, b, "full-access");
        yield* seedThread(a, taskFolder.projectPath);

        const failure = yield* a.handoff
          .start({ threadId, environmentId: box.environmentId })
          .pipe(Effect.flip);
        expect(failure).toMatchObject({ reason: "refused" });
        expect(failure.message).toMatch(refusal);
        expect((yield* b.orchestrator.getShellSnapshot()).threads).toEqual([]);
      }),
    ).pipe(Effect.provide(layerTestHost)),
);

it.live("a project inside a checkout moves as that checkout, whatever it tracks below", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const project = path.join(laptopRepo, "pkg");
      const vendor = path.join(project, "vendor");
      yield* fileSystem.makeDirectory(vendor, { recursive: true });
      yield* fileSystem.writeFileString(
        path.join(laptopRepo, ".git", "info", "exclude"),
        "pkg/vendor/\n",
      );
      yield* git(vendor, ["init", "--quiet", "--initial-branch=main"]);
      yield* fileSystem.writeFileString(path.join(vendor, "lib.ts"), "export const lib = 1;\n");
      yield* git(vendor, ["add", "."]);
      yield* git(vendor, ["commit", "--quiet", "-m", "vendor"]);
      yield* git(laptopRepo, ["checkout", "--quiet", "-b", "fix/login"]);
      yield* fileSystem.writeFileString(
        path.join(laptopRepo, "app.ts"),
        "export const version = 2;\n",
      );
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns);
      const a = yield* makeLaptop(
        project,
        turns,
        undefined,
        undefined,
        undefined,
        layerTaskFoldersFor({
          workspaceRoot: project,
          trackedFolders: [{ path: vendor, name: "vendor" }],
          thread: null,
        }),
      );
      yield* linkTo(a.links, b, "full-access");
      yield* seedThread(a, null);

      const moved = yield* a.handoff.start({ threadId, environmentId: box.environmentId });
      if (moved.state !== "departed") return yield* Effect.die(`not departed: ${moved.state}`);

      const cwd = (yield* idle(b.orchestrator, moved.threadId)).thread.worktreePath!;
      const top = (yield* git(cwd, ["rev-parse", "--show-toplevel"])).trim();
      expect(yield* fileSystem.readFileString(path.join(top, "app.ts"))).toBe(
        "export const version = 2;\n",
      );
      expect((yield* git(top, ["branch", "--show-current"])).trim()).toBe("fix/login");
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a folder of repositories is not moved to a server that would drop them", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a, b } = yield* linkFoldersHoldingApp(descriptorOf("environment-box", "Box"));
      const refusal =
        "Box runs a T3 Code version that cannot receive a folder of repositories. Update it there, then move again.";

      expect(yield* a.handoff.options(threadId)).toEqual([
        { environmentId: box.environmentId, label: "Box", projectId: null, reason: refusal },
      ]);
      for (const projectId of [undefined, ProjectId.make("project:box")]) {
        const failure = yield* a.handoff
          .start({ threadId, environmentId: box.environmentId, projectId })
          .pipe(Effect.flip);
        expect(failure).toMatchObject({ reason: "refused", message: refusal });
      }
      expect((yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff).toMatchObject({
        state: "failed",
        lastError: refusal,
      });
      expect((yield* b.orchestrator.getShellSnapshot()).threads).toEqual([]);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a folder of repositories stays here when the server there has no folder import", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a, b } = yield* linkFoldersHoldingApp(box, undefined, "t3_thread_import_folder");

      const failure = yield* a.handoff
        .start({ threadId, environmentId: box.environmentId })
        .pipe(Effect.flip);
      expect(failure).toMatchObject({ reason: "failed" });
      expect((yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff).toMatchObject({
        state: "failed",
      });
      expect((yield* b.orchestrator.getShellSnapshot()).threads).toEqual([]);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live(
  "a thread in a folder of repositories moves a repository below a folder named ..tools",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { a, b, boxFolder } = yield* linkFoldersHoldingApp(
          box,
          undefined,
          undefined,
          undefined,
          undefined,
          "..tools/app",
        );

        const moved = yield* a.handoff.start({ threadId, environmentId: box.environmentId });
        if (moved.state !== "departed") return yield* Effect.die(`not departed: ${moved.state}`);

        const there = yield* idle(b.orchestrator, moved.threadId);
        const cwd = there.thread.worktreePath!;
        expect(cwd).not.toBe(boxFolder);
        expect(yield* fileSystem.readFileString(path.join(cwd, "..tools", "app", "app.ts"))).toBe(
          "export const version = 2;\n",
        );
      }),
    ).pipe(Effect.provide(layerTestHost)),
);

it.live("a folder of repositories does not move without a repository that has no commit", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a, b } = yield* linkFoldersHoldingApp(box, "drafts");
      const refusal =
        "drafts has no commit yet, so a move would leave its files behind. Commit there, then move again.";

      const failure = yield* a.handoff
        .start({ threadId, environmentId: box.environmentId })
        .pipe(Effect.flip);
      expect(failure).toMatchObject({ reason: "refused", message: refusal });
      expect((yield* b.orchestrator.getShellSnapshot()).threads).toEqual([]);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a folder of repositories does not move without a repository on another drive", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a, b } = yield* linkFoldersHoldingApp(box, undefined, undefined, "D:\\work\\api");
      const refusal =
        "D:\\work\\api is on another drive than the project folder, so a move would leave it behind.";

      const failure = yield* a.handoff
        .start({ threadId, environmentId: box.environmentId })
        .pipe(Effect.flip);
      expect(failure).toMatchObject({ reason: "refused", message: refusal });
      expect((yield* b.orchestrator.getShellSnapshot()).threads).toEqual([]);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live(
  "a folder of repositories does not move without a separate clone where a submodule was",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { a, b } = yield* linkFoldersHoldingApp(box, undefined, undefined, undefined, "lib");

        const failure = yield* a.handoff
          .start({ threadId, environmentId: box.environmentId })
          .pipe(Effect.flip);
        expect(failure).toMatchObject({ reason: "refused" });
        expect(failure.message).toMatch(notPinned(""));
        expect(failure.message).toContain("move it out of the project folder");
        expect((yield* b.orchestrator.getShellSnapshot()).threads).toEqual([]);
      }),
    ).pipe(Effect.provide(layerTestHost)),
);

it.each([
  ["/srv/folder", "/srv/folder/app", "app", true],
  ["/srv/folder", "/srv/folder/app/", "app", true],
  ["/srv/folder", "/srv/folder/api", "app", false],
  ["/srv/folder", "/srv/folder/App", "app", false],
  ["C:\\work\\folder", "C:\\work\\folder\\App", "app", true],
  ["C:\\work\\folder", "c:/work/folder/tools/app", "tools/app", true],
  ["\\\\host\\share", "\\\\host\\share\\app", "app", true],
  ["C:\\work\\folder", "C:\\work\\other\\app", "app", false],
] as const)(
  "a folder on the other machine at %s: %s is %s there: %s",
  (root, folder, relative, at) => {
    expect(ThreadHandoff.remoteFolderIsAt(root, folder, relative)).toBe(at);
  },
);

/** A second repository each side's project tracks beside its root, cloned from one origin. */
const makeLib = (root: string) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const libOrigin = path.join(root, "lib-origin.git");
    const libSeed = path.join(root, "lib-seed");
    const laptopLib = path.join(root, "laptop-lib");
    const boxLib = path.join(root, "box-lib");
    yield* fileSystem.makeDirectory(libSeed);
    yield* git(root, ["init", "--quiet", "--bare", "--initial-branch=main", libOrigin]);
    yield* git(libSeed, ["init", "--quiet", "--initial-branch=main"]);
    yield* fileSystem.writeFileString(path.join(libSeed, "lib.ts"), "export const lib = 1;\n");
    yield* git(libSeed, ["add", "."]);
    yield* git(libSeed, ["commit", "--quiet", "-m", "start"]);
    yield* git(libSeed, ["push", "--quiet", libOrigin, "main"]);
    yield* git(root, ["clone", "--quiet", libOrigin, laptopLib]);
    yield* git(root, ["clone", "--quiet", libOrigin, boxLib]);
    return { laptopLib, boxLib };
  });

const trackLib = (project: Project, lib: string): Project => ({
  ...project,
  trackedFolders: [{ path: lib, name: "lib" }],
});

it.live("a thread does not arrive without the edits in its project's tracked repositories", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const { laptopLib, boxLib } = yield* makeLib(root);

      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns, [
        trackLib(projectAt("project:box", boxRepo), boxLib),
      ]);
      const a = yield* makeLaptop(
        laptopRepo,
        turns,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        [trackLib(projectAt("project:laptop", laptopRepo), laptopLib)],
      );
      yield* linkTo(a.links, b, "full-access");
      yield* seedThread(a, laptopRepo);
      yield* fileSystem.writeFileString(
        path.join(laptopLib, "lib.ts"),
        "export const lib = 'SIBLING_EDIT';\n",
      );

      const started = yield* Effect.result(
        a.handoff.start({
          threadId,
          environmentId: box.environmentId,
          projectId: ProjectId.make("project:box"),
        }),
      );
      const moved = (yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff;
      // Either the move is refused, or the sibling's edit reaches a checkout on the box.
      if (moved?.state !== "departed") {
        expect(started._tag).toBe("Failure");
        return;
      }
      const boxFiles = yield* fileSystem.readDirectory(root, { recursive: true });
      const carried = yield* Effect.forEach(
        boxFiles.filter(
          (file) => file.endsWith("lib.ts") && !file.startsWith("laptop") && !file.includes(".git"),
        ),
        (file) => fileSystem.readFileString(path.join(root, file)),
      );
      expect(carried.some((text) => text.includes("SIBLING_EDIT"))).toBe(true);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a worktree thread is held to its own task folder's repositories", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const { laptopLib, boxLib } = yield* makeLib(root);
      // The thread's task folder: a worktree of the project folder and one of the tracked lib.
      const taskRoot = path.join(root, "task");
      const taskApp = path.join(taskRoot, "app");
      const taskLib = path.join(taskRoot, "lib");
      yield* git(laptopRepo, ["worktree", "add", "--quiet", "-b", "t3/task", taskApp]);
      yield* git(laptopLib, ["worktree", "add", "--quiet", "-b", "t3/task", taskLib]);
      const taskFolder: TaskFolder = {
        root: taskRoot,
        projectId: ProjectId.make("project:laptop"),
        projectRoot: laptopRepo,
        anchor: root,
        projectPath: taskApp,
        projectIsWorktree: true,
        repositories: [{ repositoryPath: laptopLib, worktreePath: taskLib, name: "lib" }],
      };

      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns, [
        trackLib(projectAt("project:box", boxRepo), boxLib),
      ]);
      const a = yield* makeLaptop(
        laptopRepo,
        turns,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        [trackLib(projectAt("project:laptop", laptopRepo), laptopLib)],
        taskFolder,
      );
      yield* linkTo(a.links, b, "full-access");
      yield* seedThread(a, taskApp);
      // Someone else's work in the lib's own checkout is not this thread's to carry.
      yield* fileSystem.writeFileString(path.join(laptopLib, "notes.md"), "unrelated\n");
      yield* fileSystem.writeFileString(
        path.join(taskLib, "lib.ts"),
        "export const lib = 'SIBLING_EDIT';\n",
      );
      const move = a.handoff.start({
        threadId,
        environmentId: box.environmentId,
        projectId: ProjectId.make("project:box"),
      });

      const refused = yield* Effect.flip(move);
      expect(refused.message).toContain("Tracked repository lib has uncommitted changes");
      expect((yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff?.state).not.toBe(
        "departed",
      );

      // A stash is saved work, not a change left in the working tree.
      yield* git(taskLib, ["config", "status.showStash", "true"]);
      yield* git(taskLib, ["stash", "push", "--quiet"]);
      yield* move;
      const departed = yield* until(
        a.orchestrator,
        threadId,
        (projection) => projection.thread.handoff?.state === "departed",
      );
      expect(departed.thread.handoff?.state).toBe("departed");
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a thread moved over a limited link stays fenced until its user there adopts it", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns);
      const a = yield* makeLaptop(laptopRepo, turns);
      yield* linkTo(a.links, b, "auto");
      yield* seedThread(a, laptopRepo);
      yield* git(laptopRepo, ["checkout", "--quiet", "-b", "fix/login"]);

      const moved = yield* a.handoff.start({ threadId, environmentId: box.environmentId });
      if (moved.state !== "departed") return yield* Effect.die("not departed");
      const origin = b.orchestrator
        .getThreadProjection(moved.threadId)
        .pipe(Effect.map((projection) => projection.thread.linkOrigin));
      // The box cannot tell that a person accepted the move, so the link's fence holds.
      const arrived = yield* origin;
      // The thread ran in full access on the laptop; here it gets the most its link allows.
      expect((yield* b.orchestrator.getThreadProjection(moved.threadId)).thread.runtimeMode).toBe(
        "auto",
      );
      expect(arrived?.access).toBe("auto");
      expect(arrived !== undefined && linkOriginIsFenced(arrived)).toBe(true);

      const adopt = b.orchestrator.dispatch({
        type: "thread.link-origin.adopt",
        commandId: CommandId.make("command:adopt"),
        threadId: moved.threadId,
      });
      yield* adopt;
      const adopted = yield* origin;
      expect(adopted).toMatchObject({ access: "auto", adopted: true });
      expect(adopted !== undefined && linkOriginIsFenced(adopted)).toBe(false);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a thread still held to a limited link cannot be moved on until it is adopted", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns);
      const a = yield* makeLaptop(laptopRepo, turns);
      // The link onward is broader than the one this thread came in over.
      yield* linkTo(a.links, b, "full-access");
      yield* a.orchestrator.dispatch({
        type: "thread.create",
        createdBy: "agent",
        creationSource: "mcp",
        commandId: CommandId.make("command:create:fenced"),
        threadId,
        projectId: ProjectId.make("project:laptop"),
        title: "Came over a limited link",
        modelSelection,
        runtimeMode: "auto",
        interactionMode: "default",
        branch: null,
        worktreePath: laptopRepo,
        linkOrigin: { sessionId: "session-elsewhere", label: "Elsewhere", access: "auto" },
      });

      const refused = yield* a.handoff
        .start({ threadId, environmentId: box.environmentId })
        .pipe(Effect.flip);
      expect(refused.message).toContain("limited link");
      expect((yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff).toBeUndefined();

      yield* a.orchestrator.dispatch({
        type: "thread.link-origin.adopt",
        commandId: CommandId.make("command:adopt:fenced"),
        threadId,
      });
      const moved = yield* a.handoff.start({ threadId, environmentId: box.environmentId });
      expect(moved.state).toBe("departed");
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live.each(["branch diverged"] as const)(
  "a move refused because the %s releases the source thread",
  (reason) =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { root, laptopRepo, boxRepo } = yield* makeRepos;
        const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns);
        const a = yield* makeLaptop(laptopRepo, turns);
        yield* linkTo(a.links, b, "full-access");
        yield* seedThread(a, laptopRepo);
        if (reason === "branch diverged") {
          // The box has its own commit on the branch the laptop's thread is on.
          yield* git(laptopRepo, ["checkout", "--quiet", "-b", "fix/login"]);
          yield* fileSystem.writeFileString(
            path.join(laptopRepo, "app.ts"),
            "export const version = 2;\n",
          );
          yield* git(laptopRepo, ["commit", "--quiet", "-am", "laptop fix"]);
          yield* git(boxRepo, ["checkout", "--quiet", "-b", "fix/login"]);
          yield* fileSystem.writeFileString(path.join(boxRepo, "box.ts"), "export const b = 1;\n");
          yield* git(boxRepo, ["add", "."]);
          yield* git(boxRepo, ["commit", "--quiet", "-m", "box fix"]);
          yield* git(boxRepo, ["checkout", "--quiet", "main"]);
        } else {
          const checkoutParent = path.join(root, "blocked-checkout");
          yield* fileSystem.writeFileString(checkoutParent, "not a directory");
          yield* b.settings.updateSettings({ worktreesDirectory: checkoutParent });
        }

        const failed = yield* a.handoff
          .start({ threadId, environmentId: box.environmentId })
          .pipe(Effect.flip);
        expect(failed.message).toContain(
          reason === "branch diverged"
            ? "commits the handed-off work lacks"
            : "A checkout already sits where this one would go.",
        );
        const here = yield* a.orchestrator.getThreadProjection(threadId);
        expect(here.thread.handoff).toMatchObject({ state: "failed" });
        // Released: the thread takes turns here again.
        yield* a.orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("command:send:after-failure"),
          threadId,
          messageId: MessageId.make("message:after-failure"),
          text: "Keep going here then.",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
        });
        // Nothing was created on the box.
        expect(
          (yield* b.orchestrator.getShellSnapshot()).threads.filter((shell) =>
            shell.title.includes("Flaky"),
          ),
        ).toEqual([]);
      }),
    ).pipe(Effect.provide(layerTestHost)),
);

it.live("a refused retry of a move whose import reply was lost releases the source thread", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns);
      const a = yield* makeLaptop(laptopRepo, turns);
      yield* linkTo(a.links, b, "full-access");
      yield* seedThread(a, laptopRepo);
      // The box has its own commit on the branch, so it refuses every import.
      yield* git(laptopRepo, ["checkout", "--quiet", "-b", "fix/login"]);
      yield* fileSystem.writeFileString(path.join(laptopRepo, "app.ts"), "export const v = 2;\n");
      yield* git(laptopRepo, ["commit", "--quiet", "-am", "laptop fix"]);
      yield* git(boxRepo, ["checkout", "--quiet", "-b", "fix/login"]);
      yield* fileSystem.writeFileString(path.join(boxRepo, "box.ts"), "export const b = 1;\n");
      yield* git(boxRepo, ["add", "."]);
      yield* git(boxRepo, ["commit", "--quiet", "-m", "box fix"]);
      yield* git(boxRepo, ["checkout", "--quiet", "main"]);
      // What an earlier attempt whose import reply was lost leaves behind.
      yield* a.orchestrator.dispatch({
        type: "thread.handoff.update",
        commandId: CommandId.make("command:handoff:fenced"),
        threadId,
        expected: null,
        handoff: {
          state: "departing",
          handoffId: "fenced-move",
          environmentId: box.environmentId,
          label: "Box",
          projectId: ProjectId.make("project:box"),
          confirmingImport: true,
        },
      });

      yield* a.handoff.settle(threadId);

      const here = yield* a.orchestrator.getThreadProjection(threadId);
      expect(here.thread.handoff).toMatchObject({ state: "failed" });
      expect(
        (yield* b.orchestrator.getShellSnapshot()).threads.filter((shell) =>
          shell.title.includes("Flaky"),
        ),
      ).toEqual([]);

      // Dismissing the failure clears it on the thread, so it closes on every client.
      yield* a.handoff.cancel({ threadId, handoffId: "fenced-move" });
      expect((yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff).toBeUndefined();
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a stalled upload does not block another thread's accepted move", () =>
  Effect.gen(function* () {
    const nativeFetch = yield* FetchHttpClient.Fetch;
    const uploadStarted = Promise.withResolvers<void>();
    let stalled = false;
    const fetch: typeof nativeFetch = (input, init) => {
      if (
        !stalled &&
        new URL(String(input)).pathname.startsWith(`${ATTACHMENT_UPLOAD_ROUTE_PREFIX}/`)
      ) {
        stalled = true;
        uploadStarted.resolve();
        return new Promise((_, reject) => {
          const signal = init?.signal;
          signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
      }
      return nativeFetch(input, init);
    };
    yield* Effect.scoped(
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const { root, laptopRepo, boxRepo, origin, forgeUrl } = yield* makeRepos;
        yield* git(laptopRepo, ["checkout", "-qb", "move-branch"]);
        const healthyRepo = path.join(root, "healthy");
        yield* git(root, ["clone", "--quiet", origin, healthyRepo]);
        yield* git(healthyRepo, ["remote", "set-url", "origin", forgeUrl]);
        yield* git(healthyRepo, ["config", `url.${origin}.insteadOf`, forgeUrl]);
        const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns);
        const healthy = descriptorOf("environment-healthy", "Healthy box");
        const secondServer = yield* Layer.build(Layer.fresh(NodeHttpServer.layerTest));
        const c = yield* serveBox(
          healthyRepo,
          path.join(root, "healthy-state"),
          turns,
          undefined,
          undefined,
          healthy,
        ).pipe(Effect.provideContext(secondServer));
        const releases = yield* Queue.unbounded<void>();
        const a = yield* makeLaptop(laptopRepo, turns, Queue.take(releases));
        yield* linkTo(a.links, b, "full-access");
        yield* linkTo(a.links, c, "full-access");
        yield* a.handoff.start_();

        const acceptDuringTurn = Effect.fnUntraced(function* (
          id: ThreadId,
          environmentId: EnvironmentId,
        ) {
          yield* createThread(a, laptopRepo, id);
          yield* a.orchestrator.dispatch({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make(`command:send:${id}`),
            threadId: id,
            messageId: MessageId.make(`message:${id}`),
            text: "Move this thread after you finish.",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
          });
          yield* until(a.orchestrator, id, (p) => p.runs.some((run) => run.status === "running"));
          yield* a.handoff.propose(
            {
              environmentId: laptop.environmentId,
              requestNamespace: id,
              thread: {
                threadId: id,
                providerSessionId: id,
                providerInstanceId: modelSelection.instanceId,
              },
              client: undefined,
              capabilities: new Set(["orchestration"]),
              issuedAt: 0,
            },
            { environmentId },
          );
          const { turnItems } = yield* a.orchestrator.getThreadProjection(id);
          const card = turnItems.find((item) => item.type === "handoff_request");
          if (card === undefined) return yield* Effect.die("No move card");
          const move = yield* a.handoff.start({
            threadId: id,
            environmentId,
            projectId: ProjectId.make("project:box"),
            turnItemId: card.id,
          });
          expect(move.state).toBe("pending");
          yield* Queue.offer(releases, undefined);
        });

        yield* acceptDuringTurn(threadId, box.environmentId);
        yield* Effect.promise(() => uploadStarted.promise);
        const second = ThreadId.make("thread:laptop-other");
        yield* acceptDuringTurn(second, healthy.environmentId);
        yield* idle(a.orchestrator, second);
        yield* until(a.orchestrator, second, (p) => p.thread.handoff?.state === "departed").pipe(
          Effect.timeoutOption("10 seconds"),
        );
        const { thread } = yield* a.orchestrator.getThreadProjection(second);
        expect(thread.handoff?.state).toBe("departed");
      }),
    ).pipe(Effect.provideService(FetchHttpClient.Fetch, fetch));
  }).pipe(Effect.provide(layerTestHost)),
);

it.live(
  "an agent's move waits for the user to accept and for its turn to end, and a message before then cancels it",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const { root, laptopRepo, boxRepo } = yield* makeRepos;
        yield* git(boxRepo, ["remote", "remove", "origin"]);
        const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns);
        // The laptop's turns stay open until the test lets one finish; each
        // release lets exactly one waiting turn end.
        const releases = yield* Queue.unbounded<void>();
        const hold = Queue.take(releases);
        const releaseTurn = Queue.offer(releases, undefined);
        const a = yield* makeLaptop(laptopRepo, turns, hold);
        yield* linkTo(a.links, b, "full-access");
        yield* a.handoff.start_();
        yield* createThread(a, laptopRepo);
        expect(yield* a.handoff.options(threadId)).toMatchObject([
          { environmentId: box.environmentId, projectId: null, projectSelectionRequired: true },
        ]);
        const send = (id: string, text: string) =>
          a.orchestrator.dispatch({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make(`command:send:${id}`),
            threadId,
            messageId: MessageId.make(`message:${id}`),
            text,
            attachments: [],
            dispatchMode: { type: "start_immediately" },
          });
        const handoffState = a.orchestrator
          .getThreadProjection(threadId)
          .pipe(Effect.map((projection) => projection.thread.handoff?.state ?? null));
        // The agent only asks, with a card in its turn; the user answers it in a client.
        const askToMove = a.handoff.propose(
          {
            environmentId: laptop.environmentId,
            requestNamespace: "test",
            thread: {
              threadId,
              providerSessionId: "session",
              providerInstanceId: modelSelection.instanceId,
            },
            client: undefined,
            capabilities: new Set(["orchestration"]),
            issuedAt: 0,
          },
          {
            environmentId: EnvironmentId.make("unlinked-suggestion"),
            continuationPrompt: "SELF_HANDOFF_CONTINUE: run the e2e suite there.",
          },
        );
        const cards = a.orchestrator
          .getThreadProjection(threadId)
          .pipe(
            Effect.map((projection) =>
              projection.turnItems.flatMap((item) =>
                item.type === "handoff_request"
                  ? [{ id: item.id, status: item.handoffStatus }]
                  : [],
              ),
            ),
          );
        const openCard = cards.pipe(
          Effect.map((all) => all.filter((card) => card.status === "pending")),
          Effect.flatMap((open) =>
            open.length === 1 ? Effect.succeed(open[0]!.id) : Effect.die("not one open card"),
          ),
        );
        const accept = Effect.flatMap(openCard, (turnItemId) =>
          a.handoff.start({
            threadId,
            environmentId: box.environmentId,
            projectId: ProjectId.make("project:box"),
            turnItemId,
          }),
        );
        const runTurn = (id: string, text: string) =>
          send(id, text).pipe(
            Effect.andThen(
              until(a.orchestrator, threadId, (projection) =>
                projection.runs.some((run) => run.status === "running"),
              ),
            ),
          );

        // Mid-turn, the agent asks to move: nothing moves yet.
        yield* runTurn("turn-1", "Wrap up and move this to the box.");
        expect(yield* askToMove).toMatchObject({ environmentId: "unlinked-suggestion" });
        expect(yield* handoffState).toBe(null);
        expect((yield* accept).state).toBe("pending");
        expect((yield* cards).map((card) => card.status)).toEqual(["accepted"]);
        const [accepted] = (yield* a.orchestrator.getThreadProjection(threadId)).turnItems.filter(
          (item) => item.type === "handoff_request",
        );
        if (accepted?.runId == null || accepted.nodeId == null) {
          return yield* Effect.die("The accepted card lost its run or node.");
        }
        const lateDecline = yield* Effect.flip(
          a.orchestrator.dispatch({
            type: "handoff_request.record",
            commandId: CommandId.make("command:handoff:late-decline"),
            threadId,
            runId: accepted.runId,
            nodeId: accepted.nodeId,
            turnItemId: accepted.id,
            handoffStatus: "declined",
          }),
        );
        expect(lateDecline).toMatchObject({
          cause: "This request to move the thread was already answered.",
        });
        // An agent the user works through steers the same turn before it ends:
        // new instructions win.
        yield* until(a.orchestrator, threadId, (projection) =>
          projection.providerTurns.some((turn) => turn.status === "running"),
        );
        const running = (yield* a.orchestrator.getThreadProjection(threadId)).runs.find(
          (run) => run.status === "running",
        );
        if (running === undefined) return yield* Effect.die("no running turn");
        yield* a.orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "agent",
          creationSource: "web",
          commandId: CommandId.make("command:send:steer"),
          threadId,
          messageId: MessageId.make("message:steer"),
          text: "Actually, stay here.",
          attachments: [],
          dispatchMode: { type: "steer_active", targetRunId: running.id },
        });
        yield* releaseTurn;
        yield* until(
          a.orchestrator,
          threadId,
          (projection) => projection.thread.handoff === undefined,
        );
        yield* idle(a.orchestrator, threadId);
        expect(yield* handoffState).toBe(null);

        // A message queued behind the turn calls the move off too, and then gets its turn.
        yield* runTurn("turn-queued", "Ask once more.");
        yield* askToMove;
        expect((yield* accept).state).toBe("pending");
        yield* a.orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("command:send:queued"),
          threadId,
          messageId: MessageId.make("message:queued"),
          text: "Do this here instead.",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
        });
        yield* releaseTurn;
        yield* until(
          a.orchestrator,
          threadId,
          (projection) =>
            projection.thread.handoff === undefined &&
            projection.runs.some(
              (run) => run.userMessageId === "message:queued" && run.status === "running",
            ),
        );
        yield* releaseTurn;
        yield* idle(a.orchestrator, threadId);

        // Declined, the thread stays and the card cannot be answered again. A newer ask
        // replaces one still open.
        yield* runTurn("turn-2", "Ask again.");
        yield* askToMove;
        const declined = yield* openCard;
        yield* a.handoff.cancel({ threadId, turnItemId: declined });
        const rejectedMove = yield* Effect.flip(
          a.orchestrator.dispatch({
            type: "thread.handoff.update",
            commandId: CommandId.make("command:handoff:declined"),
            threadId,
            expected: null,
            handoff: {
              state: "pending",
              handoffId: "declined-move",
              environmentId: box.environmentId,
              label: "Box",
              projectId: ProjectId.make("project:box"),
              acceptedAt: "2026-01-01T00:00:00.000Z",
            },
            acceptRequestId: declined,
          }),
        );
        expect(rejectedMove).toMatchObject({
          cause: "This request to move the thread was already answered.",
        });
        expect(yield* handoffState).toBe(null);
        expect(
          yield* Effect.flip(a.handoff.cancel({ threadId, turnItemId: declined })),
        ).toMatchObject({ reason: "refused" });
        yield* askToMove;
        yield* askToMove;
        expect((yield* cards).map((card) => card.status)).toEqual([
          "accepted",
          "accepted",
          "declined",
          "cancelled",
          "pending",
        ]);
        // An unanswered ask moves nothing and holds nothing up: the thread still takes turns.
        yield* releaseTurn;
        yield* idle(a.orchestrator, threadId);
        expect(yield* handoffState).toBe(null);
        yield* runTurn("turn-3", "Now move it.");
        // Accepted with nothing after it: it moves once the turn ends.
        expect((yield* accept).state).toBe("pending");
        // Settling it while the turn still runs, as a restart's sweep does, leaves it waiting.
        yield* a.handoff.settle(threadId);
        expect(yield* handoffState).toBe("pending");
        yield* releaseTurn;
        yield* until(
          a.orchestrator,
          threadId,
          (projection) => projection.thread.handoff?.state === "departed",
        );
        const moved = (yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff;
        if (moved?.state !== "departed") return yield* Effect.die("not departed");
        yield* idle(b.orchestrator, moved.threadId);
        // The box's first turn is the agent's own continuation.
        expect((yield* Ref.get(turns)).at(-1)?.text).toContain("SELF_HANDOFF_CONTINUE");
      }),
    ).pipe(Effect.provide(layerTestHost)),
);

it.live("a move accepted while startup recovery runs departs when its turn ends", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      yield* git(boxRepo, ["remote", "remove", "origin"]);
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns);
      const turnEnds = yield* Deferred.make<void>();
      // The startup sweep stops once it has seen the turn still running.
      const sweepSawTurn = yield* Deferred.make<void>();
      const sweepResumes = yield* Deferred.make<void>();
      const pauseSweep = yield* Ref.make(false);
      const a = yield* makeLaptop(
        laptopRepo,
        turns,
        Deferred.await(turnEnds),
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        Ref.getAndSet(pauseSweep, false).pipe(
          Effect.flatMap((pause) =>
            pause
              ? Deferred.succeed(sweepSawTurn, undefined).pipe(
                  Effect.andThen(Deferred.await(sweepResumes)),
                )
              : Effect.void,
          ),
        ),
      );
      yield* linkTo(a.links, b, "full-access");
      yield* createThread(a, laptopRepo);
      yield* a.orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("command:send:startup"),
        threadId,
        messageId: MessageId.make("message:startup"),
        text: "Move this to the box.",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
      });
      yield* until(a.orchestrator, threadId, (projection) =>
        projection.runs.some((run) => run.status === "running"),
      );
      yield* a.handoff.propose(
        {
          environmentId: laptop.environmentId,
          requestNamespace: "test",
          thread: {
            threadId,
            providerSessionId: "session",
            providerInstanceId: modelSelection.instanceId,
          },
          client: undefined,
          capabilities: new Set(["orchestration"]),
          issuedAt: 0,
        },
        { environmentId: box.environmentId, continuationPrompt: "SELF_HANDOFF_CONTINUE" },
      );
      const card = (yield* a.orchestrator.getThreadProjection(threadId)).turnItems.find(
        (item) => item.type === "handoff_request",
      );
      if (card === undefined) return yield* Effect.die("no card");
      const accepted = yield* a.handoff.start({
        threadId,
        environmentId: box.environmentId,
        projectId: ProjectId.make("project:box"),
        turnItemId: card.id,
      });
      expect(accepted.state).toBe("pending");

      yield* Ref.set(pauseSweep, true);
      // The turn ends after the sweep looked and before the server watches turns end.
      yield* a.handoff.start_();
      yield* Deferred.await(sweepSawTurn);
      yield* Deferred.succeed(turnEnds, undefined);
      // Its checkpoint lands too: that settles the run once more, and a watcher would see it.
      yield* until(a.orchestrator, threadId, (projection) =>
        projection.runs.every((run) => run.checkpointId != null),
      );
      yield* Deferred.succeed(sweepResumes, undefined);
      yield* until(
        a.orchestrator,
        threadId,
        (projection) => projection.thread.handoff?.state === "departed",
      );
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

const encodeTurnItem = Schema.encodeUnknownEffect(OrchestrationV2TurnItem);
/** A move card as clients built before `failure` decode it. */
const decodeBeforeFailure = Schema.decodeUnknownEffect(
  Schema.Struct({
    type: Schema.Literal("handoff_request"),
    handoffStatus: Schema.Literals(["pending", "accepted", "declined", "cancelled"]),
  }),
);

it.live("an agent's accepted move that then fails does not read as accepted", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-thread-handoff-" });
      // A folder with no commit: the move is refused only once it departs.
      const laptopFolder = path.join(root, "laptop-scratch");
      const boxFolder = path.join(root, "box-scratch");
      yield* fileSystem.makeDirectory(laptopFolder);
      yield* fileSystem.makeDirectory(boxFolder);
      yield* git(laptopFolder, ["init", "--quiet", "--initial-branch=main"]);
      yield* fileSystem.writeFileString(path.join(laptopFolder, "notes.md"), "# findings\n");
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(boxFolder, path.join(root, "box-state"), turns);
      const releases = yield* Queue.unbounded<void>();
      const a = yield* makeLaptop(laptopFolder, turns, Queue.take(releases));
      yield* linkTo(a.links, b, "full-access");
      yield* a.handoff.start_();
      yield* createThread(a, laptopFolder);
      yield* a.orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("command:send:move-fails"),
        threadId,
        messageId: MessageId.make("message:move-fails"),
        text: "Move this to the box.",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
      });
      yield* until(a.orchestrator, threadId, (projection) =>
        projection.runs.some((run) => run.status === "running"),
      );
      yield* a.handoff.propose(
        {
          environmentId: laptop.environmentId,
          requestNamespace: "test",
          thread: {
            threadId,
            providerSessionId: "session",
            providerInstanceId: modelSelection.instanceId,
          },
          client: undefined,
          capabilities: new Set(["orchestration"]),
          issuedAt: 0,
        },
        { environmentId: box.environmentId },
      );
      const card = a.orchestrator.getThreadProjection(threadId).pipe(
        Effect.map((projection) =>
          projection.turnItems.find((item) => item.type === "handoff_request"),
        ),
        Effect.filterOrElse(
          (item) => item !== undefined,
          () => Effect.die("no card"),
        ),
      );
      expect(
        (yield* a.handoff.start({
          threadId,
          environmentId: box.environmentId,
          projectId: ProjectId.make("project:box"),
          turnItemId: (yield* card).id,
        })).state,
      ).toBe("pending");
      yield* Queue.offer(releases, undefined);
      const failed = yield* until(
        a.orchestrator,
        threadId,
        (projection) => projection.thread.handoff?.state === "failed",
      );
      expect(failed.thread.handoff).toMatchObject({ state: "failed" });
      // The agent that asked reads the card, not the thread's move: it must carry the failure.
      const lastError =
        failed.thread.handoff?.state === "failed" ? failed.thread.handoff.lastError : "";
      expect(yield* card).toMatchObject({ handoffStatus: "accepted", failure: lastError });
      // Clients built before `failure` existed still decode the card: they knew only these statuses.
      const encoded = yield* encodeTurnItem(yield* card);
      expect(yield* decodeBeforeFailure(encoded)).toEqual({
        type: "handoff_request",
        handoffStatus: "accepted",
      });
      // The agent ended its turn waiting for the move, so the failure wakes it.
      const woken = yield* until(a.orchestrator, threadId, (projection) =>
        projection.messages.some((message) => message.notification?.outcome === "failed"),
      );
      expect(
        woken.messages.find((message) => message.notification?.outcome === "failed")?.text,
      ).toContain(lastError);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);
