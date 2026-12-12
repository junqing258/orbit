import { contextBridge } from "electron";

/**
 * Minimal shell marker for the scaffold milestone. Transport and native bridges
 * are added to the preload in later migration tasks.
 */
contextBridge.exposeInMainWorld("orbitDesktopShell", {
  isElectron: true,
  platform: process.platform,
  electronVersion: process.versions.electron,
});
