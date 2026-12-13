import { CommandId, MessageId } from "@t3tools/contracts";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as ByteSize from "effect/ByteSize";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as SecureRandom from "effect/crypto/SecureRandom";
import type * as Digest from "effect/crypto/Digest";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ScopedCodexAppServer from "./Adapters/ScopedCodexAppServer.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as Policy from "./ScopedCodexPolicy.ts";

const PREFLIGHT = "/api/internal/codex-scope/preflight";
const PREPARE = "/api/internal/codex-scope/prepare";
const SEND = "/api/internal/codex-scope/send";
const RECEIPT = "/api/internal/codex-scope/receipt";
const CHALLENGE_TTL_NS = 30_000_000_000n;
const NONCE_PATTERN = /^[a-f0-9]{32}$/u;
const MESSAGE_PREFIX = "Restricted Board request\n\n";
const RequestId = Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9._:-]{1,128}$/u));
const MAX_BYTES = 256 * 1024;
const authorizationHeader = "x-t3-codex-scope-auth";
const nonceHeader = "x-t3-codex-scope-nonce";
const proofHeader = "x-t3-codex-scope-proof";

const Send = Schema.Struct({
  binding: Policy.ScopeBinding,
  challenge: Schema.String.check(Schema.isPattern(NONCE_PATTERN)),
  requestId: RequestId,
  text: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(MAX_BYTES)),
});
type Send = typeof Send.Type;
const ReceiptQuery = Schema.Struct({
  binding: Policy.ScopeBinding,
  requestId: RequestId,
  textSha256: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u)),
});
type ReceiptQuery = typeof ReceiptQuery.Type;
type Acceptance = {
  readonly accepted: true;
  readonly requestId: string;
  readonly threadId: string;
  readonly messageId: string;
  readonly runId: string;
};
type ReceiptMiss = {
  readonly accepted: false;
  readonly requestId: string;
  readonly threadId: string;
};

const refuse = (status: 400 | 403 | 409 | 503, message: string) =>
  new Policy.ScopedCodexError({ status, message });
const conflict = () =>
  refuse(409, "The scoped thread, binding or request ID conflicts with existing state.");
const unavailable = () => refuse(503, "The scoped Codex runtime could not be verified.");

class ScopedCodexDispatcher extends Context.Service<
  ScopedCodexDispatcher,
  {
    readonly prepare: (
      input: Policy.ScopeBinding,
    ) => Effect.Effect<Policy.ScopeBinding, Policy.ScopedCodexError>;
    readonly send: (input: Send) => Effect.Effect<Acceptance, Policy.ScopedCodexError>;
    readonly receipt: (
      input: ReceiptQuery,
    ) => Effect.Effect<Acceptance | ReceiptMiss, Policy.ScopedCodexError>;
  }
>()("t3/orchestration-v2/ScopedCodexDispatcher") {}

const layerDispatcher = Layer.effect(
  ScopedCodexDispatcher,
  Effect.gen(function* () {
    const policy = yield* Policy.ScopedCodexPolicy;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const threads = yield* ProjectionStore.ProjectionStoreV2;
    const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
    const adapters = yield* ProviderAdapterRegistry.ProviderAdapterRegistryV2;
    const locks = yield* KeyedLock.make<string>();
    const runtimeServices = yield* Effect.context<
      ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path | Digest.Digest
    >();
    const dispatch: Orchestrator.OrchestratorV2Shape["dispatch"] = (command) =>
      orchestrator.dispatch(command).pipe(Effect.provideService(Policy.ScopedCodexAuthority, true));

    const prepare = Effect.fn("ScopedCodexDispatcher.prepare")(function* (
      request: Policy.ScopeBinding,
    ) {
      const { binding, runtime } = yield* policy.propose(request);
      if (binding.bindingId !== request.bindingId) return yield* conflict();
      const saved = yield* policy.read(request.threadId);
      const thread = yield* threads
        .getThreadShell(request.threadId)
        .pipe(Effect.mapError(unavailable));
      if (
        saved !== undefined &&
        (!Policy.sameScope(saved, binding) || saved.bindingId !== binding.bindingId)
      ) {
        return yield* conflict();
      }
      if (
        thread !== null &&
        (saved === undefined ||
          thread.deletedAt !== null ||
          thread.archivedAt !== null ||
          thread.projectId !== binding.projectId ||
          thread.providerInstanceId !== Policy.SCOPED_CODEX_INSTANCE ||
          thread.modelSelection?.model !== runtime.model)
      )
        return yield* conflict();
      const adapter = yield* adapters
        .get(Policy.SCOPED_CODEX_INSTANCE)
        .pipe(Effect.mapError(unavailable));
      if (adapter.driver !== "codex") return yield* unavailable();
      yield* ScopedCodexAppServer.attest(runtime).pipe(
        Effect.provide(runtimeServices),
        Effect.mapError(unavailable),
      );
      if (saved === undefined) yield* policy.bind(binding);
      if (thread === null) {
        yield* dispatch({
          type: "thread.create",
          commandId: CommandId.make(`command:codex-scope:prepare:${binding.bindingId}`),
          threadId: request.threadId,
          projectId: request.projectId,
          createdBy: "agent",
          creationSource: "server",
          title: "Restricted Board request",
          titleRenamed: true,
          modelSelection: { instanceId: Policy.SCOPED_CODEX_INSTANCE, model: runtime.model },
          runtimeMode: Policy.SCOPED_CODEX_RUNTIME_MODE,
          interactionMode: "default",
          branch: null,
          worktreePath: null,
        }).pipe(Effect.mapError(conflict));
      }
      return binding;
    });

    const requestKeys = Effect.fn("ScopedCodexDispatcher.requestKeys")(function* (
      input: Pick<Send, "requestId" | "binding">,
    ) {
      const id = yield* Policy.sha256(`${input.binding.bindingId}\n${input.requestId}`).pipe(
        Effect.provide(runtimeServices),
      );
      return {
        commandId: CommandId.make(`command:codex-scope:send:${id}`),
        messageId: MessageId.make(`message:codex-scope:${id}`),
      };
    });

    const receipt = Effect.fn("ScopedCodexDispatcher.receipt")(function* (input: ReceiptQuery) {
      const { threadId } = input.binding;
      const saved = yield* policy.read(threadId);
      if (
        !saved ||
        saved.bindingId !== input.binding.bindingId ||
        !Policy.sameScope(saved, input.binding)
      ) {
        return yield* conflict();
      }
      const { commandId, messageId } = yield* requestKeys(input);
      const committed = yield* receipts
        .getByCommandId(commandId)
        .pipe(Effect.mapError(unavailable));
      if (Option.isNone(committed))
        return { accepted: false as const, requestId: input.requestId, threadId };
      const { scopedDelivery } = committed.value;
      if (
        committed.value.threadId !== threadId ||
        committed.value.status !== "accepted" ||
        scopedDelivery?.bindingId !== input.binding.bindingId ||
        scopedDelivery.messageId !== messageId ||
        !Policy.matchesScopeSignature(scopedDelivery.textSha256, input.textSha256)
      ) {
        return yield* conflict();
      }
      return {
        accepted: true as const,
        requestId: input.requestId,
        threadId,
        messageId,
        runId: scopedDelivery.runId,
      };
    });

    const send = Effect.fn("ScopedCodexDispatcher.send")(function* (input: Send) {
      const { threadId } = input.binding;
      const textSha256 = yield* Policy.sha256(input.text).pipe(Effect.provide(runtimeServices));
      const query = { binding: input.binding, requestId: input.requestId, textSha256 };
      const prior = yield* receipt(query);
      if (prior.accepted) return prior;
      const { binding, runtime } = yield* policy.propose(input.binding);
      const thread = yield* threads.getThreadShell(threadId).pipe(Effect.mapError(unavailable));
      if (
        input.binding.bindingId !== binding.bindingId ||
        thread === null ||
        thread.deletedAt !== null ||
        thread.archivedAt !== null ||
        thread.projectId !== binding.projectId ||
        thread.providerInstanceId !== Policy.SCOPED_CODEX_INSTANCE ||
        thread.modelSelection?.model !== runtime.model
      ) {
        return yield* conflict();
      }
      const { commandId, messageId } = yield* requestKeys(input);
      yield* dispatch({
        type: "message.dispatch",
        commandId,
        threadId,
        messageId,
        text: `${MESSAGE_PREFIX}${input.text}`,
        attachments: [],
        createdBy: "agent",
        creationSource: "server",
        dispatchMode: { type: "start_immediately" },
      }).pipe(
        Effect.provideService(CommandReceiptStore.ScopedDeliveryContext, {
          commandId,
          bindingId: binding.bindingId,
          messageId,
          textSha256,
        }),
        Effect.mapError(conflict),
      );
      const accepted = yield* receipt(query);
      return accepted.accepted ? accepted : yield* unavailable();
    });

    return ScopedCodexDispatcher.of({
      receipt,
      prepare: Effect.fn("ScopedCodexDispatcher.prepareBound")((input) =>
        locks.withLock(input.threadId, prepare(input)),
      ),
      send: Effect.fn("ScopedCodexDispatcher.sendBound")((input) =>
        locks.withLock(input.binding.threadId, send(input)),
      ),
    });
  }),
);

function socketFor(request: HttpServerRequest.HttpServerRequest) {
  const source = request.source as
    | { readonly socket?: { readonly remoteAddress?: string } }
    | undefined;
  const socket = source?.socket;
  if (
    !socket ||
    !["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(socket.remoteAddress ?? "") ||
    !/^(?:127\.0\.0\.1|\[::1\]):[0-9]{1,5}$/u.test(request.headers.host ?? "") ||
    [
      "origin",
      "forwarded",
      "x-forwarded-for",
      "x-forwarded-host",
      "x-forwarded-proto",
      "cf-ray",
    ].some((header) => request.headers[header] !== undefined)
  )
    return undefined;
  return socket;
}

export function makeScopeChallenges(random: SecureRandom.SecureRandom["Service"]) {
  const pending = new WeakMap<
    object,
    {
      readonly binding: Policy.ScopeBinding;
      readonly challenge: string;
      readonly expiresAt: bigint;
    }
  >();
  return {
    issue: Effect.fn("ScopedCodexDispatcher.issueChallenge")(function* (
      socket: object,
      binding: Policy.ScopeBinding,
    ) {
      const challenge = (yield* random.uuidV4()).replaceAll("-", "");
      const now = yield* Clock.monotonicTimeNanos;
      pending.set(socket, { binding, challenge, expiresAt: now + CHALLENGE_TTL_NS });
      return challenge;
    }),
    consume: Effect.fn("ScopedCodexDispatcher.consumeChallenge")(function* (
      socket: object,
      challenge: string,
      scope: Policy.ScopeRequest | Policy.ScopeBinding,
    ) {
      const now = yield* Clock.monotonicTimeNanos;
      const verified = pending.get(socket);
      if (
        !verified ||
        verified.expiresAt <= now ||
        verified.challenge !== challenge ||
        ("bindingId" in scope && verified.binding.bindingId !== scope.bindingId) ||
        !Policy.sameScope(verified.binding, scope)
      )
        return yield* conflict();
      pending.delete(socket);
      return verified.binding;
    }),
  };
}

const encodeResponse = Schema.encodeEffect(Schema.fromJsonString(Schema.Json));
const decodePreflight = Schema.decodeUnknownEffect(Schema.fromJsonString(Policy.ScopeRequest), {
  onExcessProperty: "error",
});
const decodePrepare = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      ...Policy.ScopeRequest.fields,
      prepareChallenge: Schema.String.check(Schema.isPattern(NONCE_PATTERN)),
    }),
  ),
  { onExcessProperty: "error" },
);
const decodeSend = Schema.decodeUnknownEffect(Schema.fromJsonString(Send), {
  onExcessProperty: "error",
});

const decodeReceipt = Schema.decodeUnknownEffect(Schema.fromJsonString(ReceiptQuery), {
  onExcessProperty: "error",
});

const route = (
  method: typeof PREFLIGHT | typeof PREPARE | typeof SEND | typeof RECEIPT,
  policy: Policy.ScopedCodexPolicy["Service"],
  dispatcher: ScopedCodexDispatcher["Service"],
  preflights: ReturnType<typeof makeScopeChallenges>,
  sends: ReturnType<typeof makeScopeChallenges>,
) =>
  HttpRouter.add(
    "POST",
    method,
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const socket = socketFor(request);
      const nonce = request.headers[nonceHeader];
      if (socket === undefined || !nonce || !NONCE_PATTERN.test(nonce)) {
        return yield* refuse(403, "Scoped dispatcher authority is required.");
      }
      const key = yield* policy.readKey;
      const bytes = yield* request.arrayBuffer.pipe(
        Effect.map((bytes) => new Uint8Array(bytes)),
        Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(MAX_BYTES)),
        Effect.mapError(() => refuse(400, "Invalid scoped request body.")),
      );
      const signature = yield* Policy.scopeSignature(key, "request", method, nonce, bytes).pipe(
        Effect.mapError(unavailable),
      );
      if (
        bytes.length > MAX_BYTES ||
        !Policy.matchesScopeSignature(signature, request.headers[authorizationHeader])
      ) {
        return yield* refuse(403, "Scoped dispatcher authority is required.");
      }
      const text = new TextDecoder().decode(bytes);
      const result = yield* Effect.gen(function* () {
        switch (method) {
          case PREFLIGHT: {
            const scope = yield* decodePreflight(text);
            const { binding } = yield* policy.propose(scope);
            const prepareChallenge = yield* preflights.issue(socket, binding);
            return { ...scope, version: binding.version, prepareChallenge };
          }
          case PREPARE: {
            const { prepareChallenge, ...scope } = yield* decodePrepare(text);
            const verified = yield* preflights.consume(socket, prepareChallenge, scope);
            const binding = yield* dispatcher.prepare(verified);
            const challenge = yield* sends.issue(socket, binding);
            return { ...binding, challenge };
          }
          case SEND: {
            const input = yield* decodeSend(text);
            yield* sends.consume(socket, input.challenge, input.binding);
            return yield* dispatcher.send(input);
          }
          case RECEIPT:
            return yield* decodeReceipt(text).pipe(Effect.flatMap(dispatcher.receipt));
        }
      });
      const body = yield* encodeResponse(result);
      const proof = yield* Policy.scopeSignature(
        key,
        "response",
        method,
        nonce,
        Buffer.from(body),
      ).pipe(Effect.mapError(unavailable));
      return HttpServerResponse.text(body, {
        contentType: "application/json",
        headers: { [proofHeader]: proof, "cache-control": "no-store" },
      });
    }).pipe(
      Effect.catchTags({
        ScopedCodexError: (error) =>
          Effect.succeed(
            HttpServerResponse.jsonUnsafe({ error: error.message }, { status: error.status }),
          ),
        SchemaError: () =>
          Effect.succeed(
            HttpServerResponse.jsonUnsafe(
              { error: "Invalid scoped request body." },
              { status: 400 },
            ),
          ),
      }),
    ),
  );

export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const policy = yield* Policy.ScopedCodexPolicy;
    const dispatcher = yield* ScopedCodexDispatcher;
    const random = yield* SecureRandom.SecureRandom;
    const preflights = makeScopeChallenges(random);
    const sends = makeScopeChallenges(random);
    return Layer.mergeAll(
      route(PREFLIGHT, policy, dispatcher, preflights, sends),
      route(PREPARE, policy, dispatcher, preflights, sends),
      route(SEND, policy, dispatcher, preflights, sends),
      route(RECEIPT, policy, dispatcher, preflights, sends),
    );
  }),
).pipe(
  Layer.provide(layerDispatcher),
  Layer.provide(
    Layer.mergeAll(
      ProjectionStore.layer,
      ProviderAdapterRegistry.layerFromProviderInstanceRegistry,
      CommandReceiptStore.layer,
    ),
  ),
);
