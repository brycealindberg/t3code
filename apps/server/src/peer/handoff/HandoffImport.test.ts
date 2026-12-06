import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProjectId } from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as PendingUploadOwners from "../../assets/PendingUploadOwners.ts";
import { createPendingAttachmentId } from "../../attachmentStore.ts";
import * as ServerConfig from "../../config.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as TaskFolders from "../../workspace/TaskFolders.ts";
import * as HandoffGit from "./HandoffGit.ts";
import * as HandoffImport from "./HandoffImport.ts";

const layerImport = Layer.merge(HandoffImport.layer, PendingUploadOwners.layer).pipe(
  Layer.provide(Layer.mock(HandoffGit.HandoffGit)({})),
  Layer.provide(Layer.mock(TaskFolders.TaskFolders)({})),
  Layer.provide(ServerSettings.layerTest()),
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-handoff-import-" })),
  Layer.provide(NodeServices.layer),
);

it.effect("checks bundle ownership before looking up the upload", () =>
  Effect.gen(function* () {
    const handoffs = yield* HandoffImport.HandoffImport;
    const owners = yield* PendingUploadOwners.PendingUploadOwners;
    const attachmentId = createPendingAttachmentId("bundle");
    yield* owners.record(attachmentId, "client:sender");

    const failure = yield* handoffs
      .applyBundle({
        projectId: ProjectId.make("project-1"),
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
        projectId: ProjectId.make("project-1"),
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
