import { describe, expect, it } from "vite-plus/test";
import {
  ANTIGRAVITY_CUSTOM_ORCHESTRATOR_MODEL,
  ANTIGRAVITY_ORCHESTRATOR_EXECUTOR_EFFORT_OPTION,
  ANTIGRAVITY_ORCHESTRATOR_EXECUTOR_MODEL_OPTION,
  ANTIGRAVITY_ORCHESTRATOR_PLANNER_EFFORT_OPTION,
  ANTIGRAVITY_ORCHESTRATOR_PLANNER_MODEL_OPTION,
  ProviderInstanceId,
  type ModelCapabilities,
  type ProviderOptionDescriptor,
} from "@t3tools/contracts";

import {
  applyClaudePromptEffortPrefix,
  buildExplicitProviderOptionSelectionsFromDescriptors,
  createModelCapabilities,
  createModelSelection,
  getProviderOptionDescriptors,
  isAntigravityBuiltInOrchestratorModel,
  isAntigravityOrchestratorModel,
  readCustomModelEntries,
  resolveAntigravityOrchestratorConfig,
  resolveAntigravityOrchestratorOptionDescriptors,
  modelSelectionsEqual,
  pickModelSelection,
  withImplicitFastModeDefault,
} from "./model.ts";

const codexCaps: ModelCapabilities = createModelCapabilities({
  optionDescriptors: [
    {
      id: "reasoningEffort",
      label: "Reasoning",
      type: "select",
      options: [
        { id: "xhigh", label: "Extra High" },
        { id: "high", label: "High", isDefault: true },
      ],
      currentValue: "high",
    },
    {
      id: "fastMode",
      label: "Fast Mode",
      type: "boolean",
    },
  ],
});

describe("descriptor helpers", () => {
  it("builds dispatch options only from explicit selections", () => {
    const descriptors = getProviderOptionDescriptors({
      caps: codexCaps,
      selections: [{ id: "fastMode", value: true }],
    });

    expect(buildExplicitProviderOptionSelectionsFromDescriptors(descriptors, undefined)).toBe(
      undefined,
    );
    expect(
      buildExplicitProviderOptionSelectionsFromDescriptors(descriptors, [
        { id: "fastMode", value: true },
      ]),
    ).toEqual([{ id: "fastMode", value: true }]);
  });

  it("dispatches an old Ultracode effort as Extra High with the Ultracode toggle", () => {
    const legacy = [{ id: "effort", value: "ultracode" }];
    const descriptors = getProviderOptionDescriptors({
      caps: createModelCapabilities({
        optionDescriptors: [
          {
            id: "effort",
            label: "Reasoning",
            type: "select",
            options: [
              { id: "high", label: "High", isDefault: true },
              { id: "xhigh", label: "Extra High" },
            ],
          },
          { id: "ultracode", label: "Ultracode", type: "boolean" },
        ],
      }),
      selections: legacy,
    });

    expect(buildExplicitProviderOptionSelectionsFromDescriptors(descriptors, legacy)).toEqual([
      { id: "effort", value: "xhigh" },
      { id: "ultracode", value: true },
    ]);
  });

  it("compares complete model selections independent of option ordering", () => {
    const left = createModelSelection(ProviderInstanceId.make("codex"), "gpt-5.4", [
      { id: "reasoningEffort", value: "high" },
      { id: "fastMode", value: true },
    ]);
    const reordered = createModelSelection(ProviderInstanceId.make("codex"), "gpt-5.4", [
      { id: "fastMode", value: true },
      { id: "reasoningEffort", value: "high" },
    ]);

    expect(modelSelectionsEqual(left, reordered)).toBe(true);
    expect(
      modelSelectionsEqual(left, {
        ...reordered,
        options: [
          { id: "fastMode", value: true },
          { id: "reasoningEffort", value: "medium" },
        ],
      }),
    ).toBe(false);
    expect(modelSelectionsEqual(left, { ...reordered, model: "gpt-5.5" })).toBe(false);
  });

  it("keeps the options when the current model is picked again", () => {
    const codex = ProviderInstanceId.make("codex");
    const current = createModelSelection(codex, "gpt-5.4", [
      { id: "reasoningEffort", value: "high" },
    ]);

    expect(pickModelSelection(current, codex, "gpt-5.4")).toBe(current);
    expect(pickModelSelection(current, codex, "gpt-5.5")).toEqual({
      instanceId: "codex",
      model: "gpt-5.5",
    });
    expect(pickModelSelection(current, ProviderInstanceId.make("codex_work"), "gpt-5.4")).toEqual({
      instanceId: "codex_work",
      model: "gpt-5.4",
    });
    expect(pickModelSelection(null, codex, "gpt-5.4")).toEqual({
      instanceId: "codex",
      model: "gpt-5.4",
    });
  });
});

describe("applyClaudePromptEffortPrefix", () => {
  it("keeps slash commands intact when ultrathink is selected", () => {
    expect(applyClaudePromptEffortPrefix("/compact", "ultrathink")).toBe("/compact");
    expect(applyClaudePromptEffortPrefix(" /compact keep recent errors ", "ultrathink")).toBe(
      "/compact keep recent errors",
    );
    expect(applyClaudePromptEffortPrefix(" /review src/model.ts ", "ultrathink")).toBe(
      "/review src/model.ts",
    );
    expect(applyClaudePromptEffortPrefix("/security-review", "ultrathink")).toBe(
      "/security-review",
    );
    expect(applyClaudePromptEffortPrefix("/plugin:skill run", "ultrathink")).toBe(
      "/plugin:skill run",
    );
    expect(applyClaudePromptEffortPrefix("/deploy.prod to staging", "ultrathink")).toBe(
      "/deploy.prod to staging",
    );
  });

  it("keeps the first line's indentation when more lines follow", () => {
    const fragment = '    if ready:\n        print("go")';
    expect(applyClaudePromptEffortPrefix(`\n${fragment}\n\n`, null)).toBe(fragment);
    expect(applyClaudePromptEffortPrefix(fragment, "ultrathink")).toBe(`Ultrathink:\n${fragment}`);
    expect(applyClaudePromptEffortPrefix("  /compact\n  keep errors", "ultrathink")).toBe(
      "/compact\n  keep errors",
    );
    expect(applyClaudePromptEffortPrefix("\r\n  a:\r\n    b\r\n", null)).toBe("  a:\r\n    b");
    expect(applyClaudePromptEffortPrefix("  one line  ", null)).toBe("one line");
  });

  it("still adds the ultrathink prefix to ordinary prompts", () => {
    expect(applyClaudePromptEffortPrefix("Investigate this failure", "ultrathink")).toBe(
      "Ultrathink:\nInvestigate this failure",
    );
    expect(applyClaudePromptEffortPrefix("/home/theo/app.ts crashed on load", "ultrathink")).toBe(
      "Ultrathink:\n/home/theo/app.ts crashed on load",
    );
  });
});

describe("readCustomModelEntries", () => {
  const capabilities: ModelCapabilities = {
    optionDescriptors: [
      {
        id: "effort",
        label: "Reasoning",
        type: "select",
        options: [{ id: "high", label: "High", isDefault: true }],
        currentValue: "high",
      },
    ],
  };

  it("resolves bare slugs and entries, trimming and deduplicating on slug", () => {
    expect(
      readCustomModelEntries([
        " bare ",
        { slug: "named", name: " Named ", capabilities },
        "bare",
        { slug: "named", name: "Second" },
        "",
        { name: "no slug" },
        42,
      ]),
    ).toEqual([
      { slug: "bare", name: "bare", capabilities: null },
      { slug: "named", name: "Named", capabilities },
    ]);
  });
});

describe("withImplicitFastModeDefault", () => {
  // regression: #2981 a remembered Fast mode choice must survive the implicit default on new chats
  it("injects fastMode false only when the model exposes fastMode and no selection exists", () => {
    const caps = createModelCapabilities({
      optionDescriptors: [{ id: "fastMode", label: "Fast", type: "boolean", currentValue: true }],
    });

    expect(withImplicitFastModeDefault(caps, undefined)).toEqual([
      { id: "fastMode", value: false },
    ]);
    expect(withImplicitFastModeDefault(caps, [{ id: "fastMode", value: true }])).toEqual([
      { id: "fastMode", value: true },
    ]);
  });
});

describe("Antigravity orchestrator helpers", () => {
  const thoughtLevelCaps = (
    levels: ReadonlyArray<string>,
    currentValue?: string,
  ): ModelCapabilities =>
    createModelCapabilities({
      optionDescriptors: [
        {
          id: "thought_level",
          label: "Thinking Level",
          type: "select",
          role: "reasoning",
          options: levels.map((id) => ({ id, label: id })),
          ...(currentValue === undefined ? {} : { currentValue }),
        },
      ],
    });

  const models = [
    {
      slug: "gemini-4-carbon",
      name: "Gemini 4 Carbon",
      capabilities: thoughtLevelCaps(["low", "medium"]),
    },
    {
      slug: "gemini-4-neon",
      name: "Gemini 4 Neon",
      capabilities: thoughtLevelCaps(["low", "medium", "high", "xhigh"], "medium"),
    },
    {
      slug: "gemini-4-hydrogen",
      name: "Gemini 4 Hydrogen",
      capabilities: thoughtLevelCaps(["low", "medium", "high"]),
    },
    { slug: "gemini-plain", name: "Gemini Plain", capabilities: null },
    {
      slug: ANTIGRAVITY_CUSTOM_ORCHESTRATOR_MODEL,
      name: "Orchestrator (Custom)",
      capabilities: null,
    },
    { slug: "gemini-pro-orchestrator", name: "Orchestrator", capabilities: null },
    { slug: "gemini-pro-orchestrator-neon", name: "Orchestrator Neon", capabilities: null },
  ];

  it("identifies built-in and custom Antigravity orchestrator models", () => {
    expect(isAntigravityBuiltInOrchestratorModel("gemini-pro-orchestrator")).toBe(true);
    expect(isAntigravityBuiltInOrchestratorModel("gemini-pro-orchestrator-neon")).toBe(true);
    expect(isAntigravityBuiltInOrchestratorModel(ANTIGRAVITY_CUSTOM_ORCHESTRATOR_MODEL)).toBe(
      false,
    );
    expect(isAntigravityBuiltInOrchestratorModel("gemini-4-neon")).toBe(false);

    expect(isAntigravityOrchestratorModel(ANTIGRAVITY_CUSTOM_ORCHESTRATOR_MODEL)).toBe(true);
    expect(isAntigravityOrchestratorModel("gemini-pro-orchestrator")).toBe(true);
    expect(isAntigravityOrchestratorModel("gemini-pro-orchestrator-neon")).toBe(true);
    expect(isAntigravityOrchestratorModel("gemini-4-hydrogen")).toBe(false);
  });

  it("resolves planner/executor models and effort defaults with fallbacks", () => {
    expect(resolveAntigravityOrchestratorConfig({ models })).toEqual({
      plannerModel: "gemini-4-neon",
      plannerModelLabel: "Gemini 4 Neon",
      plannerEffort: "high",
      executorModel: "gemini-4-hydrogen",
      executorModelLabel: "Gemini 4 Hydrogen",
      executorEffort: "high",
    });

    expect(
      resolveAntigravityOrchestratorConfig({
        models: [
          { slug: "gemini-pro-orchestrator", name: "Orchestrator", capabilities: null },
          {
            slug: "gemini-4-carbon",
            name: "Gemini 4 Carbon",
            capabilities: thoughtLevelCaps(["minimal", "low"], "minimal"),
          },
        ],
      }),
    ).toEqual({
      plannerModel: "gemini-4-carbon",
      plannerModelLabel: "Gemini 4 Carbon",
      plannerEffort: "minimal",
      executorModel: "gemini-4-carbon",
      executorModelLabel: "Gemini 4 Carbon",
      executorEffort: "minimal",
    });

    expect(
      resolveAntigravityOrchestratorConfig({
        models,
        options: [
          { id: ANTIGRAVITY_ORCHESTRATOR_PLANNER_MODEL_OPTION, value: "gemini-4-carbon" },
          { id: ANTIGRAVITY_ORCHESTRATOR_PLANNER_EFFORT_OPTION, value: "xhigh" },
          { id: ANTIGRAVITY_ORCHESTRATOR_EXECUTOR_MODEL_OPTION, value: "gemini-plain" },
          { id: ANTIGRAVITY_ORCHESTRATOR_EXECUTOR_EFFORT_OPTION, value: "low" },
        ],
      }),
    ).toEqual({
      plannerModel: "gemini-4-carbon",
      plannerModelLabel: "Gemini 4 Carbon",
      plannerEffort: "low",
      executorModel: "gemini-plain",
      executorModelLabel: "Gemini Plain",
      executorEffort: "low",
    });

    expect(
      resolveAntigravityOrchestratorConfig({
        models: [{ slug: "gemini-plain", name: "Gemini Plain", capabilities: null }],
      }),
    ).toEqual({
      plannerModel: "gemini-plain",
      plannerModelLabel: "Gemini Plain",
      plannerEffort: undefined,
      executorModel: "gemini-plain",
      executorModelLabel: "Gemini Plain",
      executorEffort: undefined,
    });
  });

  it("scopes orchestrator effort descriptors to the selected planner and executor models", () => {
    const baseDescriptors: ReadonlyArray<ProviderOptionDescriptor> = [
      {
        id: ANTIGRAVITY_ORCHESTRATOR_PLANNER_MODEL_OPTION,
        label: "Planner model",
        type: "select",
        options: [{ id: "gemini-4-neon", label: "Gemini 4 Neon" }],
        currentValue: "gemini-4-neon",
      },
      {
        id: ANTIGRAVITY_ORCHESTRATOR_PLANNER_EFFORT_OPTION,
        label: "Planner effort",
        type: "select",
        options: [
          { id: "low", label: "Low" },
          { id: "medium", label: "Medium" },
          { id: "high", label: "High" },
          { id: "xhigh", label: "Extra" },
        ],
        currentValue: "high",
      },
      {
        id: ANTIGRAVITY_ORCHESTRATOR_EXECUTOR_MODEL_OPTION,
        label: "Executor model",
        type: "select",
        options: [{ id: "gemini-4-hydrogen", label: "Gemini 4 Hydrogen" }],
        currentValue: "gemini-4-hydrogen",
      },
      {
        id: ANTIGRAVITY_ORCHESTRATOR_EXECUTOR_EFFORT_OPTION,
        label: "Executor effort",
        type: "select",
        options: [
          { id: "low", label: "Low" },
          { id: "medium", label: "Medium" },
          { id: "high", label: "High" },
          { id: "xhigh", label: "Extra" },
        ],
        currentValue: "high",
      },
    ];

    expect(
      resolveAntigravityOrchestratorOptionDescriptors({
        model: "gemini-4-neon",
        models,
        descriptors: baseDescriptors,
      }),
    ).toBe(baseDescriptors);

    const resolved = resolveAntigravityOrchestratorOptionDescriptors({
      model: ANTIGRAVITY_CUSTOM_ORCHESTRATOR_MODEL,
      models,
      selections: [
        { id: ANTIGRAVITY_ORCHESTRATOR_PLANNER_MODEL_OPTION, value: "gemini-4-carbon" },
        { id: ANTIGRAVITY_ORCHESTRATOR_PLANNER_EFFORT_OPTION, value: "xhigh" },
        { id: ANTIGRAVITY_ORCHESTRATOR_EXECUTOR_MODEL_OPTION, value: "gemini-plain" },
      ],
      descriptors: baseDescriptors,
    });

    expect(resolved[1]).toEqual({
      id: ANTIGRAVITY_ORCHESTRATOR_PLANNER_EFFORT_OPTION,
      label: "Planner effort",
      type: "select",
      options: [
        { id: "low", label: "low" },
        { id: "medium", label: "medium" },
      ],
      currentValue: "low",
    });
    expect(resolved[3]).toEqual(baseDescriptors[3]);
  });
});
