import {
  OrchestratorMcpFailure,
  type OrchestratorMcpHandoffBundle,
  type OrchestratorMcpThreadImportInput,
  type ProjectId,
  TaskFolderError,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import { deletePendingAttachment } from "../../assets/AttachmentUpload.ts";
import * as PendingUploadOwners from "../../assets/PendingUploadOwners.ts";
import {
  parseThreadSegmentFromAttachmentId,
  resolveAttachmentPathById,
} from "../../attachmentStore.ts";
import * as ServerConfig from "../../config.ts";
import * as RepositoryIdentityResolver from "../../project/RepositoryIdentityResolver.ts";
import type * as ThreadImportService from "../../orchestration-v2/ThreadImportService.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as TaskFolders from "../../workspace/TaskFolders.ts";
import { resolveWorktreesDirectory } from "../../worktreesDirectory.ts";
import * as HandoffGit from "./HandoffGit.ts";

/**
 * The checkout a handed-off thread works in here: its bundle, uploaded as a
 * pending attachment, applied in a new worktree of the project. The upload is
 * spent either way; the worktree and branch are undone if the import fails.
 */
export class HandoffImport extends Context.Service<
  HandoffImport,
  {
    readonly applyBundle: (input: {
      readonly projectId: ProjectId;
      readonly repoRoot: string;
      readonly handoffId: string;
      readonly uploadOwner: string;
      readonly fenced: boolean;
      readonly bundle: NonNullable<OrchestratorMcpThreadImportInput["bundle"]>;
      readonly subagentBranches?: OrchestratorMcpThreadImportInput["subagentBranches"];
    }) => Effect.Effect<ThreadImportService.ImportedWorkspace, OrchestratorMcpFailure>;
    /**
     * The same for a folder that is not a repository: a new task folder of the project, each
     * repository in it checked out from its bundle and the folder's other files linked.
     */
    readonly applyBundles: (input: {
      readonly projectId: ProjectId;
      readonly projectRoot: string;
      readonly handoffId: string;
      readonly uploadOwner: string;
      readonly fenced: boolean;
      readonly repositories: ReadonlyArray<{
        readonly path: string;
        readonly bundle: OrchestratorMcpHandoffBundle;
        readonly repositoryKey?: string | undefined;
      }>;
    }) => Effect.Effect<ThreadImportService.ImportedWorkspace, OrchestratorMcpFailure>;
  }
>()("t3/peer/handoff/HandoffImport") {}

const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

const WINDOWS_RESERVED_CHARACTERS = '\\<>:"|?*';

const unrepresentableOnWindows = (name: string) =>
  /[. ]$/.test(name) ||
  [...name].some(
    (character) => character.charCodeAt(0) < 32 || WINDOWS_RESERVED_CHARACTERS.includes(character),
  );

const trackedSpelling = (tracked: ReadonlyArray<string>, place: string, foldCase: boolean) => {
  if (!foldCase || tracked.includes(place)) return place;
  const matches = tracked.filter((candidate) => candidate.toLowerCase() === place.toLowerCase());
  return matches.length === 1 ? matches[0]! : place;
};

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const settings = yield* ServerSettings.ServerSettingsService;
  const path = yield* Path.Path;
  const fileSystem = yield* FileSystem.FileSystem;
  const git = yield* HandoffGit.HandoffGit;
  const uploadOwners = yield* PendingUploadOwners.PendingUploadOwners;
  const taskFolders = yield* TaskFolders.TaskFolders;
  const repositoryIdentities = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;

  const applyBundle: HandoffImport["Service"]["applyBundle"] = Effect.fn(
    "HandoffImport.applyBundle",
  )(function* (input) {
    if (parseThreadSegmentFromAttachmentId(input.bundle.attachmentId) !== "pending") {
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message: "The bundle must be a pending upload from t3_attachment_prepare_upload.",
      });
    }
    if (!uploadOwners.owns(input.bundle.attachmentId, input.uploadOwner)) {
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message: "Only the caller that prepared a pending upload can import it.",
      });
    }
    const bundlePath = resolveAttachmentPathById({
      attachmentsDir: config.attachmentsDir,
      attachmentId: input.bundle.attachmentId,
    });
    if (bundlePath === null) {
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message: "The bundle upload was not found. Upload it again.",
      });
    }
    const cleanupPendingUpload = deletePendingAttachment(input.bundle.attachmentId).pipe(
      Effect.provideService(ServerConfig.ServerConfig, config),
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.ignore,
      Effect.andThen(uploadOwners.forget(input.bundle.attachmentId)),
    );
    return yield* Effect.gen(function* () {
      const currentSettings = yield* settings.getSettings.pipe(
        Effect.mapError(
          () =>
            new OrchestratorMcpFailure({
              // Known pre-import failure: let the source thread fail cleanly instead of retrying forever.
              code: "invalid_request",
              message: "Could not read server settings for this project. Try moving again.",
            }),
        ),
      );
      const worktreesSetting = currentSettings.worktreesDirectory;
      const submodules = resolveProjectSettings(currentSettings, input.projectId).settings
        .worktreeSubmodules;
      const parent = resolveWorktreesDirectory(
        worktreesSetting,
        config.worktreesDir,
        path,
        yield* HostProcess.HomeDirectory,
      );
      if (parent === null) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message:
            "This environment's worktree location is not usable. Fix it in Settings → Storage.",
        });
      }
      // Thread worktree paths are stored trimmed, so the folder must not end in whitespace the branch
      // keeps. A branch like "\u00a0.\u00a0" trims to ".", which would name the parent itself.
      const trimmed = (input.bundle.branch ?? "").replace(/\//g, "-").trim();
      const name = trimmed === "" || trimmed === "." ? `handoff-${input.handoffId}` : trimmed;
      const preferred = path.join(parent, path.basename(input.repoRoot), name);
      // An earlier move of the same branch may still have its checkout there.
      const worktreePath = (yield* fileSystem
        .exists(preferred)
        .pipe(Effect.orElseSucceed(() => true)))
        ? `${preferred}-${input.handoffId.slice(0, 8)}`
        : preferred;
      const applied = yield* git
        .apply({
          repoRoot: input.repoRoot,
          worktreePath,
          handoffId: input.handoffId,
          bundlePath,
          branch: input.bundle.branch,
          tip: input.bundle.tip,
          snapshot: input.bundle.snapshot,
          submodules,
          fenced: input.fenced,
          extras: input.subagentBranches,
        })
        .pipe(
          Effect.mapError(
            (error) =>
              new OrchestratorMcpFailure({
                // Git setup failures occur before the imported thread is written.
                code: "invalid_request",
                message: error.message,
              }),
          ),
        );
      return {
        worktreePath,
        branch: applied.branch,
        undo: applied.undo,
      } satisfies ThreadImportService.ImportedWorkspace;
    }).pipe(Effect.ensuring(cleanupPendingUpload));
  });

  const requireOwnedUpload = (attachmentId: string, uploadOwner: string) =>
    parseThreadSegmentFromAttachmentId(attachmentId) !== "pending"
      ? Effect.fail(
          invalid("The bundle must be a pending upload from t3_attachment_prepare_upload."),
        )
      : !uploadOwners.owns(attachmentId, uploadOwner)
        ? Effect.fail(invalid("Only the caller that prepared a pending upload can import it."))
        : Effect.void;

  const uploadedBundlePath = Effect.fnUntraced(function* (attachmentId: string) {
    const bundlePath = resolveAttachmentPathById({
      attachmentsDir: config.attachmentsDir,
      attachmentId,
    });
    if (bundlePath === null) {
      return yield* invalid("The bundle upload was not found. Upload it again.");
    }
    return bundlePath;
  });

  const cleanupPendingUpload = (attachmentId: string) =>
    deletePendingAttachment(attachmentId).pipe(
      Effect.provideService(ServerConfig.ServerConfig, config),
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.ignore,
      Effect.andThen(uploadOwners.forget(attachmentId)),
    );

  const applyBundles: HandoffImport["Service"]["applyBundles"] = Effect.fn(
    "HandoffImport.applyBundles",
  )(function* (input) {
    yield* Effect.forEach(
      input.repositories,
      (repository) => requireOwnedUpload(repository.bundle.attachmentId, input.uploadOwner),
      { discard: true },
    );
    const cleanup = Effect.forEach(
      input.repositories,
      (repository) => cleanupPendingUpload(repository.bundle.attachmentId),
      { discard: true },
    );
    return yield* Effect.gen(function* () {
      const bundlePaths = yield* Effect.forEach(input.repositories, (repository) =>
        uploadedBundlePath(repository.bundle.attachmentId),
      );
      const projectRoot = path.resolve(input.projectRoot);
      const tracked = (
        (yield* taskFolders
          .plan({ projectId: input.projectId })
          .pipe(Effect.mapError((error) => invalid(error.message))))?.trackedRepositories ?? []
      ).map((repository) => path.resolve(repository));
      const foldCase = (yield* HostProcess.Platform) === "win32";
      const byPlace = new Map<
        string,
        {
          readonly bundle: OrchestratorMcpHandoffBundle;
          readonly bundlePath: string;
          readonly repositoryKey: string | undefined;
          readonly handoffId: string;
        }
      >();
      for (const [index, repository] of input.repositories.entries()) {
        if (foldCase && repository.path.split("/").some(unrepresentableOnWindows)) {
          return yield* invalid(
            `"${repository.path}" names a folder that cannot exist under that name on this machine.`,
          );
        }
        const place = trackedSpelling(
          tracked,
          path.resolve(projectRoot, repository.path),
          foldCase,
        );
        if (
          path.isAbsolute(repository.path) ||
          repository.path.split(/[\\/]/).includes("..") ||
          place === projectRoot ||
          byPlace.has(place)
        ) {
          return yield* invalid(`"${repository.path}" is not one folder inside the project.`);
        }
        byPlace.set(place, {
          bundle: repository.bundle,
          bundlePath: bundlePaths[index]!,
          repositoryKey: repository.repositoryKey,
          handoffId: `${input.handoffId}-${index}`,
        });
      }
      const submodules = resolveProjectSettings(
        yield* settings.getSettings.pipe(
          Effect.mapError(() =>
            invalid("Could not read server settings for this project. Try moving again."),
          ),
        ),
        input.projectId,
      ).settings.worktreeSubmodules;
      const plan = yield* taskFolders
        .plan({
          projectId: input.projectId,
          repositories: [...byPlace.keys()].map((place) => ({ path: place })),
        })
        .pipe(Effect.mapError((error) => invalid(error.message)));
      if (plan === null || plan.projectIsRepository) {
        return yield* invalid(
          "This project is a single repository, not a folder of them. Move the thread to this machine's copy of its folder.",
        );
      }
      if (yield* git.insideWorkTree(projectRoot)) {
        return yield* invalid(
          "This project's folder is inside a Git checkout here, so a thread in it moves as that checkout, not as a folder of repositories. Move the thread to a project that is not inside a checkout.",
        );
      }
      if (plan.repositories.length !== byPlace.size) {
        return yield* invalid(
          "A repository in this project has no commit yet, so the moved work has nothing to land on.",
        );
      }
      yield* Effect.forEach(
        plan.repositories,
        (repository) =>
          Effect.gen(function* () {
            const expected = byPlace.get(path.resolve(repository.path))?.repositoryKey;
            if (expected === undefined) return;
            const here = (yield* repositoryIdentities.resolve(repository.path))?.canonicalKey;
            if (here === expected) return;
            return yield* invalid(
              here === undefined
                ? `${repository.name} here has no remote that shows it is ${expected}, so the moved work was not put in it.`
                : `${repository.name} here is ${here}, not ${expected}, so the moved work was not put in it.`,
            );
          }),
        { discard: true },
      );
      const projectCommands = "request-not-permitted" as const;
      const undos: Array<Effect.Effect<void>> = [];
      const branches: Array<string | null> = [];
      const undoAll = Effect.suspend(() =>
        Effect.forEach(undos.toReversed(), (undo) => undo, { discard: true }),
      );
      const folderNameSeed = yield* Effect.sync(() => SecureRandom.uuidV4Unsafe());
      const created = yield* taskFolders
        .create({
          plan,
          branch: input.repositories[0]!.bundle.branch ?? `handoff-${input.handoffId}`,
          projectStart: { refName: "HEAD", baseRefName: "HEAD" },
          startFromOrigin: false,
          projectCommands,
          folderNameSeed,
          checkout: (repository, worktreePath) => {
            const moved = byPlace.get(path.resolve(repository.path));
            if (moved === undefined) {
              return Effect.fail(
                new TaskFolderError({
                  operation: "create",
                  detail: `Nothing was moved for ${repository.name}.`,
                }),
              );
            }
            return git
              .apply({
                repoRoot: repository.path,
                worktreePath,
                handoffId: moved.handoffId,
                bundlePath: moved.bundlePath,
                branch: moved.bundle.branch,
                tip: moved.bundle.tip,
                snapshot: moved.bundle.snapshot,
                submodules,
                fenced: input.fenced,
              })
              .pipe(
                Effect.tap((applied) =>
                  Effect.sync(() => {
                    undos.push(applied.undoBranch);
                    branches.push(applied.branch);
                  }),
                ),
                Effect.map((applied) => ({ branch: applied.branch, commit: moved.bundle.tip })),
                Effect.mapError(
                  (error) => new TaskFolderError({ operation: "create", detail: error.message }),
                ),
              );
          },
        })
        .pipe(
          Effect.onError(() => undoAll),
          Effect.mapError((error) => invalid(error.message)),
        );
      const taskFolder = created.taskFolder;
      const undo = taskFolders
        .remove({ root: taskFolder.root, force: true, forget: true, projectCommands })
        .pipe(Effect.ignore, Effect.andThen(undoAll));
      if (taskFolder.repositories.length !== byPlace.size) {
        yield* undo;
        return yield* invalid("Something already sat where a moved repository belongs.");
      }
      return {
        worktreePath: taskFolder.projectPath,
        branch: branches.every((branch) => branch === branches[0]) ? (branches[0] ?? null) : null,
        undo,
      } satisfies ThreadImportService.ImportedWorkspace;
    }).pipe(Effect.ensuring(cleanup));
  });

  return HandoffImport.of({ applyBundle, applyBundles });
});

export const layer = Layer.effect(HandoffImport, make).pipe(
  Layer.provide(PendingUploadOwners.layer),
);
