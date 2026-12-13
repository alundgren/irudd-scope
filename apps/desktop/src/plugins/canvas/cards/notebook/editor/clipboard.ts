import { CANVAS_IMAGE_MIMES, type CanvasImageMime } from "../../../contract.ts";
import { isRich, type Line, type RichLine } from "./lines.ts";

const ALLOWED_IMAGE_MIME_SET = new Set<string>(CANVAS_IMAGE_MIMES);

export function isAllowedCanvasImageMime(mime: string): mime is CanvasImageMime {
  return ALLOWED_IMAGE_MIME_SET.has(mime);
}

/** The supported image files on a clipboard. */
export function extractClipboardImages(dataTransfer: DataTransfer | null): File[] {
  if (!dataTransfer) return [];
  const files: File[] = [];
  if (dataTransfer.items) {
    for (const item of Array.from(dataTransfer.items)) {
      if (item.kind === "file" && isAllowedCanvasImageMime(item.type)) {
        const file = item.getAsFile();
        if (file) files.push(file);
      }
    }
  }
  if (!files.length && dataTransfer.files) {
    for (const file of Array.from(dataTransfer.files)) {
      if (isAllowedCanvasImageMime(file.type)) files.push(file);
    }
  }
  return files;
}

/**
 * Pasted text becomes one paragraph per line. Formatting from other programs is not read:
 * the clipboard's HTML is ignored, and the text is not parsed as Markdown.
 */
export function plainTextToLines(text: string): RichLine[] {
  return text
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => ({ kind: "paragraph", inlines: [{ type: "text", text: line }] }));
}

/** The plain text that copy and cut put on the clipboard, one line of text per line. */
export function linesToPlainText(
  lines: readonly Line[],
  pageTitle: (pageId: string) => string,
): string {
  return lines
    .map((line) => {
      if (isRich(line)) {
        return line.inlines
          .map((node) => (node.type === "text" ? node.text : pageTitle(node.pageId)))
          .join("");
      }
      if (line.kind === "code") return line.text;
      return line.kind === "image" ? line.caption : "---";
    })
    .join("\n");
}
