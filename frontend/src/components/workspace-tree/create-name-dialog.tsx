"use client";

import {FilePlus, FolderPlus} from "@gravity-ui/icons";
import {Button, Input, Label, Modal} from "@heroui/react";

import type {WsCreateDraft} from "./types";

interface CreateNameDialogProps {
  draft: WsCreateDraft;
  /** Display name of the parent folder, for the hint line. */
  parentName: string;
  onChange: (patch: Partial<WsCreateDraft>) => void;
  onClose: () => void;
  onConfirm: () => void;
}

/** 新建文件/文件夹命名对话框 */
export function CreateNameDialog({draft, parentName, onChange, onClose, onConfirm}: CreateNameDialogProps) {
  const isFile = draft.kind === "file";
  return (
    <Modal.Backdrop
      isDismissable={!draft.busy}
      isOpen
      onOpenChange={(open) => {
        if (!open && !draft.busy) onClose();
      }}
    >
      <Modal.Container>
        <Modal.Dialog className="sm:max-w-[400px]">
          <Modal.Header>
            <span className="bg-accent/15 text-accent flex size-9 shrink-0 items-center justify-center rounded-full">
              {isFile ? <FilePlus className="size-4" /> : <FolderPlus className="size-4" />}
            </span>
            <Modal.Heading>{isFile ? "新建文件" : "新建文件夹"}</Modal.Heading>
            <span className="flex-1" />
            <Modal.CloseTrigger isDisabled={draft.busy} />
          </Modal.Header>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              onConfirm();
            }}
          >
            <Modal.Body>
              <Label className="text-muted mb-1.5 text-xs font-medium" htmlFor="ws-create-name">
                名称
              </Label>
              <Input
                autoFocus
                id="ws-create-name"
                name="name"
                placeholder={isFile ? "例如 notes.md" : "例如 research"}
                value={draft.name}
                onChange={(e) => onChange({name: e.target.value, error: null})}
                onFocus={(e) => e.currentTarget.select()}
              />
              {draft.error ? (
                <p className="text-danger mt-1.5 text-xs">{draft.error}</p>
              ) : (
                <p className="text-muted mt-1.5 text-xs">将创建在「{parentName}」下</p>
              )}
            </Modal.Body>
            <Modal.Footer>
              <Button isDisabled={draft.busy} variant="tertiary" onPress={onClose}>
                取消
              </Button>
              <Button
                isDisabled={draft.busy || !draft.name.trim()}
                isPending={draft.busy}
                type="submit"
              >
                创建
              </Button>
            </Modal.Footer>
          </form>
        </Modal.Dialog>
      </Modal.Container>
    </Modal.Backdrop>
  );
}
