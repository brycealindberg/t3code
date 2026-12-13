import * as CodexClient from "effect-codex-app-server/client";
import { CodexAppServerRequestError } from "effect-codex-app-server/errors";
import * as CodexSchema from "effect-codex-app-server/schema";
import * as Effect from "effect/Effect";
import * as Digest from "effect/crypto/Digest";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Schema from "effect/Schema";

import { isCurrent, matchesCredential, type ScopedCodexRuntime } from "../ScopedCodexFiles.ts";

const CODEX_VERSION = "0.177.4";
const PROFILE = "t3-scope-v1";
const TOOL_PATH = "/usr/bin:/bin";
const HOST_FEATURES = [
  "apps",
  "connectors",
  "plugins",
  "remote_plugin",
  "remote_control",
  "remote_models",
  "multi_environment_mcp",
  "subagent_thread_environments",
  "multi_agent",
  "multi_agent_v2",
  "browser_use",
  "browser_use_external",
  "computer_use",
  "code_mode",
  "code_mode_host",
  "js_repl",
  "hooks",
  "goals",
  "memories",
  "skill_mcp_dependency_install",
  "request_permissions",
  "request_permissions_tool",
  "request_rule",
  "image_generation",
  "view_image",
  "statsig_gates",
  "agent_message_board",
  "agent_message_board_mcp",
  "auth_elicitation",
  "config_tools",
  "realtime_conversation",
  "api_key_model_discovery",
  "api_key_cyber_access_programs",
  "tool_suggest",
  "workspace_dependencies",
  "responses_websockets",
  "responses_websockets_v2",
] as const;

const denied = (method: string) =>
  new CodexAppServerRequestError({
    code: -32600,
    errorMessage: "Scoped Codex rejected a request or could not verify its runtime policy.",
    method,
  });

const object = (value: unknown) =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : undefined;

const sameStrings = (actual: unknown, expected: ReadonlyArray<string>) =>
  Array.isArray(actual) &&
  actual.length === expected.length &&
  actual.every((value: unknown, index) => value === expected[index]);

const filesystem = (runtime: ScopedCodexRuntime) => ({
  ":minimal": "read",
  [runtime.binaryPath]: "read",
  ...Object.fromEntries(runtime.allowedRoots.map((root) => [root, "write"])),
});

function configFile(runtime: ScopedCodexRuntime) {
  return [
    `default_permissions = ${JSON.stringify(PROFILE)}`,
    `model = ${JSON.stringify(runtime.model)}`,
    'model_provider = "openai"',
    'approval_policy = "never"',
    'web_search = "disabled"',
    'cli_auth_credentials_store = "file"',
    "allow_login_shell = false",
    "project_doc_max_bytes = 0",
    "project_root_markers = []",
    "check_for_update_on_startup = false",
    "[agents]",
    "enabled = false",
    "[shell_environment_policy]",
    'inherit = "none"',
    "[shell_environment_policy.set]",
    `PATH = ${JSON.stringify(TOOL_PATH)}`,
    "[features]",
    ...HOST_FEATURES.map((name) => `${name} = false`),
    "skip_host_skill_discovery = true",
    "omit_skill_descriptions = true",
    `[permissions.${PROFILE}.filesystem]`,
    ...Object.entries(filesystem(runtime)).map(
      ([key, permission]) => `${JSON.stringify(key)} = ${JSON.stringify(permission)}`,
    ),
    `[permissions.${PROFILE}.network]`,
    "enabled = false",
    "",
  ].join("\n");
}

const assertConfig = Effect.fn("ScopedCodexAppServer.assertConfig")(function* (
  raw: unknown,
  runtime: ScopedCodexRuntime,
) {
  const config = object(object(raw)?.config);
  const profile = object(object(config?.permissions)?.[PROFILE]);
  const fs = object(profile?.filesystem);
  const network = object(profile?.network);
  const features = object(config?.features);
  const shell = object(config?.shell_environment_policy);
  const shellEnv = object(shell?.set);
  const files = Object.fromEntries(Object.entries(fs ?? {}).filter(([, value]) => value !== null));
  const expectedFiles = filesystem(runtime);
  if (
    config?.default_permissions !== PROFILE ||
    config?.model !== runtime.model ||
    config?.model_provider !== "openai" ||
    config?.approval_policy !== "never" ||
    config?.sandbox_mode !== null ||
    config?.web_search !== "disabled" ||
    config?.allow_login_shell !== false ||
    config?.project_doc_max_bytes !== 0 ||
    !sameStrings(config?.project_root_markers, []) ||
    Object.keys(object(config?.mcp_servers) ?? { missing: true }).length !== 0 ||
    Object.keys(object(config?.plugins) ?? { missing: true }).length !== 0 ||
    object(config?.agents)?.enabled !== false ||
    shell?.inherit !== "none" ||
    shellEnv?.PATH !== TOOL_PATH ||
    Object.keys(shellEnv).length !== 1 ||
    !features ||
    HOST_FEATURES.some((feature) => features[feature] !== false) ||
    features.skip_host_skill_discovery !== true ||
    features.omit_skill_descriptions !== true ||
    profile?.extends !== null ||
    profile?.workspace_roots !== null ||
    profile?.credentials !== null ||
    network?.enabled !== false ||
    Object.keys(files).length !== Object.keys(expectedFiles).length ||
    Object.entries(expectedFiles).some(([root, permission]) => files[root] !== permission)
  )
    return yield* denied("config/read");
});

const assertThread = Effect.fn("ScopedCodexAppServer.assertThread")(function* (
  method: string,
  raw: unknown,
  runtime: ScopedCodexRuntime,
  expectedId?: string,
) {
  const response = object(raw);
  const thread = object(response?.thread);
  const environments = thread?.environments;
  const local =
    Array.isArray(environments) && environments.length === 1 ? object(environments[0]) : undefined;
  const profile = object(response?.activePermissionProfile);
  const sandbox = object(response?.sandbox);
  if (
    typeof thread?.id !== "string" ||
    (expectedId !== undefined && expectedId !== thread.id) ||
    response?.model !== runtime.model ||
    response?.modelProvider !== "openai" ||
    response?.cwd !== runtime.allowedRoots[0] ||
    local?.environmentId !== "local" ||
    local?.cwd !== response.cwd ||
    !sameStrings(local?.runtimeWorkspaceRoots, runtime.allowedRoots) ||
    !sameStrings(response?.runtimeWorkspaceRoots, runtime.allowedRoots) ||
    !sameStrings(response?.instructionSources, []) ||
    response?.approvalPolicy !== "never" ||
    profile?.id !== PROFILE ||
    profile?.extends !== null ||
    sandbox?.type !== "workspaceWrite" ||
    sandbox?.networkAccess !== false ||
    sandbox?.excludeSlashTmp !== true ||
    sandbox?.excludeTmpdirEnvVar !== true
  )
    return yield* denied(method);
  return thread.id;
});

const threadParams = (runtime: ScopedCodexRuntime) => ({
  cwd: runtime.allowedRoots[0],
  runtimeWorkspaceRoots: runtime.allowedRoots,
  model: runtime.model,
  modelProvider: "openai",
  allowProviderModelFallback: false,
  permissions: PROFILE,
  approvalPolicy: "never",
  approvalsReviewer: "user",
  useSearchMcp: false,
});

const assertConfigBeforeInput = (
  client: CodexClient.CodexAppServerClient["Service"],
  runtime: ScopedCodexRuntime,
) =>
  client.raw
    .request("config/read", { cwd: runtime.allowedRoots[0], includeLayers: false })
    .pipe(Effect.flatMap((response) => assertConfig(response, runtime)));

const readInitialize = (response: unknown, runtime: ScopedCodexRuntime) => {
  const info = object(response);
  return info?.codexHome === runtime.homePath &&
    typeof info.userAgent === "string" &&
    info.userAgent.split(" ")[0]?.split("/").at(-1) === CODEX_VERSION
    ? Effect.void
    : denied("initialize");
};

const threadMethods = new Set([
  "thread/read",
  "thread/unsubscribe",
  "thread/archive",
  "thread/unarchive",
  "thread/backgroundTerminals/list",
  "thread/backgroundTerminals/terminate",
  "turn/interrupt",
]);

export function scopedClient(
  client: CodexClient.CodexAppServerClient["Service"],
  runtime: ScopedCodexRuntime,
  initialNativeThreadId?: string,
  verifyRuntime: Effect.Effect<void, CodexAppServerRequestError> = Effect.void,
): CodexClient.CodexAppServerClient["Service"] {
  const attested = new Set<string>();
  const owned = new Set(initialNativeThreadId === undefined ? [] : [initialNativeThreadId]);
  const verifyReady = verifyRuntime.pipe(
    Effect.andThen(assertConfigBeforeInput(client, runtime)),
    Effect.andThen(verifyRuntime),
  );
  const rawRequest = Effect.fn("ScopedCodexAppServer.request")(function* (
    method: string,
    payload: unknown,
  ) {
    const params = object(payload);
    const threadId = params?.threadId;
    if (method === "initialize") {
      const response = yield* client.raw.request(method, {
        clientInfo: { name: "t3-code-scoped", version: "1" },
        capabilities: { experimentalApi: true },
      });
      yield* readInitialize(response, runtime);
      return response;
    }
    if (method === "config/read") {
      const response = yield* client.raw.request(method, {
        cwd: runtime.allowedRoots[0],
        includeLayers: false,
      });
      yield* assertConfig(response, runtime);
      return response;
    }
    if (method === "thread/start") {
      yield* verifyReady;
      const response = yield* client.raw.request(method, {
        ...threadParams(runtime),
        dynamicTools: [],
        ...(params?.ephemeral === true ? { ephemeral: true } : {}),
      });
      const id = yield* assertThread(method, response, runtime);
      owned.add(id);
      attested.add(id);
      return response;
    }
    if (typeof threadId !== "string" || !owned.has(threadId)) return yield* denied(method);
    if (method === "thread/resume") {
      attested.delete(threadId);
      yield* verifyReady;
      const response = yield* client.raw.request(method, {
        ...threadParams(runtime),
        threadId,
        excludeTurns: true,
      });
      yield* assertThread(method, response, runtime, threadId);
      attested.add(threadId);
      return response;
    }
    if (method === "turn/start") {
      if (
        !attested.has(threadId) ||
        !Array.isArray(params?.input) ||
        params.input.some((item: unknown) => object(item)?.type !== "text")
      )
        return yield* denied(method);
      yield* verifyReady;
      return yield* client.raw.request(method, {
        threadId,
        input: params.input,
        cwd: runtime.allowedRoots[0],
        model: runtime.model,
        permissions: PROFILE,
        approvalPolicy: "never",
        approvalsReviewer: "user",
        useSearchMcp: false,
      });
    }
    if (!threadMethods.has(method)) return yield* denied(method);
    if (method === "thread/unsubscribe" || method === "thread/archive") attested.delete(threadId);
    return yield* client.raw.request(method, payload);
  });

  const request = <M extends CodexSchema.ClientRequestMethod>(
    method: M,
    payload: CodexSchema.ClientRequestParamsByMethod[M],
  ) => {
    const responseSchema = CodexSchema.CLIENT_REQUEST_RESPONSES[
      method
    ] as unknown as Schema.Decoder<CodexSchema.ClientRequestResponsesByMethod[M]>;
    return rawRequest(method, payload).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(responseSchema)),
      Effect.catchTags({ SchemaError: () => denied(method) }),
    );
  };
  return {
    ...client,
    raw: {
      ...client.raw,
      request: rawRequest,
      respond: () => denied("respond"),
      respondError: () => denied("respondError"),
    },
    request,
    handleServerRequest: () => Effect.void,
    handleUnknownServerRequest: () => Effect.void,
  };
}

export const open = Effect.fn("ScopedCodexAppServer.open")(function* (
  runtime: ScopedCodexRuntime,
  initialNativeThreadId?: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const digest = yield* Digest.Digest;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const verifyCredential = (file: string) =>
    matchesCredential(file, runtime.authFingerprint).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Digest.Digest, digest),
      Effect.flatMap((matched) => (matched ? Effect.void : denied("credential drift"))),
    );
  const checkRuntime = isCurrent(runtime).pipe(
    Effect.provideService(FileSystem.FileSystem, fs),
    Effect.flatMap((current) => (current ? Effect.void : denied("scope drift"))),
    Effect.andThen(verifyCredential(runtime.authFile)),
  );
  yield* checkRuntime;
  yield* fs.makeDirectory(runtime.homePath, { recursive: true, mode: 0o700 });
  const resolvedHome = yield* fs.realPath(runtime.homePath);
  if (resolvedHome !== runtime.homePath) return yield* denied("initialize");
  const configPath = path.join(runtime.homePath, "config.toml");
  const authPath = path.join(runtime.homePath, "auth.json");
  const configuration = configFile(runtime);
  yield* fs.writeFileString(configPath, configuration, { flag: "wx", mode: 0o600 }).pipe(
    Effect.catchIf(
      (cause) => cause.reason._tag === "AlreadyExists",
      () => Effect.void,
    ),
  );
  if ((yield* fs.readFileString(configPath)) !== configuration) return yield* denied("initialize");
  if (!(yield* fs.exists(authPath))) {
    yield* Effect.gen(function* () {
      const temp = yield* fs.makeTempDirectoryScoped({ directory: runtime.homePath });
      const stagedAuth = path.join(temp, "auth.json");
      const auth = yield* fs.readFile(runtime.authFile);
      yield* fs
        .writeFile(stagedAuth, auth, { flag: "wx", mode: 0o600 })
        .pipe(Effect.ensuring(Effect.sync(() => auth.fill(0))));
      yield* verifyCredential(stagedAuth);
      yield* checkRuntime;
      yield* fs.link(stagedAuth, authPath).pipe(
        Effect.catchIf(
          (cause) => cause.reason._tag === "AlreadyExists",
          () => Effect.void,
        ),
      );
    }).pipe(Effect.scoped);
  }
  yield* checkRuntime;
  yield* verifyCredential(authPath);
  const handle = yield* spawner.spawn(
    ChildProcess.make(runtime.binaryPath, ["app-server", "--strict-config"], {
      cwd: runtime.homePath,
      extendEnv: false,
      env: { HOME: runtime.homePath, CODEX_HOME: runtime.homePath, PATH: TOOL_PATH },
      forceKillAfter: "2 seconds",
    }),
  );
  const context = yield* Layer.build(CodexClient.layerChildProcess(handle));
  const client = yield* Effect.service(CodexClient.CodexAppServerClient).pipe(
    Effect.provide(context),
  );
  const verifyRuntime = checkRuntime.pipe(
    Effect.andThen(verifyCredential(authPath)),
    Effect.onError(() =>
      handle.kill({ killSignal: "SIGTERM", forceKillAfter: "2 seconds" }).pipe(Effect.ignore),
    ),
  );
  return scopedClient(client, runtime, initialNativeThreadId, verifyRuntime);
});

export const attest = Effect.fn("ScopedCodexAppServer.attest")(
  function* (runtime: ScopedCodexRuntime) {
    const client = yield* open(runtime);
    yield* client.request("initialize", {
      clientInfo: { name: "t3-code", version: "1" },
      capabilities: { experimentalApi: true },
    });
    yield* client.notify("initialized", undefined);
    const response = yield* client.raw.request("thread/start", { ephemeral: true });
    yield* assertThread("thread/start", response, runtime);
  },
  Effect.scoped,
  Effect.timeout("15 seconds"),
);
