import type { ComponentType } from "react";
import type {
  CanvasCamera,
  CanvasHistoryState,
  CanvasOp,
  CanvasWriteResult,
  CardContent,
} from "../../../canvas-records/contract.ts";
import type { NotebookViewState } from "../contract.ts";
import { BoxesEditor } from "./boxes/editor.tsx";
import { BOXES_IMAGE_PARTS, BoxesImage } from "./boxes/image.tsx";
import { BoxesPicture } from "./boxes/picture.tsx";
import { NotebookEditor } from "./notebook/editor.tsx";
import { NotebookPicture } from "./notebook/picture.tsx";
import { PrototypeEditor } from "./prototype/editor.tsx";
import { PrototypePicture } from "./prototype/picture.tsx";

/** What a card type's editor gets from the canvas. Each `write` is one undo step in the card. */
export type CardEditorProps = {
  tabId?: string;
  cardId: string;
  cardTitle?: string;
  content: CardContent;
  history?: CanvasHistoryState;
  /** Records an agent changed a moment ago, shown lit up for a few seconds. */
  highlighted?: readonly string[];
  editable: boolean;
  active: boolean;
  camera: CanvasCamera;
  onCamera: (camera: CanvasCamera) => void;
  onBack?: () => void;
  /** Main's answer holds the IDs it gave to the `$` names in the ops. */
  write: (label: string, ops: CanvasOp[]) => Promise<CanvasWriteResult> | void;
  step: (direction: "undo" | "redo") => void;
  /** An ID main has reserved for this canvas, so a new record shows before main confirms it. */
  newId: () => string;
  /**
   * Registers what the editor holds but has not written yet, such as unfinished typing. The tab
   * runs it before it closes or Scope quits, then waits for the writes. Returns the cleanup.
   */
  onFlush: (flush: () => void) => () => void;
  /** Registers a layered Escape handler that returns true when it consumed Escape. */
  onEscape?: (handler: () => boolean) => () => void;
  /** Where the editor puts its own tools, inside the unified canvas toolbar. Null until shown. */
  tools: HTMLElement | null;
  /** Where the editor puts its zoom and fit controls, inside the unified toolbar. Null until shown. */
  viewTools?: HTMLElement | null;
  /** Opens the unified toolbar if it is currently stowed (for example, on an uncaught prototype error). */
  onOpenToolbar?: () => void;
  /** Shows or hides the bottom-right dock and offsets the top-right chat latch below a full-width header. */
  onDockVisible?: (visible: boolean) => void;
  /** Saved non-undoable UI state for notebook cards. */
  notebookState?: NotebookViewState;
  onNotebookState?: (next: NotebookViewState) => void;
};

/** What a card type's board picture gets: the content, and which saved card version it shows. */
export type CardPictureProps = {
  tabId: string;
  cardId: string;
  version: number;
  content: CardContent;
};

/**
 * The renderer side of a card type: its full-tab editor, its picture on the board, and the
 * image card chat's agent gets, which draws the whole content as the editor shows it.
 */
export type CardView = {
  Editor: ComponentType<CardEditorProps>;
  Picture: ComponentType<CardPictureProps>;
  /** `parts` selects the drawn elements whose edges together make the content's extent. */
  Image?: { Layer: ComponentType<{ content: CardContent }>; parts: string };
  /**
   * Escape stays with the editor instead of returning to the board, for content whose own
   * dialogs and menus close with Escape. Board still goes back.
   */
  keepsEscape?: boolean;
  /**
   * False for card types that the person never edits by hand in the editor (such as UI
   * prototypes), omitting the redundant card title and hand-edit Undo/Redo buttons from the
   * unified toolbar.
   */
  directEdits?: boolean;
};

const views: Record<string, CardView> = {
  boxes: {
    Editor: BoxesEditor,
    Picture: BoxesPicture,
    Image: { Layer: BoxesImage, parts: BOXES_IMAGE_PARTS },
  },
  notebook: {
    Editor: NotebookEditor,
    Picture: NotebookPicture,
    keepsEscape: true,
  },
  prototype: {
    Editor: PrototypeEditor,
    Picture: PrototypePicture,
    keepsEscape: true,
    directEdits: false,
  },
};
export const findCardView = (type: string): CardView | undefined => views[type];
