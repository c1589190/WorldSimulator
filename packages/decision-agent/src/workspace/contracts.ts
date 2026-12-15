export type WorkspaceErrorCode =
  | "INVALID_PATH"
  | "WORKSPACE_ESCAPE"
  | "READ_ONLY_PATH"
  | "NOT_FOUND"
  | "QUOTA_EXCEEDED"
  | "PATCH_TARGET_NOT_FOUND"
  | "PATCH_TARGET_AMBIGUOUS"
  | "SNAPSHOT_NOT_FOUND";

export class WorkspaceError extends Error {
  readonly code: WorkspaceErrorCode;

  constructor(code: WorkspaceErrorCode, message: string) {
    super(message);
    this.name = "WorkspaceError";
    this.code = code;
  }
}

export interface WorkspaceLimits {
  readonly maxFileBytes?: number | undefined;
  readonly maxWorkspaceBytes?: number | undefined;
  readonly maxFiles?: number | undefined;
}

export interface WorkspaceEntry {
  readonly path: string;
  readonly kind: "file" | "dir";
  readonly bytes: number;
  readonly writable: boolean;
  readonly updated_at: string;
}

export interface WorkspaceReadResult {
  readonly path: string;
  readonly content: string;
  readonly total_lines: number;
  readonly start_line: number;
  readonly end_line: number;
  readonly bytes: number;
  readonly sha256: string;
  readonly writable: boolean;
  readonly truncated: boolean;
}

export interface WorkspaceWriteResult {
  readonly path: string;
  readonly bytes: number;
  readonly sha256: string;
}

export interface WorkspacePatchResult {
  readonly path: string;
  readonly replacements: number;
  readonly bytes: number;
  readonly sha256: string;
}

export interface WorkspaceAuditEntry {
  readonly seq: number;
  readonly campaign_id: string;
  readonly seat_id: string;
  readonly round_id: string | null;
  readonly op: string;
  readonly rel_path: string;
  readonly bytes: number;
  readonly sha256: string | null;
  readonly actor: "host" | "agent";
  readonly created_at: string;
}

export interface SeatCharterInput {
  readonly seat_id: string;
  readonly role?: string | undefined;
  readonly objective?: string | undefined;
  readonly country?: string | undefined;
  readonly office?: string | undefined;
  readonly notes?: string | undefined;
}

export interface WorkspaceViewerSnapshot {
  readonly campaign_id: string;
  readonly seat_id: string;
  readonly root_relative: string;
  readonly files: readonly (WorkspaceEntry & { readonly sha256: string })[];
  readonly recent_audit: readonly WorkspaceAuditEntry[];
}
