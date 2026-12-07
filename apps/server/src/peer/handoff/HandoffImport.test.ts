import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProjectId, TaskFolderError } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as PendingUploadOwners from "../../assets/PendingUploadOwners.ts";
import { createPendingAttachmentId } from "../../attachmentStore.ts";
import * as ServerConfig from "../../config.ts";
import * as RepositoryIdentityResolver from "../../project/RepositoryIdentityResolver.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as TaskFolders from "../../workspace/TaskFolders.ts";
import * as HandoffGit from "./HandoffGit.ts";
import * as HandoffImport from "./HandoffImport.ts";

const projectId = ProjectId.make("project-1");

const layerImportWith = (input: {
  readonly taskFolders?: Partial<TaskFolders.TaskFolders["Service"]>;
  readonly git?: Partial<HandoffGit.HandoffGit["Service"]>;
  readonly repositoryHere?: string;
}) =>
  Layer.merge(HandoffImport.layer, PendingUploadOwners.layer).pipe(
    Layer.provide(
      Layer.mock(HandoffGit.HandoffGit)({
        insideWorkTree: () => Effect.succeed(false),
        ...input.git,
      }),
    ),
    Layer.provide(Layer.mock(TaskFolders.TaskFolders)(input.taskFolders ?? {})),
    Layer.provide(
      Layer.mock(RepositoryIdentityResolver.RepositoryIdentityResolver)({
        resolve: () =>
          Effect.succeed(
            input.repositoryHere === undefined
              ? null
              : {
                  canonicalKey: input.repositoryHere,
                  locator: {
                    source: "git-remote" as const,
                    remoteName: "origin",
                    remoteUrl: `https://${input.repositoryHere}.git`,
                  },
                },
          ),
      }),
    ),
    Layer.provide(ServerSettings.layerTest()),
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-handoff-import-" })),
    Layer.provideMerge(NodeServices.layer),
  );

const layerImport = layerImportWith({});

const uploadedBundle = Effect.fnUntraced(function* (owner: string) {
  const config = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const owners = yield* PendingUploadOwners.PendingUploadOwners;
  const attachmentId = createPendingAttachmentId("bundle");
  yield* owners.record(attachmentId, owner);
  yield* fileSystem.writeFileString(path.join(config.attachmentsDir, `${attachmentId}.bundle`), "");
  return { attachmentId, branch: "feature", tip: "", snapshot: "" };
});

const folderPlan = (root: string, names: ReadonlyArray<string>): TaskFolders.TaskFolderPlan => ({
  projectId,
  projectRoot: root,
  projectIsRepository: false,
  anchor: root,
  repositories: names.map((name) => ({ path: `${root}/${name}`, name })),
  trackedRepositories: names.map((name) => `${root}/${name}`),
  unreachableRepositories: [],
  aliases: [],
  laysOutFolder: false,
});

it.effect("checks bundle ownership before looking up the upload", () =>
  Effect.gen(function* () {
    const handoffs = yield* HandoffImport.HandoffImport;
    const owners = yield* PendingUploadOwners.PendingUploadOwners;
    const attachmentId = createPendingAttachmentId("bundle");
    yield* owners.record(attachmentId, "client:sender");

    const failure = yield* handoffs
      .applyBundle({
        projectId,
        repoRoot: "/unused",
        handoffId: "handoff",
        uploadOwner: "client:other",
        fenced: false,
        bundle: { attachmentId, branch: null, tip: "", snapshot: "" },
      })
      .pipe(Effect.flip);

    expect(failure).toMatchObject({
      code: "invalid_request",
      message: "Only the caller that prepared a pending upload can import it.",
    });
    expect(owners.owns(attachmentId, "client:sender")).toBe(true);
  }).pipe(Effect.provide(layerImport)),
);

it.effect("checks every bundle's ownership before spending any upload", () =>
  Effect.gen(function* () {
    const handoffs = yield* HandoffImport.HandoffImport;
    const owners = yield* PendingUploadOwners.PendingUploadOwners;
    const mine = createPendingAttachmentId("bundle");
    const theirs = createPendingAttachmentId("bundle");
    yield* owners.record(mine, "client:sender");
    yield* owners.record(theirs, "client:other");

    const failure = yield* handoffs
      .applyBundles({
        projectId,
        projectRoot: "/unused",
        handoffId: "handoff",
        uploadOwner: "client:sender",
        fenced: false,
        repositories: [
          { path: "app", bundle: { attachmentId: mine, branch: null, tip: "", snapshot: "" } },
          { path: "api", bundle: { attachmentId: theirs, branch: null, tip: "", snapshot: "" } },
        ],
      })
      .pipe(Effect.flip);

    expect(failure).toMatchObject({
      code: "invalid_request",
      message: "Only the caller that prepared a pending upload can import it.",
    });
    expect(owners.owns(mine, "client:sender")).toBe(true);
    expect(owners.owns(theirs, "client:other")).toBe(true);
  }).pipe(Effect.provide(layerImport)),
);

it.effect("refuses a repository here that is not the one that moved", () => {
  let created = false;
  return Effect.gen(function* () {
    const handoffs = yield* HandoffImport.HandoffImport;
    const bundle = yield* uploadedBundle("client:sender");

    const failure = yield* handoffs
      .applyBundles({
        projectId,
        projectRoot: "/folder",
        handoffId: "handoff",
        uploadOwner: "client:sender",
        fenced: false,
        repositories: [{ path: "app", bundle, repositoryKey: "github.com/acme/app" }],
      })
      .pipe(Effect.flip);

    expect(failure).toMatchObject({
      code: "invalid_request",
      message:
        "app here is github.com/fork/app, not github.com/acme/app, so the moved work was not put in it.",
    });
    expect(created).toBe(false);
  }).pipe(
    Effect.provide(
      layerImportWith({
        repositoryHere: "github.com/fork/app",
        taskFolders: {
          plan: () => Effect.succeed(folderPlan("/folder", ["app"])),
          create: () => {
            created = true;
            return Effect.die("The task folder was created.");
          },
        },
      }),
    ),
  );
});

it.effect("takes an applied repository back out when a later one fails", () => {
  const undone: Array<string> = [];
  const handoffIds: Array<string> = [];
  return Effect.gen(function* () {
    const handoffs = yield* HandoffImport.HandoffImport;
    const app = yield* uploadedBundle("client:sender");
    const api = yield* uploadedBundle("client:sender");

    const failure = yield* handoffs
      .applyBundles({
        projectId,
        projectRoot: "/folder",
        handoffId: "handoff",
        uploadOwner: "client:sender",
        fenced: false,
        repositories: [
          { path: "app", bundle: app },
          { path: "api", bundle: api },
        ],
      })
      .pipe(Effect.flip);

    expect(failure).toMatchObject({ code: "invalid_request" });
    expect(undone).toEqual(["/folder/app"]);
    expect(handoffIds.toSorted()).toEqual(["handoff-0", "handoff-1"]);
  }).pipe(
    Effect.provide(
      layerImportWith({
        taskFolders: {
          plan: () => Effect.succeed(folderPlan("/folder", ["app", "api"])),
          create: ({ plan, checkout }) =>
            Effect.forEach(
              plan.repositories,
              (repository) =>
                checkout === undefined
                  ? Effect.die("No checkout hook.")
                  : checkout(repository, `/tasks/${repository.name}`),
              { discard: true },
            ).pipe(Effect.andThen(Effect.die("Every repository applied."))),
        },
        git: {
          apply: ({ repoRoot, handoffId }) =>
            Effect.sync(() => handoffIds.push(handoffId)).pipe(
              Effect.andThen(() =>
                repoRoot.endsWith("api")
                  ? Effect.fail(new HandoffGit.HandoffGitStepError({ step: "fetch" }))
                  : Effect.succeed({
                      branch: "feature",
                      undo: Effect.die("The task folder removes its own checkouts."),
                      undoBranch: Effect.sync(() => {
                        undone.push(repoRoot);
                      }),
                    }),
              ),
            ),
        },
      }),
    ),
  );
});

it.effect("hands each moved repository's own branch and commit to its task folder", () => {
  const checkedOut: Array<unknown> = [];
  const appTip = "a".repeat(40);
  const apiTip = "b".repeat(40);
  return Effect.gen(function* () {
    const handoffs = yield* HandoffImport.HandoffImport;
    const app = { ...(yield* uploadedBundle("client:sender")), tip: appTip };
    const api = { ...(yield* uploadedBundle("client:sender")), branch: null, tip: apiTip };

    yield* handoffs
      .applyBundles({
        projectId,
        projectRoot: "/folder",
        handoffId: "handoff",
        uploadOwner: "client:sender",
        fenced: false,
        repositories: [
          { path: "app", bundle: app },
          { path: "api", bundle: api },
        ],
      })
      .pipe(Effect.flip);

    expect(checkedOut).toEqual([
      { branch: "app-work", commit: appTip },
      { branch: null, commit: apiTip },
    ]);
  }).pipe(
    Effect.provide(
      layerImportWith({
        taskFolders: {
          plan: () => Effect.succeed(folderPlan("/folder", ["app", "api"])),
          create: ({ plan, checkout }) =>
            Effect.forEach(
              plan.repositories,
              (repository) =>
                checkout === undefined
                  ? Effect.die("No checkout hook.")
                  : checkout(repository, `/tasks/${repository.name}`).pipe(
                      Effect.tap((result) => Effect.sync(() => checkedOut.push(result))),
                    ),
              { discard: true },
            ).pipe(
              Effect.andThen(
                Effect.fail(
                  new TaskFolderError({ operation: "create", detail: "Every repository applied." }),
                ),
              ),
            ),
        },
        git: {
          apply: ({ repoRoot, branch }) =>
            Effect.succeed({
              branch: branch === null ? null : `${repoRoot.split("/").at(-1)}-work`,
              undo: Effect.die("The task folder removes its own checkouts."),
              undoBranch: Effect.void,
            }),
        },
      }),
    ),
  );
});

it.effect("does not take a folder of repositories into a project inside a checkout", () =>
  Effect.gen(function* () {
    const handoffs = yield* HandoffImport.HandoffImport;
    const app = yield* uploadedBundle("client:sender");

    const failure = yield* handoffs
      .applyBundles({
        projectId,
        projectRoot: "/checkout/folder",
        handoffId: "handoff",
        uploadOwner: "client:sender",
        fenced: false,
        repositories: [{ path: "app", bundle: app }],
      })
      .pipe(Effect.flip);

    expect(failure).toMatchObject({
      code: "invalid_request",
      message: expect.stringContaining("inside a Git checkout here"),
    });
  }).pipe(
    Effect.provide(
      layerImportWith({
        taskFolders: {
          plan: () => Effect.succeed(folderPlan("/checkout/folder", ["app"])),
          create: () => Effect.die("A task folder was made inside a checkout."),
        },
        git: { insideWorkTree: (cwd) => Effect.succeed(cwd === "/checkout/folder") },
      }),
    ),
  ),
);

it.effect("gives each try of a move its own folder name, whatever handoff id it brings", () => {
  const folderNameSeeds: Array<string | undefined> = [];
  return Effect.gen(function* () {
    const handoffs = yield* HandoffImport.HandoffImport;
    for (let attempt = 0; attempt < 2; attempt++) {
      const app = yield* uploadedBundle("client:sender");
      yield* handoffs
        .applyBundles({
          projectId,
          projectRoot: "/folder",
          handoffId: "handoff",
          uploadOwner: "client:sender",
          fenced: false,
          repositories: [{ path: "app", bundle: app }],
        })
        .pipe(Effect.flip);
    }

    expect(folderNameSeeds).toHaveLength(2);
    expect(new Set(folderNameSeeds).size).toBe(2);
    expect(folderNameSeeds).not.toContain("handoff");
  }).pipe(
    Effect.provide(
      layerImportWith({
        taskFolders: {
          plan: () => Effect.succeed(folderPlan("/folder", ["app"])),
          create: ({ folderNameSeed }) =>
            Effect.sync(() => folderNameSeeds.push(folderNameSeed)).pipe(
              Effect.andThen(
                Effect.fail(new TaskFolderError({ operation: "create", detail: "Stopped here." })),
              ),
            ),
        },
      }),
    ),
  );
});

it.effect("a Windows receiver refuses a folder name it cannot hold as written", () => {
  let created = false;
  return Effect.gen(function* () {
    const handoffs = yield* HandoffImport.HandoffImport;
    const bundle = yield* uploadedBundle("client:sender");

    const failure = yield* handoffs
      .applyBundles({
        projectId,
        projectRoot: "/folder",
        handoffId: "handoff",
        uploadOwner: "client:sender",
        fenced: false,
        repositories: [{ path: "app\\repo", bundle }],
      })
      .pipe(Effect.flip);

    expect(failure).toMatchObject({
      code: "invalid_request",
      message: '"app\\repo" names a folder that cannot exist under that name on this machine.',
    });
    expect(created).toBe(false);
  }).pipe(
    Effect.provideService(HostProcess.Platform, "win32"),
    Effect.provide(
      layerImportWith({
        taskFolders: {
          plan: () => Effect.succeed(folderPlan("/folder", ["app/repo"])),
          create: () => {
            created = true;
            return Effect.die("The task folder was created.");
          },
        },
      }),
    ),
  );
});

it.effect("a Windows receiver puts a repository in the folder it tracks, whatever the case", () => {
  const planned: Array<ReadonlyArray<string>> = [];
  return Effect.gen(function* () {
    const handoffs = yield* HandoffImport.HandoffImport;
    const bundle = yield* uploadedBundle("client:sender");

    yield* handoffs
      .applyBundles({
        projectId,
        projectRoot: "/folder",
        handoffId: "handoff",
        uploadOwner: "client:sender",
        fenced: false,
        repositories: [{ path: "app", bundle }],
      })
      .pipe(Effect.exit);

    expect(planned.at(-1)).toEqual(["/folder/App"]);
  }).pipe(
    Effect.provideService(HostProcess.Platform, "win32"),
    Effect.provide(
      layerImportWith({
        taskFolders: {
          plan: (input) => {
            planned.push((input.repositories ?? []).map((repository) => repository.path));
            return Effect.succeed(folderPlan("/folder", ["App"]));
          },
          create: () => Effect.die("The task folder was created."),
        },
      }),
    ),
  );
});
