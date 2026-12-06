import { expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import { OrchestratorMcpThreadFolderImportInput } from "./orchestratorMcp.ts";

const decodeRepositories = Schema.decodeUnknownSync(
  OrchestratorMcpThreadFolderImportInput.fields.repositories,
);
const bundle = { attachmentId: "bundle", branch: "feature", tip: "tip", snapshot: "snapshot" };

it("keeps the spaces at the edges of a moved repository's path", () => {
  const repositories = decodeRepositories([{ path: " app ", bundle }]);

  expect(repositories.map((repository) => repository.path)).toEqual([" app "]);
});

it("refuses a moved repository with a blank path", () => {
  expect(() => decodeRepositories([{ path: "  ", bundle }])).toThrow();
});
