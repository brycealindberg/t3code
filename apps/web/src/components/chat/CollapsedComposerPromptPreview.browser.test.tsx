import "~/index.css";

import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts";
import { serializeAssistantCitation } from "@t3tools/shared/assistantCitations";
import { expect, it } from "vite-plus/test";

import { formatInlineContextReference } from "~/lib/composerContextReferences";
import {
  environmentContextRecord,
  environmentContextReference,
} from "~/lib/composerContextRecords";
import { composerContextRecordsFromDraft } from "../composerContextPresentation";
import { render } from "../../../test/render";
import { CollapsedComposerPromptPreview } from "./CollapsedComposerPromptPreview";

function quote(text: string, comment?: string): string {
  return serializeAssistantCitation({
    version: 1,
    environmentId: EnvironmentId.make("environment:test"),
    threadId: ThreadId.make("thread:test"),
    messageId: MessageId.make("message:assistant"),
    text,
    start: 0,
    end: text.length,
    prefix: "",
    suffix: "",
    ...(comment === undefined ? {} : { comment }),
  });
}

it("shows quotes, file mentions, context references and skills as chips", async () => {
  const buildHost = environmentContextRecord(EnvironmentId.make("environment:build"), "Build host");
  // No draft record backs this one, so the editor shows it as unresolved and so must the row.
  const terminal = formatInlineContextReference({
    kind: "terminal",
    contextId: "terminal_1",
    label: "Terminal 1",
  });
  const environment = formatInlineContextReference(environmentContextReference(buildHost));
  const prompt = `${quote("Cache the parsed config.")} vs ${quote("Retry on 503.", "Also on 429?")} in [package.json](package.json) and [file.txt](C:\\dir\\file.txt) per ${terminal} on ${environment} with $review-pr please`;

  await using screen = await render(
    <CollapsedComposerPromptPreview
      prompt={prompt}
      skills={[
        { name: "review-pr", displayName: "Review PR", path: "/skills/review-pr", enabled: true },
      ]}
      contextRecords={composerContextRecordsFromDraft({
        terminalContexts: [],
        environmentContexts: [buildHost],
      })}
      theme="light"
    />,
    // The inert preview has no router-dependent children.
    { router: false },
  );
  const { container } = screen;

  const chips = [...container.querySelectorAll('[data-slot="context-chip"]')];
  expect(chips.map((chip) => chip.textContent)).toEqual([
    "Cache the parsed config.",
    "Also on 429?",
    "package.json",
    "file.txt",
    "Terminal 1",
    "Build host",
    "Review PR",
  ]);
  expect(
    chips
      .filter((chip) => chip.getAttribute("data-state") === "unresolved")
      .map((c) => c.textContent),
  ).toEqual(["Terminal 1"]);
  expect(chips.every((chip) => chip.querySelector("svg") !== null)).toBe(true);
  expect(container.textContent).toBe(
    "Cache the parsed config. vs Also on 429? in package.json and file.txt per Terminal 1 on Build host with Review PR please",
  );
  // The row is one tap target that expands the composer, so chips stay inert.
  expect(container.querySelector("button, a, [tabindex]")).toBeNull();
});

it("keeps leading built-in commands and skills in code un-chipified while chipping inline or $skill forms", async () => {
  const skills = [
    { name: "goal", path: "/skills/goal", enabled: true },
    { name: "cost", path: "/skills/cost", enabled: true },
    { name: "review-pr", displayName: "Review PR", path: "/skills/review-pr", enabled: true },
  ];
  const slashCommands = [{ name: "usage", builtin: true, aliases: ["cost"] }];

  for (const [prompt, expectedChips] of [
    ["/goal focus", []],
    ["\n/cost now", []],
    ["`/review-pr` in code", []],
    ["```\n/review-pr\n```", []],
    ["```\n/review-pr $review-pr", []],
    ["`[package.json](package.json)` and `[notes.md](t3-context://v1/file/ctx_1)`", []],
    [`\`${quote("Inside code.")}\`\n\`\`\`\n[package.json](package.json)\n\`\`\``, []],
    ["Use /goal and /cost then /review-pr please", ["goal", "cost", "Review PR"]],
    ["$goal then /review-pr please", ["goal", "Review PR"]],
  ] as const) {
    await using screen = await render(
      <CollapsedComposerPromptPreview
        prompt={prompt}
        skills={skills}
        slashCommands={slashCommands}
        contextRecords={new Map()}
        theme="light"
      />,
      { router: false },
    );
    const chips = [...screen.container.querySelectorAll('[data-slot="context-chip"]')];
    expect(chips.map((chip) => chip.textContent)).toEqual(expectedChips);
  }
});
