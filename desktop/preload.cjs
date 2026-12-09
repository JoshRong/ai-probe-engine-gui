const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("probeDesktop", {
  request: (action, payload) => ipcRenderer.invoke("probe:request", action, payload),
  onChatUpdate: (callback) => {
    const listener = (_event, update) => callback(update);
    ipcRenderer.on("probe:chat-update", listener);
    return () => ipcRenderer.removeListener("probe:chat-update", listener);
  },
  onReproduction: (callback) => {
    const listener = (_event, update) => callback(update);
    ipcRenderer.on("probe:reproduction", listener);
    return () => ipcRenderer.removeListener("probe:reproduction", listener);
  },
});
