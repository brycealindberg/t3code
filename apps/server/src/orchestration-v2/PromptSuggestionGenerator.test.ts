import {
  DEFAULT_SERVER_SETTINGS,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  type ChatAttachment,
  type ModelSelection,
  type OrchestrationV2ConversationMessage,
  type ServerProvider,
  type ServerProviderModel,
  type ServerSettings,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  extractRecentSuggestionContext,
  NATIVE_PROMPT_SUGGESTION_DRIVERS,
  sanitizePromptSuggestion,
  selectPromptSuggestionModel,
} from "./PromptSuggestionGenerator.ts";

const NOW_MS = Date.parse("2026-12-11T12:00:00.000Z");
const NOW_UTC = DateTime.makeUnsafe(NOW_MS);
const PROJECT_ID = ProjectId.make("project-1");
const THREAD_ID = ThreadId.make("thread-1");

function makeModel(
  slug: string,
  overrides: Partial<ServerProviderModel> = {},
): ServerProviderModel {
  return {
    slug,
    name: slug,
    isCustom: false,
    capabilities: null,
    ...overrides,
  };
}

function makeThinkingModel(
  slug: string,
  levels: ReadonlyArray<string>,
  overrides: Partial<ServerProviderModel> = {},
): ServerProviderModel {
  return makeModel(slug, {
    capabilities: {
      optionDescriptors: [
        {
          id: "thought_level",
          label: "Thinking Level",
          type: "select",
          role: "reasoning",
          options: levels.map((level) => ({ id: level, label: level })),
        },
      ],
    },
    ...overrides,
  });
}

function makeProvider(driver: string, overrides: Partial<ServerProvider> = {}): ServerProvider {
  const instanceId = ProviderInstanceId.make(driver);
  return {
    instanceId,
    driver: ProviderDriverKind.make(driver),
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-12-11T12:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
    ...overrides,
  };
}

function makeSettings(overrides: Partial<ServerSettings> = {}): ServerSettings {
  return {
    ...DEFAULT_SERVER_SETTINGS,
    providerInstances: {
      [ProviderInstanceId.make("antigravity")]: {
        driver: ProviderDriverKind.make("antigravity"),
        enabled: true,
        config: {},
      },
      [ProviderInstanceId.make("cursor")]: {
        driver: ProviderDriverKind.make("cursor"),
        enabled: true,
        config: {},
      },
    },
    ...overrides,
  };
}

function makeMessage(
  index: number,
  role: OrchestrationV2ConversationMessage["role"],
  text: string,
  overrides: Partial<OrchestrationV2ConversationMessage> = {},
): OrchestrationV2ConversationMessage {
  return {
    id: MessageId.make(`msg-${index}`),
    threadId: THREAD_ID,
    runId: null,
    nodeId: null,
    role,
    text,
    attachments: [],
    streaming: false,
    createdAt: NOW_UTC,
    updatedAt: NOW_UTC,
    createdBy: role === "user" ? "user" : "agent",
    creationSource: "web",
    ...overrides,
  };
}

describe("NATIVE_PROMPT_SUGGESTION_DRIVERS", () => {
  it("contains only claudeAgent and codex", () => {
    expect(NATIVE_PROMPT_SUGGESTION_DRIVERS.has("claudeAgent")).toBe(true);
    expect(NATIVE_PROMPT_SUGGESTION_DRIVERS.has("codex")).toBe(true);
    expect(NATIVE_PROMPT_SUGGESTION_DRIVERS.has("antigravity")).toBe(false);
    expect(NATIVE_PROMPT_SUGGESTION_DRIVERS.has("cursor")).toBe(false);
    expect(NATIVE_PROMPT_SUGGESTION_DRIVERS.has("pi")).toBe(false);
    expect(NATIVE_PROMPT_SUGGESTION_DRIVERS.has("opencode")).toBe(false);
  });
});

describe("selectPromptSuggestionModel", () => {
  const antigravityId = ProviderInstanceId.make("antigravity");
  const codexId = ProviderInstanceId.make("codex");
  const cursorId = ProviderInstanceId.make("cursor");

  it("prefers an enabled textGenerator configured in textGenerationModelSelection", () => {
    const generatorId = ProviderInstanceId.make("openrouter");
    const selection: ModelSelection = { instanceId: generatorId, model: "openai/gpt-4o-mini" };
    const settings = makeSettings({
      textGenerationModelSelection: selection,
      textGenerators: {
        [generatorId]: {
          kind: "openaiCompatible",
          baseUrl: "https://openrouter.ai/api/v1",
          apiKey: "secret",
          enabled: true,
        },
      },
    });

    expect(
      selectPromptSuggestionModel({
        settings,
        providers: [],
        threadModelSelection: { instanceId: antigravityId, model: "gemini-4-neon" },
        projectId: PROJECT_ID,
        nowMs: NOW_MS,
      }),
    ).toEqual(selection);
  });

  it("skips a disabled textGenerator and falls back to the thread provider", () => {
    const generatorId = ProviderInstanceId.make("openrouter");
    const settings = makeSettings({
      textGenerationModelSelection: { instanceId: generatorId, model: "openai/gpt-4o-mini" },
      textGenerators: {
        [generatorId]: {
          kind: "openaiCompatible",
          baseUrl: "https://openrouter.ai/api/v1",
          apiKey: "secret",
          enabled: false,
        },
      },
    });

    expect(
      selectPromptSuggestionModel({
        settings,
        providers: [
          makeProvider("antigravity", {
            models: [makeThinkingModel("gemini-4-hydrogen", ["low", "high"])],
          }),
        ],
        threadModelSelection: { instanceId: antigravityId, model: "t3-antigravity-orchestrator" },
        projectId: PROJECT_ID,
        nowMs: NOW_MS,
      }),
    ).toEqual({
      instanceId: antigravityId,
      model: "gemini-4-hydrogen",
      options: [{ id: "thought_level", value: "low" }],
    });
  });

  it("uses ready textGenerationModelSelection provider and adds thought_level=low for antigravity", () => {
    const settings = makeSettings({
      textGenerationModelSelection: { instanceId: antigravityId, model: "gemini-4-neon" },
    });

    expect(
      selectPromptSuggestionModel({
        settings,
        providers: [
          makeProvider("antigravity", {
            models: [makeThinkingModel("gemini-4-neon", ["low", "medium", "high"])],
          }),
        ],
        threadModelSelection: { instanceId: antigravityId, model: "gemini-4-hydrogen" },
        projectId: PROJECT_ID,
        nowMs: NOW_MS,
      }),
    ).toEqual({
      instanceId: antigravityId,
      model: "gemini-4-neon",
      options: [{ id: "thought_level", value: "low" }],
    });
  });

  it("preserves explicit thought_level on antigravity textGenerationModelSelection", () => {
    const settings = makeSettings({
      textGenerationModelSelection: {
        instanceId: antigravityId,
        model: "gemini-4-neon",
        options: [{ id: "thought_level", value: "medium" }],
      },
    });

    expect(
      selectPromptSuggestionModel({
        settings,
        providers: [
          makeProvider("antigravity", {
            models: [makeThinkingModel("gemini-4-neon", ["low", "medium", "high"])],
          }),
        ],
        threadModelSelection: { instanceId: antigravityId, model: "gemini-4-neon" },
        projectId: PROJECT_ID,
        nowMs: NOW_MS,
      }),
    ).toEqual(settings.textGenerationModelSelection);
  });

  it("rejects orchestrator models in textGenerationModelSelection and picks fastest standalone antigravity model", () => {
    const settings = makeSettings({
      textGenerationModelSelection: {
        instanceId: antigravityId,
        model: "t3-antigravity-orchestrator",
      },
    });

    expect(
      selectPromptSuggestionModel({
        settings,
        providers: [
          makeProvider("antigravity", {
            models: [
              makeModel("t3-antigravity-orchestrator"),
              makeModel("gemini-pro-orchestrator-neon"),
              makeThinkingModel("gemini-4-neon", ["low", "high"]),
              makeThinkingModel("gemini-4-hydrogen", ["low", "high"]),
            ],
          }),
        ],
        threadModelSelection: { instanceId: antigravityId, model: "t3-antigravity-orchestrator" },
        projectId: PROJECT_ID,
        nowMs: NOW_MS,
      }),
    ).toEqual({
      instanceId: antigravityId,
      model: "gemini-4-hydrogen",
      options: [{ id: "thought_level", value: "low" }],
    });
  });

  it("prefers gemini-4-neon then first non-orchestrator standalone model when hydrogen is missing or unsupported", () => {
    const settings = makeSettings({
      textGenerationModelSelection: { instanceId: codexId, model: "gpt-6-luna" },
    });
    const providers = [
      makeProvider("codex", { installed: false, status: "error" }),
      makeProvider("antigravity", {
        models: [
          makeModel("gemini-4-hydrogen", { supportsTextGeneration: false }),
          makeModel("gemini-pro-orchestrator"),
          makeThinkingModel("gemini-4-neon", ["medium", "high"]),
        ],
      }),
    ];

    expect(
      selectPromptSuggestionModel({
        settings,
        providers,
        threadModelSelection: { instanceId: antigravityId, model: "gemini-pro-orchestrator" },
        projectId: PROJECT_ID,
        nowMs: NOW_MS,
      }),
    ).toEqual({
      instanceId: antigravityId,
      model: "gemini-4-neon",
    });

    expect(
      selectPromptSuggestionModel({
        settings,
        providers: [
          providers[0]!,
          makeProvider("antigravity", {
            models: [
              makeModel("t3-antigravity-orchestrator"),
              makeThinkingModel("claude-sonnet-4-6", ["low", "high"]),
            ],
          }),
        ],
        threadModelSelection: { instanceId: antigravityId, model: "t3-antigravity-orchestrator" },
        projectId: PROJECT_ID,
        nowMs: NOW_MS,
      }),
    ).toEqual({
      instanceId: antigravityId,
      model: "claude-sonnet-4-6",
      options: [{ id: "thought_level", value: "low" }],
    });
  });

  it("uses threadModelSelection.model for other non-native drivers when ready and text-gen capable", () => {
    const settings = makeSettings({
      textGenerationModelSelection: { instanceId: codexId, model: "gpt-6-luna" },
    });

    expect(
      selectPromptSuggestionModel({
        settings,
        providers: [
          makeProvider("codex", { status: "warning", auth: { status: "unauthenticated" } }),
          makeProvider("cursor", {
            models: [makeModel("composer-2.5")],
          }),
        ],
        threadModelSelection: {
          instanceId: cursorId,
          model: "composer-2.5",
          options: [{ id: "fastMode", value: true }],
        },
        projectId: PROJECT_ID,
        nowMs: NOW_MS,
      }),
    ).toEqual({
      instanceId: cursorId,
      model: "composer-2.5",
    });
  });

  it("respects project overrides, usage exhaustion, and falls back via fallbackTextGenerationModelSelection", () => {
    const claudeId = ProviderInstanceId.make("claudeAgent");
    const settings = makeSettings({
      textGenerationModelSelection: { instanceId: codexId, model: "gpt-6-luna" },
      projectSettingsOverrides: {
        [PROJECT_ID]: {
          providerInstances: {
            [antigravityId]: { enabled: false },
          },
        },
      },
    });

    const result = selectPromptSuggestionModel({
      settings,
      providers: [
        makeProvider("codex", {
          usageLimits: {
            checkedAt: "2026-12-11T12:00:00.000Z",
            windows: [
              {
                id: "session",
                kind: "session",
                label: "Session",
                usedPercent: 100,
                resetsAt: "2026-12-11T13:00:00.000Z",
              },
            ],
          },
        }),
        makeProvider("antigravity", {
          models: [makeModel("gemini-4-hydrogen")],
        }),
        makeProvider("claudeAgent", {
          models: [makeModel("claude-haiku-5-5")],
        }),
      ],
      threadModelSelection: { instanceId: antigravityId, model: "gemini-4-hydrogen" },
      projectId: PROJECT_ID,
      nowMs: NOW_MS,
    });

    expect(result).toEqual({
      instanceId: claudeId,
      model: "claude-haiku-5-5",
    });
  });

  it("returns undefined when no provider is eligible", () => {
    const settings = makeSettings({
      textGenerationModelSelection: { instanceId: codexId, model: "gpt-6-luna" },
      providerInstances: {},
    });

    expect(
      selectPromptSuggestionModel({
        settings,
        providers: [
          makeProvider("codex", { enabled: false, status: "disabled" }),
          makeProvider("antigravity", {
            models: [makeModel("t3-antigravity-orchestrator")],
          }),
        ],
        threadModelSelection: { instanceId: antigravityId, model: "t3-antigravity-orchestrator" },
        projectId: PROJECT_ID,
        nowMs: NOW_MS,
      }),
    ).toBeUndefined();
  });
});

describe("extractRecentSuggestionContext", () => {
  it("filters system and empty messages, keeps last 6, and captures lastUserMessage attachments", () => {
    const attachment: ChatAttachment = {
      type: "image",
      id: "att-1",
      name: "screenshot.png",
      mimeType: "image/png",
      sizeBytes: 128,
    };

    const result = extractRecentSuggestionContext({
      messages: [
        makeMessage(1, "user", "First user"),
        makeMessage(2, "assistant", "First assistant"),
        makeMessage(3, "system", "System event"),
        makeMessage(4, "user", "Second user", { attachments: [attachment] }),
        makeMessage(5, "assistant", "Second assistant"),
        makeMessage(6, "user", "Third user"),
        makeMessage(7, "assistant", "Third assistant"),
        makeMessage(8, "user", "  Fourth user  "),
        makeMessage(9, "assistant", "   ", { streaming: true }),
        makeMessage(10, "assistant", "Fourth assistant"),
      ],
    });

    expect(result.recentMessages).toEqual([
      { role: "user", text: "Second user" },
      { role: "assistant", text: "Second assistant" },
      { role: "user", text: "Third user" },
      { role: "assistant", text: "Third assistant" },
      { role: "user", text: "Fourth user" },
      { role: "assistant", text: "Fourth assistant" },
    ]);
    expect(result.lastUserMessage).toEqual({
      text: "Fourth user",
      hasAttachments: false,
    });
  });

  it("records hasAttachments=true when the last user message has attachments", () => {
    const attachment: ChatAttachment = {
      type: "image",
      id: "att-2",
      name: "bug.png",
      mimeType: "image/png",
      sizeBytes: 64,
    };

    const result = extractRecentSuggestionContext({
      messages: [
        makeMessage(1, "user", "Fix this UI", { attachments: [attachment] }),
        makeMessage(2, "assistant", "I updated the spacing."),
      ],
    });

    expect(result.lastUserMessage).toEqual({
      text: "Fix this UI",
      hasAttachments: true,
    });
  });

  it("orders messages chronologically by createdAt when older wake messages sort after assistant replies", () => {
    const at = (seconds: number) => DateTime.makeUnsafe(NOW_MS + seconds * 1_000);
    const attachment: ChatAttachment = {
      type: "image",
      id: "att-3",
      name: "latest.png",
      mimeType: "image/png",
      sizeBytes: 32,
    };

    const result = extractRecentSuggestionContext({
      messages: [
        makeMessage(10, "user", "Ship the fix", {
          createdAt: at(100),
          updatedAt: at(100),
          attachments: [attachment],
        }),
        makeMessage(11, "assistant", "PR #21 is merged and staged.", {
          createdAt: at(120),
          updatedAt: at(120),
        }),
        ...Array.from({ length: 7 }, (_, offset) =>
          makeMessage(offset + 1, "user", `Monitor wake ${offset + 1}`, {
            createdAt: at(offset * 10),
            updatedAt: at(offset * 10),
          }),
        ),
      ],
    });

    expect(result.recentMessages).toEqual([
      { role: "user", text: "Monitor wake 4" },
      { role: "user", text: "Monitor wake 5" },
      { role: "user", text: "Monitor wake 6" },
      { role: "user", text: "Monitor wake 7" },
      { role: "user", text: "Ship the fix" },
      { role: "assistant", text: "PR #21 is merged and staged." },
    ]);
    expect(result.lastUserMessage).toEqual({
      text: "Ship the fix",
      hasAttachments: true,
    });
  });
});

describe("sanitizePromptSuggestion", () => {
  it("normalizes whitespace and strips wrapping quotes and backticks", () => {
    expect(sanitizePromptSuggestion('  "Run\n  the   unit tests"  ', undefined)).toBe(
      "Run the unit tests",
    );
    expect(sanitizePromptSuggestion("`Check git status`", undefined)).toBe("Check git status");
    expect(sanitizePromptSuggestion("'Deploy to staging'", undefined)).toBe("Deploy to staging");
  });

  it("rejects empty, overlong, delegated task, and attachment-repeating suggestions", () => {
    expect(sanitizePromptSuggestion("   \n  ", undefined)).toBeNull();
    expect(sanitizePromptSuggestion('""', undefined)).toBeNull();
    expect(sanitizePromptSuggestion("a".repeat(161), undefined)).toBeNull();
    expect(sanitizePromptSuggestion("a".repeat(160), undefined)).toBe("a".repeat(160));
    expect(sanitizePromptSuggestion("Delegated task finished: review", undefined)).toBeNull();
    expect(
      sanitizePromptSuggestion("fix this ui", { text: "Fix this UI", hasAttachments: true }),
    ).toBeNull();
    expect(
      sanitizePromptSuggestion("fix this ui", { text: "Fix this UI", hasAttachments: false }),
    ).toBe("fix this ui");
  });
});
