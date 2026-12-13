import { contextBridge, ipcRenderer } from "electron";
import type { ChatState, ScopeChatBridge } from "../../../card-chat/contract.ts";

function subscribe<T>(channel: string, listener: (value: T) => void) {
  const receive = (_event: unknown, value: T) => listener(value);
  ipcRenderer.on(channel, receive);
  return () => {
    ipcRenderer.removeListener(channel, receive);
  };
}

const bridge: ScopeChatBridge = {
  state: () => ipcRenderer.invoke("scope-chat:state"),
  send: (input) => ipcRenderer.invoke("scope-chat:send", input),
  approve: (input) => ipcRenderer.invoke("scope-chat:approve", input),
  stop: () => ipcRenderer.invoke("scope-chat:stop"),
  undoTurn: (input) => ipcRenderer.invoke("scope-chat:undo-turn", input),
  hide: () => ipcRenderer.invoke("scope-chat:hide"),
  onState: (listener) => subscribe<ChatState>("scope-chat:state", listener),
  onDraft: (listener) => subscribe<string>("scope-chat:draft", listener),
};
contextBridge.exposeInMainWorld("scopeChat", bridge);
