import { useCallback, useEffect, useRef, useState } from "react";
import type { CardContent } from "../../../../canvas-records/contract.ts";
import { imagesOf } from "./contract.ts";

export type BlobUrlRegistry = {
  /** Resolved object URL for a blobId, or undefined while loading. */
  urls: Record<string, string>;
  /** Registers an already-created local object URL (e.g. immediately on clipboard paste). */
  register: (blobId: string, bytes: Uint8Array, mime: string) => string;
};

/**
 * Loads image blobs for a notebook card via authenticated IPC and caches their object URLs
 * until unmount or card change. Never leaks object URLs.
 */
export function useNotebookBlobs(
  tabId: string,
  cardId: string,
  content: CardContent,
): BlobUrlRegistry {
  const [urls, setUrls] = useState<Record<string, string>>({});
  const cacheRef = useRef<Map<string, string>>(new Map());
  const inflightRef = useRef<Set<string>>(new Set());

  // Clean up object URLs on unmount or card change.
  useEffect(() => {
    const cache = cacheRef.current;
    const inflight = inflightRef.current;
    return () => {
      for (const url of cache.values()) URL.revokeObjectURL(url);
      cache.clear();
      inflight.clear();
    };
  }, [tabId, cardId]);

  const register = useCallback((blobId: string, bytes: Uint8Array, mime: string): string => {
    const existing = cacheRef.current.get(blobId);
    if (existing) return existing;
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    const url = URL.createObjectURL(new Blob([copy], { type: mime }));
    cacheRef.current.set(blobId, url);
    setUrls((prev) => (prev[blobId] === url ? prev : { ...prev, [blobId]: url }));
    return url;
  }, []);

  useEffect(() => {
    let cancelled = false;
    const images = imagesOf(content);
    const needed = new Set<string>();
    for (const img of Object.values(images)) {
      if (!cacheRef.current.has(img.blobId) && !inflightRef.current.has(img.blobId)) {
        needed.add(img.blobId);
      }
    }
    if (!needed.size || typeof window.scope?.canvasBlobRead !== "function") return;

    for (const blobId of needed) {
      inflightRef.current.add(blobId);
      void window.scope
        .canvasBlobRead({ tabId, cardId, blobId })
        .then((data) => {
          inflightRef.current.delete(blobId);
          if (cancelled || !data) return;
          if (cacheRef.current.has(blobId)) return;
          const copy = new Uint8Array(data.bytes.byteLength);
          copy.set(data.bytes);
          const url = URL.createObjectURL(new Blob([copy], { type: data.mime }));
          cacheRef.current.set(blobId, url);
          setUrls((prev) => (prev[blobId] === url ? prev : { ...prev, [blobId]: url }));
        })
        .catch(() => {
          inflightRef.current.delete(blobId);
        });
    }

    return () => {
      cancelled = true;
    };
  }, [tabId, cardId, content]);

  return { urls, register };
}
