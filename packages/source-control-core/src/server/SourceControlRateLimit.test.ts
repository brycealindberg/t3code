import { SourceControlProviderKind } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import * as SourceControlRateLimit from "./SourceControlRateLimit.ts";

const github = { provider: SourceControlProviderKind.make("github"), host: "github.com" };

it("parses Retry-After seconds and HTTP dates", () => {
  assert.equal(SourceControlRateLimit.retryAtFromHeader("120", 1_000), 121_000);
  assert.equal(
    SourceControlRateLimit.retryAtFromHeader("Thu, 01 Jan 1970 00:02:01 GMT", 1_000),
    121_000,
  );
  assert.isUndefined(SourceControlRateLimit.retryAtFromHeader("later", 1_000));
});

it.effect("lets an interactive request through without clearing an active pause", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(1_000);
    const limits = yield* SourceControlRateLimit.SourceControlRateLimit;
    const lease = yield* limits.check(github);
    yield* limits.recordRateLimit({ ...github, lease, retryAt: 121_000 });

    const interactiveLease = yield* limits.check(github, { allowPaused: true });
    yield* limits.recordSuccess({ ...github, lease: interactiveLease });

    assert.equal(interactiveLease, 1);
    assert.equal((yield* Effect.flip(limits.check(github))).retryAt, 121_000);

    yield* limits.recordRateLimit({ ...github, lease: interactiveLease, retryAt: 61_000 });
    assert.equal((yield* Effect.flip(limits.check(github))).retryAt, 121_000);
  }).pipe(Effect.provide(SourceControlRateLimit.layer)),
);

it.effect("does not let an older success clear a concurrent pause", () =>
  Effect.gen(function* () {
    const limits = yield* SourceControlRateLimit.SourceControlRateLimit;
    const firstLease = yield* limits.check(github);
    const concurrentLease = yield* limits.check(github);

    yield* limits.recordRateLimit({ ...github, lease: firstLease });
    yield* limits.recordSuccess({ ...github, lease: concurrentLease });

    assert.equal((yield* Effect.flip(limits.check(github))).retryAt, 30_000);
  }).pipe(Effect.provide(SourceControlRateLimit.layer)),
);

it.effect("says which limit a pause came from, its balance and when it ends", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(1_000);
    const limits = yield* SourceControlRateLimit.SourceControlRateLimit;
    const lease = yield* limits.check(github);
    yield* limits.recordRateLimit({
      ...github,
      lease,
      retryAt: 61_000,
      hit: { limit: "secondary", resource: "core", remaining: 2950, quota: 5000 },
    });
    assert.equal(
      (yield* Effect.flip(limits.check(github))).detail,
      "github requests to github.com are paused until 1970-01-01T00:01:01.000Z: github refused a request on its secondary rate limit (2950 of 5000 core requests left).",
    );

    // A later refusal that names nothing extends the pause without forgetting the cause.
    yield* limits.recordRateLimit({ ...github, lease, retryAt: 121_000 });
    const extended = yield* Effect.flip(limits.check(github));
    assert.equal(extended.retryAt, 121_000);
    assert.equal(extended.limit, "secondary");
  }).pipe(Effect.provide(SourceControlRateLimit.layer)),
);

it.effect("still gives the end of a pause when the refusal named no limit", () =>
  Effect.gen(function* () {
    const limits = yield* SourceControlRateLimit.SourceControlRateLimit;
    yield* limits.recordRateLimit({ ...github, lease: yield* limits.check(github) });
    assert.equal(
      (yield* Effect.flip(limits.check(github))).detail,
      "github requests to github.com are paused until 1970-01-01T00:00:30.000Z after a rate limit refusal.",
    );
  }).pipe(Effect.provide(SourceControlRateLimit.layer)),
);
