"use client";

import {createContext, useContext} from "react";
import type {ArtifactRef} from "./artifacts";

/**
 * Opens a workspace file in the preview panel (right-hand aside).
 *
 * Provided by ChatShell — which owns the workspace state — so deep tree
 * components (the file list rendered under chat messages) can jump to a
 * file's preview without prop-drilling through the routed page component.
 */
export type OpenWorkspacePreview = (path: string, revision?: ArtifactRef) => void;

export const WorkspacePreviewContext = createContext<OpenWorkspacePreview | null>(null);

/** The preview-opener, or null outside the chat shell (e.g. the login page). */
export function useOpenWorkspacePreview(): OpenWorkspacePreview | null {
  return useContext(WorkspacePreviewContext);
}
