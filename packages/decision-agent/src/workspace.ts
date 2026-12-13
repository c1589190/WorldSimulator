import { createHash } from "node:crypto";
import {
  chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync,
  realpathSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { dirname, extname, join, posix, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { SeatMessage } from "@worldsim/runtime";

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

interface SnapshotManifestItem {
  readonly path: string;
  readonly sha256: string;
  readonly bytes: number;
}

interface ResolvedLimits {
  readonly maxFileBytes: number;
  readonly maxWorkspaceBytes: number;
  readonly maxFiles: number;
}

const DEFAULT_LIMITS: ResolvedLimits = {
  maxFileBytes: 64 * 1024,
  maxWorkspaceBytes: 1024 * 1024,
  maxFiles: 128,
};

const WRITABLE_PREFIXES = ["working-notes/", "drafts/"] as const;
const STANDARD_DIRS = [
  "working-notes",
  "working-notes/dossiers",
  "working-notes/research",
  "inbox-archive",
  "drafts",
] as const;
const ALLOWED_EXTENSIONS = new Set([".md", ".txt", ".json", ".yaml", ".yml", ".csv"]);

function sha256Hex(input: string | Uint8Array): string {
  return createHash("sha256").update(input).digest("hex");
}

function toSafeSegment(raw: string, alwaysHash = false): string {
  const cleaned = raw
    .replace(/\.\./gu, "__")
    .replace(/[^A-Za-z0-9._-]/gu, "__")
    .replace(/^\.+/u, "")
    .slice(0, 64);
  const base = cleaned.length > 0 ? cleaned : "item";
  const needsHash = alwaysHash || base !== raw || raw.includes("..") || raw.startsWith(".") || raw.length > 64;
  return needsHash ? `${base}--${sha256Hex(raw).slice(0, 8)}` : base;
}

function isWritablePath(relPath: string): boolean {
  if (relPath === "working-notes" || relPath === "drafts") return true;
  return WRITABLE_PREFIXES.some(prefix => relPath.startsWith(prefix));
}

function isWritableFileTarget(relPath: string): boolean {
  return WRITABLE_PREFIXES.some(prefix => relPath.startsWith(prefix) && relPath.length > prefix.length);
}

function toPosixSegments(rawPath: string): string[] {
  return rawPath.split("/").filter(seg => seg.length > 0);
}

export function formatCharterMarkdown(charter: SeatCharterInput): string {
  const lines = [
    `# 席位宪章与职责简报 (${charter.seat_id})`,
    "",
    "> 本文件由主持端 (Host) 自动同步并设为只读；如需记录工作计划、判断与备忘，请写入 `working-notes/` 或 `drafts/`。",
    "",
  ];
  if (charter.country) lines.push(`- **国家**: ${charter.country}`);
  if (charter.office) lines.push(`- **职衔**: ${charter.office}`);
  if (charter.role) lines.push(`- **角色定位**: ${charter.role}`);
  lines.push("");
  lines.push("## 核心目标");
  lines.push("");
  lines.push(charter.objective?.trim() || "（尚未配置额外目标说明）");
  if (charter.notes?.trim()) {
    lines.push("");
    lines.push("## 主持端补充备忘");
    lines.push("");
    lines.push(charter.notes.trim());
  }
  lines.push("");
  return lines.join("\n");
}

function normalizeLimits(limits?: WorkspaceLimits): ResolvedLimits {
  return {
    maxFileBytes: limits?.maxFileBytes ?? DEFAULT_LIMITS.maxFileBytes,
    maxWorkspaceBytes: limits?.maxWorkspaceBytes ?? DEFAULT_LIMITS.maxWorkspaceBytes,
    maxFiles: limits?.maxFiles ?? DEFAULT_LIMITS.maxFiles,
  };
}

export class SeatWorkspace {
  readonly campaignId: string;
  readonly seatId: string;
  readonly rootDir: string;
  private readonly db: DatabaseSync;
  private readonly limits: ResolvedLimits;
  private readonly rootRelative: string;

  constructor(options: {
    readonly campaignId: string;
    readonly seatId: string;
    readonly rootDir: string;
    readonly rootRelative: string;
    readonly db: DatabaseSync;
    readonly limits?: WorkspaceLimits | undefined;
  }) {
    this.campaignId = options.campaignId;
    this.seatId = options.seatId;
    this.rootDir = resolve(options.rootDir);
    this.rootRelative = options.rootRelative;
    this.db = options.db;
    this.limits = normalizeLimits(options.limits);
  }

  ensureInitialized(): void {
    mkdirSync(this.rootDir, { recursive: true, mode: 0o700 });
    for (const rel of STANDARD_DIRS) {
      mkdirSync(join(this.rootDir, rel), { recursive: true, mode: 0o700 });
    }
  }

  private assertNoSymlinkEscape(fullPath: string, normalizedRel: string): void {
    this.ensureInitialized();
    const realRoot = realpathSync(this.rootDir);
    if (lstatSync(this.rootDir).isSymbolicLink()) {
      throw new WorkspaceError("WORKSPACE_ESCAPE", "工作区根目录不允许为符号链接");
    }
    const segments = normalizedRel.length === 0 ? [] : normalizedRel.split("/");
    let cursor = this.rootDir;
    for (const seg of segments) {
      cursor = join(cursor, seg);
      if (existsSync(cursor)) {
        if (lstatSync(cursor).isSymbolicLink()) {
          throw new WorkspaceError("WORKSPACE_ESCAPE", `路径包含被禁止的符号链接: ${normalizedRel}`);
        }
      } else {
        break;
      }
    }
    let ancestor = fullPath;
    while (!existsSync(ancestor)) {
      const parent = dirname(ancestor);
      if (parent === ancestor) break;
      ancestor = parent;
    }
    if (existsSync(ancestor)) {
      const realAncestor = realpathSync(ancestor);
      if (realAncestor !== realRoot && !realAncestor.startsWith(realRoot + sep)) {
        throw new WorkspaceError("WORKSPACE_ESCAPE", `路径解析逃逸出工作区边界: ${normalizedRel}`);
      }
    }
  }

  private resolveSafePath(
    rawPath: string,
    options: { readonly allowRoot?: boolean; readonly requireWritableFile?: boolean },
  ): { readonly normalizedRel: string; readonly fullPath: string } {
    if (typeof rawPath !== "string" || /[\u0000-\u001f\u007f]/u.test(rawPath)) {
      throw new WorkspaceError("INVALID_PATH", "路径包含非法控制字符");
    }
    let normalized = rawPath.replace(/\\/gu, "/").trim();
    if (normalized.startsWith("/") || /^[a-zA-Z]:/u.test(normalized)) {
      throw new WorkspaceError("WORKSPACE_ESCAPE", `禁止使用绝对路径: ${rawPath}`);
    }
    while (normalized.startsWith("./")) normalized = normalized.slice(2);
    normalized = normalized.replace(/\/+$/u, "");
    if (normalized === ".") normalized = "";

    if (normalized.length === 0) {
      if (!options.allowRoot) {
        throw new WorkspaceError("INVALID_PATH", "文件路径不能为空");
      }
      const fullRoot = resolve(this.rootDir);
      this.assertNoSymlinkEscape(fullRoot, "");
      return { normalizedRel: "", fullPath: fullRoot };
    }

    const parts = normalized.split("/");
    for (const part of parts) {
      if (part === "..") {
        throw new WorkspaceError("WORKSPACE_ESCAPE", `禁止路径回溯 (..): ${rawPath}`);
      }
      if (part.length === 0 || part === ".") {
        throw new WorkspaceError("INVALID_PATH", `无效路径片段: ${rawPath}`);
      }
    }
    const cleanRel = parts.join("/");
    const fullPath = resolve(this.rootDir, cleanRel);
    if (fullPath !== this.rootDir && !fullPath.startsWith(this.rootDir + sep)) {
      throw new WorkspaceError("WORKSPACE_ESCAPE", `路径超出工作区根目录: ${rawPath}`);
    }
    this.assertNoSymlinkEscape(fullPath, cleanRel);

    if (options.requireWritableFile) {
      if (!isWritableFileTarget(cleanRel)) {
        throw new WorkspaceError(
          "READ_ONLY_PATH",
          `路径不可写 (${cleanRel})；仅允许修改 working-notes/ 与 drafts/ 下的文件`,
        );
      }
      const ext = extname(cleanRel).toLowerCase();
      if (!ALLOWED_EXTENSIONS.has(ext)) {
        throw new WorkspaceError(
          "INVALID_PATH",
          `不允许的文件扩展名 "${ext || "(无)"}"；允许范围: ${[...ALLOWED_EXTENSIONS].join(", ")}`,
        );
      }
    }

    return { normalizedRel: cleanRel, fullPath };
  }

  private recordAudit(
    actor: "host" | "agent",
    op: string,
    relPath: string,
    bytes: number,
    sha256: string | null,
    roundId?: string,
  ): void {
    this.db.prepare(
      `INSERT INTO workspace_audit(campaign_id, seat_id, round_id, op, rel_path, bytes, sha256, actor, created_at)
       VALUES(?,?,?,?,?,?,?,?,?)`,
    ).run(this.campaignId, this.seatId, roundId ?? null, op, relPath, bytes, sha256, actor, new Date().toISOString());
  }

  private measureWritableUsage(excludeRelPath?: string): { files: number; bytes: number } {
    this.ensureInitialized();
    let files = 0;
    let bytes = 0;
    const walk = (dirFull: string, relPrefix: string): void => {
      const entries = readdirSync(dirFull, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.isSymbolicLink()) continue;
        const childFull = join(dirFull, entry.name);
        const childRel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          walk(childFull, childRel);
        } else if (entry.isFile()) {
          if (excludeRelPath && childRel === excludeRelPath) continue;
          files += 1;
          bytes += statSync(childFull).size;
        }
      }
    };
    for (const root of ["working-notes", "drafts"]) {
      const dirFull = join(this.rootDir, root);
      if (existsSync(dirFull)) walk(dirFull, root);
    }
    return { files, bytes };
  }

  private assertWritableQuota(relPath: string, nextBytes: number): void {
    if (nextBytes > this.limits.maxFileBytes) {
      throw new WorkspaceError(
        "QUOTA_EXCEEDED",
        `单文件大小超限 (${nextBytes} > ${this.limits.maxFileBytes} 字节): ${relPath}`,
      );
    }
    const usage = this.measureWritableUsage(relPath);
    if (usage.files + 1 > this.limits.maxFiles) {
      throw new WorkspaceError(
        "QUOTA_EXCEEDED",
        `工作区可写文件数量超限 (${usage.files + 1} > ${this.limits.maxFiles})`,
      );
    }
    if (usage.bytes + nextBytes > this.limits.maxWorkspaceBytes) {
      throw new WorkspaceError(
        "QUOTA_EXCEEDED",
        `工作区可写总容量超限 (${usage.bytes + nextBytes} > ${this.limits.maxWorkspaceBytes} 字节)`,
      );
    }
  }

  workspaceList(
    dir = "",
    options?: { readonly recursive?: boolean | undefined; readonly maxEntries?: number | undefined },
  ): readonly WorkspaceEntry[] {
    const { normalizedRel, fullPath } = this.resolveSafePath(dir, { allowRoot: true });
    if (!existsSync(fullPath)) {
      throw new WorkspaceError("NOT_FOUND", `目录不存在: ${dir || "."}`);
    }
    const st = lstatSync(fullPath);
    if (!st.isDirectory()) {
      throw new WorkspaceError("INVALID_PATH", `目标不是目录: ${dir}`);
    }
    const recursive = options?.recursive ?? false;
    const maxEntries = Math.max(1, Math.min(options?.maxEntries ?? 500, 2000));
    const collected: WorkspaceEntry[] = [];

    const visit = (curFull: string, curRel: string): void => {
      if (collected.length >= maxEntries) return;
      const dirents = readdirSync(curFull, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of dirents) {
        if (collected.length >= maxEntries) break;
        if (entry.isSymbolicLink()) continue;
        const childFull = join(curFull, entry.name);
        const childRel = curRel ? `${curRel}/${entry.name}` : entry.name;
        const childStat = statSync(childFull);
        if (entry.isDirectory()) {
          collected.push({
            path: childRel,
            kind: "dir",
            bytes: 0,
            writable: isWritablePath(childRel),
            updated_at: childStat.mtime.toISOString(),
          });
          if (recursive) visit(childFull, childRel);
        } else if (entry.isFile()) {
          collected.push({
            path: childRel,
            kind: "file",
            bytes: childStat.size,
            writable: isWritableFileTarget(childRel),
            updated_at: childStat.mtime.toISOString(),
          });
        }
      }
    };

    visit(fullPath, normalizedRel);
    return collected;
  }

  workspaceRead(
    relPath: string,
    options?: { readonly startLine?: number | undefined; readonly endLine?: number | undefined; readonly maxChars?: number | undefined },
  ): WorkspaceReadResult {
    const { normalizedRel, fullPath } = this.resolveSafePath(relPath, { allowRoot: false });
    if (!existsSync(fullPath)) {
      throw new WorkspaceError("NOT_FOUND", `文件不存在: ${normalizedRel}`);
    }
    const st = lstatSync(fullPath);
    if (!st.isFile()) {
      throw new WorkspaceError("INVALID_PATH", `目标不是普通文件: ${normalizedRel}`);
    }
    const buf = readFileSync(fullPath);
    const fullText = buf.toString("utf8");
    const hash = sha256Hex(buf);
    const lines = fullText.length === 0 ? [] : fullText.split(/\r?\n/u);
    const totalLines = lines.length;

    const startLine = Math.max(1, options?.startLine ?? 1);
    const endLine = totalLines === 0
      ? 0
      : Math.min(totalLines, Math.max(startLine, options?.endLine ?? totalLines));
    const sliced = totalLines === 0 || startLine > totalLines
      ? ""
      : lines.slice(startLine - 1, endLine).join("\n");

    const maxChars = options?.maxChars ?? 32_000;
    const truncated = sliced.length > maxChars;
    const content = truncated ? sliced.slice(0, maxChars) : sliced;

    return {
      path: normalizedRel,
      content,
      total_lines: totalLines,
      start_line: totalLines === 0 ? 0 : Math.min(startLine, totalLines + 1),
      end_line: endLine,
      bytes: buf.byteLength,
      sha256: hash,
      writable: isWritableFileTarget(normalizedRel),
      truncated,
    };
  }

  workspaceWrite(
    relPath: string,
    content: string,
    meta?: { readonly roundId?: string | undefined },
  ): WorkspaceWriteResult {
    const { normalizedRel, fullPath } = this.resolveSafePath(relPath, { requireWritableFile: true });
    if (existsSync(fullPath) && lstatSync(fullPath).isDirectory()) {
      throw new WorkspaceError("INVALID_PATH", `目标路径已存在且为目录: ${normalizedRel}`);
    }
    const buf = Buffer.from(content, "utf8");
    this.assertWritableQuota(normalizedRel, buf.byteLength);
    mkdirSync(dirname(fullPath), { recursive: true, mode: 0o700 });
    writeFileSync(fullPath, buf, { mode: 0o600 });
    chmodSync(fullPath, 0o600);
    const hash = sha256Hex(buf);
    this.recordAudit("agent", "write", normalizedRel, buf.byteLength, hash, meta?.roundId);
    return { path: normalizedRel, bytes: buf.byteLength, sha256: hash };
  }

  workspacePatch(
    relPath: string,
    oldText: string,
    newText: string,
    meta?: { readonly roundId?: string | undefined; readonly replaceAll?: boolean | undefined },
  ): WorkspacePatchResult {
    if (oldText.length === 0) {
      throw new WorkspaceError("INVALID_PATH", "patch 的 oldText 不能为空");
    }
    const { normalizedRel, fullPath } = this.resolveSafePath(relPath, { requireWritableFile: true });
    if (!existsSync(fullPath) || !lstatSync(fullPath).isFile()) {
      throw new WorkspaceError("NOT_FOUND", `待修补文件不存在: ${normalizedRel}`);
    }
    const current = readFileSync(fullPath, "utf8");
    const parts = current.split(oldText);
    const occurrences = parts.length - 1;
    if (occurrences === 0) {
      throw new WorkspaceError("PATCH_TARGET_NOT_FOUND", `未在 ${normalizedRel} 中找到匹配的 oldText`);
    }
    if (occurrences > 1 && !meta?.replaceAll) {
      throw new WorkspaceError(
        "PATCH_TARGET_AMBIGUOUS",
        `${normalizedRel} 中存在 ${occurrences} 处匹配，请提供更精确上下文或设置 replaceAll=true`,
      );
    }
    const updated = parts.join(newText);
    const buf = Buffer.from(updated, "utf8");
    this.assertWritableQuota(normalizedRel, buf.byteLength);
    writeFileSync(fullPath, buf, { mode: 0o600 });
    chmodSync(fullPath, 0o600);
    const hash = sha256Hex(buf);
    this.recordAudit("agent", "patch", normalizedRel, buf.byteLength, hash, meta?.roundId);
    return { path: normalizedRel, replacements: occurrences, bytes: buf.byteLength, sha256: hash };
  }

  workspaceDelete(
    relPath: string,
    meta?: { readonly roundId?: string | undefined },
  ): { readonly path: string; readonly deleted: true } {
    const { normalizedRel, fullPath } = this.resolveSafePath(relPath, { requireWritableFile: true });
    if (!existsSync(fullPath)) {
      throw new WorkspaceError("NOT_FOUND", `待删除文件不存在: ${normalizedRel}`);
    }
    const st = lstatSync(fullPath);
    if (!st.isFile()) {
      throw new WorkspaceError("INVALID_PATH", `仅允许删除普通文件: ${normalizedRel}`);
    }
    rmSync(fullPath);
    this.recordAudit("agent", "delete", normalizedRel, 0, null, meta?.roundId);
    return { path: normalizedRel, deleted: true };
  }

  syncCharter(
    charter: SeatCharterInput,
    meta?: { readonly roundId?: string | undefined },
  ): { readonly changed: boolean; readonly sha256: string } {
    return this.syncReadOnly("00-charter.md", formatCharterMarkdown(charter), "sync_charter", meta?.roundId);
  }

  syncSharedGuide(markdown: string) {
    return this.syncReadOnly("01-shared-guide.md", markdown, "sync_guide");
  }

  private syncReadOnly(rel: string, markdown: string, operation: string, roundId?: string) {
    this.ensureInitialized();
    const full = join(this.rootDir, rel);
    this.assertNoSymlinkEscape(full, rel);
    if (lstatSync(full, { throwIfNoEntry: false })?.isSymbolicLink()) throw new WorkspaceError("WORKSPACE_ESCAPE", "只读文件不可使用符号链接");
    const buf = Buffer.from(markdown, "utf8");
    const nextHash = sha256Hex(buf);
    if (existsSync(full) && lstatSync(full).isFile()) {
      const currentHash = sha256Hex(readFileSync(full));
      if (currentHash === nextHash) {
        return { changed: false, sha256: nextHash };
      }
    }
    writeFileSync(full, buf, { mode: 0o600 });
    chmodSync(full, 0o600);
    this.recordAudit("host", operation, rel, buf.byteLength, nextHash, roundId);
    return { changed: true, sha256: nextHash };
  }

  syncInboxMessage(message: SeatMessage): { readonly path: string; readonly changed: boolean; readonly sha256: string } {
    this.ensureInitialized();
    const safeKind = message.kind.replace(/[^a-z0-9_-]/giu, "_");
    const shortId = sha256Hex(message.message_id).slice(0, 8);
    const seq = String(message.sequence).padStart(6, "0");
    const rel = `inbox-archive/seq-${seq}-${safeKind}-${shortId}.json`;
    const full = join(this.rootDir, rel);
    const buf = Buffer.from(JSON.stringify(message, null, 2) + "\n", "utf8");
    const nextHash = sha256Hex(buf);
    if (existsSync(full) && lstatSync(full).isFile()) {
      const currentHash = sha256Hex(readFileSync(full));
      if (currentHash === nextHash) {
        return { path: rel, changed: false, sha256: nextHash };
      }
    }
    writeFileSync(full, buf, { mode: 0o600 });
    chmodSync(full, 0o600);
    this.recordAudit("host", "sync_inbox", rel, buf.byteLength, nextHash, message.round_id ?? undefined);
    return { path: rel, changed: true, sha256: nextHash };
  }

  private collectAllFiles(): readonly { readonly rel: string; readonly full: string }[] {
    this.ensureInitialized();
    const results: { rel: string; full: string }[] = [];
    const walk = (dirFull: string, relPrefix: string): void => {
      const dirents = readdirSync(dirFull, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of dirents) {
        if (entry.isSymbolicLink()) continue;
        const childFull = join(dirFull, entry.name);
        const childRel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          walk(childFull, childRel);
        } else if (entry.isFile()) {
          results.push({ rel: childRel, full: childFull });
        }
      }
    };
    walk(this.rootDir, "");
    return results;
  }

  snapshotBranchState(nodeHash: string): { readonly node_hash: string; readonly file_count: number; readonly created_at: string } {
    const files = this.collectAllFiles();
    const createdAt = new Date().toISOString();
    const manifest: SnapshotManifestItem[] = [];
    const upsertBlob = this.db.prepare("INSERT OR IGNORE INTO workspace_blobs(sha256, content) VALUES(?, ?)");
    const upsertSnap = this.db.prepare(
      `INSERT INTO workspace_snapshots(campaign_id, seat_id, node_hash, created_at, manifest_json)
       VALUES(?, ?, ?, ?, ?)
       ON CONFLICT(campaign_id, seat_id, node_hash) DO UPDATE SET
         created_at = excluded.created_at,
         manifest_json = excluded.manifest_json`,
    );

    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const file of files) {
        const buf = readFileSync(file.full);
        const hash = sha256Hex(buf);
        upsertBlob.run(hash, buf);
        manifest.push({ path: file.rel, sha256: hash, bytes: buf.byteLength });
      }
      upsertSnap.run(this.campaignId, this.seatId, nodeHash, createdAt, JSON.stringify(manifest));
      this.recordAudit("host", "snapshot", `.snapshot/${nodeHash}`, manifest.length, sha256Hex(JSON.stringify(manifest)));
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }

    return { node_hash: nodeHash, file_count: manifest.length, created_at: createdAt };
  }

  restoreBranchState(nodeHash: string): { readonly node_hash: string; readonly restored_files: number; readonly removed_files: number } {
    const snapRow = this.db.prepare(
      "SELECT manifest_json FROM workspace_snapshots WHERE campaign_id=? AND seat_id=? AND node_hash=?",
    ).get(this.campaignId, this.seatId, nodeHash);
    if (!snapRow) {
      throw new WorkspaceError("SNAPSHOT_NOT_FOUND", `未找到节点 ${nodeHash} 的工作区快照`);
    }
    const manifest = JSON.parse(String(snapRow.manifest_json)) as readonly SnapshotManifestItem[];
    const selectBlob = this.db.prepare("SELECT content FROM workspace_blobs WHERE sha256=?");
    const contents = new Map<string, Buffer>();
    for (const item of manifest) {
      const blobRow = selectBlob.get(item.sha256);
      if (!blobRow || !(blobRow.content instanceof Uint8Array)) {
        throw new WorkspaceError("SNAPSHOT_NOT_FOUND", `快照对象缺失 (${item.path}: ${item.sha256})`);
      }
      contents.set(item.path, Buffer.from(blobRow.content));
    }

    const expectedPaths = new Set(manifest.map(item => item.path));
    const currentFiles = this.collectAllFiles();
    let removed = 0;
    for (const existing of currentFiles) {
      if (!expectedPaths.has(existing.rel)) {
        rmSync(existing.full);
        removed += 1;
      }
    }
    this.ensureInitialized();
    for (const item of manifest) {
      const { fullPath } = this.resolveSafePath(item.path, { allowRoot: false });
      const buf = contents.get(item.path)!;
      mkdirSync(dirname(fullPath), { recursive: true, mode: 0o700 });
      writeFileSync(fullPath, buf, { mode: 0o600 });
      chmodSync(fullPath, 0o600);
    }

    this.recordAudit("host", "restore", `.snapshot/${nodeHash}`, manifest.length, sha256Hex(JSON.stringify(manifest)));
    return { node_hash: nodeHash, restored_files: manifest.length, removed_files: removed };
  }

  listSnapshots(): readonly { readonly node_hash: string; readonly created_at: string; readonly file_count: number }[] {
    return this.db.prepare(
      "SELECT node_hash, created_at, manifest_json FROM workspace_snapshots WHERE campaign_id=? AND seat_id=? ORDER BY rowid DESC",
    ).all(this.campaignId, this.seatId).map(row => ({
      node_hash: String(row.node_hash),
      created_at: String(row.created_at),
      file_count: (JSON.parse(String(row.manifest_json)) as unknown[]).length,
    }));
  }

  exportForViewer(auditLimit = 50): WorkspaceViewerSnapshot {
    const files = this.collectAllFiles().map(file => {
      const st = statSync(file.full);
      const buf = readFileSync(file.full);
      return {
        path: file.rel,
        kind: "file" as const,
        bytes: st.size,
        writable: isWritableFileTarget(file.rel),
        updated_at: st.mtime.toISOString(),
        sha256: sha256Hex(buf),
      };
    });
    const rows = this.db.prepare(
      `SELECT seq, campaign_id, seat_id, round_id, op, rel_path, bytes, sha256, actor, created_at
       FROM workspace_audit WHERE campaign_id=? AND seat_id=? ORDER BY seq DESC LIMIT ?`,
    ).all(this.campaignId, this.seatId, Math.max(1, Math.min(auditLimit, 500)));

    return {
      campaign_id: this.campaignId,
      seat_id: this.seatId,
      root_relative: this.rootRelative,
      files,
      recent_audit: rows.map(rowToAuditEntry),
    };
  }
}

function rowToAuditEntry(row: Record<string, unknown>): WorkspaceAuditEntry {
  return {
    seq: Number(row.seq),
    campaign_id: String(row.campaign_id),
    seat_id: String(row.seat_id),
    round_id: row.round_id === null || row.round_id === undefined ? null : String(row.round_id),
    op: String(row.op),
    rel_path: String(row.rel_path),
    bytes: Number(row.bytes),
    sha256: row.sha256 === null || row.sha256 === undefined ? null : String(row.sha256),
    actor: row.actor === "host" ? "host" : "agent",
    created_at: String(row.created_at),
  };
}

export class WorkspaceManager {
  readonly campaignId: string;
  readonly campaignDir: string;
  readonly workspacesDir: string;
  readonly oocFeedbackDir: string;
  private readonly db: DatabaseSync;
  private readonly limits: WorkspaceLimits | undefined;
  private readonly seats = new Map<string, SeatWorkspace>();

  constructor(options: { readonly baseDir: string; readonly campaignId: string; readonly limits?: WorkspaceLimits | undefined }) {
    this.campaignId = options.campaignId;
    const safeCampaign = toSafeSegment(options.campaignId, false);
    this.campaignDir = join(resolve(options.baseDir), safeCampaign);
    this.workspacesDir = join(this.campaignDir, "workspaces");
    this.oocFeedbackDir = join(this.campaignDir, "ooc-feedback");
    this.limits = options.limits;

    mkdirSync(this.campaignDir, { recursive: true, mode: 0o700 });
    mkdirSync(this.workspacesDir, { recursive: true, mode: 0o700 });
    mkdirSync(this.oocFeedbackDir, { recursive: true, mode: 0o700 });

    const dbPath = join(this.campaignDir, "workspace-meta.sqlite");
    this.db = new DatabaseSync(dbPath);
    chmodSync(dbPath, 0o600);
    this.db.exec(`
      PRAGMA busy_timeout=5000;
      PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS workspace_seats (
        campaign_id TEXT NOT NULL,
        seat_id TEXT NOT NULL,
        safe_dir TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY(campaign_id, seat_id)
      );
      CREATE TABLE IF NOT EXISTS workspace_owners (
        campaign_id TEXT NOT NULL,
        private_id TEXT NOT NULL,
        seat_id TEXT NOT NULL,
        participant_id TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY(campaign_id, private_id)
      );
      CREATE TABLE IF NOT EXISTS workspace_audit (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        campaign_id TEXT NOT NULL,
        seat_id TEXT NOT NULL,
        round_id TEXT,
        op TEXT NOT NULL,
        rel_path TEXT NOT NULL,
        bytes INTEGER NOT NULL,
        sha256 TEXT,
        actor TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_workspace_audit_lookup
        ON workspace_audit(campaign_id, seat_id, seq DESC);
      CREATE TABLE IF NOT EXISTS workspace_snapshots (
        campaign_id TEXT NOT NULL,
        seat_id TEXT NOT NULL,
        node_hash TEXT NOT NULL,
        created_at TEXT NOT NULL,
        manifest_json TEXT NOT NULL,
        PRIMARY KEY(campaign_id, seat_id, node_hash)
      );
      CREATE TABLE IF NOT EXISTS workspace_blobs (
        sha256 TEXT PRIMARY KEY,
        content BLOB NOT NULL
      );
      PRAGMA user_version=1;
    `);
  }

  seat(seatId: string, participantId?: string): SeatWorkspace {
    if (participantId !== undefined) {
      // 运行时参与者编号涵盖分支、席位、实际任职人和操作者。新任仅接收正式交接。
      const privateId = "participant/" + sha256Hex(JSON.stringify([seatId, participantId]));
      this.db.prepare(`INSERT INTO workspace_owners VALUES(?,?,?,?,?)
        ON CONFLICT(campaign_id,private_id) DO UPDATE SET updated_at=excluded.updated_at`)
        .run(this.campaignId, privateId, seatId, participantId, new Date().toISOString());
      return this.openSeat(privateId);
    }
    return this.openSeat(seatId);
  }

  private openSeat(seatId: string): SeatWorkspace {
    const cached = this.seats.get(seatId);
    if (cached) {
      cached.ensureInitialized();
      return cached;
    }
    const safeSeatDir = toSafeSegment(seatId, true);
    const rootDir = join(this.workspacesDir, safeSeatDir);
    const rootRelative = posix.join("workspaces", safeSeatDir);
    const ws = new SeatWorkspace({
      campaignId: this.campaignId,
      seatId,
      rootDir,
      rootRelative,
      db: this.db,
      limits: this.limits,
    });
    ws.ensureInitialized();
    this.db.prepare(
      "INSERT OR IGNORE INTO workspace_seats(campaign_id, seat_id, safe_dir, created_at) VALUES(?, ?, ?, ?)",
    ).run(this.campaignId, seatId, safeSeatDir, new Date().toISOString());
    this.seats.set(seatId, ws);
    return ws;
  }

  listKnownSeats(): readonly string[] {
    return this.db.prepare(
      `SELECT DISTINCT COALESCE(o.seat_id,s.seat_id) AS seat_id FROM workspace_seats s
       LEFT JOIN workspace_owners o ON o.campaign_id=s.campaign_id AND o.private_id=s.seat_id
       WHERE s.campaign_id=? ORDER BY seat_id`,
    ).all(this.campaignId).map(row => String(row.seat_id));
  }

  viewerSeat(seatId: string, audience: "host" | "spectator" | { readonly participant_id: string }) {
    if (!this.listKnownSeats().includes(seatId)) return;
    const owners = this.db.prepare(`SELECT private_id, participant_id FROM workspace_owners
      WHERE campaign_id=? AND seat_id=? ORDER BY updated_at DESC, rowid DESC`).all(this.campaignId, seatId);
    if (!owners.length) return this.openSeat(seatId);
    const owner = audience === "host" ? owners[0] : audience === "spectator" ? undefined :
      owners.find(row => row.participant_id === audience.participant_id);
    return owner && this.openSeat(String(owner.private_id));
  }

  auditLog(options?: {
    readonly seatId?: string | undefined;
    readonly roundId?: string | undefined;
    readonly limit?: number | undefined;
  }): readonly WorkspaceAuditEntry[] {
    const clauses = ["campaign_id = ?"];
    const params: (string | number)[] = [this.campaignId];
    if (options?.seatId) {
      clauses.push("seat_id = ?");
      params.push(options.seatId);
    }
    if (options?.roundId) {
      clauses.push("round_id = ?");
      params.push(options.roundId);
    }
    const limit = Math.max(1, Math.min(options?.limit ?? 100, 1000));
    params.push(limit);
    const rows = this.db.prepare(
      `SELECT seq, campaign_id, seat_id, round_id, op, rel_path, bytes, sha256, actor, created_at
       FROM workspace_audit WHERE ${clauses.join(" AND ")} ORDER BY seq DESC LIMIT ?`,
    ).all(...params);
    return rows.map(rowToAuditEntry);
  }

  close(): void {
    this.seats.clear();
    this.db.close();
  }
}

export function summarizeWorkspace(workspace: SeatWorkspace): {
  readonly files: readonly { readonly path: string; readonly bytes: number; readonly writable: boolean }[];
  readonly brief_summary?: string | undefined;
} {
  const files = workspace.workspaceList("", { recursive: true, maxEntries: 100 })
    .filter(entry => entry.kind === "file")
    .map(entry => ({ path: entry.path, bytes: entry.bytes, writable: entry.writable }));
  let briefSummary: string | undefined;
  if (files.some(f => f.path === "working-notes/brief-summary.md")) {
    try {
      briefSummary = workspace.workspaceRead("working-notes/brief-summary.md", { maxChars: 2000 }).content;
    } catch {
      briefSummary = undefined;
    }
  }
  return {
    files,
    ...(briefSummary !== undefined ? { brief_summary: briefSummary } : {}),
  };
}

export { toSafeSegment };
