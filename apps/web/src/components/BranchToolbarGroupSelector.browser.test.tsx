import appCss from "../index.css?inline";
import {
  scopeProjectRef,
  scopeThreadRef,
  scopedThreadKey,
} from "@t3tools/client-runtime/environment";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { DraftId, useComposerDraftStore } from "../composerDraftStore";
import { useUiStateStore } from "../uiStateStore";
import { render } from "../../test/render";
import { BranchToolbarGroupSelector } from "./BranchToolbarGroupSelector";
import { CustomGroupNameDialogHost } from "./sidebar/CustomGroupNameDialog";

describe("BranchToolbarGroupSelector", () => {
  const envId = EnvironmentId.make("env-composer-group");
  const projectId = ProjectId.make("proj-composer-group");
  const threadId = ThreadId.make("thread-composer-group");
  const draftId = DraftId.make("draft-composer-group");

  function setup() {
    const initialUi = useUiStateStore.getState();
    const initialDrafts = useComposerDraftStore.getState();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    localStorage.clear();
    useUiStateStore.setState({
      sidebarLocalThreadGroups: [
        { id: "grp-release", name: "Release Prep" },
        { id: "grp-client", name: "Client Work" },
      ],
      sidebarLocalThreadGroupAssignments: {},
    });
    useComposerDraftStore.setState({
      draftsByThreadKey: {},
      draftThreadsByThreadKey: {},
      stickyModelSelectionByProvider: {},
      stickyActiveProvider: null,
    });
    return {
      [Symbol.dispose]() {
        style.remove();
        useUiStateStore.setState(initialUi, true);
        useComposerDraftStore.setState(initialDrafts, true);
        localStorage.clear();
      },
    };
  }

  it("lets a draft session pick an existing group, clear it, or create a new group", async () => {
    using _setup = setup();
    useComposerDraftStore
      .getState()
      .setProjectDraftThreadId(scopeProjectRef(envId, projectId), draftId, { threadId });

    await using screen = await render(
      <>
        <BranchToolbarGroupSelector
          environmentId={envId}
          threadId={threadId}
          draftId={draftId}
          isServerThread={false}
        />
        <CustomGroupNameDialogHost />
      </>,
    );

    const trigger = screen.getByTestId("composer-group-selector");
    await expect.element(trigger).toHaveTextContent("Add to group");

    await userEvent.click(trigger);
    await userEvent.click(page.getByRole("menuitemradio", { name: "Release Prep" }));
    await expect.element(trigger).toHaveTextContent("Release Prep");
    expect(useComposerDraftStore.getState().getDraftSession(draftId)?.sidebarGroupId).toBe(
      "grp-release",
    );

    await userEvent.click(trigger);
    await userEvent.click(page.getByRole("menuitemradio", { name: "No group" }));
    await expect.element(trigger).toHaveTextContent("Add to group");
    expect(
      useComposerDraftStore.getState().getDraftSession(draftId)?.sidebarGroupId ?? null,
    ).toBeNull();

    await userEvent.click(trigger);
    await userEvent.click(page.getByRole("menuitem", { name: "New group…" }));
    const input = page.getByLabelText("Group name");
    await expect.element(input).toBeVisible();
    await userEvent.fill(input, "Launch Sprint");
    await userEvent.click(page.getByRole("button", { name: "Create group" }));

    await expect.element(trigger).toHaveTextContent("Launch Sprint");
    const created = useUiStateStore
      .getState()
      .sidebarLocalThreadGroups.find((group) => group.name === "Launch Sprint");
    expect(created).toBeDefined();
    expect(useComposerDraftStore.getState().getDraftSession(draftId)?.sidebarGroupId).toBe(
      created!.id,
    );
  });

  it("assigns an existing server thread directly from the composer group selector", async () => {
    using _setup = setup();
    const threadKey = scopedThreadKey(scopeThreadRef(envId, threadId));

    await using screen = await render(
      <>
        <BranchToolbarGroupSelector
          environmentId={envId}
          threadId={threadId}
          isServerThread={true}
        />
        <CustomGroupNameDialogHost />
      </>,
    );

    const trigger = screen.getByTestId("composer-group-selector");
    await userEvent.click(trigger);
    await userEvent.click(page.getByRole("menuitemradio", { name: "Client Work" }));
    await expect.element(trigger).toHaveTextContent("Client Work");
    expect(useUiStateStore.getState().sidebarLocalThreadGroupAssignments[threadKey]).toBe(
      "grp-client",
    );
  });
});
