"use strict";

const { contextBridge, ipcRenderer } = require("electron");

// Sandboxed preload script: exposes a strictly scoped DoomSwarm IPC bridge.
function subscribe(channel, listener, transform) {
  if (typeof listener !== "function") {
    throw new TypeError(`Listener for ${channel} must be a function`);
  }
  const wrapped = (_event, payload) => {
    listener(transform ? transform(payload) : payload);
  };
  ipcRenderer.on(channel, wrapped);
  let active = true;
  return () => {
    if (!active) return;
    active = false;
    ipcRenderer.removeListener(channel, wrapped);
  };
}

function toUint8(data) {
  if (data instanceof Uint8Array) return data;
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  return new Uint8Array(0);
}

const api = Object.freeze({
  getInit: () => ipcRenderer.invoke("app:get-init"),
  signalRendererReady: () => ipcRenderer.invoke("app:renderer-ready"),
  connectDht: (options) => ipcRenderer.invoke("dht:connect", options),
  disconnectDht: () => ipcRenderer.invoke("dht:disconnect"),
  sendDhtJson: (message) => ipcRenderer.invoke("dht:send-json", message),
  localStatus: () => ipcRenderer.invoke("doom:local-status"),
  startLocalNode: (options) => ipcRenderer.invoke("doom:local-start", options),
  stopLocalNode: () => ipcRenderer.invoke("doom:local-stop"),
  sendLocalJson: (message) => ipcRenderer.invoke("doom:local-send", message),
  getUpdaterState: () => ipcRenderer.invoke("updater:get-state"),
  applyUpdate: () => ipcRenderer.invoke("updater:apply"),
  relaunchAfterUpdate: () => ipcRenderer.invoke("updater:relaunch"),

  getIdentity: () => ipcRenderer.invoke("identity:get"),
  setIdentityName: (name) => ipcRenderer.invoke("identity:set-name", name),
  linkKeetMnemonic: (mnemonic) => ipcRenderer.invoke("identity:link-keet-mnemonic", mnemonic),
  linkKeetProof: (proof) => ipcRenderer.invoke("identity:link-keet-proof", proof),
  unlinkKeet: () => ipcRenderer.invoke("identity:unlink-keet"),
  signIdentityChallenge: (payload) => ipcRenderer.invoke("identity:sign-challenge", payload),
  createTransfer: (options) => ipcRenderer.invoke("identity:create-transfer", options),
  receiveTransfer: (uri) => ipcRenderer.invoke("identity:receive-transfer", uri),
  exportIdentityProfile: () => ipcRenderer.invoke("identity:export-profile"),
  importIdentityProfile: (json) => ipcRenderer.invoke("identity:import-profile", json),
  openTransferUri: (uri) => ipcRenderer.invoke("identity:open-transfer-uri", uri),
  getAttestRequest: (options) => ipcRenderer.invoke("identity:attest-request", options),
  applyAttest: (raw) => ipcRenderer.invoke("identity:apply-attest", raw),
  delegateKeetProof: (options) => ipcRenderer.invoke("identity:delegate-proof", options),

  onDhtFrame: (listener) => subscribe("dht:frame", listener, toUint8),
  onDhtJson: (listener) => subscribe("dht:json", listener),
  onDhtState: (listener) => subscribe("dht:state", listener),
  onLocalFrame: (listener) => subscribe("doom:local-frame", listener, toUint8),
  onLocalJson: (listener) => subscribe("doom:local-json", listener),
  onLocalState: (listener) => subscribe("doom:local-state", listener),
  onUpdaterState: (listener) => subscribe("updater:state", listener),
  onJoinCode: (listener) => subscribe("app:join-code", listener),
  onTransferReceived: (listener) => subscribe("identity:transfer-received", listener),
  onAttestReceived: (listener) => subscribe("identity:attest-received", listener),
});

contextBridge.exposeInMainWorld("doomDesktop", api);
