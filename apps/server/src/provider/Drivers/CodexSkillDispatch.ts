import {
  overlapsMarkdownCodeRange,
  providerRequestEnd,
  requestMarkdownCodeRanges,
} from "@t3tools/shared/composerContextReferences";
import { SKILL_MENTION_PATTERN } from "@t3tools/shared/composerInlineTokens";
import { isLeadingBuiltinSlashToken } from "@t3tools/shared/composerTrigger";

interface SlashSkillToken {
  readonly name: string;
  readonly source: string;
  readonly tokenStart: number;
  readonly tokenEnd: number;
}

function requestSkillTokenFilter(text: string, requestStart: number) {
  const requestEnd = providerRequestEnd(text, requestStart);
  const code = requestMarkdownCodeRanges(text.slice(0, requestEnd), requestStart);
  const request = text.slice(requestStart, requestEnd);
  return ({ name, source, tokenStart, tokenEnd }: SlashSkillToken): boolean =>
    tokenStart >= requestStart &&
    tokenEnd <= requestEnd &&
    !overlapsMarkdownCodeRange(code, tokenStart, tokenEnd) &&
    !isLeadingBuiltinSlashToken(request, tokenStart - requestStart, name, source);
}

export function slashSkillNames(text: string, requestStart = 0): ReadonlySet<string> {
  const inRequest = requestSkillTokenFilter(text, requestStart);
  return new Set(
    [...text.matchAll(SKILL_MENTION_PATTERN)].flatMap((match) => {
      const prefixLength = match[1]!.length;
      const token = {
        name: match[2]!,
        source: match[0].slice(prefixLength),
        tokenStart: match.index + prefixLength,
        tokenEnd: match.index + match[0].length,
      };
      return token.source.startsWith("/") && inRequest(token) ? [token.name] : [];
    }),
  );
}

export function codexSkillMentionText(
  text: string,
  skills: ReadonlySet<string>,
  requestStart = 0,
): string {
  const inRequest = requestSkillTokenFilter(text, requestStart);
  return text.replace(
    SKILL_MENTION_PATTERN,
    (match, prefix: string, name: string, offset: number) => {
      const source = match.slice(prefix.length);
      const token = {
        name,
        source,
        tokenStart: offset + prefix.length,
        tokenEnd: offset + match.length,
      };
      return !inRequest(token) || (source.startsWith("/") && !skills.has(name))
        ? match
        : `${prefix}$${name}`;
    },
  );
}
