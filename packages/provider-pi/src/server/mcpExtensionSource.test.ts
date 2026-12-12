// @effect-diagnostics nodeBuiltinImport:off -- Pi extensions run outside Effect; these tests exercise their native filesystem boundary.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeOS from "node:os";
import * as NodeModule from "node:module";
import * as NodeVM from "node:vm";
import { afterAll, assert, describe, it } from "@effect/vitest";
import { PULL_REQUEST_LINKING_INSTRUCTIONS } from "@t3tools/provider-core/server/runtimeInstructions";

import {
  PI_T3_MCP_EXTENSION_SOURCE,
  PI_T3_SERVICE_TIER_COMMAND,
  piRequestMark,
  T3_PI_REQUEST_MARK_DIR_ENV,
  T3_PI_REQUEST_MARK_KEY_ENV,
} from "./mcpExtensionSource.ts";
import { loadMcpBridge } from "./mcpBridge.testkit.ts";

type RequestHook = (
  event: { payload: unknown },
  ctx: {
    model: {
      provider: string;
      id?: string;
      api?: string;
      serviceTiers?: ReadonlyArray<{ id: string }>;
    };
  },
) => Record<string, unknown> | undefined;

type CommandHandler = (args: string) => Promise<void>;

interface SkillCommand {
  readonly name: string;
  readonly source: string;
  readonly sourceInfo: { readonly path: string };
}

type InputHook = (
  event: { text: string; images?: ReadonlyArray<unknown>; source?: string },
  ctx: { ui: { notify: (message: string, level: string) => void } },
) => Promise<{ action: string; text: string; images?: ReadonlyArray<unknown> } | undefined>;

const REQUEST_MARK_KEY = "test-request-mark-key";

interface MarkOptions {
  readonly start?: number;
  readonly end?: number;
  readonly key?: string;
}

async function loadHooks(
  commands: ReadonlyArray<SkillCommand> = [],
  argv: ReadonlyArray<string> = [],
  toolPolicy?: {
    mode: string;
    cwd: string;
    tools: ReadonlyArray<{ name: string; sourceInfo?: { source: string; path: string } }>;
    fs: {
      realpath: (path: string) => Promise<string>;
      lstat: (path: string) => Promise<object>;
      stat: (path: string) => Promise<{
        isFile: () => boolean;
        nlink: number;
        isDirectory: () => boolean;
      }>;
    };
  },
  env: Record<string, string> = { [T3_PI_REQUEST_MARK_KEY_ENV]: REQUEST_MARK_KEY },
  reruns = 0,
) {
  const handlers = new Map<string, unknown>();
  const source = NodeModule.stripTypeScriptTypes(
    PI_T3_MCP_EXTENSION_SOURCE.replace(/^import .*;$/gm, "").replace(
      "export default async function",
      "async function",
    ),
  );
  const run = `[...Array(${reruns})].reduce((run) => run.then(() => t3McpExtension(pi)), t3McpExtension(pi))`;
  await NodeVM.runInNewContext(`${source}\n${run}`, {
    process: {
      env: toolPolicy ? { ...env, T3_PI_RUNTIME_MODE: toolPolicy.mode } : env,
      argv,
      platform: NodePath.sep === "\\" ? "win32" : "posix",
      cwd: () => toolPolicy?.cwd,
    },
    Buffer,
    NodeCrypto,
    NodeFSP: toolPolicy?.fs ?? NodeFSP,
    NodePath,
    stripFrontmatter: (content: string) => content,
    pi: {
      on: (name: string, handler: unknown) => handlers.set(name, handler),
      registerCommand: (name: string, options: { handler: CommandHandler }) =>
        handlers.set(`command:${name}`, options.handler),
      getCommands: () => commands,
      getAllTools: () => toolPolicy?.tools,
    },
  });
  return handlers;
}

describe("Pi orchestration prompt section", () => {
  it.each([
    {
      name: "on Pi builds without prompt sections",
      events: [
        { systemPrompt: "base" },
        { systemPrompt: "base", systemPromptOptions: {} },
        { systemPrompt: "base", systemPromptOptions: { sections: null } },
      ],
    },
  ])("appends guidance $name", async ({ events }) => {
    const bridge = await loadMcpBridge({ browserToolsAvailable: true });
    const hook = bridge.handlers.get("before_agent_start")!;
    for (const event of events) {
      const result = await hook(event, { ui: { notify: assert.fail } });
      assert.isDefined(result);
      assert.isTrue(result!.systemPrompt.startsWith(`${event.systemPrompt}\n\n`));
      assert.include(result!.systemPrompt, "orchestrator_capabilities");
      assert.include(result!.systemPrompt, PULL_REQUEST_LINKING_INSTRUCTIONS);
      assert.include(result!.systemPrompt, "## T3 Code browser");
      const withoutBrowser = await loadMcpBridge();
      assert.notInclude(
        (await withoutBrowser.handlers.get("before_agent_start")!(event, {
          ui: { notify: assert.fail },
        }))!.systemPrompt,
        "## T3 Code browser",
      );
      const sections = {};
      await hook(
        { systemPrompt: "base", systemPromptOptions: { sections } },
        { ui: { notify: assert.fail } },
      );
      assert.include(JSON.stringify(sections), "## T3 Code browser");
    }
  });

  it("sets the guidance section on Pi builds with prompt sections", async () => {
    const bridge = await loadMcpBridge();
    const sections: Record<string, string> = {};
    const result = await bridge.handlers.get("before_agent_start")!(
      { systemPrompt: "base", systemPromptOptions: { sections } },
      { ui: { notify: assert.fail } },
    );
    assert.isUndefined(result);
    assert.include(sections.t3_code_orchestration, "orchestrator_capabilities");
    assert.include(sections.t3_code_orchestration, PULL_REQUEST_LINKING_INSTRUCTIONS);
  });
});

describe("Pi image media types", () => {
  it("relabels a mislabelled image already in history before each model call", async () => {
    const handlers = (await loadHooks()) as Map<
      string,
      (event: {
        messages: ReadonlyArray<unknown>;
      }) => { messages: ReadonlyArray<unknown> } | undefined
    >;
    const png = "iVBORw0KGgoAAAANSUhEUg==";
    const jpeg = "/9j/4AAQSkZJRg==";
    const history = [
      {
        role: "user",
        content: [
          { type: "text", text: "What colours are in this image?" },
          { type: "image", data: png, mimeType: "image/jpeg" },
          { type: "image", data: jpeg, mimeType: "image/jpeg" },
        ],
      },
      { role: "assistant", content: [{ type: "text", text: "Provider error" }] },
      { role: "user", content: [{ type: "text", text: "Say hi." }] },
    ];

    const result = handlers.get("context")!({ messages: history });

    assert.deepEqual(result?.messages, [
      {
        role: "user",
        content: [
          { type: "text", text: "What colours are in this image?" },
          { type: "image", data: png, mimeType: "image/png" },
          { type: "image", data: jpeg, mimeType: "image/jpeg" },
        ],
      },
      history[1],
      history[2],
    ]);
    assert.isUndefined(handlers.get("context")!({ messages: [history[1], history[2]] }));
  });
});

describe("Pi MCP tool results", () => {
  it("returns mixed screenshot blocks and typed script output without repeating structured text", async () => {
    const content = [
      { type: "text", text: "Browser screenshot" },
      { type: "image", data: "AAAA", mimeType: "image/png", _meta: { private: true } },
      { type: "text", text: "Screenshot captured" },
    ] as const;
    const result = { content, structuredContent: { count: 2 }, _meta: { private: true } };
    const bridge = await loadMcpBridge({ modern: true, result });
    const tool = bridge.tools.find((tool) => tool.name === "mcp__t3-code__preview_snapshot")!;
    const output = await tool.execute("snapshot", {});
    assert.deepEqual(output.content, [
      content[0],
      { type: "image", data: "AAAA", mimeType: "image/png" },
      content[2],
    ]);
    assert.deepEqual(output.structuredContent, { content, structuredContent: { count: 2 } });
    assert.deepEqual(tool.outputSchema, {
      type: "object",
      properties: {
        content: { type: "array", items: { type: "object" } },
        structuredContent: { type: "object", properties: { count: { type: "number" } } },
        isError: { type: "boolean" },
        _meta: { type: "object" },
      },
      required: ["content"],
    });
  });

  it.each([true])("preserves image-only results and error status, isError=%s", async (isError) => {
    const image = { type: "image", data: "AAAA", mimeType: "image/png" };
    const result = { content: [image], isError };
    const bridge = await loadMcpBridge({ result });
    const output = await bridge.tools[0]!.execute("image", {});
    assert.deepEqual(output.content[0], image);
    assert.equal(output.content.length, isError ? 2 : 1);
    if (isError) assert.include(output.content[1]?.text ?? "", "returned an error");
    assert.equal(output.isError, isError ? true : undefined);
    assert.deepEqual(output.structuredContent, result);
  });

  it("uses structured output as model text when content is empty", async () => {
    const result = { content: [], structuredContent: { count: 2 } };
    const bridge = await loadMcpBridge({ result });
    const output = await bridge.tools[0]!.execute("structured", {});
    assert.deepEqual(output.content, [{ type: "text", text: '{"count":2}' }]);
    assert.deepEqual(output.structuredContent, result);
  });
});

describe("Pi MCP tool exposure", () => {
  const discoveryContext = {
    model: { api: "anthropic-messages" },
    ui: { notify: () => undefined },
  };

  it("keeps orchestration direct and optional bridge tools discoverable on modern Pi", async () => {
    const bridge = await loadMcpBridge({
      modern: true,
      toolSearchAvailable: true,
      activatesOnRegistration: true,
    });
    await bridge.handlers.get("session_start")!({ systemPrompt: "" }, discoveryContext);
    const start = bridge.handlers.get("before_agent_start");
    assert.isDefined(start);
    const prompt = await start!({ systemPrompt: "Pi system prompt" }, discoveryContext);
    assert.include(prompt?.systemPrompt ?? "", "orchestrator_capabilities");
    assert.equal(bridge.servers.length, 0);
    assert.equal(bridge.tools.length, 8);
    const aliases = [
      "mcp__t3_code__orchestrator_capabilities",
      "mcp__t3_code__delegate_task",
      "mcp__t3_code__task_status",
      "mcp__t3_code__preview_snapshot",
    ];
    const publicDirect = [
      "mcp__t3-code__orchestrator_capabilities",
      "mcp__t3-code__delegate_task",
      "mcp__t3-code__task_status",
    ];
    assert.sameMembers(bridge.getActiveTools(), [
      "read",
      "tool_search",
      ...publicDirect,
      "mcp__t3_code__preview_snapshot",
    ]);
    assert.deepEqual(bridge.declaredTools(), publicDirect);
    assert.deepEqual(
      bridge.tools
        .filter((tool) => tool.name.startsWith("mcp__t3-code__"))
        .map((tool) => [tool.name, tool.exposure]),
      [
        ["mcp__t3-code__orchestrator_capabilities", "direct"],
        ["mcp__t3-code__delegate_task", "direct"],
        ["mcp__t3-code__task_status", "direct"],
        ["mcp__t3-code__preview_snapshot", "deferred"],
      ],
    );
    assert.deepEqual(
      bridge.tools
        .filter((tool) => tool.name.startsWith("mcp__t3_code__"))
        .map((tool) => [tool.name, tool.exposure]),
      aliases.map((name) => [name, "model-only"]),
    );
    const result = await bridge.tools
      .find((tool) => tool.name === "mcp__t3-code__preview_snapshot")!
      .execute("call-1", { depth: 2 });
    assert.equal(result.content[0]?.text, "browser snapshot");
    assert.equal(bridge.requests.at(-1)?.method, "tools/call");
  });

  it("restores gateway declarations after model switches and older tree loadouts without excluded tools", async () => {
    const bridge = await loadMcpBridge({
      modern: true,
      toolSearchAvailable: true,
      allowsTool: (name) => name !== "mcp__t3-code__delegate_task",
      activatesOnRegistration: true,
    });
    const event = { systemPrompt: "" };
    await bridge.handlers.get("session_start")!(event, discoveryContext);
    assert.notInclude(bridge.getActiveTools(), "mcp__t3_code__delegate_task");
    const gatewayContext = { model: { api: "openai-completions" }, ui: { notify: assert.fail } };
    await bridge.handlers.get("model_select")!(event, gatewayContext);
    bridge.restoreActiveTools(["read", "mcp__t3-code__task_status"]);
    await bridge.handlers.get("session_tree")!(event, gatewayContext);
    assert.deepEqual(bridge.getActiveTools(), [
      "read",
      "mcp__t3-code__task_status",
      "tool_search",
      "mcp__t3-code__orchestrator_capabilities",
      "mcp__t3-code__preview_snapshot",
    ]);
    await bridge.handlers.get("model_select")!(event, discoveryContext);
    assert.equal(
      bridge.tools.find((tool) => tool.name === "mcp__t3-code__preview_snapshot")?.exposure,
      "deferred",
    );
    assert.include(bridge.getActiveTools(), "mcp__t3-code__preview_snapshot");
  });

  it("keeps Pi's canonical MCP tool names callable by the model without declaring them twice", async () => {
    const bridge = await loadMcpBridge({
      modern: true,
      toolSearchAvailable: true,
      activatesOnRegistration: true,
    });
    const canonicalNames = [
      "mcp__t3_code__orchestrator_capabilities",
      "mcp__t3_code__delegate_task",
      "mcp__t3_code__task_status",
      "mcp__t3_code__preview_snapshot",
    ];
    const unreachableCanonicalNames = async () => {
      const unreachable: string[] = [];
      for (const name of canonicalNames) {
        const result = await bridge.callModelTool(name, {});
        if (result.isError === true) unreachable.push(name);
      }
      return unreachable;
    };
    const declaredCanonicalNames = () =>
      bridge.declaredTools().filter((name) => name.startsWith("mcp__t3_code__"));
    const event = { systemPrompt: "" };

    await bridge.handlers.get("session_start")!(event, discoveryContext);
    assert.deepEqual(
      await unreachableCanonicalNames(),
      [],
      "model calls to these names fail with Tool not found after session start",
    );
    assert.deepEqual(declaredCanonicalNames(), [], "declared twice after session start");
    assert.equal(bridge.requests.at(-1)?.method, "tools/call");

    bridge.restoreActiveTools([
      "read",
      "mcp__t3-code__orchestrator_capabilities",
      "mcp__t3-code__delegate_task",
      "mcp__t3-code__task_status",
    ]);
    await bridge.handlers.get("session_tree")!(event, discoveryContext);
    assert.deepEqual(
      await unreachableCanonicalNames(),
      [],
      "model calls to these names fail with Tool not found after an older tree loadout",
    );
    assert.deepEqual(declaredCanonicalNames(), [], "declared twice after an older tree loadout");
    assert.isFalse(
      bridge.callableTools().some((name) => name.startsWith("mcp__t3_code__")),
      "aliases duplicate the codemode catalog",
    );

    const requestCount = bridge.requests.length;
    bridge.restoreActiveTools(
      bridge.getActiveTools().filter((name) => name !== "mcp__t3-code__delegate_task"),
    );
    const late = await bridge.callModelTool("mcp__t3_code__delegate_task", {});
    assert.isTrue(late.isError, "an alias runs after its public tool was switched off");
    assert.equal(bridge.requests.length, requestCount);

    bridge.restoreActiveTools(["read", "mcp__t3-code__task_status"]);
    await bridge.handlers.get("session_tree")!(event, discoveryContext);
    assert.deepEqual(
      await unreachableCanonicalNames(),
      ["mcp__t3_code__orchestrator_capabilities", "mcp__t3_code__delegate_task"],
      "an alias stays callable while its direct public tool is off",
    );
  });

  it.each(["legacy Pi", "disabled tool search"])(
    "keeps tool execution available with %s",
    async (mode) => {
      const bridge = await loadMcpBridge({
        modern: mode !== "legacy Pi",
        toolSearchAvailable: mode === "disabled tool search",
        toolSearchDisabled: mode === "disabled tool search",
      });
      if (mode !== "legacy Pi") {
        const start = bridge.handlers.get("session_start");
        await start!({ systemPrompt: "Pi system prompt" }, discoveryContext);
      }
      const publicTools = bridge.tools.filter((tool) => tool.name.startsWith("mcp__t3-code__"));
      assert.equal(publicTools.length, 4);
      assert.isTrue(
        publicTools.every((tool) => tool.exposure === undefined || tool.exposure === "direct"),
      );
      assert.deepEqual(
        bridge.tools
          .filter((tool) => tool.name.startsWith("mcp__t3_code__"))
          .map((tool) => tool.exposure),
        mode === "legacy Pi" ? [] : ["model-only", "model-only", "model-only", "model-only"],
      );
      const tool = bridge.tools.find((tool) => tool.name === "mcp__t3-code__preview_snapshot");
      assert.isDefined(tool);
      const controller = new AbortController();
      const result = await tool!.execute("call-1", { depth: 2 }, controller.signal);
      assert.equal(result.content[0]?.text, "browser snapshot");
      assert.strictEqual(bridge.transports.at(-1)?.signal, controller.signal);
      assert.equal(bridge.transports.at(-1)?.url, "http://fixture.invalid/mcp");
      assert.equal(bridge.transports.at(-1)?.authorization, "Bearer fixture-token");
      assert.deepEqual(JSON.parse(JSON.stringify(bridge.requests.at(-1))), {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "preview_snapshot", arguments: { depth: 2 } },
      });
      assert.isUndefined(tool?.promptSnippet);
      assert.isUndefined(tool?.promptGuidelines);
    },
  );
});

describe("Pi MCP tool schemas", () => {
  it.each([{ type: "object" }])(
    "declares empty properties on object schemas that omit them: %j",
    async (inputSchema) => {
      const bridge = await loadMcpBridge({ inputSchema });
      assert.isAbove(bridge.tools.length, 0);
      for (const tool of bridge.tools) {
        assert.deepEqual(tool.parameters, { type: "object", properties: {} });
      }
    },
  );

  it("records each T3 schema once on Pi, which keeps hidden alias declarations in the transcript", async () => {
    const inputSchema = {
      type: "object",
      properties: { depth: { type: "number", description: "Snapshot depth" } },
      required: ["depth"],
    };
    const bridge = await loadMcpBridge({
      modern: true,
      inputSchema,
      activatesOnRegistration: true,
    });
    await bridge.handlers.get("session_start")!(
      { systemPrompt: "" },
      { model: { api: "openai-completions" }, ui: { notify: assert.fail } },
    );
    const aliases = bridge.tools.filter((tool) => tool.name.startsWith("mcp__t3_code__"));
    assert.isAbove(aliases.length, 0);
    for (const alias of aliases) {
      const label = alias.name.slice("mcp__t3_code__".length);
      const publicTool = bridge.tools.find((tool) => tool.name === "mcp__t3-code__" + label)!;
      assert.deepEqual(publicTool.parameters, inputSchema);
      assert.deepEqual(alias.parameters, { type: "object", properties: {} });
      assert.equal(alias.description, "Same as mcp__t3-code__" + label + ".");
    }
    await bridge.callModelTool("mcp__t3_code__preview_snapshot", { depth: 2 });
    assert.deepEqual(JSON.parse(JSON.stringify(bridge.requests.at(-1))).params, {
      name: "preview_snapshot",
      arguments: { depth: 2 },
    });
  });
});

describe("Pi tool discovery permissions", () => {
  it("auto-accepts only built-in edits with a verified workspace destination", async () => {
    const cwd = NodePath.resolve("fixture-workspace");
    const existing = NodePath.join(cwd, "existing file.ts");
    const unverified = NodePath.join(cwd, "unverified.ts");
    const unresolved = NodePath.join(cwd, "unresolved.ts");
    const outside = NodePath.resolve("fixture-outside", "file.ts");
    const missing = () => Object.assign(new Error("Fixture path missing"), { code: "ENOENT" });
    const tools = [
      { name: "edit", sourceInfo: { source: "builtin", path: "<builtin:edit>" } },
      { name: "write", sourceInfo: { source: "builtin", path: "builtin:write" } },
      { name: "read", sourceInfo: { source: "builtin", path: "builtin:read" } },
    ];
    const handlers = await loadHooks([], [], {
      mode: "auto-accept-edits",
      cwd,
      tools,
      fs: {
        realpath: async (path: string) => {
          if (path === cwd || path === existing) return path;
          if (path === unverified) return outside;
          throw missing();
        },
        lstat: async (path) => {
          if (path === unresolved) return {};
          throw missing();
        },
        stat: async () => ({ isFile: () => true, nlink: 1, isDirectory: () => true }),
      },
    });
    const hook = handlers.get("tool_call") as (
      event: { toolName: string; input: unknown },
      ctx: { cwd: string; ui: { confirm: () => Promise<boolean> } },
    ) => Promise<{ block: true } | undefined>;
    let confirmations = 0;
    const ctx = {
      cwd,
      ui: {
        confirm: async () => {
          confirmations++;
          return false;
        },
      },
    };
    assert.isUndefined(
      await hook({ toolName: "edit", input: { path: "@existing\u00a0file.ts" } }, ctx),
    );
    assert.isUndefined(await hook({ toolName: "write", input: { path: "new/nested.ts" } }, ctx));
    assert.isUndefined(await hook({ toolName: "read", input: { path: existing } }, ctx));
    assert.equal(confirmations, 0);
    assert.isTrue((await hook({ toolName: "edit", input: { path: unverified } }, ctx))?.block);
    assert.isTrue((await hook({ toolName: "write", input: {} }, ctx))?.block);
    assert.isTrue((await hook({ toolName: "write", input: { path: unresolved } }, ctx))?.block);
    tools[0] = { name: "edit", sourceInfo: { source: "local", path: "replacement.ts" } };
    assert.isTrue((await hook({ toolName: "edit", input: { path: existing } }, ctx))?.block);
    assert.equal(confirmations, 4);
  });

  it.each(["approval-required", "auto-accept-edits"])(
    "allows annotated T3 reads in %s while gating mutations and replacements",
    async (runtimeMode) => {
      const bridge = await loadMcpBridge({ modern: true, runtimeMode });
      const hook = bridge.handlers.get("tool_call") as unknown as (
        event: { toolName: string; input: unknown },
        ctx: { ui: { confirm: (title: string) => Promise<boolean> } },
      ) => Promise<{ block: true; reason: string } | undefined>;
      const confirmations: string[] = [];
      const ctx = {
        ui: {
          confirm: async (title: string) => {
            confirmations.push(title);
            return false;
          },
        },
      };
      for (const prefix of ["mcp__t3-code__", "mcp__t3_code__"]) {
        assert.isUndefined(
          await hook({ toolName: prefix + "orchestrator_capabilities", input: {} }, ctx),
        );
        assert.equal(
          (await hook({ toolName: prefix + "delegate_task", input: {} }, ctx))?.block,
          true,
        );
        assert.equal(
          (await hook({ toolName: prefix + "task_status", input: {} }, ctx))?.block,
          true,
        );
      }
      assert.equal(confirmations.length, 4);
      bridge.setBridgeSourcePath("/user/extensions/replacement.ts");
      assert.equal(
        (await hook({ toolName: "mcp__t3-code__orchestrator_capabilities", input: {} }, ctx))
          ?.block,
        true,
      );
      assert.equal(
        (await hook({ toolName: "mcp__other__orchestrator_capabilities", input: {} }, ctx))?.block,
        true,
      );
      assert.equal(confirmations.length, 6);
    },
  );

  it("allows discovery without confirmation and still gates the discovered tool", async () => {
    type ToolCallHook = (
      event: { toolName: string; input: unknown },
      ctx: {
        signal: AbortSignal;
        ui: {
          confirm: (
            title: string,
            detail: string,
            options: { signal: AbortSignal },
          ) => Promise<boolean>;
        };
      },
    ) => Promise<{ block: true; reason: string } | undefined>;
    let toolCall: ToolCallHook | undefined;
    let searchPath = "builtin:tool-search";
    const source = NodeModule.stripTypeScriptTypes(
      PI_T3_MCP_EXTENSION_SOURCE.replace(/^import .*;$/gm, "").replace(
        "export default async function",
        "async function",
      ),
    );
    await NodeVM.runInNewContext(`${source}\nt3McpExtension(pi)`, {
      process: { env: { T3_PI_RUNTIME_MODE: "approval-required" } },
      pi: {
        on: (name: string, handler: ToolCallHook) => {
          if (name === "tool_call") toolCall = handler;
        },
        registerCommand: () => {},
        getAllTools: () => [{ name: "tool_search", sourceInfo: { path: searchPath } }],
      },
    });
    assert.isDefined(toolCall);
    const confirmations: string[] = [];
    const controller = new AbortController();
    const ctx = {
      signal: controller.signal,
      ui: {
        confirm: async (title: string, _detail: string, options: { signal: AbortSignal }) => {
          assert.strictEqual(options.signal, controller.signal);
          confirmations.push(title);
          return false;
        },
      },
    };
    for (const builtinPath of ["builtin:tool-search", "<builtin:tool-search>"]) {
      searchPath = builtinPath;
      assert.isUndefined(
        await toolCall!({ toolName: "tool_search", input: { query: "preview_snapshot" } }, ctx),
      );
    }
    assert.equal(confirmations.length, 0);
    const result = await toolCall!({ toolName: "mcp__t3-code__preview_snapshot", input: {} }, ctx);
    assert.equal(result?.block, true);
    assert.deepEqual(confirmations, ["Allow mcp__t3-code__preview_snapshot?"]);

    searchPath = "/extensions/custom-search.ts";
    const replaced = await toolCall!({ toolName: "tool_search", input: {} }, ctx);
    assert.equal(replaced?.block, true);
    assert.equal(confirmations.at(-1), "Allow tool_search?");
  });

  it("gives long inputs that differ past the shown text different confirmation details", async () => {
    const bridge = await loadMcpBridge({ runtimeMode: "approval-required" });
    const hook = bridge.handlers.get("tool_call") as unknown as (
      event: { toolName: string; input: unknown },
      ctx: { ui: { confirm: (title: string, detail: string) => Promise<boolean> } },
    ) => Promise<{ block: true; reason: string } | undefined>;
    const details: string[] = [];
    const ctx = {
      ui: {
        confirm: async (_title: string, detail: string) => {
          details.push(detail);
          return true;
        },
      },
    };
    const filler = "a".repeat(4_100);
    await hook({ toolName: "bash", input: { command: filler + "\necho one" } }, ctx);
    await hook({ toolName: "bash", input: { command: filler + "\necho two" } }, ctx);
    await hook({ toolName: "bash", input: { command: "ls" } }, ctx);
    const [first, second, short] = details;
    assert.equal(first!.slice(0, 4_000), second!.slice(0, 4_000));
    assert.notEqual(first, second);
    assert.match(first!, /\n\.\.\. \d+ more characters not shown \(sha256 [0-9a-f]{64}\)$/);
    assert.equal(short, JSON.stringify({ command: "ls" }, null, 2));
  });
});

async function loadRequestHook() {
  const handlers = new Map<string, RequestHook>();
  const commands = new Map<string, CommandHandler>();
  const source = NodeModule.stripTypeScriptTypes(
    PI_T3_MCP_EXTENSION_SOURCE.replace(/^import .*;$/gm, "").replace(
      "export default async function",
      "async function",
    ),
  );
  await NodeVM.runInNewContext(`${source}\nt3McpExtension(pi)`, {
    process: { env: {} },
    pi: {
      on: (name: string, handler: RequestHook) => handlers.set(name, handler),
      registerCommand: (name: string, options: { handler: CommandHandler }) =>
        commands.set(name, options.handler),
    },
  });
  const hook = handlers.get("before_provider_request");
  const setServiceTier = commands.get(PI_T3_SERVICE_TIER_COMMAND);
  assert.isDefined(hook);
  assert.isDefined(setServiceTier);
  return Object.assign(hook!, { setServiceTier: setServiceTier! });
}

describe("Pi service tier", () => {
  it("sends only a tier the active model advertises, until Standard clears it", async () => {
    const hook = await loadRequestHook();
    const sol = {
      provider: "columbia-codex",
      serviceTiers: [{ id: "priority" }, { id: "ultrafast" }],
    };
    const payload = { model: "gpt-6.1-sol", reasoning: { effort: "high" } };
    assert.isUndefined(hook({ payload }, { model: sol }));

    await hook.setServiceTier("priority");
    assert.deepEqual(hook({ payload }, { model: sol }), { ...payload, service_tier: "priority" });

    await hook.setServiceTier("ultrafast");
    assert.equal(hook({ payload }, { model: sol })?.service_tier, "ultrafast");
    const fastOnly = { provider: "columbia-codex", serviceTiers: [{ id: "priority" }] };
    assert.isUndefined(hook({ payload }, { model: fastOnly }));
    assert.isUndefined(hook({ payload }, { model: { provider: "anthropic" } }));

    await hook.setServiceTier("fast");
    const opus = { provider: "anthropic", id: "claude-opus-5-5", api: "anthropic-messages" };
    assert.deepEqual(hook({ payload }, { model: opus }), { ...payload, speed: "fast" });
    assert.isUndefined(hook({ payload }, { model: { ...opus, serviceTiers: [] } }));
    assert.isUndefined(
      hook({ payload }, { model: { ...opus, serviceTiers: [{ id: "priority" }] } }),
    );
    const sonnet = { provider: "anthropic", id: "claude-sonnet-4", api: "anthropic-messages" };
    assert.isUndefined(hook({ payload }, { model: sonnet }));
    const advertisedFast = { ...sonnet, serviceTiers: [{ id: "fast" }] };
    assert.deepEqual(hook({ payload }, { model: advertisedFast }), { ...payload, speed: "fast" });

    await hook.setServiceTier("");
    assert.isUndefined(hook({ payload }, { model: sol }));
    assert.isUndefined(hook({ payload }, { model: opus }));
  });
});

describe("Pi upstream output-budget workaround", () => {
  it.each(["max_tokens"])("caps %s without changing the conversation or tools", async (key) => {
    const hook = await loadRequestHook();
    const payload = {
      model: "moonshotai/kimi-k2.6",
      messages: [{ role: "user", content: "hello" }],
      tools: [{ type: "function", function: { name: "read" } }],
      [key]: 231_969,
    };
    const result = hook({ payload }, { model: { provider: "openrouter" } });
    assert.equal(result?.[key], 32_768);
    assert.strictEqual(result?.messages, payload.messages);
    assert.strictEqual(result?.tools, payload.tools);
    assert.equal(result?.model, payload.model);
    assert.equal(payload[key], 231_969);
  });
});

const markDirs: Array<string> = [];
afterAll(() =>
  Promise.all(markDirs.map((dir) => NodeFSP.rm(dir, { recursive: true, force: true }))),
);

async function loadInputHook(
  commands: ReadonlyArray<SkillCommand>,
  options: { readonly env?: Record<string, string>; readonly reruns?: number } = {},
) {
  const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "pi-request-marks-"));
  markDirs.push(dir);
  const env = options.env ?? {
    [T3_PI_REQUEST_MARK_KEY_ENV]: REQUEST_MARK_KEY,
    [T3_PI_REQUEST_MARK_DIR_ENV]: dir,
  };
  const handlers = await loadHooks(commands, [], undefined, env, options.reruns);
  const hook = handlers.get("input") as InputHook | undefined;
  assert.isDefined(hook);
  const raw: InputHook = (event, ctx) => hook({ source: "rpc", ...event }, ctx);
  const mark = (text: string, bounds: MarkOptions = {}, contents?: string) => {
    const signed = piRequestMark(bounds.key ?? REQUEST_MARK_KEY, text, bounds.start, bounds.end);
    return NodeFSP.writeFile(NodePath.join(dir, signed.fileName), contents ?? signed.contents);
  };
  const marked = async (
    event: Parameters<InputHook>[0],
    ctx: Parameters<InputHook>[1],
    bounds: Omit<MarkOptions, "key"> = {},
  ) => {
    await mark(event.text, bounds);
    return raw(event, ctx);
  };
  return Object.assign(marked, { raw, mark, env });
}

describe("Pi skill references", () => {
  it.each(["$", "/"])(
    "loads every %s skill once while preserving inline prose, whitespace, and images",
    async (prefix) => {
      const directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "pi-skill-mentions-"));
      try {
        const alpha = NodePath.join(directory, "alpha.md");
        const beta = NodePath.join(directory, "beta.md");
        await NodeFSP.writeFile(alpha, "ALPHA_INSTRUCTIONS");
        await NodeFSP.writeFile(beta, "BETA_INSTRUCTIONS");
        const hook = await loadInputHook([
          { name: "skill:alpha", source: "skill", sourceInfo: { path: alpha } },
          { name: "skill:beta", source: "skill", sourceInfo: { path: beta } },
        ]);
        const text = `Please use the ${prefix}alpha philosophy，${prefix}beta。 And ${prefix}alpha.\n\`\`\`ts\n  const x = 1;\n\`\`\``;
        const images = [{ type: "image", data: "fixture" }];
        const result = await hook({ text, images }, { ui: { notify: assert.fail } });
        assert.equal(result?.action, "transform");
        assert.isTrue(result?.text.startsWith(text + "\n\n"));
        assert.equal(result?.text.split("ALPHA_INSTRUCTIONS").length, 2);
        assert.equal(result?.text.split("BETA_INSTRUCTIONS").length, 2);
        assert.include(result?.text ?? "", `References are relative to ${directory}.`);
        assert.strictEqual(result?.images, images);
      } finally {
        await NodeFSP.rm(directory, { recursive: true });
      }
    },
  );

  it("leaves unknown references and native skill commands for Pi", async () => {
    const hook = await loadInputHook([
      { name: "skill:alpha", source: "skill", sourceInfo: { path: "/unused" } },
    ]);
    for (const text of [
      "Explain $HOME",
      "/skill:alpha use $alpha",
      "Hello",
      "$missing",
      "Use ($alpha)",
      "Use the formula $alpha$ here.",
    ]) {
      assert.isUndefined(await hook({ text }, { ui: { notify: assert.fail } }));
    }
  });

  it("ignores skills inside Markdown code and preserves leading built-in commands", async () => {
    const directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "pi-skill-guards-"));
    try {
      const alpha = NodePath.join(directory, "alpha.md");
      const goal = NodePath.join(directory, "goal.md");
      await NodeFSP.writeFile(alpha, "ALPHA_BODY");
      await NodeFSP.writeFile(goal, "GOAL_BODY");
      const hook = await loadInputHook([
        { name: "skill:alpha", source: "skill", sourceInfo: { path: alpha } },
        { name: "skill:goal", source: "skill", sourceInfo: { path: goal } },
        { name: "custom", source: "builtin", sourceInfo: { path: "/builtin" } },
      ]);

      for (const text of [
        "```md\n/alpha\n$goal\n```",
        "Explain this example:\n```\n/alpha",
        "- ```md\n  /alpha\n  ```",
        "   ```\n      ```\n/alpha",
        "```\n> ```\n/alpha",
        "- ```\n  x\n```\n/alpha",
        "> ```\n> x\n```\n/alpha\n> ```\nUse /goal",
        "1.  item\n    ```\n    /alpha\n    ```",
        "* * *\n  ```\n  x\n     ```\nUse /goal",
        "Pasted:\n```\nnotes\n\nUser message:\n/alpha",
        "paragraph\n2. ```\n\n   ```\n/alpha\n   ```",
        "Keep ` /alpha ` and `$goal` as code",
        "/compact focus on /alpha",
        "  \n/goal implement now",
        "/custom /alpha",
      ]) {
        assert.isUndefined(await hook({ text }, { ui: { notify: assert.fail } }));
      }

      for (const inline of [
        "Use /goal",
        "$goal",
        "- ```js\n  const x = 1;\n  ```\n\nUse /goal",
        "> ```\n> /alpha\n> ```\n\nUse /goal",
        "  ```\n  /alpha\n   ```\n\nUse /goal",
        "1.  item\n    ```\n    /alpha\n    ```\n\nUse /goal",
        "  ```\n  sample\n```\n\nUse /goal",
      ]) {
        const result = await hook({ text: inline }, { ui: { notify: assert.fail } });
        assert.equal(result?.action, "transform");
        assert.include(result?.text ?? "", "GOAL_BODY");
      }

      const html = await hook(
        { text: "<div>\n```\n\n/goal\n```\n/alpha" },
        { ui: { notify: assert.fail } },
      );
      assert.include(html?.text ?? "", "GOAL_BODY");
      assert.notInclude(html?.text ?? "", "ALPHA_BODY");
    } finally {
      await NodeFSP.rm(directory, { recursive: true });
    }
  });
  it("loads skills only with T3's signed mark for that exact prompt", async () => {
    const directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "pi-skill-marks-"));
    try {
      const alpha = NodePath.join(directory, "alpha.md");
      const goal = NodePath.join(directory, "goal.md");
      await NodeFSP.writeFile(alpha, "ALPHA_BODY");
      await NodeFSP.writeFile(goal, "GOAL_BODY");
      const skills = [
        { name: "skill:alpha", source: "skill", sourceInfo: { path: alpha } },
        { name: "skill:goal", source: "skill", sourceInfo: { path: goal } },
      ];
      const hook = await loadInputHook(skills);
      const ctx = { ui: { notify: assert.fail } };

      const history = "Earlier turn:\n```ts\nconst cut = 1;\n\nUser message:\n";
      const text = `${history}Use /goal`;
      assert.isUndefined(await hook({ text }, ctx));
      assert.include(
        (await hook({ text }, ctx, { start: history.length }))?.text ?? "",
        "GOAL_BODY",
      );
      const mentioned = "Earlier turn: use /alpha\n\nUser message:\n";
      assert.isUndefined(
        await hook({ text: `${mentioned}Thanks` }, ctx, { start: mentioned.length }),
      );

      const request = "Use /alpha";
      const noted = `${request}\n\nAttached window: "Open /goal"`;
      const fromRequest = await hook({ text: noted }, ctx, { end: request.length });
      assert.include(fromRequest?.text ?? "", "ALPHA_BODY");
      assert.notInclude(fromRequest?.text ?? "", "GOAL_BODY");
      assert.include((await hook.raw({ text: noted }, ctx))?.text ?? "", "ALPHA_BODY");

      assert.isUndefined(await hook.raw({ text: "Use /goal" }, ctx));
      const stretched = JSON.parse(
        piRequestMark(REQUEST_MARK_KEY, noted, 0, request.length).contents,
      ) as { end: number };
      stretched.end = noted.length;
      for (const [target, contents] of [
        ["Use /goal", piRequestMark("another-key", "Use /goal").contents],
        ["Use /goal", piRequestMark(REQUEST_MARK_KEY, "Use /goal!").contents],
        ["Use /goal", "not json"],
        [noted, JSON.stringify(stretched)],
      ] as const) {
        await hook.mark(target, {}, contents);
        assert.isUndefined(await hook.raw({ text: target }, ctx));
      }

      await hook.mark("First /alpha");
      await hook.mark("Second /goal");
      assert.include((await hook.raw({ text: "Second /goal" }, ctx))?.text ?? "", "GOAL_BODY");
      const first = await hook.raw({ text: "First /alpha" }, ctx);
      assert.include(first?.text ?? "", "ALPHA_BODY");
      assert.notInclude(first?.text ?? "", "GOAL_BODY");

      await hook.mark("Use /goal");
      assert.isUndefined(await hook.raw({ text: "Use /goal", source: "extension" }, ctx));
      assert.include((await hook.raw({ text: "Use /goal" }, ctx))?.text ?? "", "GOAL_BODY");

      const keyless = await loadInputHook(skills, { env: {} });
      assert.isUndefined(await keyless({ text: "Use /goal" }, ctx));

      const rerun = await loadInputHook(skills, { reruns: 1 });
      assert.notProperty(rerun.env, T3_PI_REQUEST_MARK_KEY_ENV);
      assert.notProperty(rerun.env, T3_PI_REQUEST_MARK_DIR_ENV);
      assert.include((await rerun({ text: "Use /goal" }, ctx))?.text ?? "", "GOAL_BODY");
    } finally {
      await NodeFSP.rm(directory, { recursive: true });
    }
  });
});
