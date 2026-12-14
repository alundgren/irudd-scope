import { createContext, useContext } from "react";
import type { NotebookEditorApi } from "./editor.ts";

/** The open page's editor, for the parts drawn inside its surface. */
export const EditorApiContext = createContext<NotebookEditorApi | null>(null);

export function useEditorApi(): NotebookEditorApi {
  const api = useContext(EditorApiContext);
  if (!api) throw new Error("This part belongs inside a Notebook editor surface.");
  return api;
}
