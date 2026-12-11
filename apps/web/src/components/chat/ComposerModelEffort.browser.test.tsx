import {
  ANTIGRAVITY_CUSTOM_ORCHESTRATOR_MODEL,
  ANTIGRAVITY_ORCHESTRATOR_EXECUTOR_EFFORT_OPTION,
  ANTIGRAVITY_ORCHESTRATOR_EXECUTOR_MODEL_OPTION,
  ANTIGRAVITY_ORCHESTRATOR_PLANNER_EFFORT_OPTION,
  ANTIGRAVITY_ORCHESTRATOR_PLANNER_MODEL_OPTION,
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderOptionSelection,
  type ServerProviderModel,
} from "@t3tools/contracts";
import { createModelCapabilities } from "@t3tools/shared/model";
import { useState } from "react";
import { expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { render } from "../../../test/render";
import { ComposerEffortColumn, describeComposerEffort } from "./ComposerModelEffort";
import type { TraitsSelectionInput } from "./TraitsPicker";

// Shaped like Devin over ACP: its session mode comes first, and its reasoning id is its own.
const models: ReadonlyArray<ServerProviderModel> = [
  {
    slug: "fusion",
    name: "Fusion (Claude Opus 5.5 Medium + SWE-2 High)",
    isCustom: false,
    capabilities: createModelCapabilities({
      optionDescriptors: [
        {
          id: "mode",
          label: "Session Mode",
          type: "select",
          currentValue: "bypass",
          options: [
            { id: "code", label: "Code" },
            { id: "plan", label: "Plan" },
            { id: "bypass", label: "Bypass Permissions" },
          ],
        },
        {
          id: "thought_level",
          label: "Thinking",
          type: "select",
          role: "reasoning",
          currentValue: "medium",
          options: [
            { id: "low", label: "Low" },
            { id: "medium", label: "Medium" },
            { id: "high", label: "High" },
          ],
        },
        {
          id: "speed",
          label: "Speed",
          type: "select",
          currentValue: "standard",
          options: [
            { id: "standard", label: "Standard" },
            { id: "fast", label: "Fast" },
          ],
        },
        { id: "auto_approve", label: "Auto-approve tools", type: "boolean", currentValue: false },
      ],
    }),
  },
];

function traitsInput(
  modelOptions: ReadonlyArray<ProviderOptionSelection>,
  onModelOptionsChange: (next: ReadonlyArray<ProviderOptionSelection> | undefined) => void,
): TraitsSelectionInput {
  return {
    provider: ProviderDriverKind.make("acpRegistry"),
    instanceId: ProviderInstanceId.make("devin"),
    models,
    model: "fusion",
    modelOptions,
    onModelOptionsChange,
  };
}

function Column() {
  const [options, setOptions] = useState<ReadonlyArray<ProviderOptionSelection>>([]);
  const traits = traitsInput(options, (next) => setOptions(next ?? []));
  return (
    <>
      <div data-model-picker-effort>
        <ComposerEffortColumn traits={traits} />
      </div>
      <p role="status">{describeComposerEffort(traits, "bars", "sm").suffix}</p>
    </>
  );
}

it("draws an agent's reasoning as bars and keeps its mode out of the levels", async () => {
  await using screen = await render(<Column />, { router: false }); // no routes involved
  const status = screen.getByRole("status");
  expect(status.element().querySelector("[data-composer-effort-glyph]")).not.toBeNull();
  await expect.element(status).toHaveTextContent("");

  const levels = screen.getByRole("radiogroup", { name: "Thinking" });
  await expect.element(levels.getByRole("radio")).toHaveLength(3);
  await expect.element(screen.getByRole("radio", { name: "Plan" })).not.toBeInTheDocument();

  // Up and Down walk from the levels through the option rows without opening their menus.
  await userEvent.tab();
  await expect.element(screen.getByRole("radio", { name: "Medium" })).toHaveFocus();
  await userEvent.keyboard("{ArrowDown}{ArrowDown}{ArrowDown}");
  const speed = screen.getByRole("button", { name: "Speed: Standard" });
  await expect.element(speed).toHaveFocus();
  await expect.element(page.getByRole("menuitemradio")).not.toBeInTheDocument();
  await userEvent.keyboard("{ArrowRight}");
  await expect.element(page.getByRole("menuitemradio", { name: "Standard" })).toHaveFocus();
  await userEvent.keyboard("{ArrowLeft}");
  await expect.element(page.getByRole("menuitemradio")).not.toBeInTheDocument();
  await expect.element(speed).toHaveFocus();

  await userEvent.click(screen.getByText("Auto-approve tools"));
  await expect
    .element(screen.getByRole("switch", { name: "Auto-approve tools" }))
    .toHaveAttribute("aria-checked", "true");

  await userEvent.click(screen.getByRole("button", { name: "Session Mode: Bypass Permissions" }));
  await userEvent.click(page.getByRole("menuitemradio", { name: "Plan" }));
  await expect
    .element(screen.getByRole("button", { name: "Session Mode: Plan" }))
    .toBeInTheDocument();
  await expect.element(page.getByRole("menuitemradio")).not.toBeInTheDocument();
});

const antigravityModels: ReadonlyArray<ServerProviderModel> = [
  {
    slug: ANTIGRAVITY_CUSTOM_ORCHESTRATOR_MODEL,
    name: "Orchestrator (Custom)",
    isCustom: true,
    capabilities: createModelCapabilities({
      optionDescriptors: [
        {
          id: ANTIGRAVITY_ORCHESTRATOR_PLANNER_MODEL_OPTION,
          label: "Planner",
          type: "select",
          currentValue: "gemini-4-neon",
          options: [
            { id: "gemini-4-neon", label: "Gemini 4 Neon" },
            { id: "gemini-4-carbon", label: "Gemini 4 Carbon" },
          ],
        },
        {
          id: ANTIGRAVITY_ORCHESTRATOR_PLANNER_EFFORT_OPTION,
          label: "Planner effort",
          type: "select",
          currentValue: "xhigh",
          options: [
            { id: "low", label: "Low" },
            { id: "medium", label: "Medium", isDefault: true },
            { id: "high", label: "High" },
            { id: "xhigh", label: "Extra" },
          ],
        },
        {
          id: ANTIGRAVITY_ORCHESTRATOR_EXECUTOR_MODEL_OPTION,
          label: "Executor",
          type: "select",
          currentValue: "gemini-4-carbon",
          options: [
            { id: "gemini-4-neon", label: "Gemini 4 Neon" },
            { id: "gemini-4-carbon", label: "Gemini 4 Carbon" },
          ],
        },
        {
          id: ANTIGRAVITY_ORCHESTRATOR_EXECUTOR_EFFORT_OPTION,
          label: "Executor effort",
          type: "select",
          currentValue: "high",
          options: [
            { id: "low", label: "Low" },
            { id: "medium", label: "Medium", isDefault: true },
            { id: "high", label: "High" },
            { id: "xhigh", label: "Extra" },
          ],
        },
      ],
    }),
  },
  {
    slug: "gemini-4-neon",
    name: "Gemini 4 Neon",
    isCustom: false,
    capabilities: createModelCapabilities({
      optionDescriptors: [
        {
          id: "thought_level",
          label: "Thinking Level",
          type: "select",
          role: "reasoning",
          currentValue: "xhigh",
          options: [
            { id: "low", label: "Low" },
            { id: "medium", label: "Medium", isDefault: true },
            { id: "high", label: "High" },
            { id: "xhigh", label: "Extra" },
          ],
        },
      ],
    }),
  },
  {
    slug: "gemini-4-carbon",
    name: "Gemini 4 Carbon",
    isCustom: false,
    capabilities: createModelCapabilities({
      optionDescriptors: [
        {
          id: "thought_level",
          label: "Thinking Level",
          type: "select",
          role: "reasoning",
          currentValue: "medium",
          options: [
            { id: "low", label: "Low" },
            { id: "medium", label: "Medium", isDefault: true },
            { id: "high", label: "High" },
          ],
        },
      ],
    }),
  },
];

function OrchestratorColumn(props: {
  readonly initialOptions?: ReadonlyArray<ProviderOptionSelection>;
}) {
  const [options, setOptions] = useState<ReadonlyArray<ProviderOptionSelection>>(
    props.initialOptions ?? [],
  );
  const traits: TraitsSelectionInput = {
    provider: ProviderDriverKind.make("antigravity"),
    instanceId: ProviderInstanceId.make("antigravity"),
    models: antigravityModels,
    model: ANTIGRAVITY_CUSTOM_ORCHESTRATOR_MODEL,
    modelOptions: options,
    onModelOptionsChange: (next) => setOptions(next ?? []),
  };
  const effort = describeComposerEffort(traits, "bars", "sm");
  return (
    <>
      <div data-model-picker-effort>
        <ComposerEffortColumn traits={traits} />
      </div>
      <p role="status">{effort.suffix}</p>
      <span data-testid="detail">{effort.detail}</span>
    </>
  );
}

it("filters orchestrator planner effort choices and updates summary when switching to Carbon", async () => {
  await using screen = await render(
    <OrchestratorColumn
      initialOptions={[
        { id: ANTIGRAVITY_ORCHESTRATOR_PLANNER_MODEL_OPTION, value: "gemini-4-neon" },
        { id: ANTIGRAVITY_ORCHESTRATOR_PLANNER_EFFORT_OPTION, value: "xhigh" },
        { id: ANTIGRAVITY_ORCHESTRATOR_EXECUTOR_MODEL_OPTION, value: "gemini-4-carbon" },
        { id: ANTIGRAVITY_ORCHESTRATOR_EXECUTOR_EFFORT_OPTION, value: "high" },
      ]}
    />,
    { router: false },
  );

  await expect.element(screen.getByText("Orchestrator")).toBeInTheDocument();
  const status = screen.getByRole("status");
  await expect.element(status).toHaveTextContent("4 Neon (Extra) → 4 Carbon (High)");
  await expect
    .element(screen.getByTestId("detail"))
    .toHaveTextContent("Gemini 4 Neon (Extra) → Gemini 4 Carbon (High)");

  await userEvent.click(screen.getByRole("button", { name: "Planner: Gemini 4 Neon" }));
  await userEvent.click(page.getByRole("menuitemradio", { name: "Gemini 4 Carbon" }));

  await expect
    .element(screen.getByRole("button", { name: "Planner: Gemini 4 Carbon" }))
    .toBeInTheDocument();
  await expect
    .element(screen.getByRole("button", { name: "Planner effort: High" }))
    .toBeInTheDocument();
  await expect.element(status).toHaveTextContent("4 Carbon (High) → 4 Carbon (High)");
  await expect
    .element(screen.getByTestId("detail"))
    .toHaveTextContent("Gemini 4 Carbon (High) → Gemini 4 Carbon (High)");

  await userEvent.click(screen.getByRole("button", { name: "Planner effort: High" }));
  await expect.element(page.getByRole("menuitemradio", { name: "Low" })).toBeInTheDocument();
  await expect
    .element(page.getByRole("menuitemradio", { name: "Medium Default" }))
    .toBeInTheDocument();
  await expect.element(page.getByRole("menuitemradio", { name: "High" })).toBeInTheDocument();
  await expect.element(page.getByRole("menuitemradio", { name: "Extra" })).not.toBeInTheDocument();

  await userEvent.keyboard("{Escape}");
  await userEvent.click(screen.getByRole("button", { name: "Planner: Gemini 4 Carbon" }));
  await userEvent.click(page.getByRole("menuitemradio", { name: "Gemini 4 Neon" }));

  await expect
    .element(screen.getByRole("button", { name: "Planner effort: High" }))
    .toBeInTheDocument();
  await expect.element(status).toHaveTextContent("4 Neon (High) → 4 Carbon (High)");
  await userEvent.click(screen.getByRole("button", { name: "Planner effort: High" }));
  await expect.element(page.getByRole("menuitemradio", { name: "Extra" })).toBeInTheDocument();
});
