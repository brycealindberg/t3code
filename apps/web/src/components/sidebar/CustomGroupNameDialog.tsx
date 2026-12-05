import { normalizeSidebarThreadGroupName } from "@t3tools/client-runtime/state/thread-groups";
import { MAX_SIDEBAR_THREAD_GROUP_NAME_LENGTH } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { useId, useState } from "react";
import { create } from "zustand";

import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";

interface CustomGroupNameRequest {
  readonly mode: "create" | "rename";
  readonly initialName: string;
  readonly resolve: (name: string | null) => void;
}

const useCustomGroupNameRequest = create<{ request: CustomGroupNameRequest | null }>(() => ({
  request: null,
}));

export function requestCustomGroupName(options?: {
  readonly mode?: "create" | "rename";
  readonly initialName?: string;
}): Promise<string | null> {
  useCustomGroupNameRequest.getState().request?.resolve(null);
  return new Promise((resolve) => {
    useCustomGroupNameRequest.setState({
      request: {
        mode: options?.mode ?? "create",
        initialName: options?.initialName ?? "",
        resolve,
      },
    });
  });
}

function finishCustomGroupNameRequest(name: string | null) {
  const request = useCustomGroupNameRequest.getState().request;
  useCustomGroupNameRequest.setState({ request: null });
  request?.resolve(name);
}

export function CustomGroupNameDialogHost() {
  const request = useCustomGroupNameRequest((state) => state.request);
  return request ? <CustomGroupNameDialog request={request} /> : null;
}

function CustomGroupNameDialog({ request }: { request: CustomGroupNameRequest }) {
  const gt = useGT();
  const id = useId();
  const [name, setName] = useState(request.initialName);
  const [error, setError] = useState<string | null>(null);
  const isRename = request.mode === "rename";

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) finishCustomGroupNameRequest(null);
      }}
    >
      <DialogPopup className="sm:max-w-sm">
        <form
          ref={() => () => {
            if (useCustomGroupNameRequest.getState().request === request) {
              finishCustomGroupNameRequest(null);
            }
          }}
          className="flex min-h-0 flex-col"
          onSubmit={(event) => {
            event.preventDefault();
            const normalized = normalizeSidebarThreadGroupName(name);
            if (normalized === null) {
              setError(gt`Enter a group name.`);
              return;
            }
            finishCustomGroupNameRequest(normalized);
          }}
        >
          <DialogHeader>
            <DialogTitle>{isRename ? <T>Rename group</T> : <T>New group</T>}</DialogTitle>
            <DialogDescription>
              {isRename ? (
                <T>Choose a new name for this sidebar thread group.</T>
              ) : (
                <T>Organize threads from any project or environment into a collapsible group.</T>
              )}
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <div className="flex flex-col gap-2">
              <Label htmlFor={`${id}-name`}>
                <T>Group name</T>
              </Label>
              <Input
                nativeInput
                id={`${id}-name`}
                autoFocus
                maxLength={MAX_SIDEBAR_THREAD_GROUP_NAME_LENGTH}
                placeholder={gt`e.g. Launch, Urgent, Client work`}
                value={name}
                onChange={(event) => {
                  setName(event.currentTarget.value);
                  setError(null);
                }}
              />
              {error ? (
                <p role="alert" className="text-xs text-destructive">
                  {error}
                </p>
              ) : null}
            </div>
          </DialogPanel>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => finishCustomGroupNameRequest(null)}
            >
              <T>Cancel</T>
            </Button>
            <Button type="submit">{isRename ? <T>Save</T> : <T>Create group</T>}</Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}
