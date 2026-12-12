import { ASSISTANT_CITATIONS_OPENER } from "@t3tools/shared/assistantCitations";
import { describe, expect, it } from "vite-plus/test";

import {
  hasClaudeSkillMention,
  planClaudeSkillDispatch,
  type ClaudeSkillTarget,
} from "./ClaudeSkillDispatch.ts";

const skillPath = (name: string) => `/home/me/.claude/skills/${name}/SKILL.md`;

const skillMap = (names: Iterable<string>) =>
  new Map<string, ClaudeSkillTarget>([...names].map((name) => [name, { path: skillPath(name) }]));

const SKILLS = skillMap(["2spec", "implement", "review", "re-release-version"]);

describe("planClaudeSkillDispatch", () => {
  it("dispatches slash skills without treating paths or built-in commands as skills", () => {
    expect(planClaudeSkillDispatch("Use /review then /implement the fixes", SKILLS)).toEqual({
      leadingText: "Use /review then /implement the fixes",
      commandText: "/implement the fixes",
    });
    expect(planClaudeSkillDispatch("/compact /review/file /usr/local", SKILLS)).toBeUndefined();
  });

  it("preserves leading native commands and their aliases when arguments mention skills", () => {
    const commands = [{ name: "usage", builtin: true, aliases: ["cost"] }];
    for (const prompt of [
      "/compact focus on /review",
      "/goal fix this with /review",
      "/cost /review",
    ]) {
      expect(planClaudeSkillDispatch(prompt, SKILLS, 0, commands)).toBeUndefined();
    }
    expect(
      planClaudeSkillDispatch("/review the changes", SKILLS, 0, [
        { name: "review", builtin: false },
      ]),
    ).toEqual({ leadingText: undefined, commandText: "/review the changes" });
  });

  it("uses skill-file instructions for inline native-command collisions", () => {
    const skills = skillMap(["goal", "review"]);
    expect(planClaudeSkillDispatch("Use /goal", skills)).toEqual({
      leadingText: undefined,
      commandText: `User request:\nUse /goal [The user invoked this skill. Follow the instructions at: ${skillPath("goal")}]`,
    });
    expect(planClaudeSkillDispatch("/review then /goal", skills)).toEqual({
      leadingText: undefined,
      commandText: `/review then /goal [The user invoked this skill. Follow the instructions at: ${skillPath("goal")}]`,
    });
    expect(planClaudeSkillDispatch("$goal", skills)).toEqual({
      leadingText: undefined,
      commandText: `User request:\n/goal [The user invoked this skill. Follow the instructions at: ${skillPath("goal")}]`,
    });
  });

  // regression: #9128 skills picked from the composer did not run
  it("leaves a prompt without a known skill untouched", () => {
    expect(planClaudeSkillDispatch("fix the build", SKILLS)).toBeUndefined();
    expect(planClaudeSkillDispatch("echo $HOME then $unknown", SKILLS)).toBeUndefined();
  });

  it("keeps the whole request ahead of a mid-prompt slash command", () => {
    expect(planClaudeSkillDispatch("ok, now $implement all the tickets", SKILLS)).toEqual({
      leadingText: "ok, now /implement all the tickets",
      commandText: "/implement all the tickets",
    });
  });

  it("keeps a mention that opens the prompt as a single command block", () => {
    expect(planClaudeSkillDispatch("$review\nfocus on auth", SKILLS)).toEqual({
      leadingText: undefined,
      commandText: "/review\nfocus on auth",
    });
  });

  it("dispatches the last mention and rewrites earlier ones inline", () => {
    expect(planClaudeSkillDispatch("$review the diff, then $implement the fixes", SKILLS)).toEqual({
      leadingText: "/review the diff, then /implement the fixes",
      commandText: "/implement the fixes",
    });
  });

  it("separates punctuation typed after the last mention from the command name", () => {
    expect(planClaudeSkillDispatch("ok, run $review, then stop.", SKILLS)).toEqual({
      leadingText: "ok, run /review, then stop.",
      commandText: "/review , then stop.",
    });
    expect(planClaudeSkillDispatch("请用 $review，$implement。", SKILLS)?.commandText).toBe(
      "/implement 。",
    );
  });

  it("bounds notes for repeated user-only skills and leaves the native dispatch unannotated", () => {
    const skills = new Map([
      ["interrogate", { path: skillPath("interrogate"), userInvocationOnly: true }],
      ["implement", { path: skillPath("implement"), userInvocationOnly: true }],
    ]);
    expect(
      planClaudeSkillDispatch(
        "$interrogate then $interrogate then $implement and $implement the fixes",
        skills,
      ),
    ).toEqual({
      leadingText: `/interrogate [The user invoked this skill. Follow the instructions at: ${skillPath("interrogate")}] then /interrogate then /implement and /implement the fixes`,
      commandText: "/implement the fixes",
    });
  });

  it("ignores skill mentions inside fenced code blocks and inline code spans", () => {
    const fenced = "```\n/review\n$review\n```";
    const inline = "Check `/review` and `$implement` examples";
    expect(hasClaudeSkillMention(fenced)).toBe(false);
    expect(hasClaudeSkillMention(inline)).toBe(false);
    expect(planClaudeSkillDispatch(fenced, SKILLS)).toBeUndefined();
    expect(planClaudeSkillDispatch(inline, SKILLS)).toBeUndefined();
    expect(hasClaudeSkillMention("Explain this example:\n```\n/review")).toBe(false);
    expect(planClaudeSkillDispatch("Explain this example:\n```\n/review", SKILLS)).toBeUndefined();

    const mixed = "```\n/implement\n```\nNow /review the diff";
    expect(hasClaudeSkillMention(mixed)).toBe(true);
    expect(planClaudeSkillDispatch(mixed, SKILLS)).toEqual({
      leadingText: "```\n/implement\n```\nNow /review the diff",
      commandText: "/review the diff",
    });
  });

  it("keeps an unclosed fence in handoff history out of the request", () => {
    const prompt = "Earlier turn:\n```ts\nconst cut = 1;\n\nUser message:\nUse /review now";
    const from = prompt.indexOf("Use /review");
    expect(hasClaudeSkillMention(prompt, from)).toBe(true);
    expect(planClaudeSkillDispatch(prompt, SKILLS, from)?.commandText).toBe("/review now");
  });

  it("leaves skill names in attachment notes after the request as text", () => {
    const note = '\n\nAttached window: "Open /review now"';
    const request = "Summarize the attached window";
    expect(planClaudeSkillDispatch(`${request}${note}`, SKILLS, 0, [], request.length)).toBe(
      undefined,
    );
    const own = "Use /implement here";
    expect(planClaudeSkillDispatch(`${own}${note}`, SKILLS, 0, [], own.length)).toEqual({
      leadingText: `${own}${note}`,
      commandText: `/implement here${note}`,
    });
  });

  it("ends the request where T3 appends quoted excerpts, for every caller", () => {
    const quoted = `Explain [assistant-quote-1]${ASSISTANT_CITATIONS_OPENER}[{"text": "Try /review now"}]\n</assistant_citations>`;
    expect(planClaudeSkillDispatch(quoted, SKILLS)).toBeUndefined();
    expect(planClaudeSkillDispatch(`Use /implement on ${quoted}`, SKILLS)?.commandText).toBe(
      `/implement on ${quoted}`,
    );
  });
});
