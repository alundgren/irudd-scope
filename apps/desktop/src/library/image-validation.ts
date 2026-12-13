import { crc32 } from "node:zlib";
import { imageSize } from "image-size";
import { ScopeError } from "@irudd-scope/protocol";

export type ValidatedImageMime =
  | "image/png"
  | "image/jpeg"
  | "image/webp"
  | "image/gif"
  | "image/avif";

export interface ValidateImageOptions {
  maxBytes: number;
  maxDimension: number;
  strictContainer?: boolean;
  label?: string;
}

const IMAGE_SIZE_TYPE_TO_MIME: Record<string, ValidatedImageMime> = {
  png: "image/png",
  jpg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
  avif: "image/avif",
  avis: "image/avif",
};

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const PNG_DEPTHS: Record<number, readonly number[]> = {
  0: [1, 2, 4, 8, 16],
  2: [8, 16],
  3: [1, 2, 4, 8],
  4: [8, 16],
  6: [8, 16],
};

function toBuffer(bytes: Uint8Array): Buffer {
  return Buffer.isBuffer(bytes)
    ? bytes
    : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

function hasAvifCompatibleBrand(bytes: Uint8Array): boolean {
  const buf = toBuffer(bytes);
  if (buf.length < 20 || buf.toString("ascii", 4, 8) !== "ftyp") return false;
  const rawSize = buf.readUInt32BE(0);
  const end = rawSize === 0 ? buf.length : rawSize;
  if (end < 20 || end > buf.length) return false;
  for (let offset = 16; offset + 4 <= end; offset += 4) {
    const brand = buf.toString("ascii", offset, offset + 4);
    if (brand === "avif" || brand === "avis") return true;
  }
  return false;
}

function mimeFromImageSize(
  type: string | undefined,
  bytes: Uint8Array,
): ValidatedImageMime | undefined {
  if (!type) return undefined;
  const mapped = IMAGE_SIZE_TYPE_TO_MIME[type];
  if (mapped) return mapped;
  // mif1/msf1 are generic HEIF major brands; only treat them as AVIF when ftyp lists an AVIF brand.
  if (type === "mif1" || type === "msf1") {
    return hasAvifCompatibleBrand(bytes) ? "image/avif" : undefined;
  }
  return undefined;
}

function formatByteLimit(maxBytes: number): string {
  const mib = 1024 * 1024;
  return maxBytes % mib === 0 ? `${maxBytes / mib} MiB` : `${maxBytes} bytes`;
}

function validDimension(value: number | undefined, maxDimension: number): value is number {
  return Number.isInteger(value) && value! >= 1 && value! <= maxDimension;
}

function validatePngHeader(bytes: Buffer, label: string): void {
  if (
    bytes.length < 33 ||
    !bytes.subarray(0, 8).equals(PNG_SIGNATURE) ||
    bytes.readUInt32BE(8) !== 13 ||
    bytes.toString("ascii", 12, 16) !== "IHDR"
  )
    throw new ScopeError(400, `${label} must be a PNG image.`);
  const validDepth = PNG_DEPTHS[bytes[25]]?.includes(bytes[24]);
  if (!validDepth || bytes[26] !== 0 || bytes[27] !== 0 || bytes[28] > 1)
    throw new ScopeError(400, `${label} PNG header is invalid.`);
}

function validatePngContainer(bytes: Buffer, label: string): void {
  validatePngHeader(bytes, label);
  let offset = 8;
  let imageData = false;
  while (offset + 12 <= bytes.length) {
    const length = bytes.readUInt32BE(offset);
    const end = offset + length + 12;
    if (end > bytes.length) break;
    const kind = bytes.toString("ascii", offset + 4, offset + 8);
    if (
      crc32(bytes.subarray(offset + 4, offset + length + 8)) !==
      bytes.readUInt32BE(offset + length + 8)
    )
      throw new ScopeError(400, `${label} PNG checksum is invalid.`);
    if (kind === "IHDR" && offset !== 8)
      throw new ScopeError(400, `${label} PNG repeats its header.`);
    if (kind === "IDAT" && length > 0) imageData = true;
    if (kind === "IEND" && length === 0 && end === bytes.length && imageData) return;
    offset = end;
  }
  throw new ScopeError(400, `${label} PNG is incomplete.`);
}

function validateJpegContainer(bytes: Buffer, label: string): void {
  if (bytes.length < 4 || bytes.readUInt16BE(bytes.length - 2) !== 0xffd9)
    throw new ScopeError(400, `${label} JPEG is incomplete.`);
}

function validateWebpContainer(bytes: Buffer, label: string): void {
  if (bytes.length < 20 || bytes.readUInt32LE(4) + 8 !== bytes.length)
    throw new ScopeError(400, `${label} WebP length is invalid.`);
  let offset = 12;
  let content = false;
  while (offset + 8 <= bytes.length) {
    const kind = bytes.toString("ascii", offset, offset + 4);
    const size = bytes.readUInt32LE(offset + 4);
    offset += 8 + size + (size % 2);
    if (offset > bytes.length) throw new ScopeError(400, `${label} WebP is incomplete.`);
    if (["VP8 ", "VP8L", "ANMF"].includes(kind) && size > 0) content = true;
  }
  if (offset !== bytes.length || !content)
    throw new ScopeError(400, `${label} WebP has no complete image content.`);
}

function validateStrictContainer(bytes: Uint8Array, mime: ValidatedImageMime, label: string): void {
  const buf = toBuffer(bytes);
  if (mime === "image/png") validatePngContainer(buf, label);
  else if (mime === "image/jpeg") validateJpegContainer(buf, label);
  else if (mime === "image/webp") validateWebpContainer(buf, label);
}

export function validateImageBytes(
  bytes: Uint8Array,
  expectedMime: ValidatedImageMime,
  options: ValidateImageOptions,
): { width: number; height: number } {
  const label = options.label ?? "Image";
  if (bytes.byteLength === 0) throw new ScopeError(400, `${label} is empty.`);
  if (bytes.byteLength > options.maxBytes)
    throw new ScopeError(413, `${label} exceeds ${formatByteLimit(options.maxBytes)}.`);

  let dimensions: { width?: number; height?: number; type?: string };
  try {
    dimensions = imageSize(bytes);
  } catch {
    throw new ScopeError(400, `${label} header is invalid.`);
  }

  if (mimeFromImageSize(dimensions.type, bytes) !== expectedMime)
    throw new ScopeError(400, `${label} bytes do not match its media type.`);

  const { width, height } = dimensions;
  if (!validDimension(width, options.maxDimension) || !validDimension(height, options.maxDimension))
    throw new ScopeError(
      400,
      `${label} dimensions must be between 1 and ${options.maxDimension} pixels.`,
    );

  if (options.strictContainer) validateStrictContainer(bytes, expectedMime, label);
  return { width, height };
}
