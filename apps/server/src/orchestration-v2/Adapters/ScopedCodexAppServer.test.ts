import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { CodexAppServerRequestError } from "effect-codex-app-server/errors";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { deriveServerPaths } from "../../config.ts";
import {
  isCurrent,
  matchesCredential,
  readCredentialFingerprint,
  readIdentity,
} from "../ScopedCodexFiles.ts";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as CodexClient from "effect-codex-app-server/client";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Clock from "effect/Clock";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Redacted from "effect/Redacted";
import * as Stream from "effect/Stream";

import { matchesScopeSignature, scopeSignature } from "../ScopedCodexPolicy.ts";
import { makeScopeChallenges } from "../ScopedCodexDispatcher.ts";
import { scopedClient } from "./ScopedCodexAppServer.ts";

const runtime = {
  threadId: ThreadId.make("thread:codex-scope:00000000-0000-0000-0000-000000000001"),
  binaryPath: "/synthetic-tools/codex",
  authFile: "/synthetic-authority/auth.json",
  authFingerprint: Redacted.make("fixture"),
  homePath: "/synthetic-state/home",
  model: "gpt-5.4-mini",
  allowedRoots: ["/synthetic-project/approved"],
  files: [],
};

function fixture(verifyRuntime?: Effect.Effect<void, CodexAppServerRequestError>) {
  const calls = { requests: new Array<string>(), handlers: new Array<string>() };
  const registerHandler = (method: string) =>
    Effect.sync(() => {
      calls.handlers.push(method);
    });
  const client = scopedClient(
    CodexClient.CodexAppServerClient.of({
      raw: {
        request: (method) =>
          Effect.sync(() => {
            calls.requests.push(method);
            return {};
          }),
        respond: () => Effect.void,
        respondError: () => Effect.void,
        notify: () => Effect.void,
        notifications: Stream.empty,
        requests: Stream.empty,
      },
      request: () => Effect.die("Scoped requests must use the guarded transport"),
      notify: () => Effect.void,
      handleServerRequest: registerHandler,
      handleUnknownServerRequest: () => registerHandler("unknown"),
      handleServerNotification: () => Effect.void,
      handleUnknownServerNotification: () => Effect.void,
      awaitTermination: Effect.never,
    }),
    runtime,
    "native-owned",
    verifyRuntime,
  );
  return { client, calls };
}

describe("scoped Codex transport", () => {
  it.effect(
    "rejects external tools, approvals and alternate execution at the protocol boundary",
    () =>
      Effect.gen(function* () {
        const { client, calls } = fixture();
        for (const method of [
          "config/mcpServer/reload",
          "mcpServer/tool/call",
          "mcpServer/resource/read",
          "mcpServer/oauth/login",
          "device/open",
          "apps/list",
          "thread/fork",
          "thread/settings/update",
          "thread/inject_items",
          "thread/goal/set",
          "command/exec",
          "turn/steer",
        ]) {
          assert.strictEqual(
            (yield* Effect.result(client.raw.request(method, { threadId: "native-owned" })))._tag,
            "Failure",
            method,
          );
        }
        yield* client.handleServerRequest("item/commandExecution/requestApproval", () =>
          Effect.die("approval callback ran"),
        );
        yield* client.handleServerRequest("item/permissions/requestApproval", () =>
          Effect.die("permission callback ran"),
        );
        yield* client.handleServerRequest("mcpServer/elicitation/request", () =>
          Effect.die("MCP callback ran"),
        );
        yield* client.handleUnknownServerRequest(() => Effect.die("unknown callback ran"));
        assert.strictEqual(calls.requests.length, 0);
        assert.deepStrictEqual(calls.handlers, []);
      }),
  );

  it.effect(
    "refuses a resumed native thread when the readback is missing and refuses any turn before attestation",
    () =>
      Effect.gen(function* () {
        const { client, calls } = fixture();
        const input = [{ type: "text", text: "synthetic", text_elements: [] }];
        for (const threadId of ["native-unknown", "native-owned"]) {
          assert.strictEqual(
            (yield* Effect.result(client.raw.request("turn/start", { threadId, input })))._tag,
            "Failure",
          );
        }
        assert.strictEqual(calls.requests.length, 0);
        assert.strictEqual(
          (yield* Effect.result(client.raw.request("thread/resume", { threadId: "native-owned" })))
            ._tag,
          "Failure",
        );
        assert.strictEqual(
          (yield* Effect.result(
            client.raw.request("turn/start", { threadId: "native-owned", input }),
          ))._tag,
          "Failure",
        );
        assert.deepStrictEqual(calls.requests, ["config/read"]);
      }),
  );
});

describe("scoped dispatcher proof", () => {
  it.effect("claims a challenge once on its original socket and expires it by elapsed time", () =>
    Effect.gen(function* () {
      const random = yield* SecureRandom.SecureRandom;
      const clock = yield* Clock.Clock;
      const preflights = makeScopeChallenges(random);
      const restarted = makeScopeChallenges(random);
      const socket = {};
      const binding = {
        version: 1 as const,
        bindingId: "1".repeat(64),
        environmentId: EnvironmentId.make("fixture-environment"),
        projectId: ProjectId.make("fixture-project"),
        threadId: runtime.threadId,
        allowedRoots: runtime.allowedRoots,
      };
      let elapsed = 0n;
      let wall = 1_000_000;
      yield* Effect.gen(function* () {
        const request = yield* preflights.issue(socket, binding);
        assert.strictEqual(
          (yield* Effect.result(preflights.consume({}, request, binding)))._tag,
          "Failure",
        );
        assert.strictEqual(
          (yield* Effect.result(restarted.consume(socket, request, binding)))._tag,
          "Failure",
        );
        assert.strictEqual(
          (yield* Effect.result(
            preflights.consume(socket, request, {
              ...binding,
              allowedRoots: ["/synthetic-project/other"],
            }),
          ))._tag,
          "Failure",
        );
        assert.deepEqual(yield* preflights.consume(socket, request, binding), binding);
        assert.strictEqual(
          (yield* Effect.result(preflights.consume(socket, request, binding)))._tag,
          "Failure",
        );
        const expires = yield* preflights.issue(socket, binding);
        elapsed += 30_000_000_000n;
        wall -= 60_000;
        assert.strictEqual(
          (yield* Effect.result(preflights.consume(socket, expires, binding)))._tag,
          "Failure",
        );
      }).pipe(
        Effect.provideService(Clock.Clock, {
          ...clock,
          currentTimeMillis: Effect.sync(() => wall),
          monotonicTimeNanos: Effect.sync(() => elapsed),
        }),
      );
    }).pipe(Effect.provide(NodeCrypto.layer)),
  );

  it.effect("signs the exact route, nonce, direction and bytes", () =>
    Effect.gen(function* () {
      const key = Buffer.from(Array.from({ length: 32 }, (_, index) => index));
      const route = "/api/internal/codex-scope/prepare";
      const nonce = "0".repeat(32);
      const body = Buffer.from('{"synthetic":true}');
      const expected = "cf84465e7bcac1d5380ecfdc4c841be8bba84bb80497980a1e5fd84df813155e";
      assert.strictEqual(yield* scopeSignature(key, "request", route, nonce, body), expected);
      assert.isTrue(matchesScopeSignature(expected, expected));
      assert.isFalse(
        matchesScopeSignature(expected, yield* scopeSignature(key, "response", route, nonce, body)),
      );
      assert.isFalse(
        matchesScopeSignature(
          expected,
          yield* scopeSignature(key, "request", route, "1".repeat(32), body),
        ),
      );
      assert.isFalse(
        matchesScopeSignature(
          expected,
          yield* scopeSignature(key, "request", route, nonce, Buffer.from("{}")),
        ),
      );
    }).pipe(Effect.provide(NodeCrypto.layer)),
  );
});

describe("scoped runtime identity", () => {
  it.effect("refuses equal-size credential edits with the original file identity and copy", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      const source = path.join(dir, "source.json");
      const copy = path.join(dir, "copy.json");
      const stamp = 1_000;
      yield* fs.writeFileString(source, "fixture-one", { mode: 0o600 });
      yield* fs.utimes(source, stamp, stamp);
      yield* fs.copyFile(source, copy);
      const identity = yield* readIdentity(source, "File");
      const fingerprint = yield* readCredentialFingerprint(source);
      if (!identity || !fingerprint) {
        return yield* Effect.die("Synthetic fixture identity not found");
      }
      assert.isTrue(yield* matchesCredential(copy, fingerprint));
      yield* fs.writeFileString(source, "fixture-two");
      yield* fs.utimes(source, stamp, stamp);
      assert.deepEqual(yield* readIdentity(source, "File"), identity);
      assert.isFalse(yield* matchesCredential(source, fingerprint));
      yield* fs.writeFileString(copy, "fixture-two");
      assert.isFalse(yield* matchesCredential(copy, fingerprint));
    }).pipe(Effect.scoped, Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect(
    "stops a stale resume before a provider request and keeps cleanup scoped to the owned thread",
    () =>
      Effect.gen(function* () {
        const { client, calls } = fixture(
          Effect.fail(
            new CodexAppServerRequestError({
              code: -32600,
              errorMessage: "synthetic identity changed",
            }),
          ),
        );
        const resumed = yield* Effect.result(
          client.raw.request("thread/resume", { threadId: "native-owned" }),
        );
        assert.strictEqual(resumed._tag, "Failure");
        assert.deepStrictEqual(calls.requests, []);
        const other = yield* Effect.result(
          client.raw.request("thread/backgroundTerminals/list", { threadId: "other" }),
        );
        assert.strictEqual(other._tag, "Failure");
        yield* client.raw.request("thread/backgroundTerminals/list", { threadId: "native-owned" });
        assert.deepStrictEqual(calls.requests, ["thread/backgroundTerminals/list"]);
      }),
  );

  it.effect("refuses rotated credentials and a directory replaced at the same path", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const base = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      const root = path.join(base, "approved");
      const authFile = path.join(base, "auth.json");
      yield* fs.makeDirectory(root);
      yield* fs.writeFileString(authFile, "fixture-one");
      const directoryIdentity = yield* readIdentity(root, "Directory");
      const authIdentity = yield* readIdentity(authFile, "File");
      if (!directoryIdentity || !authIdentity)
        return yield* Effect.die("Synthetic fixture identity not found");
      const pinned = { ...runtime, allowedRoots: [root], files: [directoryIdentity, authIdentity] };
      assert.isTrue(yield* isCurrent(pinned));
      yield* fs.rename(authFile, path.join(base, "auth-old.json"));
      yield* fs.writeFileString(authFile, "fixture-two");
      assert.isFalse(yield* isCurrent(pinned));
      yield* fs.rename(root, path.join(base, "approved-old"));
      yield* fs.makeDirectory(root);
      assert.isFalse(yield* isCurrent({ ...pinned, files: [directoryIdentity] }));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps scoped queue state outside the ordinary server's database path", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const base = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      const ordinary = yield* deriveServerPaths(base, undefined, { baseDirIsExplicit: true });
      const scoped = yield* deriveServerPaths(base, undefined, {
        baseDirIsExplicit: true,
        scopedCodexEnvironment: true,
      });
      assert.strictEqual(ordinary.dbPath, path.join(base, "userdata", "statev2.sqlite"));
      assert.strictEqual(
        scoped.dbPath,
        path.join(base, "codex-scope-v1", "userdata", "statev2.sqlite"),
      );
      yield* fs.makeDirectory(scoped.stateDir, { recursive: true });
      yield* fs.writeFileString(scoped.dbPath, "synthetic queued work");
      assert.isFalse(yield* fs.exists(ordinary.dbPath));
      assert.notStrictEqual(ordinary.environmentIdPath, scoped.environmentIdPath);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
