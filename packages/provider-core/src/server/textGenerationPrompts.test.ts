import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { buildPrContentPrompt, buildPromptSuggestionPrompt } from "./textGenerationPrompts.ts";
import { normalizeCliError } from "./textGenerationUtils.ts";

describe("normalizeCliError", () => {
  it("does not expose CLI failure details in the public error message", () => {
    const result = normalizeCliError(
      "codex",
      "generateCommitMessage",
      new Error("request failed with access_token=secret-token"),
      "Failed to generate a commit message",
    );

    expect(result.detail).toBe("Failed to generate a commit message");
    expect(result.message).not.toContain("secret-token");
  });
});

describe("buildPrContentPrompt", () => {
  const change = {
    baseBranch: "main",
    headBranch: "feature/subtract",
    commitSummary: "Add subtract helper",
    diffSummary: "math.ts | 4 ++++",
    diffPatch: "+export function subtract(a: number, b: number) {",
  };
  const requiredHeadings =
    "body must be markdown and include headings '## Summary' and '## Testing'";

  it("lets custom instructions replace the default body format", () => {
    const { prompt } = buildPrContentPrompt({
      ...change,
      policy: {
        kind: "custom",
        inferRepositoryConventions: false,
        changeRequestInstructions:
          "Always leave the PR/MR description completely empty. Do not include headings, summaries, testing notes, or attribution.",
      },
    });
    expect(prompt).toContain("Always leave the PR/MR description completely empty.");
    expect(prompt).not.toContain(requiredHeadings);
  });
});

describe("buildPromptSuggestionPrompt", () => {
  it("keeps at most the last 6 non-empty messages and returns the suggestion schema", () => {
    const { prompt, outputSchema } = buildPromptSuggestionPrompt({
      recentMessages: [
        { role: "user", text: "Message 1" },
        { role: "assistant", text: "Message 2" },
        { role: "user", text: "   " },
        { role: "user", text: "Message 3" },
        { role: "assistant", text: "Message 4" },
        { role: "user", text: "Message 5" },
        { role: "assistant", text: "Message 6" },
        { role: "user", text: "Message 7" },
        { role: "assistant", text: "Message 8" },
      ],
    });

    expect(prompt).not.toContain("Message 1");
    expect(prompt).not.toContain("Message 2");
    expect(prompt).toContain("USER:\nMessage 3");
    expect(prompt).toContain("ASSISTANT:\nMessage 8");
    expect(prompt).toContain("under 20 words");
    expect(prompt).toContain('{"suggestion":""}');
    expect(prompt).toContain("Return ONLY a JSON object with key: suggestion.");
    expect(Schema.decodeSync(outputSchema)({ suggestion: "Run the unit tests" })).toEqual({
      suggestion: "Run the unit tests",
    });
  });

  it("bounds oversized message sections cleanly so total prompt length stays compact", () => {
    const huge = "x".repeat(4_000);
    const { prompt } = buildPromptSuggestionPrompt({
      recentMessages: [
        { role: "user", text: `turn1 ${huge}` },
        { role: "assistant", text: `turn2 ${huge}` },
        { role: "user", text: `turn3 ${huge}` },
        { role: "assistant", text: `turn4 ${huge}` },
        { role: "user", text: `turn5 ${huge}` },
        { role: "assistant", text: `turn6 ${huge}` },
      ],
    });

    expect(prompt.length).toBeLessThanOrEqual(6_000);
    expect(prompt).toContain("turn1");
    expect(prompt).toContain("turn6");
    expect(prompt).toContain("[truncated]");
  });
});
