import {
  createVfsClient,
  type VfsBlobUrl,
  type VfsCallTransport,
  type VfsCoreClient,
  type VfsMkdirOptions,
  type VfsMoveOptions,
  type VfsRemoveOptions,
  type VfsWriteOptions,
} from "../vfs/client.ts";
import { FileError } from "../vfs/paths.ts";
import type {
  VfsApplyResult,
  VfsChangeEvent,
  VfsEntry,
  VfsOp,
  VfsReadRangeResult,
  VfsReadResult,
  VfsRef,
  VfsRevision,
  VfsSnapshot,
} from "../vfs/types.ts";
import type { AppSdkRpc } from "./rpc.ts";

export { FileError };
export type {
  VfsApplyResult,
  VfsBlobUrl,
  VfsChangeEvent,
  VfsEntry,
  VfsMkdirOptions,
  VfsMoveOptions,
  VfsOp,
  VfsReadRangeResult,
  VfsReadResult,
  VfsRef,
  VfsRemoveOptions,
  VfsRevision,
  VfsSnapshot,
  VfsWriteOptions,
};

export type AppVfsClient = Readonly<
  VfsCoreClient & {
    history(ref: VfsRef): Promise<VfsRevision[]>;
    watch(listener: (event: VfsChangeEvent) => void): () => void;
    toBlobUrl(ref: VfsRef, mediaType?: string): Promise<VfsBlobUrl>;
  }
>;

export function createVfsSdk(
  transport: VfsCallTransport,
  subscribeWatch: (listener: (event: VfsChangeEvent) => void) => () => void,
): AppVfsClient {
  const baseVfs = createVfsClient(transport);

  return Object.freeze({
    ...baseVfs,
    async history(ref: VfsRef): Promise<VfsRevision[]> {
      return transport<VfsRevision[]>("history", { ref });
    },
    watch(listener: (event: VfsChangeEvent) => void): () => void {
      return subscribeWatch(listener);
    },
    async toBlobUrl(ref: VfsRef, mediaType = "application/octet-stream"): Promise<VfsBlobUrl> {
      const bytes = await baseVfs.readBytes(ref);
      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      const blob = new Blob([copy], { type: mediaType });
      const url = URL.createObjectURL(blob);
      let revoked = false;
      return {
        url,
        revoke() {
          if (!revoked) {
            revoked = true;
            URL.revokeObjectURL(url);
          }
        },
      };
    },
  });
}

export function createLiveVfs(rpc: AppSdkRpc): AppVfsClient {
  const transport: VfsCallTransport = <T>(method: string, args: unknown): Promise<T> =>
    rpc.callCapability<T>("vfs", method, args);
  return createVfsSdk(transport, (listener) => rpc.onVfsChange(listener));
}
