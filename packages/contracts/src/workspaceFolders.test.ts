import { expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import { TaskFolderRepository } from "./workspaceFolders.ts";

const NO_BREAK_SPACE = String.fromCharCode(0xa0);
const decodeRepository = Schema.decodeSync(TaskFolderRepository);

it("keeps a moved checkout's branch name exactly as Git wrote it", () => {
  const decoded = decodeRepository({
    repositoryPath: "/project/app",
    worktreePath: "/tasks/app",
    name: "app",
    branch: `feature${NO_BREAK_SPACE}`,
  });

  expect(decoded.branch).toBe(`feature${NO_BREAK_SPACE}`);
});
