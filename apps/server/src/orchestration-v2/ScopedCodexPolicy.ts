import {
  EnvironmentId,
  isRuntimeModeAbove,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Digest from "effect/crypto/Digest";
import * as Mac from "effect/crypto/Mac";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import * as ServerSettings from "../serverSettings.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectStore from "./ProjectStore.ts";
import {
  readCredentialFingerprint,
  readIdentity,
  type ScopedCodexRuntime,
} from "./ScopedCodexFiles.ts";

const THREAD_PREFIX = "thread:codex-scope:";
const PATH_PATTERN = /[*?[\]\u0000-\u001f]/u;
const SCOPED_THREAD_PATTERN = /^thread:codex-scope:[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const Hash = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u));
const isHash = Schema.is(Hash);
const Root = Schema.String.check(Schema.isMaxLength(4096));
const Roots = Schema.Array(Root).check(Schema.isMinLength(1), Schema.isMaxLength(16));

export const SCOPED_CODEX_RUNTIME_MODE = "auto";
export const SCOPED_CODEX_INSTANCE = ProviderInstanceId.make("codex");
export const isScopedCodexThread = (threadId: string) => threadId.startsWith(THREAD_PREFIX);
export const ScopedCodexAuthority = Context.Reference<boolean>(
  "t3/orchestration-v2/ScopedCodexAuthority",
  { defaultValue: () => false },
);

export const ScopeRequest = Schema.Struct({
  environmentId: EnvironmentId,
  threadId: ThreadId.check(Schema.isPattern(SCOPED_THREAD_PATTERN)),
  projectId: ProjectId,
  allowedRoots: Roots,
});
export type ScopeRequest = typeof ScopeRequest.Type;
export const ScopeBinding = Schema.Struct({
  ...ScopeRequest.fields,
  version: Schema.Literal(1),
  bindingId: Hash,
});
export type ScopeBinding = typeof ScopeBinding.Type;

const PolicyFile = Schema.fromJsonString(
  Schema.Struct({
    binaryPath: Root,
    authFile: Root,
    model: Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/u)),
    projects: Schema.Record(Schema.String, Roots),
  }),
);
const BindingFile = Schema.fromJsonString(ScopeBinding);
const encodeBinding = Schema.encodeEffect(BindingFile);
const utf8 = (text: string) => new TextEncoder().encode(text);
export const sha256 = Effect.fn("ScopedCodexPolicy.sha256")(function* (bytes: string | Uint8Array) {
  const digest = yield* Digest.Digest;
  return Hex.encode(
    yield* digest.digest(Digest.sha256, typeof bytes === "string" ? utf8(bytes) : bytes),
  );
});
const encodeHashInput = Schema.encodeEffect(Schema.fromJsonString(Schema.Json));
export const sameScope = (left: ScopeRequest, right: ScopeRequest) =>
  left.environmentId === right.environmentId &&
  left.threadId === right.threadId &&
  left.projectId === right.projectId &&
  left.allowedRoots.length === right.allowedRoots.length &&
  left.allowedRoots.every((root, index) => root === right.allowedRoots[index]);

export class ScopedCodexError extends Schema.TaggedError<ScopedCodexError>()("ScopedCodexError", {
  status: Schema.Literals([400, 403, 409, 503]),
  message: Schema.String,
}) {}

const unavailable = () =>
  new ScopedCodexError({
    status: 503,
    message: "Scoped Codex is unavailable on this environment.",
  });
const conflict = (message: string) => new ScopedCodexError({ status: 409, message });

export const scopeSignature = Effect.fn("ScopedCodexPolicy.sign")(function* (
  bytes: Uint8Array,
  direction: "request" | "response",
  route: string,
  nonce: string,
  body: Uint8Array,
) {
  const mac = yield* Mac.Mac;
  const key = yield* Mac.key(Mac.hmacSha256, bytes);
  const bodyHash = yield* sha256(body);
  return Hex.encode(
    yield* mac.sign(key, utf8(`t3-codex-scope-v1\n${direction}\n${route}\n${nonce}\n${bodyHash}`)),
  );
});

export const matchesScopeSignature = (expected: string, actual: string | undefined) =>
  actual !== undefined &&
  isHash(actual) &&
  Mac.timingSafeEqual(Buffer.from(expected, "hex"), Buffer.from(actual, "hex"));

export class ScopedCodexPolicy extends Context.Service<
  ScopedCodexPolicy,
  {
    readonly readKey: Effect.Effect<Buffer, ScopedCodexError>;
    readonly propose: (request: ScopeRequest) => Effect.Effect<
      {
        readonly binding: ScopeBinding;
        readonly runtime: ScopedCodexRuntime;
      },
      ScopedCodexError
    >;
    readonly read: (
      threadId: ThreadId,
    ) => Effect.Effect<ScopeBinding | undefined, ScopedCodexError>;
    readonly bind: (binding: ScopeBinding) => Effect.Effect<void, ScopedCodexError>;
  }
>()("t3/orchestration-v2/ScopedCodexPolicy") {}

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const digest = yield* Digest.Digest;
  const mac = yield* Mac.Mac;
  const path = yield* Path.Path;
  const { stateDir, scopedCodexEnvironment } = yield* ServerConfig.ServerConfig;
  const { managedPolicy } = yield* ServerSettings.ServerSettingsService;
  const env = yield* HostProcess.Environment;
  const platform = yield* HostProcess.Platform;
  const identity = yield* ServerEnvironment.ServerEnvironmentIdentity;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const base = path.join(stateDir, "codex-scope-v1");
  const directory = (threadId: ThreadId) => path.join(base, threadId.slice(THREAD_PREFIX.length));
  const record = (threadId: ThreadId) => path.join(directory(threadId), "binding.json");
  const validId = Schema.is(ScopeRequest.fields.threadId);
  const decodePolicy = Schema.decodeUnknownEffect(PolicyFile);
  const decodeBinding = Schema.decodeUnknownEffect(BindingFile);

  const privateFile = Effect.fn("ScopedCodexPolicy.privateFile")(function* (
    file: string | undefined,
  ) {
    if (!file || !path.isAbsolute(file)) return yield* unavailable();
    const [real, info] = yield* Effect.all([fs.realPath(file), fs.stat(file)]);
    if (real !== file || info.type !== "File" || (info.mode & 0o077) !== 0)
      return yield* unavailable();
    return real;
  });

  const readKey = (
    scopedCodexEnvironment === true
      ? privateFile(env.T3_CODEX_SCOPE_KEY_FILE)
      : Effect.fail(unavailable())
  ).pipe(
    Effect.flatMap(fs.readFileString),
    Effect.flatMap((data) => {
      const hex = data.replace(/\n$/u, "");
      return isHash(hex) ? Effect.succeed(Buffer.from(hex, "hex")) : unavailable();
    }),
    Effect.mapError(unavailable),
  );

  const within = (root: string, candidate: string) => {
    const relative = path.relative(root, candidate);
    return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
  };
  const overlaps = (a: string, b: string) => within(a, b) || within(b, a);

  const propose = Effect.fn("ScopedCodexPolicy.propose")(function* (request: ScopeRequest) {
    if (!scopedCodexEnvironment || (platform !== "darwin" && platform !== "linux"))
      return yield* unavailable();
    if (isRuntimeModeAbove(SCOPED_CODEX_RUNTIME_MODE, managedPolicy?.limits?.maxRuntimeMode)) {
      return yield* new ScopedCodexError({
        status: 403,
        message: "The managed runtime policy does not allow scoped Codex writes.",
      });
    }
    if (
      !validId(request.threadId) ||
      request.environmentId !== (yield* identity.getEnvironmentId)
    ) {
      return yield* conflict("Scoped thread or environment does not match this host.");
    }
    const [policyFile, keyFile, project, canonicalState] = yield* Effect.all([
      privateFile(env.T3_CODEX_SCOPE_POLICY_FILE),
      privateFile(env.T3_CODEX_SCOPE_KEY_FILE),
      projects.get(request.projectId),
      fs.realPath(stateDir),
    ]).pipe(Effect.mapError(unavailable));
    const policy = yield* fs
      .readFileString(policyFile)
      .pipe(Effect.flatMap(decodePolicy), Effect.mapError(unavailable));
    const allowed = Object.hasOwn(policy.projects, request.projectId)
      ? policy.projects[request.projectId]
      : undefined;
    if (
      Option.isNone(project) ||
      !allowed ||
      new Set(allowed).size !== allowed.length ||
      !sameScope(request, { ...request, allowedRoots: allowed })
    ) {
      return yield* conflict("Roots do not match the host's scope policy for this project.");
    }
    const [workspace, binary, authFile] = yield* Effect.all([
      fs.realPath(project.value.workspaceRoot),
      fs.realPath(policy.binaryPath),
      privateFile(policy.authFile),
    ]).pipe(Effect.mapError(unavailable));
    if (
      !path.isAbsolute(policy.binaryPath) ||
      PATH_PATTERN.test(binary) ||
      binary !== policy.binaryPath ||
      canonicalState !== stateDir
    ) {
      return yield* unavailable();
    }
    const binaryInfo = yield* fs.stat(binary).pipe(Effect.mapError(unavailable));
    if (binaryInfo.type !== "File" || (binaryInfo.mode & 0o111) === 0) return yield* unavailable();
    const roots = yield* Effect.forEach(allowed, (root) =>
      Effect.gen(function* () {
        if (
          !path.isAbsolute(root) ||
          PATH_PATTERN.test(root) ||
          !within(workspace, root) ||
          [path.dirname(canonicalState), policyFile, keyFile, authFile, path.dirname(binary)].some(
            (p) => overlaps(root, p),
          )
        ) {
          return yield* conflict(
            "An approved root overlaps a protected location or is outside its registered project.",
          );
        }
        const identity = yield* readIdentity(root, "Directory").pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.mapError(unavailable),
        );
        if (identity === undefined) {
          return yield* conflict("An approved root is no longer the canonical directory.");
        }
        return identity;
      }),
    );
    const protectedFiles = yield* Effect.all([
      readIdentity(binary, "File"),
      readIdentity(authFile, "File"),
      readCredentialFingerprint(authFile),
    ]).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Digest.Digest, digest),
      Effect.mapError(unavailable),
    );
    const [executableIdentity, authIdentity, authFingerprint] = protectedFiles;
    if (!executableIdentity || !authIdentity || !authFingerprint) return yield* unavailable();
    const files = [...roots, executableIdentity, authIdentity];
    const bindingInput = yield* encodeHashInput([
      1,
      request.environmentId,
      request.threadId,
      request.projectId,
      workspace,
      files,
      policy.model,
      Redacted.value(authFingerprint),
    ]).pipe(Effect.mapError(unavailable));
    const keyBytes = yield* readKey;
    const bindingId = yield* Effect.gen(function* () {
      const key = yield* Mac.key(Mac.hmacSha256, keyBytes);
      return Hex.encode(yield* mac.sign(key, utf8(`t3-codex-scope-binding-v1\n${bindingInput}`)));
    }).pipe(
      Effect.provideService(Mac.Mac, mac),
      Effect.mapError(unavailable),
      Effect.ensuring(Effect.sync(() => keyBytes.fill(0))),
    );
    return {
      binding: { ...request, version: 1 as const, bindingId },
      runtime: {
        threadId: request.threadId,
        binaryPath: binary,
        authFile,
        authFingerprint,
        homePath: path.join(directory(request.threadId), bindingId, "home"),
        model: policy.model,
        allowedRoots: allowed,
        files,
      },
    };
  });

  const read = Effect.fn("ScopedCodexPolicy.read")(function* (threadId: ThreadId) {
    if (!validId(threadId)) return yield* conflict("Invalid scoped thread ID.");
    return yield* fs.readFileString(record(threadId)).pipe(
      Effect.flatMap(decodeBinding),
      Effect.catchTags({
        PlatformError: (cause) =>
          cause.reason._tag === "NotFound" ? Effect.undefined : unavailable(),
      }),
      Effect.mapError(unavailable),
    );
  });

  const bind = Effect.fn("ScopedCodexPolicy.bind")(function* (binding: ScopeBinding) {
    if (!validId(binding.threadId)) return yield* conflict("Invalid scoped thread ID.");
    yield* fs
      .makeDirectory(directory(binding.threadId), { recursive: true, mode: 0o700 })
      .pipe(Effect.mapError(unavailable));
    const json = yield* encodeBinding(binding).pipe(Effect.mapError(unavailable));
    yield* fs
      .writeFileString(record(binding.threadId), json, {
        flag: "wx",
        mode: 0o600,
      })
      .pipe(
        Effect.catch((cause) =>
          cause.reason._tag === "AlreadyExists" ? Effect.void : unavailable(),
        ),
      );
    const saved = yield* read(binding.threadId);
    if (saved?.bindingId !== binding.bindingId || !sameScope(saved, binding)) {
      return yield* conflict("The thread is already bound to another scope.");
    }
  });

  return ScopedCodexPolicy.of({ readKey, propose, read, bind });
});

export const layer = Layer.effect(ScopedCodexPolicy, make).pipe(Layer.provide(ProjectStore.layer));
