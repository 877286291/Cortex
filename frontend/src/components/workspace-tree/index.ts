/**
 * Workspace panel module (extracted from the legacy monolithic
 * workspace-tree.tsx): the lifted state hook, the tabbed panel, and the
 * dialogs/terminal/preview sub-components it renders.
 */
export type {WsCreateDraft} from "./types";
export {useWorkspace, type WorkspaceState} from "./use-workspace";
export {WorkspaceTreePanel} from "./workspace-tree-panel";
