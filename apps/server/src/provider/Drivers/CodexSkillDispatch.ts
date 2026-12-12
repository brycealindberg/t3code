import {
  markdownCodeRanges,
  overlapsMarkdownCodeRange,
} from "@t3tools/shared/composerContextReferences";
import { SKILL_MENTION_PATTERN } from "@t3tools/shared/composerInlineTokens";
import { isLeadingBuiltinSlashToken } from "@t3tools/shared/composerTrigger";

export function slashSkillNames(text: string): ReadonlySet<string> {
  const code = markdownCodeRanges(text, true, true);
  return new Set(
    [...text.matchAll(SKILL_MENTION_PATTERN)].flatMap((match) => {
      const prefixLength = match[1]!.length;
      const tokenStart = match.index + prefixLength;
      const tokenEnd = match.index + match[0].length;
      const source = match[0].slice(prefixLength);
      const name = match[2]!;
      return source.startsWith("/") &&
        !isLeadingBuiltinSlashToken(text, tokenStart, name, source) &&
        !overlapsMarkdownCodeRange(code, tokenStart, tokenEnd)
        ? [name]
        : [];
    }),
  );
}

export function codexSkillMentionText(text: string, skills: ReadonlySet<string>): string {
  const code = markdownCodeRanges(text, true, true);
  return text.replace(
    SKILL_MENTION_PATTERN,
    (match, prefix: string, name: string, offset: number) => {
      const tokenStart = offset + prefix.length;
      const tokenEnd = offset + match.length;
      if (overlapsMarkdownCodeRange(code, tokenStart, tokenEnd)) {
        return match;
      }
      const source = match.slice(prefix.length);
      return source.startsWith("/") &&
        (!skills.has(name) || isLeadingBuiltinSlashToken(text, tokenStart, name, source))
        ? match
        : `${prefix}$${name}`;
    },
  );
}
