import { useEffect, useRef, useState } from "react";
import { X } from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "../renderer/components/ui/dialog.tsx";
import {
  isChatImageMediaType,
  MAX_CHAT_IMAGE_BYTES,
  MAX_CHAT_IMAGE_NAME,
  MAX_CHAT_IMAGES_PER_MESSAGE,
  MAX_CHAT_MESSAGE_IMAGE_BYTES,
  type ChatImageMediaType,
  type ChatImageRef,
  type ChatItem,
} from "./contract.ts";

export type PendingChatImage = {
  key: string;
  mediaType: ChatImageMediaType;
  bytes: Uint8Array;
  name?: string;
  previewUrl: string;
};

export type LightboxChatImage = {
  src: string;
  label: string;
};

function clipboardItemFiles(items: DataTransferItemList | undefined): File[] {
  if (!items) return [];
  const files: File[] = [];
  for (const item of Array.from(items)) {
    if (item.kind !== "file") continue;
    const file = item.getAsFile();
    if (file?.type.startsWith("image/")) files.push(file);
  }
  return files;
}

/** Extracts pasted image files from clipboard data while ignoring non-image items. */
export function extractClipboardImageFiles(data: DataTransfer | null): File[] {
  if (!data) return [];
  const fromItems = clipboardItemFiles(data.items);
  if (fromItems.length > 0 || !data.files) return fromItems;
  return Array.from(data.files).filter((file) => file.type.startsWith("image/"));
}

type ReadCandidateResult =
  | { ok: true; mediaType: ChatImageMediaType; bytes: Uint8Array; name?: string }
  | { ok: false; error: string };

async function readPendingCandidate(file: File): Promise<ReadCandidateResult> {
  if (!isChatImageMediaType(file.type)) {
    return { ok: false, error: "Only PNG, JPEG, WebP, and GIF images can be attached." };
  }
  if (file.size > MAX_CHAT_IMAGE_BYTES) {
    return { ok: false, error: "Each image must be 5 MiB or smaller." };
  }
  let bytes: Uint8Array;
  try {
    bytes = await readImageFileBytes(file);
  } catch {
    return { ok: false, error: "Scope couldn't read that image." };
  }
  if (bytes.byteLength === 0) return { ok: false, error: "Image is empty." };
  if (bytes.byteLength > MAX_CHAT_IMAGE_BYTES) {
    return { ok: false, error: "Each image must be 5 MiB or smaller." };
  }
  const name = file.name.trim().slice(0, MAX_CHAT_IMAGE_NAME);
  return { ok: true, mediaType: file.type, bytes, ...(name ? { name } : {}) };
}

/** Reads and validates a batch of image files against per-message count and byte limits. */
export async function preparePendingImages(
  files: readonly File[],
  existing: readonly PendingChatImage[],
  nextKey: () => string,
  isMounted: () => boolean,
): Promise<{ additions: PendingChatImage[]; error?: string }> {
  let count = existing.length;
  let totalBytes = existing.reduce((sum, entry) => sum + entry.bytes.byteLength, 0);
  const additions: PendingChatImage[] = [];
  let error: string | undefined;

  for (const file of files) {
    if (count >= MAX_CHAT_IMAGES_PER_MESSAGE) {
      error ??= `You can attach at most ${MAX_CHAT_IMAGES_PER_MESSAGE} images per message.`;
      break;
    }
    const candidate = await readPendingCandidate(file);
    if (!isMounted()) break;
    if (!candidate.ok) {
      error ??= candidate.error;
      continue;
    }
    if (totalBytes + candidate.bytes.byteLength > MAX_CHAT_MESSAGE_IMAGE_BYTES) {
      error ??= "Attached images exceed the 12 MiB message limit.";
      continue;
    }
    additions.push({
      key: nextKey(),
      mediaType: candidate.mediaType,
      bytes: candidate.bytes,
      ...(candidate.name ? { name: candidate.name } : {}),
      previewUrl: createImageObjectUrl(candidate.bytes, candidate.mediaType),
    });
    count += 1;
    totalBytes += candidate.bytes.byteLength;
  }
  return { additions, error };
}

/** Reads a browser `File` into a `Uint8Array`, with a FileReader fallback for jsdom. */
export async function readImageFileBytes(file: File): Promise<Uint8Array> {
  if (typeof file.arrayBuffer === "function") {
    return new Uint8Array(await file.arrayBuffer());
  }
  return new Promise<Uint8Array>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (reader.result instanceof ArrayBuffer) resolve(new Uint8Array(reader.result));
      else reject(new Error("Could not read image file."));
    };
    reader.onerror = () => reject(new Error("Could not read image file."));
    reader.readAsArrayBuffer(file);
  });
}

/** Creates an object URL from image bytes with an owned ArrayBuffer copy. */
export function createImageObjectUrl(bytes: Uint8Array, mediaType: ChatImageMediaType): string {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return URL.createObjectURL(new Blob([copy], { type: mediaType }));
}

function collectReferencedImageIds(items: readonly ChatItem[]): Set<string> {
  const ids = new Set<string>();
  for (const item of items) {
    if (item.kind === "message" && item.images?.length) {
      for (const image of item.images) ids.add(image.id);
    }
  }
  return ids;
}

/**
 * Loads persisted chat screenshots via `window.scopeChat.image`, caches their object URLs
 * for the mounted target, prunes stale entries, and revokes every URL on unmount.
 */
export function useChatImages(items: readonly ChatItem[]) {
  const [urls, setUrls] = useState<Record<string, string>>({});
  const [failed, setFailed] = useState<Record<string, true>>({});
  const cacheRef = useRef<Map<string, string>>(new Map());
  const inflightRef = useRef<Set<string>>(new Set());
  const activeIdsRef = useRef<Set<string>>(new Set());
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    const cache = cacheRef.current;
    const inflight = inflightRef.current;
    return () => {
      mountedRef.current = false;
      for (const url of cache.values()) URL.revokeObjectURL(url);
      cache.clear();
      inflight.clear();
    };
  }, []);

  useEffect(() => {
    const activeIds = collectReferencedImageIds(items);
    activeIdsRef.current = activeIds;
    const cache = cacheRef.current;
    const removedIds: string[] = [];
    for (const [id, url] of cache) {
      if (!activeIds.has(id)) {
        URL.revokeObjectURL(url);
        cache.delete(id);
        removedIds.push(id);
      }
    }
    if (removedIds.length > 0) {
      setUrls((prev) => {
        const next = { ...prev };
        for (const id of removedIds) delete next[id];
        return next;
      });
      setFailed((prev) => {
        const next = { ...prev };
        let changed = false;
        for (const id of removedIds) {
          if (id in next) {
            delete next[id];
            changed = true;
          }
        }
        return changed ? next : prev;
      });
    }
    if (typeof window.scopeChat?.image !== "function") return;
    for (const id of activeIds) {
      if (cache.has(id) || inflightRef.current.has(id)) continue;
      inflightRef.current.add(id);
      void window.scopeChat
        .image({ id })
        .then((data) => {
          inflightRef.current.delete(id);
          if (!mountedRef.current || !activeIdsRef.current.has(id)) return;
          if (!data) {
            setFailed((prev) => (prev[id] ? prev : { ...prev, [id]: true }));
            return;
          }
          if (cache.has(id)) return;
          const url = createImageObjectUrl(data.bytes, data.mediaType);
          cache.set(id, url);
          setUrls((prev) => (prev[id] === url ? prev : { ...prev, [id]: url }));
        })
        .catch(() => {
          inflightRef.current.delete(id);
          if (mountedRef.current && activeIdsRef.current.has(id)) {
            setFailed((prev) => (prev[id] ? prev : { ...prev, [id]: true }));
          }
        });
    }
  }, [items]);

  return { urls, failed };
}

export function ComposerAttachmentStrip({
  images,
  disabled,
  onRemove,
}: {
  images: readonly PendingChatImage[];
  disabled: boolean;
  onRemove: (key: string) => void;
}) {
  if (images.length === 0) return null;
  return (
    <div className="chat-attachments" aria-label="Attached images">
      {images.map((image, index) => {
        const label = image.name || `Attached image ${index + 1}`;
        return (
          <div key={image.key} className="chat-attachment">
            <img className="chat-attachment-thumb" src={image.previewUrl} alt={label} />
            <button
              type="button"
              className="chat-attachment-remove"
              aria-label={`Remove ${label}`}
              title={`Remove ${label}`}
              disabled={disabled}
              onClick={() => onRemove(image.key)}
            >
              <X aria-hidden />
            </button>
          </div>
        );
      })}
    </div>
  );
}

export function MessageImages({
  images,
  urls,
  failed,
  onOpen,
}: {
  images: readonly ChatImageRef[];
  urls: Record<string, string>;
  failed: Record<string, true>;
  onOpen: (image: LightboxChatImage) => void;
}) {
  return (
    <div className="chat-message-images">
      {images.map((image, index) => {
        const label = image.name || `Screenshot ${index + 1}`;
        const src = urls[image.id];
        if (src) {
          return (
            <button
              key={image.id}
              type="button"
              className="chat-message-image-btn"
              aria-label={`View ${label}`}
              onClick={() => onOpen({ src, label })}
            >
              <img className="chat-message-image" src={src} alt={label} />
            </button>
          );
        }
        return (
          <span
            key={image.id}
            className="chat-message-image-fallback"
            role={failed[image.id] ? "status" : undefined}
            aria-busy={failed[image.id] ? undefined : "true"}
          >
            {failed[image.id] ? "Image unavailable" : "Loading image…"}
          </span>
        );
      })}
    </div>
  );
}

export function ChatImageLightbox({
  image,
  onClose,
}: {
  image: LightboxChatImage | null;
  onClose: () => void;
}) {
  return (
    <Dialog
      open={Boolean(image)}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent className="chat-lightbox-dialog">
        <DialogHeader>
          <DialogTitle className="chat-lightbox-title">{image?.label || "Image"}</DialogTitle>
        </DialogHeader>
        <div className="chat-lightbox-body">
          {image && <img className="chat-lightbox-img" src={image.src} alt={image.label} />}
        </div>
      </DialogContent>
    </Dialog>
  );
}
