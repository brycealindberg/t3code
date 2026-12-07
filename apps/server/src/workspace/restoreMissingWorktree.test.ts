import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { GitRefName, ProjectId, ThreadId, type TaskFolderRepository } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ServerSettings from "../serverSettings.ts";
import { makeRestoreMissingWorktree } from "./restoreMissingWorktree.ts";
import * as TaskFolders from "./TaskFolders.ts";

const projectId = ProjectId.make("project:moved");

const recording = () => {
  const created: Array<readonly [string, string | undefined, string]> = [];
  return {
    created,
    methods: {
      pruneWorktrees: () => Effect.void,
      createWorktree: (input: {
        readonly refName: string;
        readonly newRefName?: string | undefined;
        readonly path: string | null;
      }) =>
        Effect.sync(() => {
          created.push([input.refName, input.newRefName, input.path ?? ""]);
          return {
            worktree: { path: input.path ?? "", refName: GitRefName.make(input.refName) },
          };
        }),
    },
  };
};

const restoreMoved = (
  root: string,
  repository: TaskFolderRepository,
  git: Layer.Layer<GitWorkflowService.GitWorkflowService>,
) =>
  Effect.gen(function* () {
    const restore = yield* makeRestoreMissingWorktree.pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.mock(TaskFolders.TaskFolders)({
            find: () =>
              Effect.succeed({
                root,
                projectId,
                projectRoot: "/project",
                anchor: "/project",
                projectPath: root,
                projectIsWorktree: false,
                repositories: [repository],
              }),
            restore: ({ taskFolder, recreate }) =>
              Effect.forEach(taskFolder.repositories, (checkout) => recreate(checkout), {
                discard: true,
              }),
          }),
          git,
          Layer.mock(ProjectService.ProjectService)({}),
          ServerConfig.layerTest(root, { prefix: "t3-restore-" }),
          ServerSettings.layerTest(),
        ),
      ),
    );
    return yield* restore({
      id: ThreadId.make("thread:moved"),
      projectId,
      worktreePath: root,
      branch: null,
    });
  });

const movedTo = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-restore-" });
  return { root, lib: path.join(root, "lib") };
});

it.live("recreates a missing checkout of a moved folder on that checkout's own branch", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { root, lib } = yield* movedTo;
      const { created, methods } = recording();

      yield* restoreMoved(
        root,
        { repositoryPath: "/project/lib", worktreePath: lib, name: "lib", branch: "lib-work" },
        Layer.mock(GitWorkflowService.GitWorkflowService)({
          ...methods,
          listLocalBranchNames: () => Effect.succeed(["lib-work"]),
        }),
      );

      assert.deepEqual(created, [["lib-work", undefined, lib]]);
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.live("recreates a missing checkout of a moved folder that was on no branch at its commit", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { root, lib } = yield* movedTo;
      const { created, methods } = recording();
      const commit = "0123456789abcdef0123456789abcdef01234567";

      yield* restoreMoved(
        root,
        { repositoryPath: "/project/lib", worktreePath: lib, name: "lib", commit },
        Layer.mock(GitWorkflowService.GitWorkflowService)({
          ...methods,
          hasCommit: ({ refName }) => Effect.succeed(refName === commit),
        }),
      );

      assert.deepEqual(created, [[commit, undefined, lib]]);
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.live("does not start a moved checkout's own branch over when that branch is gone", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { root, lib } = yield* movedTo;
      const { created, methods } = recording();

      const failure = yield* restoreMoved(
        root,
        { repositoryPath: "/project/lib", worktreePath: lib, name: "lib", branch: "lib-work" },
        Layer.mock(GitWorkflowService.GitWorkflowService)({
          ...methods,
          listLocalBranchNames: () => Effect.succeed(["main"]),
          resolvePrimaryRemoteName: () => Effect.succeed("origin"),
          resolvePublishedBranchRef: () => Effect.succeed(null),
          hasCommit: () => Effect.succeed(false),
          invalidateLocalStatus: () => Effect.void,
          localStatus: () =>
            Effect.succeed({
              isRepo: true,
              hasPrimaryRemote: true,
              isDefaultRef: true,
              refName: GitRefName.make("main"),
              hasWorkingTreeChanges: false,
              workingTree: { files: [], insertions: 0, deletions: 0 },
            }),
        }),
      ).pipe(Effect.flip);

      assert.equal(failure._tag, "WorktreeRecreateGoneError");
      assert.match(failure.message, /branch 'lib-work' is no longer in \/project\/lib/);
      assert.deepEqual(created, []);
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.live("does not take the default branch for a moved branch named like a remote one", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { root, lib } = yield* movedTo;
      const { created, methods } = recording();

      const failure = yield* restoreMoved(
        root,
        { repositoryPath: "/project/lib", worktreePath: lib, name: "lib", branch: "origin/main" },
        Layer.mock(GitWorkflowService.GitWorkflowService)({
          ...methods,
          listLocalBranchNames: () => Effect.succeed(["main"]),
          resolvePrimaryRemoteName: () => Effect.succeed("origin"),
          resolvePublishedBranchRef: () => Effect.succeed("refs/remotes/origin/main"),
          hasCommit: ({ refName }) => Effect.succeed(refName === "refs/remotes/origin/main"),
        }),
      ).pipe(Effect.flip);

      assert.equal(failure._tag, "WorktreeRecreateGoneError");
      assert.deepEqual(created, []);
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);
