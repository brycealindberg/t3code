import type { ProviderInstanceId } from "@t3tools/contracts";
import {
  isBuiltinSlashCommandName,
  providerSlashCommandCatalog,
} from "@t3tools/shared/composerTrigger";
import * as Effect from "effect/Effect";

import type { ProviderRegistry } from "./ProviderRegistry.ts";

export const resolveSlashCommandCatalog = Effect.fn("resolveSlashCommandCatalog")(function* (
  registry: Pick<ProviderRegistry["Service"], "getProviders" | "refreshWorkspaceSnapshot">,
  text: string | ReadonlyArray<string>,
  instanceId: ProviderInstanceId,
  cwd?: string | null,
  scanDirectory?: (() => Effect.Effect<string>) | undefined,
) {
  const providers = yield* registry.getProviders;
  const provider = providers.find((candidate) => candidate.instanceId === instanceId);
  const catalog = providerSlashCommandCatalog(providers, instanceId, cwd);
  if (!cwd || !catalog || !provider?.enabled) return catalog;
  const texts = typeof text === "string" ? [text] : text;
  if (
    !texts.some((prompt) => {
      const name = /^\s*\/([\w:-]+)(?:\s|$)/u.exec(prompt)?.[1];
      return (
        name &&
        !isBuiltinSlashCommandName(
          name,
          catalog.slashCommands.filter(
            (command) => command.name.toLowerCase() === name.toLowerCase(),
          ),
        )
      );
    })
  ) {
    return catalog;
  }
  const snapshot = provider.workspaceSnapshots?.find((candidate) => candidate.cwd === cwd);
  if (snapshot && !snapshot.slashCommandsPending) return snapshot;
  const refreshed = yield* Effect.gen(function* () {
    const scanCwd = yield* scanDirectory?.() ?? Effect.succeed(cwd);
    return yield* registry.refreshWorkspaceSnapshot({ instanceId, cwd, scanCwd });
  }).pipe(
    Effect.timeoutOrElse({ duration: "30 seconds", orElse: () => Effect.succeed(providers) }),
  );
  return providerSlashCommandCatalog(refreshed, instanceId, cwd);
});
