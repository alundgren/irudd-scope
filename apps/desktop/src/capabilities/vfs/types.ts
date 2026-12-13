export type VfsAuthor = "person" | "app" | "cli" | `agent:${string}` | `model:${string}`;

export type VfsAction =
  | "create"
  | "write"
  | "rename"
  | "move"
  | "copy"
  | "delete"
  | "replace"
  | "restore";

export type VfsRef = string | { readonly path: string } | { readonly id: number };

export type VfsEntry = {
  readonly id: number;
  readonly parent: number | null;
  readonly path: string;
  readonly name: string;
  readonly folder: boolean;
  readonly size: number;
  readonly version: number;
  readonly modified: number;
};

export type VfsRevision = {
  readonly id: number;
  readonly entryId: number;
  readonly author: string;
  readonly action: VfsAction;
  readonly path: string;
  readonly fromPath: string | null;
  readonly contentId: number | null;
  readonly replacedId: number | null;
  readonly createdAt: number;
};

export type VfsDeletedEntry = {
  readonly id: number;
  readonly deleteRevisionId: number;
  readonly path: string;
  readonly name: string;
  readonly folder: boolean;
  readonly size: number;
  readonly deletedAt: number;
  readonly author: string;
  readonly itemCount: number;
};

export type VfsOp =
  | { readonly op: "mkdir"; readonly path: string; readonly parents?: boolean }
  | {
      readonly op: "write";
      readonly ref: VfsRef;
      readonly bytes: Uint8Array;
      readonly ifVersion?: number | null;
      readonly parents?: boolean;
    }
  | { readonly op: "rename"; readonly ref: VfsRef; readonly name: string }
  | {
      readonly op: "move";
      readonly ref: VfsRef;
      readonly to: string;
      readonly overwrite?: boolean;
      readonly parents?: boolean;
    }
  | {
      readonly op: "copy";
      readonly ref: VfsRef;
      readonly to: string;
      readonly overwrite?: boolean;
      readonly parents?: boolean;
    }
  | {
      readonly op: "remove";
      readonly ref: VfsRef;
      readonly recursive?: boolean;
      readonly ifVersion?: number;
    }
  | { readonly op: "restore"; readonly id: number };

export type VfsChange =
  | { readonly kind: "created"; readonly entry: VfsEntry }
  | { readonly kind: "written"; readonly entry: VfsEntry }
  | { readonly kind: "moved"; readonly entry: VfsEntry; readonly fromPath: string }
  | {
      readonly kind: "deleted";
      readonly id: number;
      readonly path: string;
      readonly folder: boolean;
    };

export type VfsChangeEvent = {
  readonly seq: number;
  readonly change: VfsChange;
};

export type VfsSnapshot = {
  readonly seq: number;
  readonly entries: VfsEntry[];
};

export type VfsReadResult = {
  readonly entry: VfsEntry;
  readonly bytes: Uint8Array;
};

export type VfsReadRangeResult = {
  readonly entry: VfsEntry;
  readonly start: number;
  readonly bytes: Uint8Array;
  readonly totalSize: number;
};

export type VfsApplyResult = {
  readonly seq: number;
  readonly results: (VfsEntry | null)[];
  readonly changes: VfsChangeEvent[];
  readonly deletesChanged: boolean;
};

export type VfsLimits = {
  readonly maxFileBytes: number;
  readonly maxAppBytes: number;
  readonly keepRecentDeletes: number;
  readonly maxEntries: number;
};

export type VfsSeedValue =
  | string
  | { readonly text: string }
  | { readonly base64: string }
  | { readonly folder: true };

export type VfsSeedRecord = Record<string, VfsSeedValue>;

/**
 * Per-tab VFS store contract. Methods are async so SQLite work can later move
 * to a worker thread without changing callers.
 */
export type AppVfsBackend = {
  stat: (tabId: string, ref: VfsRef) => Promise<VfsEntry>;
  list: (tabId: string, ref?: VfsRef) => Promise<VfsEntry[]>;
  walk: (tabId: string, ref?: VfsRef) => Promise<VfsEntry[]>;
  read: (tabId: string, ref: VfsRef, limit?: number) => Promise<VfsReadResult>;
  readRange: (
    tabId: string,
    ref: VfsRef,
    start: number,
    length: number,
  ) => Promise<VfsReadRangeResult>;
  history: (tabId: string, ref: VfsRef) => Promise<VfsRevision[]>;
  snapshot: (tabId: string) => Promise<VfsSnapshot>;
  recentDeletes: (tabId: string) => Promise<VfsDeletedEntry[]>;
  apply: (tabId: string, ops: readonly VfsOp[], author: VfsAuthor) => Promise<VfsApplyResult>;
  watch: (tabId: string, listener: (event: VfsChangeEvent) => void) => () => void;
  watchDeleted: (tabId: string, listener: () => void) => () => void;
};

export function compareVfsEntries(
  a: { folder: boolean; name: string },
  b: { folder: boolean; name: string },
): number {
  if (a.folder !== b.folder) return a.folder ? -1 : 1;
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
}

export function rootVfsEntry(): VfsEntry {
  return {
    id: 0,
    parent: null,
    path: "/",
    name: "",
    folder: true,
    size: 0,
    version: 0,
    modified: 0,
  };
}
