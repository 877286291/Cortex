"use client";

import {
  ArrowRotateRight,
  ArrowUpFromLine,
  Copy,
  Eye,
  FileArrowDown,
  FilePlus,
  FolderArrowUp,
  FolderPlus,
  TrashBin,
} from "@gravity-ui/icons";
import {Label} from "@heroui/react";
import {ContextMenu} from "@heroui-pro/react";

import type {WsNode} from "./types";

export interface TreeContextMenuProps {
  /** null = closed; otherwise the right-clicked node id + cursor point. */
  menu: {key: string | null; x: number; y: number} | null;
  menuNode: WsNode | null;
  onClose: () => void;
  onUploadFiles: () => void;
  onUploadFolder: () => void;
  onCreate: (kind: "file" | "dir") => void;
  onPreview: () => void;
  onDownload: () => void;
  onCopyPath: () => void;
  onRefresh: () => void;
  onDelete: () => void;
}

/**
 * Right-click menu for the directory tree.
 *
 * The tree has many dynamic rows, so none of them can be a ContextMenu.Trigger
 * of its own. The parent instead captures `contextmenu` on the tree wrapper
 * (native listener, same pattern as the row-click handler) and opens this
 * controlled menu. The invisible 1px trigger is pinned to the cursor point,
 * so the popover — which anchors to its trigger — appears where the user
 * right-clicked.
 */
export function TreeContextMenu({
  menu,
  menuNode,
  onClose,
  onUploadFiles,
  onUploadFolder,
  onCreate,
  onPreview,
  onDownload,
  onCopyPath,
  onRefresh,
  onDelete,
}: TreeContextMenuProps) {
  const isFile = menuNode?.type === "file";
  const onBlank = menu != null && menu.key == null;
  return (
    <ContextMenu open={menu != null} onOpenChange={(open) => !open && onClose()}>
      <ContextMenu.Trigger
        className="pointer-events-none fixed h-px w-px opacity-0"
        style={menu ? {left: menu.x, top: menu.y} : {left: -100, top: -100}}
      >
        {null}
      </ContextMenu.Trigger>
      <ContextMenu.Popover>
        <ContextMenu.Menu>
          <ContextMenu.Item textValue="上传文件" onAction={onUploadFiles}>
            <ArrowUpFromLine className="text-muted size-4" />
            <Label>上传文件</Label>
          </ContextMenu.Item>
          <ContextMenu.Item textValue="上传文件夹" onAction={onUploadFolder}>
            <FolderArrowUp className="text-muted size-4" />
            <Label>上传文件夹</Label>
          </ContextMenu.Item>
          <ContextMenu.Separator />
          <ContextMenu.Item
            textValue="新建文件"
            onAction={() => onCreate("file")}
          >
            <FilePlus className="text-muted size-4" />
            <Label>新建文件</Label>
          </ContextMenu.Item>
          <ContextMenu.Item
            textValue="新建文件夹"
            onAction={() => onCreate("dir")}
          >
            <FolderPlus className="text-muted size-4" />
            <Label>新建文件夹</Label>
          </ContextMenu.Item>
          <ContextMenu.Separator />
          {isFile ? (
            <>
              <ContextMenu.Item textValue="预览" onAction={onPreview}>
                <Eye className="text-muted size-4" />
                <Label>预览</Label>
              </ContextMenu.Item>
              <ContextMenu.Item textValue="下载" onAction={onDownload}>
                <FileArrowDown className="text-muted size-4" />
                <Label>下载</Label>
              </ContextMenu.Item>
            </>
          ) : null}
          {menu?.key ? (
            <>
              <ContextMenu.Item textValue="复制路径" onAction={onCopyPath}>
                <Copy className="text-muted size-4" />
                <Label>复制路径</Label>
              </ContextMenu.Item>
              {menuNode && (
                <>
                  <ContextMenu.Separator />
                  <ContextMenu.Item textValue="删除" variant="danger" onAction={onDelete}>
                    <TrashBin className="text-danger size-4" />
                    <Label>删除</Label>
                  </ContextMenu.Item>
                </>
              )}
            </>
          ) : null}
          {onBlank ? (
            <ContextMenu.Item textValue="刷新" onAction={onRefresh}>
              <ArrowRotateRight className="text-muted size-4" />
              <Label>刷新</Label>
            </ContextMenu.Item>
          ) : null}
        </ContextMenu.Menu>
      </ContextMenu.Popover>
    </ContextMenu>
  );
}
