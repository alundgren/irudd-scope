export type FileErrorReason =
  | "NotFound"
  | "AlreadyExists"
  | "NotADirectory"
  | "IsADirectory"
  | "DirectoryNotEmpty"
  | "VersionConflict"
  | "InvalidPath"
  | "FileTooLarge"
  | "InvalidOperation";

export const FILE_ERROR_REASONS: readonly FileErrorReason[] = [
  "NotFound",
  "AlreadyExists",
  "NotADirectory",
  "IsADirectory",
  "DirectoryNotEmpty",
  "VersionConflict",
  "InvalidPath",
  "FileTooLarge",
  "InvalidOperation",
] as const;

export class FileError extends Error {
  readonly reason: FileErrorReason;
  readonly path: string;
  readonly detail: string;

  constructor(reason: FileErrorReason, path: string, detail: string) {
    super(detail);
    this.name = "FileError";
    this.reason = reason;
    this.path = path;
    this.detail = detail;
  }
}

export function isFileErrorReason(value: unknown): value is FileErrorReason {
  return typeof value === "string" && (FILE_ERROR_REASONS as readonly string[]).includes(value);
}

export const CHUNK_BYTES = 1024 * 1024; // 1 MiB
export const MAX_FILE_BYTES = 16 * 1024 * 1024; // 16 MiB
export const MAX_APP_BYTES = 128 * 1024 * 1024; // 128 MiB
export const MAX_VFS_BATCH_BYTES = 32 * 1024 * 1024; // 32 MiB
export const MAX_ENTRIES = 50_000;
export const RECENT_DELETES = 10;
export const MAX_SEGMENT_BYTES = 255;

const WINDOWS_DRIVE_RE = /^[A-Za-z]:(?:[\\/]|$)/;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const encoder = new TextEncoder();

function suggestVirtualPath(raw: string): string {
  const withoutDrive = raw.slice(2);
  const parts = withoutDrive.split(/[\\/]+/).filter(Boolean);
  const last = parts.at(-1);
  if (
    last &&
    last !== "." &&
    last !== ".." &&
    !CONTROL_CHAR_RE.test(last) &&
    encoder.encode(last).byteLength <= MAX_SEGMENT_BYTES
  ) {
    return `/${last}`;
  }
  return "/notes.md";
}

/** Validates a single VFS path segment (file or folder name). */
export function validateSegment(segment: string, fullPath: string = segment): string {
  if (typeof segment !== "string" || segment.length === 0) {
    throw new FileError("InvalidPath", fullPath, `Path segment must not be empty: "${fullPath}".`);
  }
  if (segment === "." || segment === "..") {
    throw new FileError(
      "InvalidPath",
      fullPath,
      `Path must not contain "." or ".." segments: "${fullPath}".`,
    );
  }
  if (segment.includes("/") || segment.includes("\\")) {
    throw new FileError(
      "InvalidPath",
      fullPath,
      `Name must not contain "/" or "\\": "${segment}".`,
    );
  }
  if (CONTROL_CHAR_RE.test(segment)) {
    throw new FileError(
      "InvalidPath",
      fullPath,
      `Path must not contain ASCII control characters: "${fullPath}".`,
    );
  }
  if (encoder.encode(segment).byteLength > MAX_SEGMENT_BYTES) {
    throw new FileError(
      "InvalidPath",
      fullPath,
      `Path segment exceeds ${MAX_SEGMENT_BYTES} UTF-8 bytes: "${segment.slice(0, 40)}…".`,
    );
  }
  return segment;
}

/**
 * Validates and splits a Unix-style VFS path into segments.
 * Accepts `/` or `\` separators on input, optional missing leading slash,
 * and optional single trailing slash. Empty string or `/` resolves to root `[]`.
 * Refuses Windows drive paths, doubled slashes, `.`/`..`, control characters,
 * and segments over 255 UTF-8 bytes.
 */
export function parsePath(raw: string): string[] {
  if (typeof raw !== "string") {
    throw new FileError("InvalidPath", String(raw), "Path must be a string.");
  }
  if (WINDOWS_DRIVE_RE.test(raw)) {
    const suggestion = suggestVirtualPath(raw);
    throw new FileError(
      "InvalidPath",
      raw,
      `Disk paths like "${raw}" are not allowed. Use a virtual path like "${suggestion}".`,
    );
  }
  const normalized = raw.replaceAll("\\", "/");
  if (normalized.includes("//")) {
    throw new FileError("InvalidPath", raw, `Path must not contain empty segments: "${raw}".`);
  }
  if (normalized === "" || normalized === "/") return [];
  let trimmed = normalized;
  if (trimmed.startsWith("/")) trimmed = trimmed.slice(1);
  if (trimmed.endsWith("/")) trimmed = trimmed.slice(0, -1);
  if (trimmed === "") return [];
  const segments = trimmed.split("/");
  for (const segment of segments) {
    validateSegment(segment, raw);
  }
  return segments;
}

/** Formats validated segments into a canonical Unix-style path starting with `/`. */
export function formatPath(segments: readonly string[]): string {
  return segments.length === 0 ? "/" : `/${segments.join("/")}`;
}

/** Normalizes a VFS path string into canonical `/a/b` form (or `/` for root). */
export function normalizePath(raw: string): string {
  return formatPath(parsePath(raw));
}

/** Joins a base path and a validated child segment into a canonical VFS path. */
export function joinPath(parentPath: string, name: string): string {
  const base = parsePath(parentPath);
  validateSegment(name, `${parentPath}/${name}`);
  return formatPath([...base, name]);
}

/** Returns the canonical parent path, or null for root `/`. */
export function parentPath(raw: string): string | null {
  const segments = parsePath(raw);
  if (segments.length === 0) return null;
  return formatPath(segments.slice(0, -1));
}

/** Returns the final segment of a path, or `""` for root `/`. */
export function baseName(raw: string): string {
  const segments = parsePath(raw);
  return segments.at(-1) ?? "";
}
