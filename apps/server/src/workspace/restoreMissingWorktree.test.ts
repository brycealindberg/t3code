import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { GitRefName, ProjectId, ThreadId } from "@t3tools/contracts";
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

it.live("recreates a missing checkout of a moved folder on that checkout's own branch", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-restore-" });
      const lib = path.join(root, "lib");
      const created: Array<readonly [string, string]> = [];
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
                  repositories: [
                    {
                      repositoryPath: "/project/lib",
                      worktreePath: lib,
                      name: "lib",
                      branch: "lib-work",
                    },
                  ],
                }),
              restore: ({ taskFolder, recreate }) =>
                Effect.forEach(taskFolder.repositories, (checkout) => recreate(checkout), {
                  discard: true,
                }),
            }),
            Layer.mock(GitWorkflowService.GitWorkflowService)({
              pruneWorktrees: () => Effect.void,
              listLocalBranchNames: () => Effect.succeed(["lib-work"]),
              createWorktree: (input) =>
                Effect.sync(() => {
                  created.push([input.refName, input.path ?? ""]);
                  return {
                    worktree: { path: input.path ?? "", refName: GitRefName.make(input.refName) },
                  };
                }),
            }),
            Layer.mock(ProjectService.ProjectService)({}),
            ServerConfig.layerTest(root, { prefix: "t3-restore-" }),
            ServerSettings.layerTest(),
          ),
        ),
      );

      yield* restore({
        id: ThreadId.make("thread:moved"),
        projectId,
        worktreePath: root,
        branch: null,
      });

      assert.deepEqual(created, [["lib-work", lib]]);
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);
