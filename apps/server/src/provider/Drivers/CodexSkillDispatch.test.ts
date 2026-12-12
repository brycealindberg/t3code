import { describe, expect, it } from "vite-plus/test";
import { ASSISTANT_CITATIONS_OPENER } from "@t3tools/shared/assistantCitations";
import { codexSkillMentionText, slashSkillNames } from "./CodexSkillDispatch.ts";

describe("Codex skill dispatch", () => {
  it("translates only known slash skills and preserves commands, paths, and unknown names", () => {
    const text = "/review /compact /missing /review/file /usr/local https://example.com/review";
    expect(slashSkillNames(text)).toEqual(new Set(["review", "compact", "missing"]));
    expect(codexSkillMentionText(text, new Set(["review"]))).toBe(
      "$review /compact /missing /review/file /usr/local https://example.com/review",
    );
  });

  it("leaves skill names in quoted excerpts T3 appends after the request as text", () => {
    const quoted = `${ASSISTANT_CITATIONS_OPENER}Quoted.\n[{"text": "Try /review now"}]\n</assistant_citations>`;
    expect(slashSkillNames(`Explain [assistant-quote-1]${quoted}`)).toEqual(new Set());
    expect(
      codexSkillMentionText(
        `Use /implement on [assistant-quote-1]${quoted}`,
        new Set(["implement", "review"]),
      ),
    ).toBe(`Use $implement on [assistant-quote-1]${quoted}`);
  });

  it("preserves legacy dollar and currency aliases alongside namespaced slash skills", () => {
    expect(
      codexSkillMentionText("Use €review and $review then /pdf:pdf", new Set(["pdf:pdf"])),
    ).toBe("Use $review and $review then $pdf:pdf");
    expect(codexSkillMentionText("Pay $20 and $20k", new Set())).toBe("Pay $20 and $20k");
  });

  it("keeps leading built-ins while dispatching same-named inline and legacy skills", () => {
    const skills = new Set(["goal", "compact", "clear"]);
    for (const command of skills) {
      expect(slashSkillNames(`  /${command} do this`)).toEqual(new Set());
      expect(codexSkillMentionText(`  /${command} do this`, skills)).toBe(`  /${command} do this`);
      expect(slashSkillNames(`Use /${command}`)).toEqual(new Set([command]));
      expect(codexSkillMentionText(`Use /${command}`, skills)).toBe(`Use $${command}`);
      expect(codexSkillMentionText(`$${command}`, skills)).toBe(`$${command}`);
    }
  });

  it("keeps inline handoff history out of the request", () => {
    const history = "Earlier turn: try /review\n```ts\nconst cut = 1;\n\nUser message:\n";
    const prompt = `${history}Use /implement now`;
    expect(slashSkillNames(prompt, history.length)).toEqual(new Set(["implement"]));
    expect(codexSkillMentionText(prompt, new Set(["review", "implement"]), history.length)).toBe(
      `${history}Use $implement now`,
    );
    const leading = `${history}/compact then /implement`;
    expect(codexSkillMentionText(leading, new Set(["compact", "implement"]), history.length)).toBe(
      `${history}/compact then $implement`,
    );
  });

  it("ignores skill mentions inside fenced code blocks and inline code spans", () => {
    const fenced = "```\n/review\n€review\n$review\n```";
    const unterminatedFence = "Explain this example:\n```\n/review";
    const inline = "Run `/review` and `€review` now, then /review";
    expect(slashSkillNames(fenced)).toEqual(new Set());
    expect(codexSkillMentionText(fenced, new Set(["review"]))).toBe(fenced);
    expect(slashSkillNames(unterminatedFence)).toEqual(new Set());
    expect(codexSkillMentionText(unterminatedFence, new Set(["review"]))).toBe(unterminatedFence);
    expect(slashSkillNames(inline)).toEqual(new Set(["review"]));
    expect(codexSkillMentionText(inline, new Set(["review"]))).toBe(
      "Run `/review` and `€review` now, then $review",
    );
  });
});
