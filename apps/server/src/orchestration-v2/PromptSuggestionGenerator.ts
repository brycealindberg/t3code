import {
  isProviderAvailable,
  isProviderTextGenerationCapable,
  resolveProjectProviderInstanceEnabled,
  textGeneratorForSelection,
  type ModelSelection,
  type OrchestrationV2ConversationMessage,
  type ProjectId,
  type ServerProvider,
  type ServerProviderModel,
  type ServerSettings,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import type { PromptSuggestionMessage } from "@t3tools/provider-core/server/textGeneration";
import { fallbackTextGenerationModelSelection } from "@t3tools/shared/serverSettings";
import { exhaustedUsageWindow } from "@t3tools/shared/usageLimits";

export const NATIVE_PROMPT_SUGGESTION_DRIVERS: ReadonlySet<string> = new Set([
  "claudeAgent",
  "codex",
]);

const MAX_PROMPT_SUGGESTION_CHARS = 160;
const ANTIGRAVITY_FAST_MODEL_PRIORITY = ["gemini-4-hydrogen", "gemini-4-neon"] as const;

function isAntigravityOrchestratorModel(model: string): boolean {
  return model === "t3-antigravity-orchestrator" || model.startsWith("gemini-pro-orchestrator");
}

function findProviderModel(
  provider: ServerProvider,
  model: string,
): ServerProviderModel | undefined {
  return provider.models.find(
    (candidate) => candidate.slug === model || candidate.aliases?.includes(model),
  );
}

function isReadyTextGenerationProvider(
  settings: ServerSettings,
  projectId: ProjectId | null | undefined,
  provider: ServerProvider | undefined,
): provider is ServerProvider {
  return (
    provider !== undefined &&
    provider.enabled === true &&
    resolveProjectProviderInstanceEnabled(settings, projectId ?? null, provider.instanceId) &&
    provider.installed &&
    provider.status === "ready" &&
    provider.auth.status !== "unauthenticated" &&
    isProviderAvailable(provider) &&
    isProviderTextGenerationCapable(provider)
  );
}

function withAntigravityLowThoughtLevel(
  selection: ModelSelection,
  modelEntry: ServerProviderModel | undefined,
): ModelSelection {
  if (selection.options?.some((option) => option.id === "thought_level")) {
    return selection;
  }
  const offersLow =
    modelEntry?.capabilities?.optionDescriptors?.some(
      (descriptor) =>
        descriptor.id === "thought_level" &&
        descriptor.type === "select" &&
        descriptor.options.some((option) => option.id === "low"),
    ) ?? false;
  if (!offersLow) {
    return selection;
  }
  return {
    ...selection,
    options: [...(selection.options ?? []), { id: "thought_level", value: "low" }],
  };
}

function selectAntigravityFastModel(
  provider: ServerProvider,
  nowMs: number,
): ModelSelection | undefined {
  const isEligible = (model: ServerProviderModel) =>
    !isAntigravityOrchestratorModel(model.slug) &&
    model.supportsTextGeneration !== false &&
    !exhaustedUsageWindow(provider, nowMs, model.slug);

  for (const preferredSlug of ANTIGRAVITY_FAST_MODEL_PRIORITY) {
    const match = provider.models.find(
      (model) => model.slug === preferredSlug && isEligible(model),
    );
    if (match !== undefined) {
      return withAntigravityLowThoughtLevel(
        { instanceId: provider.instanceId, model: match.slug },
        match,
      );
    }
  }

  const firstEligible = provider.models.find(isEligible);
  if (firstEligible === undefined) {
    return undefined;
  }
  return withAntigravityLowThoughtLevel(
    { instanceId: provider.instanceId, model: firstEligible.slug },
    firstEligible,
  );
}

export function selectPromptSuggestionModel(input: {
  readonly settings: ServerSettings;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly threadModelSelection: ModelSelection;
  readonly projectId?: ProjectId | null | undefined;
  readonly nowMs: number;
}): ModelSelection | undefined {
  const configured = input.settings.textGenerationModelSelection;
  const configuredGenerator = textGeneratorForSelection(input.settings, configured.instanceId);
  if (configuredGenerator !== undefined) {
    if (configuredGenerator.enabled) {
      return configured;
    }
  } else {
    const configuredProvider = input.providers.find(
      (candidate) => candidate.instanceId === configured.instanceId,
    );
    if (isReadyTextGenerationProvider(input.settings, input.projectId, configuredProvider)) {
      const modelEntry = findProviderModel(configuredProvider, configured.model);
      const isAntigravityOrchestrator =
        configuredProvider.driver === "antigravity" &&
        (isAntigravityOrchestratorModel(configured.model) ||
          (modelEntry !== undefined && isAntigravityOrchestratorModel(modelEntry.slug)));
      if (
        !isAntigravityOrchestrator &&
        modelEntry?.supportsTextGeneration !== false &&
        !exhaustedUsageWindow(configuredProvider, input.nowMs, configured.model)
      ) {
        return configuredProvider.driver === "antigravity"
          ? withAntigravityLowThoughtLevel(configured, modelEntry)
          : configured;
      }
    }
  }

  const threadProvider = input.providers.find(
    (candidate) => candidate.instanceId === input.threadModelSelection.instanceId,
  );
  if (isReadyTextGenerationProvider(input.settings, input.projectId, threadProvider)) {
    if (threadProvider.driver === "antigravity") {
      const fastModel = selectAntigravityFastModel(threadProvider, input.nowMs);
      if (fastModel !== undefined) {
        return fastModel;
      }
    } else if (!NATIVE_PROMPT_SUGGESTION_DRIVERS.has(threadProvider.driver)) {
      const threadModelEntry = findProviderModel(threadProvider, input.threadModelSelection.model);
      if (
        threadModelEntry?.supportsTextGeneration !== false &&
        !exhaustedUsageWindow(threadProvider, input.nowMs, input.threadModelSelection.model)
      ) {
        return {
          instanceId: threadProvider.instanceId,
          model: input.threadModelSelection.model,
        };
      }
    }
  }

  const fallback = fallbackTextGenerationModelSelection(
    input.settings.providerInstances,
    (instanceId, _driver, model) => {
      const provider = input.providers.find((candidate) => candidate.instanceId === instanceId);
      if (!isReadyTextGenerationProvider(input.settings, input.projectId, provider)) {
        return false;
      }
      if (provider.driver === "antigravity") {
        if (provider.models.length > 0) {
          return selectAntigravityFastModel(provider, input.nowMs) !== undefined;
        }
        return (
          !isAntigravityOrchestratorModel(model) &&
          !exhaustedUsageWindow(provider, input.nowMs, model)
        );
      }
      const modelEntry = findProviderModel(provider, model);
      return (
        modelEntry?.supportsTextGeneration !== false &&
        !exhaustedUsageWindow(provider, input.nowMs, model)
      );
    },
    { defaultModelSelection: input.settings.defaultModelSelection },
  );
  if (fallback === null) {
    return undefined;
  }
  const fallbackProvider = input.providers.find(
    (candidate) => candidate.instanceId === fallback.instanceId,
  );
  if (fallbackProvider?.driver === "antigravity") {
    return (
      selectAntigravityFastModel(fallbackProvider, input.nowMs) ??
      withAntigravityLowThoughtLevel(fallback, findProviderModel(fallbackProvider, fallback.model))
    );
  }
  return fallback;
}

export interface RecentSuggestionContext {
  readonly recentMessages: ReadonlyArray<PromptSuggestionMessage>;
  readonly lastUserMessage:
    | {
        readonly text: string;
        readonly hasAttachments: boolean;
      }
    | undefined;
}

export function extractRecentSuggestionContext(input: {
  readonly messages: ReadonlyArray<OrchestrationV2ConversationMessage>;
}): RecentSuggestionContext {
  const filtered = input.messages
    .filter(
      (
        message,
      ): message is OrchestrationV2ConversationMessage & { readonly role: "user" | "assistant" } =>
        (message.role === "user" || message.role === "assistant") && message.text.trim().length > 0,
    )
    .toSorted(
      (left, right) =>
        DateTime.toEpochMillis(left.createdAt) - DateTime.toEpochMillis(right.createdAt),
    );
  const recentMessages = filtered.slice(-6).map((message) => ({
    role: message.role,
    text: message.text.trim(),
  }));
  const lastUser = filtered.findLast((message) => message.role === "user");
  return {
    recentMessages,
    lastUserMessage:
      lastUser === undefined
        ? undefined
        : {
            text: lastUser.text.trim(),
            hasAttachments: lastUser.attachments.length > 0,
          },
  };
}

export function sanitizePromptSuggestion(
  raw: string,
  lastUserMessage: { readonly text: string; readonly hasAttachments: boolean } | undefined,
): string | null {
  let cleaned = raw.replace(/\s+/g, " ").trim();
  for (;;) {
    const unwrapped = cleaned.replace(/^(['"`])((?:(?!\1).)*)\1$/, "$2").trim();
    if (unwrapped === cleaned) break;
    cleaned = unwrapped;
  }
  cleaned = cleaned.replace(/\s+/g, " ").trim();
  if (cleaned.length === 0 || cleaned.length > MAX_PROMPT_SUGGESTION_CHARS) {
    return null;
  }
  if (cleaned.startsWith("Delegated task")) {
    return null;
  }
  if (
    lastUserMessage?.hasAttachments &&
    lastUserMessage.text.trim().toLowerCase() === cleaned.toLowerCase()
  ) {
    return null;
  }
  return cleaned;
}
