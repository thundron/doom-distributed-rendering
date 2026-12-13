(function () {
  "use strict";

  const desktop = window.doomDesktop;
  const Proto = window.DoomProto;
  const GPU = window.DoomGPU;
  const Wire = window.DoomDhtWire;

  const $ = (id) => document.getElementById(id);
  const canvas = $("game");
  const renderer = GPU.createGpuRenderer(canvas);

  const AUTO_LAN_TIMEOUT_MS = 1500;
  const DIRECT_WS_TIMEOUT_MS = 4000;
  const RECONNECT_DELAY_MS = 1800;
  const DEFAULT_OVERLAY_HINT =
    "Spawns an ad-hoc local Freedoom node with a freshly generated Ed25519 key — WebGL2 CAS upscaling & 60/120 Hz frame gen included.";
  const NO_NODES_RE =
    /no\s+(?:healthy\s+)?worker|no\s+worker\s+slots|at\s+capacity|unreachable|timed\s+out|timeout|refused|no\s+nodes/iu;
  const VALID_MODES = new Set(["solo", "coop", "deathmatch"]);
  const SLOT_COLORS = ["Green", "Indigo", "Brown", "Red"];
  const COLOR_CLASSES = { green: "p-green", indigo: "p-indigo", brown: "p-brown", red: "p-red" };

  const state = {
    scale: "2",
    strategy: "split",
    mode: "coop",
    upscale: "cas",
    frameGen: "motion",
    split: 0,
    transportMode: "auto",

    rawJoin: "",
    parsedTarget: null,
    inviteOverride: "",
    bootstrapOverride: "",

    connectSeq: 0,
    activeTransport: null, // 'ws' | 'dht' | 'local' | null
    ws: null,
    wsOpen: false,
    dhtConnected: false,
    dhtAttemptSeq: 0,
    localAvailable: true,
    localUnavailableReason: "",
    localRunning: false,
    localStarting: false,
    localNodeId: null,
    localNodeKey: null,
    localAttemptSeq: 0,
    activeEndpointLabel: "",
    localPromptVisible: false,
    connecting: false,
    reconnectTimer: null,
    userDisconnected: false,

    lastSeq: -1,
    lastAckedSeq: -1,
    cachedPalette: null,
    lastFrame: null,
    bytes: 0,
    serverFrames: 0,
    presented: 0,
    errors: 0,
    pendingLook: 0,
    lookOn: false,
    locked: false,
    keys: {},
    keyMask: 0,
    swarm: null,
    updater: null,
    smokeMode: false,

    stats: { serverFps: 0, presentedFps: 0, kbps: 0 },
    rttMs: null,
    lastPingSent: 0,
    lastTick: Date.now(),
    tickPresented: 0,
    tickServer: 0,
    tickBytes: 0,
  };

  function setStatus(text) {
    $("status").textContent = text || "";
  }

  function setNotice(text) {
    $("notice").textContent = text || "";
  }

  function setLocalPrompt(visible) {
    state.localPromptVisible = Boolean(visible);
    const show = state.localPromptVisible && state.activeTransport !== "local" && state.localAvailable;
    $("notice-local-btn").classList.toggle("hidden", !show);
  }

  function showOverlay({ title, status, hint } = {}) {
    if (title !== undefined) $("overlay-title").textContent = title;
    if (status !== undefined) $("overlay-status").textContent = status;
    if (hint !== undefined) {
      $("overlay-hint").textContent = hint;
    } else if (!state.localAvailable && state.localUnavailableReason) {
      $("overlay-hint").textContent = state.localUnavailableReason;
    } else {
      $("overlay-hint").textContent = DEFAULT_OVERLAY_HINT;
    }
    $("stage-overlay").classList.remove("hidden");
  }

  function hideOverlay() {
    $("stage-overlay").classList.add("hidden");
  }

  function setDrawerOpen(open) {
    const drawer = $("connect-drawer");
    drawer.classList.toggle("hidden", !open);
    $("toggle-connect").setAttribute("aria-expanded", open ? "true" : "false");
  }

  // --- Player identity & pear-snake game crossover ---
  const identityState = { identity: null, challenge: null, lastUri: null };

  function errText(err) {
    return err && err.message ? err.message : String(err);
  }

  function idStatus(text, isError) {
    const el = $("id-status");
    el.textContent = text || "";
    el.style.color = isError ? "#f08080" : "";
  }

  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      return false;
    }
  }

  // keet:<short>✓ for a direct (1-hop) link, keet:<short>✓ (<n>-hop) for delegated proofs.
  function keetLabel(id) {
    const depth = Number(id.keetChainDepth) || 0;
    return `keet:${id.keetShort}✓${depth > 1 ? ` (${depth}-hop)` : ""}`;
  }

  function renderIdentity() {
    const id = identityState.identity;
    if (!id) return;
    const keet = Boolean(id.keetId);
    $("id-top-label").textContent = keet ? `ID: ${id.name} · keet` : `ID: ${id.name}`;
    $("id-dot").classList.toggle("keet", keet);
    $("toggle-identity").title = keet ? `Keet ${keetLabel(id)}` : "Local Ed25519 identity";
    $("id-delegate-mint").disabled = !keet;
    if (document.activeElement !== $("id-name")) $("id-name").value = id.name;
    $("id-short").textContent = `${id.shortId}✓`;
    $("id-keet").textContent = keet ? keetLabel(id) : "Local Ed25519";
    const from = id.sourceGame;
    $("id-arrived").textContent = from ? `Arrived from: ${from}` : "";
    $("id-arrived").classList.toggle("hidden", !from);
  }

  function applyIdentity(snapshot) {
    if (!snapshot) return;
    identityState.identity = snapshot;
    renderIdentity();
  }

  async function refreshIdentity() {
    if (!desktop) return;
    try {
      applyIdentity(await desktop.getIdentity());
    } catch (err) {
      idStatus(`Identity unavailable: ${errText(err)}`, true);
    }
  }

  // Signs the gateway's per-connection challenge and sends `identify` over whichever transport is active.
  async function sendIdentify() {
    const challenge = identityState.challenge;
    if (!challenge || !desktop) return;
    try {
      const signed = await desktop.signIdentityChallenge({
        challenge,
        sourceGame: identityState.identity ? identityState.identity.sourceGame : null,
      });
      sendControl({ type: "identify", ...signed });
    } catch (err) {
      idStatus(`Identify failed: ${errText(err)}`, true);
    }
  }

  async function saveHandle() {
    try {
      applyIdentity(await desktop.setIdentityName($("id-name").value));
      idStatus("Handle saved", false);
      await sendIdentify();
    } catch (err) {
      idStatus(`Save failed: ${errText(err)}`, true);
    }
  }

  async function copyPublicId() {
    const id = identityState.identity;
    if (!id) return;
    const text = id.keetId || id.publicKey;
    const copied = await copyText(text);
    idStatus(copied ? "Public ID copied" : "Clipboard unavailable", !copied);
  }

  async function linkKeet() {
    const raw = $("id-keet-input").value.trim();
    // Clear the field immediately so a pasted mnemonic does not linger in the DOM.
    $("id-keet-input").value = "";
    if (!raw) {
      idStatus("Paste a 24-word recovery phrase, a deviceProof, or a doomswarm://attest# URI", true);
      return;
    }
    try {
      const isMnemonic = raw.split(/\s+/).length === 24 && /^[a-z\s]+$/i.test(raw);
      if (isMnemonic) {
        const snap = await desktop.linkKeetMnemonic(raw);
        applyIdentity(snap);
        idStatus(`Keet linked: ${keetLabel(snap)}`, false);
        await sendIdentify();
        return;
      }
      showAttest(await desktop.applyAttest(raw));
    } catch (err) {
      idStatus(`Keet link failed: ${errText(err)}`, true);
    }
  }

  // Applies a verified attest result (from Paste/Apply or a doomswarm://attest deep link).
  function showAttest(res) {
    if (!res) return;
    if (!res.ok) {
      idStatus(`Keet proof rejected: ${res.reason || "invalid"}`, true);
      return;
    }
    applyIdentity(res.identity);
    idStatus(`Keet proof applied: ${keetLabel(res.identity)} · ${res.chainDepth}-hop`, false);
    void sendIdentify();
  }

  async function copyDeviceKey() {
    const id = identityState.identity;
    if (!id) return;
    const copied = await copyText(id.publicKey);
    idStatus(copied ? "Device key copied" : "Clipboard unavailable", !copied);
  }

  async function copyAttestRequest() {
    try {
      const req = await desktop.getAttestRequest({});
      const copied = await copyText(req.requestUri);
      idStatus(copied ? "Attest request copied" : `Clipboard unavailable: ${req.requestUri}`, !copied);
    } catch (err) {
      idStatus(`Attest request failed: ${errText(err)}`, true);
    }
  }

  async function unlinkKeet() {
    try {
      applyIdentity(await desktop.unlinkKeet());
      idStatus("Keet unlinked", false);
      await sendIdentify();
    } catch (err) {
      idStatus(`Unlink failed: ${errText(err)}`, true);
    }
  }

  async function mintDelegatedProof() {
    const target = $("id-delegate-target").value.trim();
    if (!target) {
      idStatus("Enter the target 64-hex or 52-char z32 device public key", true);
      return;
    }
    try {
      const res = await desktop.delegateKeetProof({
        targetDevicePublicKey: target,
        scheme: $("id-delegate-scheme").value,
      });
      $("id-delegate-uri").value = res.attestUri;
      $("id-delegate-copy").disabled = false;
      idStatus(`Delegated proof minted for ${res.targetDeviceZ32.slice(0, 8)}… · ${res.chainDepth}-hop`, false);
    } catch (err) {
      idStatus(`Delegation failed: ${errText(err)}`, true);
    }
  }

  async function copyDelegatedUri() {
    const uri = $("id-delegate-uri").value;
    if (!uri) return;
    const copied = await copyText(uri);
    idStatus(copied ? "Attest URI copied" : "Clipboard unavailable", !copied);
  }

  async function transferToPearSnake() {
    const isCustom = $("id-target").value === "custom";
    const scheme = isCustom ? $("id-scheme").value.trim() || "pearsnake" : "pearsnake";
    const to = isCustom ? "custom" : "pear-snake";
    const s = state.swarm || {};
    try {
      sendControl({ type: "transfer", target: to });
      const res = await desktop.createTransfer({
        to,
        scheme,
        session: {
          mode: state.mode ?? null,
          roomId: s.roomId ?? null,
          playerSlot: s.playerSlot ?? null,
          framesPlayed: 0,
        },
      });
      identityState.lastUri = res.uri;
      $("id-uri").value = res.uri;
      $("id-preview").textContent = JSON.stringify(res.token, null, 2);
      $("id-launch").disabled = false;
      const copied = await copyText(res.uri);
      idStatus(
        `Transfer URI ${copied ? "copied to clipboard" : "generated (clipboard unavailable)"}${res.keetVerified ? " · Keet v1 proof attached" : ""}`,
        false,
      );
    } catch (err) {
      idStatus(`Transfer failed: ${errText(err)}`, true);
    }
  }

  async function launchTransferUri() {
    if (!identityState.lastUri) return;
    try {
      await desktop.openTransferUri(identityState.lastUri);
      idStatus("Launched transfer URI", false);
    } catch (err) {
      idStatus(`Launch refused: ${errText(err)}`, true);
    }
  }

  function showTransfer(res) {
    if (!res) return;
    if (!res.ok) {
      idStatus(`Transfer rejected: ${res.reason || "invalid"}`, true);
      return;
    }
    $("id-preview").textContent = JSON.stringify(res.token, null, 2);
    idStatus(`Transfer accepted from ${res.token.from}${res.keetVerified ? " · keet ✓" : ""}`, false);
    void refreshIdentity();
  }

  async function applyIncomingTransfer() {
    const text = $("id-incoming").value.trim();
    if (!text) {
      idStatus("Paste a doomswarm://transfer# or pearsnake://transfer# URI", true);
      return;
    }
    try {
      showTransfer(await desktop.receiveTransfer(text));
    } catch (err) {
      idStatus(`Apply failed: ${errText(err)}`, true);
    }
  }

  async function copyProfile() {
    try {
      const json = JSON.stringify(await desktop.exportIdentityProfile(), null, 2);
      $("id-profile").value = json;
      const copied = await copyText(json);
      idStatus(copied ? "Profile JSON copied (contains private seed)" : "Profile shown below (clipboard unavailable)", false);
    } catch (err) {
      idStatus(`Export failed: ${errText(err)}`, true);
    }
  }

  async function importProfile() {
    const raw = $("id-profile").value.trim();
    if (!raw) {
      idStatus("Paste a pear-player-identity/1 JSON first", true);
      return;
    }
    try {
      applyIdentity(await desktop.importIdentityProfile(raw));
      $("id-profile").value = "";
      idStatus("Profile imported", false);
      await sendIdentify();
    } catch (err) {
      idStatus(`Import failed: ${errText(err)}`, true);
    }
  }

  function wireIdentity() {
    if (!desktop) return;
    $("toggle-identity").addEventListener("click", () => {
      const drawer = $("identity-drawer");
      const open = drawer.classList.contains("hidden");
      drawer.classList.toggle("hidden", !open);
      $("toggle-identity").setAttribute("aria-expanded", open ? "true" : "false");
      if (open) $("id-name").focus();
    });
    $("id-save-name").addEventListener("click", () => void saveHandle());
    $("id-name").addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        void saveHandle();
      }
    });
    $("id-copy-public").addEventListener("click", () => void copyPublicId());
    $("id-link-keet").addEventListener("click", () => void linkKeet());
    $("id-unlink-keet").addEventListener("click", () => void unlinkKeet());
    $("id-copy-device-key").addEventListener("click", () => void copyDeviceKey());
    $("id-copy-attest-req").addEventListener("click", () => void copyAttestRequest());
    $("id-delegate-mint").addEventListener("click", () => void mintDelegatedProof());
    $("id-delegate-copy").addEventListener("click", () => void copyDelegatedUri());
    $("id-target").addEventListener("change", () => {
      $("id-scheme").disabled = $("id-target").value !== "custom";
    });
    $("id-scheme").disabled = true;
    $("id-transfer").addEventListener("click", () => void transferToPearSnake());
    $("id-launch").addEventListener("click", () => void launchTransferUri());
    $("id-apply-transfer").addEventListener("click", () => void applyIncomingTransfer());
    $("id-incoming").addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        void applyIncomingTransfer();
      }
    });
    $("id-copy-profile").addEventListener("click", () => void copyProfile());
    $("id-import-profile").addEventListener("click", () => void importProfile());
    desktop.onTransferReceived((res) => showTransfer(res));
    desktop.onAttestReceived((res) => showAttest(res));
  }

  // Connected Players table from swarm telemetry (`roomPlayersList`). Only verified identities get a ✓.
  function renderPlayers() {
    const body = $("players-body");
    if (!body) return;
    const list = state.swarm && Array.isArray(state.swarm.roomPlayersList) ? state.swarm.roomPlayersList : [];
    body.replaceChildren();
    if (list.length === 0) {
      const tr = document.createElement("tr");
      const td = document.createElement("td");
      td.colSpan = 4;
      td.className = "dim";
      td.textContent = "No players in room";
      tr.appendChild(td);
      body.appendChild(tr);
      return;
    }
    for (const p of list.slice(0, 32)) {
      let identity = "—";
      let idClass = "";
      if (p.verified && p.keetShort) {
        identity = `keet:${p.keetShort}✓`;
        idClass = "keet-id";
      } else if (p.verified && p.keyShort) {
        identity = `${p.keyShort}✓`;
        idClass = "verified";
      }
      const cells = [`${p.slot} · ${p.color ?? "—"}`, p.name ?? "—", identity, p.sourceGame ?? "—"];
      const tr = document.createElement("tr");
      cells.forEach((text, i) => {
        const td = document.createElement("td");
        td.textContent = String(text);
        if (i === 2 && idClass) td.className = idClass;
        tr.appendChild(td);
      });
      body.appendChild(tr);
    }
  }

  function modeLabel(mode) {
    if (mode === "coop") return "Co-op";
    if (mode === "deathmatch") return "Deathmatch";
    return "Solo";
  }

  function formatSessionInfo() {
    if (state.activeTransport === "local") {
      return "Mode Solo (Local)";
    }
    const s = state.swarm;
    const m = s && typeof s.mode === "string" && VALID_MODES.has(s.mode) ? s.mode : state.mode;
    const parts = [`Mode ${modeLabel(m)}`];
    if (m !== "solo" && s) {
      const slot = typeof s.playerSlot === "number" && s.playerSlot >= 0 && s.playerSlot <= 3 ? s.playerSlot : null;
      const color =
        typeof s.playerColor === "string" && s.playerColor
          ? s.playerColor
          : slot !== null
            ? SLOT_COLORS[slot]
            : null;
      if (slot !== null && color) {
        parts.push(`P${slot + 1} ${color}`);
      }
      if (s.roomId) {
        const cap = typeof s.roomCapacity === "number" ? s.roomCapacity : 4;
        const count = typeof s.roomPlayers === "number" ? ` (${s.roomPlayers}/${cap})` : "";
        parts.push(`Room ${s.roomId}${count}`);
      } else if (typeof s.roomPlayers === "number") {
        const cap = typeof s.roomCapacity === "number" ? s.roomCapacity : 4;
        parts.push(`Players ${s.roomPlayers}/${cap}`);
      }
    }
    return parts.join(" · ");
  }

  function updatePlayerBadge() {
    const el = $("player-badge");
    if (!el) return;
    const s = state.swarm;
    const isSwarmConnected =
      (state.activeTransport === "ws" && state.wsOpen) ||
      (state.activeTransport === "dht" && state.dhtConnected);
    const activeMode = s && typeof s.mode === "string" && VALID_MODES.has(s.mode) ? s.mode : state.mode;
    if (!isSwarmConnected || !s || activeMode === "solo" || state.mode === "solo") {
      el.textContent = "";
      el.title = "";
      el.className = "badge player hidden";
      return;
    }
    const slot = typeof s.playerSlot === "number" && s.playerSlot >= 0 && s.playerSlot <= 3 ? s.playerSlot : null;
    const color =
      typeof s.playerColor === "string" && s.playerColor
        ? s.playerColor
        : slot !== null
          ? SLOT_COLORS[slot]
          : null;
    if (slot === null || !color) {
      el.textContent = "";
      el.title = "";
      el.className = "badge player hidden";
      return;
    }
    const colorClass = COLOR_CLASSES[color.toLowerCase()] || "p-green";
    let label = `P${slot + 1} ${color.toUpperCase()}`;
    if (s.roomId) {
      label += ` · ${s.roomId}`;
    }
    if (typeof s.roomPlayers === "number") {
      const cap = typeof s.roomCapacity === "number" ? s.roomCapacity : 4;
      label += ` (${s.roomPlayers}/${cap})`;
    }
    el.textContent = label;
    el.title = `${modeLabel(activeMode)} · Player ${slot + 1} (${color})${s.roomId ? ` · Room ${s.roomId}` : ""}`;
    el.className = `badge player ${colorClass}`;
  }

  function syncModeControl() {
    const select = $("mode");
    if (!select) return;
    const localActive = state.activeTransport === "local" && (state.localRunning || state.localStarting);
    for (let i = 0; i < select.options.length; i += 1) {
      const opt = select.options[i];
      if (opt.value === "coop") {
        opt.disabled = localActive;
        opt.textContent = localActive ? "Co-op (Swarm only)" : "Co-op (Shared Map · 4P)";
      } else if (opt.value === "deathmatch") {
        opt.disabled = localActive;
        opt.textContent = localActive ? "Deathmatch (Swarm only)" : "Deathmatch (PvP · 4P)";
      } else if (opt.value === "solo") {
        opt.textContent = localActive ? "Solo (Local)" : "Solo (Single Player)";
      }
    }
    select.value = localActive ? "solo" : state.mode;
    select.title = localActive
      ? "Local Node runs Solo only — connect to a swarm for Co-op or Deathmatch"
      : "Select Solo, Co-op, or Deathmatch mode";
  }

  function updateLocalUi() {
    const localActive = state.activeTransport === "local" && (state.localRunning || state.localStarting);
    const unavailableTitle = state.localAvailable ? "" : (state.localUnavailableReason || "Local Doom engine unavailable");

    const topBtn = $("btn-local-top");
    topBtn.textContent = localActive ? "Stop Local" : "Local Node";
    topBtn.classList.toggle("active", localActive);
    topBtn.disabled = !localActive && !state.localAvailable;
    topBtn.title = localActive ? "Stop the ad-hoc local Doom node" : unavailableTitle;

    const restartBtn = $("btn-restart-map");
    if (restartBtn) {
      const canRestart =
        (state.activeTransport === "local" && state.localRunning) ||
        (state.activeTransport === "ws" && state.wsOpen) ||
        (state.activeTransport === "dht" && state.dhtConnected);
      restartBtn.disabled = !canRestart;
      restartBtn.title =
        state.activeTransport === "local"
          ? "Restart local Freedoom map"
          : "Restart current map or multiplayer match";
    }

    syncModeControl();

    const drawerBtn = $("btn-local-drawer");
    drawerBtn.textContent = localActive ? "Stop Local" : "Local Node";
    drawerBtn.classList.toggle("active", localActive);
    drawerBtn.disabled = !localActive && !state.localAvailable;
    drawerBtn.title = localActive ? "Stop the ad-hoc local Doom node" : unavailableTitle;

    const overlayBtn = $("btn-local-overlay");
    overlayBtn.textContent = state.localStarting ? "Starting Local Node…" : "Start Local Node (Single Player)";
    overlayBtn.disabled = state.localStarting || !state.localAvailable;
    overlayBtn.title = unavailableTitle;

    const pill = $("endpoint-pill");
    if (state.activeTransport === "local" && state.localNodeKey) {
      pill.textContent = `Ad-hoc key ${state.localNodeKey.slice(0, 8)}…`;
      pill.title = `Ad-hoc Ed25519 key: ${state.localNodeKey}`;
      pill.className = "endpoint-pill local";
    } else if (
      (state.activeTransport === "ws" && state.wsOpen) ||
      (state.activeTransport === "dht" && state.dhtConnected)
    ) {
      if (state.activeEndpointLabel) {
        pill.textContent = state.activeEndpointLabel;
        pill.title = state.activeEndpointLabel;
        pill.className = "endpoint-pill";
      } else {
        pill.className = "endpoint-pill hidden";
      }
    } else {
      pill.textContent = "";
      pill.title = "";
      pill.className = "endpoint-pill hidden";
    }

    setLocalPrompt(state.localPromptVisible);
  }

  function updateBadge() {
    const badge = $("badge");
    if (state.activeTransport === "local" && state.localRunning) {
      badge.textContent = "LOCAL NODE";
      badge.className = "badge local";
    } else if (state.activeTransport === "ws" && state.wsOpen) {
      badge.textContent = "DIRECT LAN";
      badge.className = "badge lan";
    } else if (state.activeTransport === "dht" && state.dhtConnected) {
      badge.textContent = "HYPERDHT P2P";
      badge.className = "badge dht";
    } else if (state.connecting || state.localStarting) {
      badge.textContent = "CONNECTING";
      badge.className = "badge connecting";
    } else {
      badge.textContent = "OFFLINE";
      badge.className = "badge offline";
    }
    updateLocalUi();
    updatePlayerBadge();
  }

  function updateJoinPreview() {
    const raw = $("join-input").value.trim();
    const preview = $("join-preview");
    if (!raw) {
      preview.textContent = "";
      return null;
    }
    try {
      const parsed = Wire.decodeJoinCode(raw);
      const parts = [];
      if (parsed.endpoints.length) {
        parts.push(`LAN/WS: ${parsed.endpoints.join(", ")}`);
      }
      if (parsed.dhtKey) {
        parts.push(`HyperDHT: ${parsed.dhtKey.slice(0, 12)}…${parsed.dhtKey.slice(-6)}`);
      }
      if (parsed.invite) {
        parts.push("Invite: included");
      }
      if (parsed.bootstrap) {
        parts.push(`Bootstrap: ${parsed.bootstrap}`);
      }
      preview.textContent = parts.join("  ·  ");
      return parsed;
    } catch (err) {
      preview.textContent = `Invalid input: ${err.message}`;
      return null;
    }
  }

  function resetStreamState() {
    state.lastSeq = -1;
    state.lastAckedSeq = -1;
    state.cachedPalette = null;
    state.pendingLook = 0;
    state.rttMs = null;
    state.lastPingSent = 0;
    renderer.setLiveYaw(0);
  }

  function clearReconnect() {
    if (state.reconnectTimer) {
      clearTimeout(state.reconnectTimer);
      state.reconnectTimer = null;
    }
  }

  function closeWs() {
    const ws = state.ws;
    state.ws = null;
    state.wsOpen = false;
    if (ws) {
      ws.onopen = null;
      ws.onmessage = null;
      ws.onerror = null;
      ws.onclose = null;
      try {
        ws.close();
      } catch {
        // Ignore close errors.
      }
    }
  }

  function clearLocalState() {
    state.localRunning = false;
    state.localStarting = false;
    state.localNodeId = null;
    state.localNodeKey = null;
  }

  function stopLocalIfRunning() {
    const wasLocal = state.activeTransport === "local" || state.localRunning || state.localStarting;
    clearLocalState();
    if (wasLocal && desktop) {
      void desktop.stopLocalNode();
    }
  }

  function disconnectAll(reasonText) {
    state.userDisconnected = true;
    state.connectSeq += 1;
    clearReconnect();
    closeWs();
    stopLocalIfRunning();
    state.activeTransport = null;
    state.dhtConnected = false;
    state.connecting = false;
    state.activeEndpointLabel = "";
    state.lastFrame = null;
    state.swarm = null;
    if (desktop) void desktop.disconnectDht();
    renderSwarm();
    setLocalPrompt(false);
    updateBadge();
    if (reasonText) setStatus(reasonText);
    showOverlay({
      title: "No Nodes Connected",
      status:
        "No nodes in network — start an ad-hoc local Doom node on this machine, or connect to a remote swarm.",
    });
  }

  async function startLocalNode() {
    if (!desktop) {
      setNotice("Local node requires the DoomSwarm desktop runtime.");
      return;
    }
    if (!state.localAvailable) {
      setNotice(state.localUnavailableReason || "Local Doom engine binary or WAD not found.");
      showOverlay({
        title: "Local Doom Engine Unavailable",
        status: state.localUnavailableReason || "Local Doom engine binary or Freedoom WAD not found.",
      });
      return;
    }

    clearReconnect();
    closeWs();
    if (desktop) void desktop.disconnectDht();

    const seq = ++state.connectSeq;
    resetStreamState();
    state.userDisconnected = false;
    state.activeTransport = "local";
    state.dhtConnected = false;
    state.localAttemptSeq = seq;
    state.localStarting = true;
    state.localRunning = false;
    state.localNodeId = null;
    state.localNodeKey = null;
    state.activeEndpointLabel = "";
    state.lastFrame = null;
    state.swarm = null;
    state.connecting = true;
    setDrawerOpen(false);
    setNotice("");
    setLocalPrompt(false);
    setStatus("Starting ad-hoc local Doom node…");
    showOverlay({
      title: "Starting Local Node",
      status: "Spawning local Freedoom node with a freshly generated Ed25519 key…",
    });
    updateBadge();

    try {
      const res = await desktop.startLocalNode({ scale: state.scale });
      if (seq !== state.connectSeq) return;
      state.localStarting = false;
      state.localRunning = true;
      state.connecting = false;
      state.localNodeId = res.nodeId || null;
      state.localNodeKey = res.nodeKey || null;
      setNotice("");
      setLocalPrompt(false);
      setStatus(
        `Local Node ready (${res.nodeId || "local"}) · ${res.width}×${res.height} · ad-hoc key ${(res.nodeKey || "").slice(0, 8)}…`,
      );
      updateBadge();
      canvas.focus();
    } catch (err) {
      if (seq !== state.connectSeq) return;
      clearLocalState();
      state.activeTransport = null;
      state.connecting = false;
      const msg = err && err.message ? err.message : "Failed to start local Doom node";
      setNotice(msg);
      setStatus("Local node failed to start");
      showOverlay({
        title: "Local Node Failed",
        status: `${msg} — retry starting a local node or connect to a remote swarm.`,
      });
      updateBadge();
    }
  }

  async function stopLocalNode() {
    state.userDisconnected = true;
    state.connectSeq += 1;
    clearReconnect();
    clearLocalState();
    state.activeTransport = null;
    state.connecting = false;
    state.lastFrame = null;
    state.swarm = null;
    state.activeEndpointLabel = "";
    if (desktop) {
      try {
        await desktop.stopLocalNode();
      } catch {
        // Ignore stop errors.
      }
    }
    renderSwarm();
    setLocalPrompt(false);
    setStatus("Local node stopped · start a new local node or connect to a remote swarm");
    showOverlay({
      title: "Local Node Stopped",
      status:
        "No nodes connected — start an ad-hoc local Doom node on this machine, or connect to a remote swarm.",
    });
    updateBadge();
  }

  function sendControl(msg) {
    if (state.activeTransport === "local" && state.localRunning && desktop) {
      void desktop.sendLocalJson(msg);
      return;
    }
    if (state.activeTransport === "ws" && state.ws && state.wsOpen) {
      try {
        state.ws.send(JSON.stringify(msg));
      } catch {
        // Ignore transient write errors.
      }
      return;
    }
    if (state.activeTransport === "dht" && state.dhtConnected && desktop) {
      void desktop.sendDhtJson(msg);
    }
  }

  function sendConfig(force) {
    if (state.activeTransport === "local") {
      if (force || state.localRunning) {
        sendControl({ type: "config", scale: state.scale });
      }
      return;
    }
    const msg = { type: "config", scale: state.scale, strategy: state.strategy, mode: state.mode };
    if (force || state.wsOpen || state.dhtConnected) {
      sendControl(msg);
    }
  }

  function buildWsUrl(base, invite) {
    let url = String(base || "").replace(/^http/i, "ws");
    if (!invite) return url;
    try {
      const parsed = new URL(url);
      if (!parsed.searchParams.has("invite")) {
        parsed.searchParams.set("invite", invite);
      }
      return parsed.toString();
    } catch {
      return url + (url.includes("?") ? "&" : "?") + "invite=" + encodeURIComponent(invite);
    }
  }

  function trySingleWs(url, timeoutMs, seq) {
    return new Promise((resolve) => {
      if (seq !== state.connectSeq) {
        resolve({ ok: false, cancelled: true });
        return;
      }

      let ws;
      try {
        ws = new WebSocket(url);
      } catch (err) {
        resolve({ ok: false, reason: err.message });
        return;
      }
      ws.binaryType = "arraybuffer";

      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        ws.onopen = null;
        ws.onerror = null;
        ws.onclose = null;
        try {
          ws.close();
        } catch {
          // Ignore timeout close error.
        }
        resolve({ ok: false, reason: "timeout" });
      }, timeoutMs);

      ws.onopen = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (seq !== state.connectSeq) {
          try {
            ws.close();
          } catch {
            // Ignore cancelled open.
          }
          resolve({ ok: false, cancelled: true });
          return;
        }
        resolve({ ok: true, ws });
      };

      ws.onerror = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try {
          ws.close();
        } catch {
          // Ignore error close.
        }
        resolve({ ok: false, reason: "error" });
      };

      ws.onclose = (ev) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ ok: false, reason: `closed (${ev.code})` });
      };
    });
  }

  function attachLiveWs(ws, url, seq) {
    const cleanUrl = url.split("?")[0];
    state.ws = ws;
    state.wsOpen = true;
    state.activeTransport = "ws";
    state.dhtConnected = false;
    state.connecting = false;
    state.activeEndpointLabel = cleanUrl;
    resetStreamState();
    setLocalPrompt(false);
    updateBadge();
    setNotice("");
    setStatus(`Connected via Direct LAN (${cleanUrl})`);
    setDrawerOpen(false);
    sendConfig(true);

    ws.onmessage = (ev) => {
      if (ws !== state.ws || seq !== state.connectSeq) return;
      if (typeof ev.data === "string") {
        try {
          handleServerJson(JSON.parse(ev.data));
        } catch {
          // Ignore malformed JSON.
        }
      } else {
        handleBinaryFrame(ev.data);
      }
    };

    ws.onerror = () => {
      if (ws === state.ws) setStatus("Direct LAN socket error");
    };

    ws.onclose = () => {
      if (ws !== state.ws || seq !== state.connectSeq) return;
      state.ws = null;
      state.wsOpen = false;
      state.activeTransport = null;
      updateBadge();
      if (!state.userDisconnected) {
        scheduleReconnect("Direct LAN disconnected");
      }
    };
  }

  async function connectViaDht(target, invite, bootstrap, seq) {
    if (seq !== state.connectSeq) return;
    if (!desktop) {
      setNotice("HyperDHT bridge unavailable outside Electron.");
      state.connecting = false;
      updateBadge();
      return;
    }

    closeWs();
    resetStreamState();
    state.activeTransport = "dht";
    state.dhtConnected = false;
    state.dhtAttemptSeq = seq;
    state.activeEndpointLabel = `DHT ${target.dhtKey.slice(0, 8)}…`;
    state.connecting = true;
    updateBadge();
    setStatus(`Hole-punching HyperDHT peer ${target.dhtKey.slice(0, 12)}…`);

    try {
      await desktop.connectDht({
        dhtKey: target.dhtKey,
        invite,
        scale: state.scale,
        strategy: state.strategy,
        bootstrap: bootstrap || null,
      });
    } catch (err) {
      if (seq !== state.connectSeq) return;
      state.connecting = false;
      state.activeTransport = null;
      const errMsg = err && err.message ? err.message : "HyperDHT connect failed";
      setNotice(errMsg);
      setLocalPrompt(true);
      showOverlay({
        title: "Remote Swarm Unreachable",
        status: `${errMsg} — start an ad-hoc local Doom node on this machine, or connect to another swarm.`,
      });
      updateBadge();
    }
  }

  function scheduleReconnect(reason) {
    clearReconnect();
    if (state.userDisconnected || !state.parsedTarget) return;
    setStatus(`${reason} · retrying in ${(RECONNECT_DELAY_MS / 1000).toFixed(1)} s…`);
    setLocalPrompt(true);
    if (!state.wsOpen && !state.dhtConnected && !state.localRunning) {
      showOverlay({
        title: "No Reachable Swarm Nodes",
        status: `${reason} — start an ad-hoc local Doom node on this machine, or wait while retrying.`,
      });
    }
    state.reconnectTimer = setTimeout(() => {
      void startConnection();
    }, RECONNECT_DELAY_MS);
  }

  async function startConnection({ syncDefaults = false } = {}) {
    clearReconnect();
    const raw = $("join-input").value.trim();
    if (!raw) {
      setNotice("Enter a Swarm Join Code, ws(s):// URL, or 64-hex DHT key.");
      setDrawerOpen(true);
      return;
    }

    let target;
    try {
      target = Wire.decodeJoinCode(raw);
    } catch (err) {
      setNotice(err.message);
      setDrawerOpen(true);
      return;
    }

    state.rawJoin = raw;
    try { localStorage.setItem("doomswarm:lastJoinCode", raw); } catch { /* ignore */ }
    state.parsedTarget = target;
    state.userDisconnected = false;

    if (syncDefaults) {
      if (target.scale && Proto.SCALE_KEYS.includes(target.scale)) {
        state.scale = target.scale;
        $("scale").value = target.scale;
      }
      if (target.strategy && Proto.STRATEGY_KEYS.includes(target.strategy)) {
        state.strategy = target.strategy;
        $("strategy").value = target.strategy;
      }
      if (target.mode && VALID_MODES.has(target.mode)) {
        state.mode = target.mode;
      }
    }

    const invite = $("invite-input").value.trim() || target.invite || "";
    const bootstrap = $("bootstrap-input").value.trim() || target.bootstrap || null;
    const mode = $("transport-mode").value;
    state.transportMode = mode;

    const seq = ++state.connectSeq;
    closeWs();
    stopLocalIfRunning();
    if (desktop) void desktop.disconnectDht();
    state.activeTransport = null;
    state.dhtConnected = false;
    state.activeEndpointLabel = "";
    state.lastFrame = null;
    state.swarm = null;
    state.connecting = true;
    setNotice("");
    setLocalPrompt(false);
    showOverlay({
      title: "Connecting to Swarm…",
      status: "Probing direct LAN endpoint and preparing HyperDHT P2P fallback.",
    });
    updateBadge();

    if (mode === "dht") {
      if (!target.dhtKey) {
        state.connecting = false;
        updateBadge();
        setNotice("HyperDHT P2P mode selected, but this join code has no DHT public key.");
        return;
      }
      await connectViaDht(target, invite, bootstrap, seq);
      return;
    }

    if (mode === "ws") {
      if (!target.endpoints.length) {
        state.connecting = false;
        updateBadge();
        setNotice("Direct WS mode selected, but this join code has no ws(s):// endpoints.");
        return;
      }
      for (const ep of target.endpoints) {
        if (seq !== state.connectSeq) return;
        const url = buildWsUrl(ep, invite);
        setStatus(`Connecting to Direct WS ${ep}…`);
        const res = await trySingleWs(url, DIRECT_WS_TIMEOUT_MS, seq);
        if (res.cancelled) return;
        if (res.ok) {
          attachLiveWs(res.ws, url, seq);
          return;
        }
      }
      if (seq !== state.connectSeq) return;
      state.connecting = false;
      updateBadge();
      scheduleReconnect("Direct WS unreachable");
      return;
    }

    // Auto mode: try Direct LAN/WS first with 1500 ms fast timeout when DHT fallback exists.
    if (target.endpoints.length > 0 && target.dhtKey) {
      for (const ep of target.endpoints) {
        if (seq !== state.connectSeq) return;
        const url = buildWsUrl(ep, invite);
        setStatus(`Testing Direct LAN ${ep} (1.5 s fast probe)…`);
        const res = await trySingleWs(url, AUTO_LAN_TIMEOUT_MS, seq);
        if (res.cancelled) return;
        if (res.ok) {
          attachLiveWs(res.ws, url, seq);
          return;
        }
      }
      if (seq !== state.connectSeq) return;
      setNotice("Direct LAN unreachable — failing over to HyperDHT P2P…");
      await connectViaDht(target, invite, bootstrap, seq);
      return;
    }

    if (target.dhtKey) {
      await connectViaDht(target, invite, bootstrap, seq);
      return;
    }

    // Endpoints only.
    for (const ep of target.endpoints) {
      if (seq !== state.connectSeq) return;
      const url = buildWsUrl(ep, invite);
      setStatus(`Connecting to ${ep}…`);
      const res = await trySingleWs(url, DIRECT_WS_TIMEOUT_MS, seq);
      if (res.cancelled) return;
      if (res.ok) {
        attachLiveWs(res.ws, url, seq);
        return;
      }
    }
    if (seq !== state.connectSeq) return;
    state.connecting = false;
    updateBadge();
    scheduleReconnect("Endpoint unreachable");
  }

  function handleBinaryFrame(rawBuffer) {
    const byteLen = rawBuffer.byteLength || 0;
    state.bytes += byteLen;
    state.tickBytes += byteLen;

    let frame;
    try {
      frame = Proto.decodeFrameV2(rawBuffer, {
        lastSeq: state.lastSeq,
        cachedPalette: state.cachedPalette,
      });
    } catch (err) {
      state.errors += 1;
      setNotice(`Dropped malformed frame: ${err.message}`);
      return;
    }
    if (!frame) return;

    state.lastSeq = frame.seq;
    state.cachedPalette = frame.palette;
    state.lastFrame = frame;
    state.serverFrames += 1;
    state.tickServer += 1;
    state.pendingLook = 0;
    renderer.setLiveYaw(0);
    renderer.pushFrame(frame, performance.now());
    hideOverlay();
    if ($("status").textContent === "Restarting map…") {
      if (state.activeTransport === "ws" && state.activeEndpointLabel) {
        setStatus(`Connected via Direct LAN (${state.activeEndpointLabel})`);
      } else if (state.activeTransport === "dht") {
        setStatus("Connected via HyperDHT P2P");
      }
    }
    if (frame.hadPalette === false && $("notice").textContent.startsWith("Dropped")) {
      setNotice("");
    }
  }

  function handleServerJson(msg) {
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "swarm") {
      state.swarm = msg;
      if (
        state.activeTransport !== "local" &&
        typeof msg.mode === "string" &&
        VALID_MODES.has(msg.mode) &&
        msg.mode !== state.mode
      ) {
        state.mode = msg.mode;
        syncModeControl();
      }
      renderSwarm();
      updatePlayerBadge();
      if (state.activeTransport !== "local") {
        const workers = Array.isArray(msg.workers) ? msg.workers : [];
        if (workers.length === 0) {
          setNotice("No healthy workers reported in swarm");
          setLocalPrompt(true);
          if (!state.lastFrame) {
            showOverlay({
              title: "No Healthy Workers in Swarm",
              status:
                "Gateway reports 0 healthy workers — start an ad-hoc local Doom node on this machine, or connect to another swarm.",
            });
          }
        } else if ($("notice").textContent === "No healthy workers reported in swarm") {
          setNotice("");
          setLocalPrompt(false);
        }
      }
    } else if (msg.type === "welcome") {
      if (typeof msg.challenge === "string" && msg.challenge.length > 0) {
        identityState.challenge = msg.challenge;
        void sendIdentify();
      }
    } else if (msg.type === "pong" && typeof msg.t === "number") {
      const sample = Math.max(0, performance.now() - msg.t);
      state.rttMs = state.rttMs === null ? sample : state.rttMs * 0.7 + sample * 0.3;
    } else if (msg.type === "status") {
      setStatus(String(msg.text || ""));
    } else if (msg.type === "error") {
      if (msg.reverted && typeof msg.reverted === "object") {
        if (msg.reverted.scale) {
          state.scale = msg.reverted.scale;
          $("scale").value = state.scale;
        }
        if (msg.reverted.strategy) {
          state.strategy = msg.reverted.strategy;
          $("strategy").value = state.strategy;
        }
        if (
          state.activeTransport !== "local" &&
          typeof msg.reverted.mode === "string" &&
          VALID_MODES.has(msg.reverted.mode)
        ) {
          state.mode = msg.reverted.mode;
          syncModeControl();
          updatePlayerBadge();
        }
      }
      const errText = String(msg.message || "Server error").slice(0, 220);
      setNotice(errText);
      if (state.activeTransport !== "local" && NO_NODES_RE.test(errText)) {
        setLocalPrompt(true);
        if (!state.lastFrame || (!state.wsOpen && !state.dhtConnected)) {
          showOverlay({
            title: "No Nodes Available",
            status: `${errText} — start an ad-hoc local Doom node on this machine, or connect to another swarm.`,
          });
        }
      }
    } else if (msg.type === "bridge-ready") {
      if (state.activeTransport === "dht") {
        state.dhtConnected = true;
        state.connecting = false;
        setLocalPrompt(false);
        updateBadge();
        setNotice("");
        setStatus("Connected via HyperDHT P2P");
        setDrawerOpen(false);
        sendConfig(true);
      }
    } else if (msg.type === "bridge-error") {
      const code = msg.code ? ` (${msg.code})` : "";
      const errMsg = msg.message || "Connection rejected";
      setNotice(`Bridge error${code}: ${errMsg}`);
      if (NO_NODES_RE.test(errMsg)) {
        setLocalPrompt(true);
      }
      if (msg.code === 403) {
        // Do not auto-retry unauthorized invite tokens.
        state.userDisconnected = true;
        state.connecting = false;
        state.dhtConnected = false;
        updateBadge();
        setDrawerOpen(true);
      }
    }
  }

  function clearNode(node) {
    while (node.firstChild) node.removeChild(node.firstChild);
  }

  function addCell(row, text) {
    const td = document.createElement("td");
    td.textContent = String(text);
    row.appendChild(td);
  }

  function renderSwarm() {
    renderPlayers();
    const s = state.swarm || {};
    const workers = Array.isArray(s.workers) ? s.workers.slice(0, 32) : [];
    const layerText = s.layerId === undefined || s.layerId === null ? "—" : String(s.layerId);
    const viaText =
      state.activeTransport === "local"
        ? "Local Ad-hoc Node"
        : state.activeTransport === "dht"
          ? "HyperDHT P2P"
          : (s.via || "direct");

    $("m-layer").textContent = layerText;
    $("m-workers").textContent = String(workers.length);
    $("swarm-summary").textContent =
      s.layerId !== undefined
        ? `${formatSessionInfo()} · Layer ${layerText} · active players ${s.activeUsers === undefined ? "—" : s.activeUsers} · transport ${viaText}`
        : "Waiting for swarm telemetry…";

    const body = $("workers");
    clearNode(body);
    for (let i = 0; i < workers.length; i += 1) {
      const w = workers[i];
      const tr = document.createElement("tr");
      addCell(tr, w.id || `worker-${i}`);
      addCell(tr, w.via === "local" ? "LOCAL" : w.via === "direct" ? "DIRECT" : "DHT");
      const usedSlots = w.activeSlots !== undefined ? w.activeSlots : (w.slots ?? "?");
      addCell(tr, `${usedSlots}/${w.maxSlots ?? "?"}`);
      addCell(tr, w.painted !== undefined ? w.painted : "—");
      addCell(tr, typeof w.meanRenderMs === "number" ? `${w.meanRenderMs.toFixed(1)} ms` : "—");
      body.appendChild(tr);
    }
  }

  function renderUpdater(updater) {
    state.updater = updater;
    const banner = $("update-banner");
    const text = $("update-text");
    const btn = $("update-action");
    if (!updater || !updater.enabled) {
      banner.classList.add("hidden");
      return;
    }

    switch (updater.status) {
      case "updating":
        banner.classList.remove("hidden");
        text.textContent = "Downloading Pear OTA update in the background…";
        btn.classList.add("hidden");
        break;
      case "ready":
        banner.classList.remove("hidden");
        text.textContent = "Update ready → Apply & Restart to switch to the newest DoomSwarm build.";
        btn.textContent = "Apply & Restart";
        btn.disabled = false;
        btn.classList.remove("hidden");
        break;
      case "applying":
        banner.classList.remove("hidden");
        text.textContent = "Applying Pear OTA update…";
        btn.disabled = true;
        btn.classList.remove("hidden");
        break;
      case "applied":
        banner.classList.remove("hidden");
        text.textContent = "Update applied! Restarting DoomSwarm…";
        btn.textContent = "Restart Now";
        btn.disabled = false;
        btn.classList.remove("hidden");
        break;
      case "error":
        banner.classList.remove("hidden");
        text.textContent = `Updater error: ${updater.error || "Unknown error"}`;
        btn.classList.add("hidden");
        break;
      default:
        banner.classList.add("hidden");
        break;
    }
  }

  // --- Keyboard & Pointer Lock Input ---
  function isFormTarget(target) {
    return target && /^(INPUT|SELECT|TEXTAREA|BUTTON|SUMMARY)$/u.test(target.tagName);
  }

  function updateKeys() {
    const mask = Proto.keyMask(Object.keys(state.keys));
    if (mask !== state.keyMask) {
      state.keyMask = mask;
      sendControl({ type: "input", keys: mask });
    }
  }

  window.addEventListener("keydown", (e) => {
    if (isFormTarget(e.target) || !Proto.KEY_CODES[e.code]) return;
    e.preventDefault();
    state.keys[e.code] = true;
    updateKeys();
  });

  window.addEventListener("keyup", (e) => {
    if (!Proto.KEY_CODES[e.code]) return;
    delete state.keys[e.code];
    updateKeys();
  });

  function releaseAll() {
    state.keys = {};
    updateKeys();
    if (state.locked && document.exitPointerLock) document.exitPointerLock();
    if (state.locked || state.pendingLook) sendControl({ type: "release" });
    state.locked = false;
    state.pendingLook = 0;
    renderer.setLiveYaw(0);
  }

  window.addEventListener("blur", releaseAll);
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) releaseAll();
  });

  function syncLookButton() {
    $("look").setAttribute("aria-pressed", state.lookOn ? "true" : "false");
    $("look").textContent = state.lookOn ? "Mouse look on (click game)" : "Mouse look";
  }

  $("look").addEventListener("click", () => {
    state.lookOn = !state.lookOn;
    if (!state.lookOn && document.pointerLockElement) document.exitPointerLock();
    syncLookButton();
  });

  canvas.addEventListener("click", () => {
    if (state.lookOn && canvas.requestPointerLock && !document.pointerLockElement) {
      canvas.requestPointerLock();
    }
  });

  document.addEventListener("pointerlockchange", () => {
    state.locked = document.pointerLockElement === canvas;
    if (!state.locked) releaseAll();
  });

  document.addEventListener("mousemove", (e) => {
    if (!state.locked) return;
    const dx = Proto.clampLook(Math.round(e.movementX || 0));
    if (!dx) return;
    state.pendingLook += dx;
    renderer.setLiveYaw(state.pendingLook);
    sendControl({ type: "look", dx });
  });

  // --- Quality & Strategy Controls ---
  function syncCanvasRendering() {
    if (canvas && canvas.style) {
      canvas.style.imageRendering = state.upscale === "nearest" ? "pixelated" : "auto";
    }
  }
  function syncCanvasResolution() {
    if (!canvas || typeof canvas.getBoundingClientRect !== "function") return;
    const rect = canvas.getBoundingClientRect();
    if (!rect || rect.width < 160) return;
    const w = Math.max(640, Math.min(1280, Math.round(rect.width)));
    const h = Math.round((w * 10) / 16);
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
  }
  if (typeof ResizeObserver === "function") {
    try {
      new ResizeObserver(syncCanvasResolution).observe(canvas);
    } catch {
      // Ignore ResizeObserver errors.
    }
  }
  syncCanvasResolution();
  syncModeControl();
  $("scale").value = state.scale;
  $("strategy").value = state.strategy;
  $("upscale").value = state.upscale;
  $("framegen").value = state.frameGen;
  syncCanvasRendering();

  $("mode").addEventListener("change", function () {
    if (state.activeTransport === "local" && (state.localRunning || state.localStarting)) {
      this.value = "solo";
      setNotice("Multiplayer (Co-op / Deathmatch) requires a swarm connection — Local Node is Solo only.");
      return;
    }
    if (!VALID_MODES.has(this.value)) return;
    state.mode = this.value;
    sendConfig(false);
    updatePlayerBadge();
    renderSwarm();
  });
  $("scale").addEventListener("change", function () {
    state.scale = this.value;
    sendConfig(false);
  });
  $("strategy").addEventListener("change", function () {
    state.strategy = this.value;
    sendConfig(false);
  });
  $("upscale").addEventListener("change", function () {
    state.upscale = this.value;
    syncCanvasRendering();
    renderer.setOptions({ upscale: this.value });
  });
  $("framegen").addEventListener("change", function () {
    state.frameGen = this.value;
    renderer.setOptions({ frameGen: this.value });
  });
  $("split").addEventListener("input", function () {
    state.split = Number(this.value) / 100;
    $("split-value").textContent = `${this.value}%`;
    renderer.setOptions({ compareSplit: state.split });
  });

  // --- Drawer & Action Buttons ---
  function toggleLocalNode() {
    if (state.activeTransport === "local" && (state.localRunning || state.localStarting)) {
      void stopLocalNode();
    } else {
      void startLocalNode();
    }
  }

  $("btn-local-top").addEventListener("click", toggleLocalNode);
  $("btn-restart-map").addEventListener("click", () => {
    if (state.activeTransport === "local" && state.localRunning) {
      void startLocalNode();
      return;
    }
    if (
      (state.activeTransport === "ws" && state.wsOpen) ||
      (state.activeTransport === "dht" && state.dhtConnected)
    ) {
      sendControl({ type: "restart" });
      setStatus("Restarting map…");
    }
  });
  $("btn-local-drawer").addEventListener("click", toggleLocalNode);
  $("btn-local-overlay").addEventListener("click", () => {
    void startLocalNode();
  });
  $("notice-local-btn").addEventListener("click", () => {
    void startLocalNode();
  });
  $("btn-connect-overlay").addEventListener("click", () => {
    setDrawerOpen(true);
    $("join-input").focus();
  });

  $("toggle-connect").addEventListener("click", () => {
    const isHidden = $("connect-drawer").classList.contains("hidden");
    setDrawerOpen(isHidden);
    if (isHidden) $("join-input").focus();
  });

  $("join-input").addEventListener("input", updateJoinPreview);
  $("join-input").addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      void startConnection({ syncDefaults: true });
    }
  });

  $("btn-connect").addEventListener("click", () => {
    void startConnection({ syncDefaults: true });
  });

  $("btn-disconnect").addEventListener("click", () => {
    disconnectAll("Disconnected");
  });

  $("reconnect").addEventListener("click", () => {
    if (state.activeTransport === "local") {
      void startLocalNode();
    } else if ($("join-input").value.trim()) {
      void startConnection({ syncDefaults: false });
    } else {
      setDrawerOpen(true);
      $("join-input").focus();
    }
  });

  $("update-action").addEventListener("click", async () => {
    if (!desktop || !state.updater) return;
    if (state.updater.status === "applied") {
      await desktop.relaunchAfterUpdate();
      return;
    }
    try {
      await desktop.applyUpdate();
      await desktop.relaunchAfterUpdate();
    } catch (err) {
      setNotice(err && err.message ? err.message : "Failed to apply OTA update");
    }
  });

  // --- Render & Telemetry Loops ---
  function renderLoop(now) {
    const result = renderer.render(now);
    if (result && result.presented) {
      state.presented += 1;
      state.tickPresented += 1;
      if (state.lastFrame && state.lastFrame.seq > state.lastAckedSeq) {
        state.lastAckedSeq = state.lastFrame.seq;
        sendControl({ type: "painted", seq: state.lastFrame.seq });
      }
    }
    requestAnimationFrame(renderLoop);
  }

  function statsTick() {
    const now = Date.now();
    const dt = Math.max(0.001, (now - state.lastTick) / 1000);
    state.stats.serverFps = state.tickServer / dt;
    state.stats.presentedFps = state.tickPresented / dt;
    state.stats.kbps = state.tickBytes / 1024 / dt;
    state.lastTick = now;
    state.tickServer = 0;
    state.tickPresented = 0;
    state.tickBytes = 0;

    const isConnected =
      (state.activeTransport === "ws" && state.wsOpen) ||
      (state.activeTransport === "dht" && state.dhtConnected) ||
      (state.activeTransport === "local" && state.localRunning);
    if (isConnected && now - state.lastPingSent >= 1000) {
      state.lastPingSent = now;
      sendControl({
        type: "ping",
        t: performance.now(),
        rtt: state.rttMs !== null ? Math.round(state.rttMs * 10) / 10 : undefined,
      });
    }

    const f = state.lastFrame;
    $("m-fps").textContent = state.stats.presentedFps > 0 ? state.stats.presentedFps.toFixed(0) : "—";
    $("m-hz").textContent = state.stats.serverFps > 0 ? state.stats.serverFps.toFixed(1) : "—";
    $("m-rtt").textContent = state.rttMs !== null ? state.rttMs.toFixed(1) : "—";
    $("m-kbps").textContent = state.stats.kbps > 0 ? state.stats.kbps.toFixed(1) : "—";

    const transportLabel =
      state.activeTransport === "local"
        ? "Local Node"
        : state.activeTransport === "dht"
          ? "HyperDHT P2P"
          : state.activeTransport === "ws"
            ? "Direct LAN"
            : "Offline";

    const lines = [
      `Server  ${state.stats.serverFps.toFixed(1)} fps   Display ${state.stats.presentedFps.toFixed(1)} fps`,
      `Bitrate ${state.stats.kbps.toFixed(1)} KB/s   Backend ${renderer.backend}   Via ${transportLabel}`,
      formatSessionInfo(),
    ];
    if (f) {
      const skew = f.leftMs === null ? "—" : `${Math.abs(f.leftMs - f.rightMs).toFixed(1)} ms`;
      const rttStr = state.rttMs === null ? "—" : `${state.rttMs.toFixed(1)} ms`;
      const layer = state.swarm && state.swarm.layerId !== undefined ? state.swarm.layerId : "—";
      lines.push(`RTT ${rttStr}   Render ${f.elapsedMs.toFixed(1)} ms   Skew ${skew}   Source ${f.source}`);
      lines.push(`Frame ${f.width}x${f.height} seq ${f.seq}   Layer ${layer}`);
    }
    $("hud").textContent = lines.join("\n");
    updateBadge();
  }

  // --- Desktop IPC Subscriptions ---
  if (desktop) {
    desktop.onDhtFrame((frameBytes) => {
      if (state.activeTransport !== "dht" || state.dhtAttemptSeq !== state.connectSeq) return;
      if (!state.dhtConnected) {
        state.dhtConnected = true;
        state.connecting = false;
        updateBadge();
        setDrawerOpen(false);
        setStatus("Connected via HyperDHT P2P");
      }
      handleBinaryFrame(frameBytes);
    });

    desktop.onDhtJson((msg) => {
      if (state.activeTransport !== "dht" || state.dhtAttemptSeq !== state.connectSeq) return;
      handleServerJson(msg);
    });

    desktop.onDhtState((ev) => {
      if (state.activeTransport !== "dht" || state.dhtAttemptSeq !== state.connectSeq) return;
      if (ev.state === "connecting") {
        state.connecting = true;
        setStatus("Bootstrapping HyperDHT…");
      } else if (ev.state === "handshaking") {
        state.connecting = true;
        setStatus("HyperDHT tunnel open · authenticating invite…");
      } else if (ev.state === "connected") {
        state.dhtConnected = true;
        state.connecting = false;
        setNotice("");
        setStatus("Connected via HyperDHT P2P");
        setDrawerOpen(false);
      } else if (ev.state === "error") {
        state.dhtConnected = false;
        state.connecting = false;
        const msg = ev.message || "HyperDHT error";
        setNotice(msg);
        if (NO_NODES_RE.test(msg)) {
          setLocalPrompt(true);
          if (!state.lastFrame) {
            showOverlay({
              title: "HyperDHT Connection Error",
              status: `${msg} — start an ad-hoc local Doom node on this machine, or connect to another swarm.`,
            });
          }
        }
      } else if (ev.state === "disconnected") {
        const wasConnected = state.dhtConnected;
        state.dhtConnected = false;
        state.connecting = false;
        if (!state.userDisconnected && ev.reason !== "user") {
          scheduleReconnect(wasConnected ? "HyperDHT disconnected" : "HyperDHT peer unreachable");
        }
      }
      updateBadge();
    });

    desktop.onLocalFrame((frameBytes) => {
      if (state.activeTransport !== "local" || state.localAttemptSeq !== state.connectSeq) return;
      if (!state.localRunning) {
        state.localRunning = true;
        state.localStarting = false;
        state.connecting = false;
        updateBadge();
      }
      handleBinaryFrame(frameBytes);
    });

    desktop.onLocalJson((msg) => {
      if (state.activeTransport !== "local" || state.localAttemptSeq !== state.connectSeq) return;
      handleServerJson(msg);
    });

    desktop.onLocalState((ev) => {
      if (!ev || typeof ev !== "object") return;
      if (state.activeTransport !== "local") return;
      if (ev.state === "starting") {
        state.localStarting = true;
        state.localRunning = false;
        state.connecting = true;
        if (ev.nodeId) state.localNodeId = ev.nodeId;
        if (ev.nodeKey) state.localNodeKey = ev.nodeKey;
      } else if (ev.state === "connected") {
        state.localStarting = false;
        state.localRunning = true;
        state.connecting = false;
        if (ev.nodeId) state.localNodeId = ev.nodeId;
        if (ev.nodeKey) state.localNodeKey = ev.nodeKey;
        setNotice("");
        setLocalPrompt(false);
        setStatus(
          `Local Node ready (${ev.nodeId || "local"}) · ${ev.width || 160}×${ev.height || 100} · ad-hoc key ${(ev.nodeKey || "").slice(0, 8)}…`,
        );
      } else if (ev.state === "error") {
        clearLocalState();
        state.activeTransport = null;
        state.connecting = false;
        const msg = ev.error || "Local Doom node error";
        setNotice(msg);
        setStatus("Local node stopped with error");
        showOverlay({
          title: "Local Node Error",
          status: `${msg} — restart local node or connect to a remote swarm.`,
        });
      } else if (ev.state === "stopped") {
        clearLocalState();
        state.activeTransport = null;
        state.connecting = false;
      }
      updateBadge();
    });

    desktop.onUpdaterState((updater) => {
      renderUpdater(updater);
    });

    desktop.onJoinCode(({ joinCode, autoConnect }) => {
      if (!joinCode) return;
      $("join-input").value = joinCode;
      updateJoinPreview();
      if (autoConnect !== false) {
        void startConnection({ syncDefaults: true });
      }
    });
  }

  // --- Startup ---
  async function init() {
    renderer.setOptions({
      upscale: state.upscale,
      frameGen: state.frameGen,
      compareSplit: state.split,
    });
    syncLookButton();
    updateBadge();
    setInterval(statsTick, 500);
    requestAnimationFrame(renderLoop);

    if (!desktop) return;
    wireIdentity();
    const info = await desktop.getInit();
    state.smokeMode = Boolean(info && info.smokeMode);
    if (info && info.identity) applyIdentity(info.identity);
    if (info && info.pendingTransfer) showTransfer(info.pendingTransfer);
    if (info && info.pendingAttest) showAttest(info.pendingAttest);
    if (info && info.version) {
      $("app-version").textContent = `v${info.version}`;
    }
    if (info && info.updaterState) {
      renderUpdater(info.updaterState);
    }
    let localInfo = info && info.localNode ? info.localNode : null;
    if (!localInfo && typeof desktop.localStatus === "function") {
      try {
        localInfo = await desktop.localStatus();
      } catch {
        localInfo = null;
      }
    }
    if (localInfo) {
      state.localAvailable = Boolean(localInfo.available);
      state.localUnavailableReason = localInfo.reason || "";
    }
    updateBadge();
    if (!state.localAvailable && state.localUnavailableReason) {
      showOverlay({
        title: "No Nodes in Network",
        status: "No nodes in network — connect to a remote swarm to play.",
        hint: state.localUnavailableReason,
      });
    }
    const savedJoin = (() => {
      try { return localStorage.getItem("doomswarm:lastJoinCode") || ""; } catch { return ""; }
    })();
    const bootJoin = (info && info.initialJoinCode) || savedJoin;
    if (bootJoin && !state.smokeMode) {
      $("join-input").value = bootJoin;
      updateJoinPreview();
      if ((info && info.autoConnect) || savedJoin) {
        void startConnection({ syncDefaults: true });
      }
    }
    await desktop.signalRendererReady();
  }

  void init();
})();
