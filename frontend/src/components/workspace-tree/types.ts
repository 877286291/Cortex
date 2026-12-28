import type {WorkspaceFilePreview} from "../../lib/api";
import type {ArtifactRef} from "../../lib/artifacts";

/** Workspace tree node extended with a stable key (its relative path). */
export interface WsNode {
  id: string;
  name: string;
  type: "dir" | "file";
  size?: number;
  expanded?: boolean;
  children?: WsNode[];
}

/**
 * Right-click "new file / new folder" dialog draft, lifted into useWorkspace
 * so the typed name survives aside remounts (see the useWorkspace note).
 */
export interface WsCreateDraft {
  kind: "file" | "dir";
  /** Node the new item goes under; HOME_DIR_ID means the workspace root. */
  parentKey: string;
  name: string;
  busy: boolean;
  error: string | null;
}

/** Fetched at panel level (survives tab unmounts). */
export interface PreviewResult {
  path: string;
  nonce: number;
  file: (WorkspaceFilePreview & Partial<ArtifactRef>) | null;
  error: string | null;
}
