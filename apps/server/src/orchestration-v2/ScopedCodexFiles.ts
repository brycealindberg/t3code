import type { ProviderAdapterV2RuntimePolicy } from "@t3tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Digest from "effect/crypto/Digest";
import * as Mac from "effect/crypto/Mac";
import * as Hex from "effect/encoding/Hex";

export type ScopedCodexRuntime = NonNullable<ProviderAdapterV2RuntimePolicy["scopedCodex"]>;
type FileIdentity = ScopedCodexRuntime["files"][number];

export const readCredentialFingerprint = Effect.fn("ScopedCodexFiles.readCredentialFingerprint")(
  function* (path: string) {
    const fs = yield* FileSystem.FileSystem;
    const digest = yield* Digest.Digest;
    const info = yield* fs.lstat(path);
    if (info.type !== "File" || (info.mode & 0o077) !== 0) return undefined;
    const bytes = yield* fs.readFile(path);
    return yield* digest.digest(Digest.sha256, bytes).pipe(
      Effect.map((hash) => Redacted.make(Hex.encode(hash))),
      Effect.ensuring(Effect.sync(() => bytes.fill(0))),
    );
  },
);

export const matchesCredential = Effect.fn("ScopedCodexFiles.matchesCredential")(function* (
  path: string,
  expected: ScopedCodexRuntime["authFingerprint"],
) {
  const actual = yield* readCredentialFingerprint(path).pipe(Effect.orElseSucceed(() => undefined));
  return (
    actual !== undefined &&
    Mac.timingSafeEqual(
      Buffer.from(Redacted.value(actual), "hex"),
      Buffer.from(Redacted.value(expected), "hex"),
    )
  );
});

export const readIdentity = Effect.fn("ScopedCodexFiles.readIdentity")(function* (
  path: string,
  kind: FileIdentity["kind"],
) {
  const fs = yield* FileSystem.FileSystem;
  const [canonical, info] = yield* Effect.all([fs.realPath(path), fs.stat(path)]);
  if (canonical !== path || info.type !== kind || Option.isNone(info.ino)) return undefined;
  const version =
    kind === "Directory"
      ? ""
      : `${info.mode}:${info.size}:${Option.getOrUndefined(info.mtime)?.getTime() ?? "unknown"}`;
  return {
    path,
    kind,
    device: String(info.dev),
    inode: String(info.ino.value),
    version,
  } satisfies FileIdentity;
});

export const isCurrent = Effect.fn("ScopedCodexFiles.isCurrent")(function* (
  runtime: ScopedCodexRuntime,
) {
  for (const saved of runtime.files) {
    const current = yield* readIdentity(saved.path, saved.kind).pipe(
      Effect.orElseSucceed(() => undefined),
    );
    if (
      !current ||
      current.device !== saved.device ||
      current.inode !== saved.inode ||
      current.version !== saved.version
    )
      return false;
  }
  return true;
});
