import { contextBridge, ipcRenderer } from "electron";
import type { ScopeMigrationBridge } from "./contract.ts";

const bridge: ScopeMigrationBridge = {
  callVfs: (token, method, args) =>
    ipcRenderer.invoke("scope:migration-vfs", { token, method, args }),
};

contextBridge.exposeInMainWorld("scopeMigration", bridge);
