import type { ServerProviderSkill, ServerProviderSlashCommand } from "@t3tools/contracts";
import {
  overlapsMarkdownCodeRange,
  providerRequestEnd,
  requestMarkdownCodeRanges,
} from "@t3tools/shared/composerContextReferences";
import { SKILL_MENTION_PATTERN } from "@t3tools/shared/composerInlineTokens";
import { isBuiltinSlashCommandName } from "@t3tools/shared/composerTrigger";

/**
 * Claude expands one skill per message only when `/name` starts the text block.
 * Everything after the name, including newlines or a second `/x`, becomes `ARGUMENTS`.
 * https://github.com/anthropics/claude-code/issues/87113
 */

export function hasClaudeSkillMention(text: string, mentionsFrom = 0): boolean {
  const code = requestMarkdownCodeRanges(text, mentionsFrom);
  for (const match of text.matchAll(SKILL_MENTION_PATTERN)) {
    const start = match.index + (match[1]?.length ?? 0);
    const end = match.index + match[0].length;
    if (start >= mentionsFrom && !overlapsMarkdownCodeRange(code, start, end)) return true;
  }
  return false;
}

export type ClaudeSkillTarget = Pick<ServerProviderSkill, "path" | "userInvocationOnly">;

export interface ClaudeSkillDispatch {
  /** The whole prompt with mentions as `/name`, or `undefined` when the mention opens it. */
  readonly leadingText: string | undefined;
  /** The final text block, using native `/name` only when it does not name a built-in command. */
  readonly commandText: string;
}

export function planClaudeSkillDispatch(
  prompt: string,
  skills: ReadonlyMap<string, ClaudeSkillTarget>,
  /** Mentions before this offset, such as inline handoff history, stay plain text. */
  mentionsFrom = 0,
  commands: ReadonlyArray<Pick<ServerProviderSlashCommand, "name" | "builtin" | "aliases">> = [],
  mentionsTo = providerRequestEnd(prompt, mentionsFrom),
): ClaudeSkillDispatch | undefined {
  const leadingCommand = /^\s*\/([^\s/]+)(?=\s|$)/u.exec(prompt)?.[1];
  if (leadingCommand !== undefined && isBuiltinSlashCommandName(leadingCommand, commands)) {
    return undefined;
  }
  const code = requestMarkdownCodeRanges(prompt.slice(0, mentionsTo), mentionsFrom);
  const mentions = [...prompt.matchAll(SKILL_MENTION_PATTERN)].flatMap((match) => {
    const name = match[2] ?? "";
    const skill = skills.get(name);
    const start = (match.index ?? 0) + (match[1]?.length ?? 0);
    const end = (match.index ?? 0) + match[0].length;
    if (
      !skill ||
      start < mentionsFrom ||
      end > mentionsTo ||
      overlapsMarkdownCodeRange(code, start, end)
    ) {
      return [];
    }
    return [
      {
        name,
        skill,
        start,
        end,
        builtin: isBuiltinSlashCommandName(name, commands),
      },
    ];
  });
  if (mentions.length === 0) {
    return undefined;
  }
  const last = mentions.findLast((mention) => !mention.builtin);

  // Only the final skill gets native expansion. Earlier user-only skills need
  // a fallback to their raw file because Claude's Skill tool refuses them.
  const annotated = new Set(last === undefined ? [] : [last.name]);
  let promptWithInlineSlashes = "";
  let cursor = 0;
  let commandStart = 0;
  for (const mention of mentions) {
    promptWithInlineSlashes += prompt.slice(cursor, mention.start);
    if (mention === last) commandStart = promptWithInlineSlashes.length;
    promptWithInlineSlashes += `/${mention.name}`;
    if (
      (mention.builtin || mention.skill.userInvocationOnly === true) &&
      !annotated.has(mention.name)
    ) {
      promptWithInlineSlashes += ` [The user invoked this skill. Follow the instructions at: ${mention.skill.path}]`;
      annotated.add(mention.name);
    }
    cursor = mention.end;
  }
  promptWithInlineSlashes = `${promptWithInlineSlashes}${prompt.slice(cursor)}`.trimEnd();
  if (last === undefined) {
    return {
      leadingText: undefined,
      commandText: `User request:\n${promptWithInlineSlashes}`,
    };
  }

  const trailingWithAnnotations = promptWithInlineSlashes.slice(
    commandStart + 1 + last.name.length,
  );
  // Claude splits slash command names on whitespace, so separate immediate punctuation from `/name`.
  const commandSeparator =
    trailingWithAnnotations.length > 0 && !/^\s/.test(trailingWithAnnotations) ? " " : "";
  return {
    leadingText:
      prompt.slice(0, last.start).trim().length > 0 ? promptWithInlineSlashes : undefined,
    commandText: `/${last.name}${commandSeparator}${trailingWithAnnotations}`.trimEnd(),
  };
}
