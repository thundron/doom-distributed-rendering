// Binary framing & join-code helpers for HyperDHT <-> Swarm Gateway streams.
// Pure ESM with zero dependencies so it can be shared across Node, Bare, and browsers.

export const HEADER_BYTES = 5; // uint32BE length + uint8 kind
export const KIND_JSON = 1;
export const KIND_BINARY = 2;
export const MAX_FRAME_BYTES = 2 * 1024 * 1024;
export const JOIN_SCHEME = 'doomswarm://join#';

const HEX64 = /^[0-9a-f]{64}$/i;
const WS_URL = /^wss?:\/\/\S+$/i;
const VALID_SCALES = new Set(['1', '2x1', '2']);
const VALID_STRATEGIES = new Set(['full', 'split', 'tiles', 'race-full', 'race-tiles', 'adaptive']);

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function toUint8(data) {
  if (data instanceof Uint8Array) return data;
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (typeof data === 'string') return textEncoder.encode(data);
  throw new TypeError('Payload must be a Uint8Array, ArrayBuffer, or string');
}

export function encodePacket(kind, payload) {
  if (kind !== KIND_JSON && kind !== KIND_BINARY) {
    throw new Error(`Invalid packet kind: ${kind}`);
  }
  const body = toUint8(payload);
  if (body.byteLength > MAX_FRAME_BYTES) {
    throw new Error(`Packet payload exceeds max size (${body.byteLength} > ${MAX_FRAME_BYTES})`);
  }
  const out = new Uint8Array(HEADER_BYTES + body.byteLength);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  view.setUint32(0, body.byteLength, false);
  out[4] = kind;
  out.set(body, HEADER_BYTES);
  return out;
}

export function encodeJsonPacket(value) {
  return encodePacket(KIND_JSON, textEncoder.encode(JSON.stringify(value)));
}

export function encodeBinaryPacket(bytes) {
  return encodePacket(KIND_BINARY, bytes);
}

export function createFrameDecoder(onPacket, { maxBytes = MAX_FRAME_BYTES } = {}) {
  let chunks = [];
  let buffered = 0;

  function materialize() {
    if (chunks.length === 1) return chunks[0];
    const merged = new Uint8Array(buffered);
    let offset = 0;
    for (const c of chunks) {
      merged.set(c, offset);
      offset += c.byteLength;
    }
    chunks = [merged];
    return merged;
  }

  function push(raw) {
    const chunk = toUint8(raw);
    if (!chunk.byteLength) return;
    chunks.push(chunk);
    buffered += chunk.byteLength;

    while (buffered >= HEADER_BYTES) {
      const buf = materialize();
      const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
      const len = view.getUint32(0, false);
      const kind = buf[4];
      if (kind !== KIND_JSON && kind !== KIND_BINARY) {
        reset();
        throw new Error(`Unknown packet kind: ${kind}`);
      }
      if (len > maxBytes) {
        reset();
        throw new Error(`Packet exceeds max size (${len} > ${maxBytes})`);
      }
      const total = HEADER_BYTES + len;
      if (buffered < total) return;

      const payload = buf.slice(HEADER_BYTES, total);
      if (total === buf.byteLength) {
        chunks = [];
        buffered = 0;
      } else {
        const rest = buf.subarray(total);
        chunks = [rest];
        buffered = rest.byteLength;
      }

      if (kind === KIND_JSON) {
        const text = textDecoder.decode(payload);
        onPacket({ kind, text, payload });
      } else {
        onPacket({ kind, payload });
      }
    }
  }

  function reset() {
    chunks = [];
    buffered = 0;
  }

  return { push, reset };
}

function toBase64Url(str) {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(str, 'utf8').toString('base64url');
  }
  const bytes = textEncoder.encode(str);
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function fromBase64Url(str) {
  const clean = String(str).trim().replace(/-/g, '+').replace(/_/g, '/');
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(clean, 'base64').toString('utf8');
  }
  const padded = clean + '='.repeat((4 - (clean.length % 4)) % 4);
  const bin = atob(padded);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return textDecoder.decode(bytes);
}

export function encodeJoinCode({
  dhtKey = null,
  endpoints = [],
  invite = '',
  scale = '2',
  strategy = 'split',
  bootstrap = null,
} = {}) {
  const payload = { v: 1 };
  if (dhtKey) {
    if (typeof dhtKey !== 'string' || !HEX64.test(dhtKey)) {
      throw new Error('dhtKey must be a 64-character hex public key');
    }
    payload.k = dhtKey.toLowerCase();
  }
  const cleanEndpoints = (Array.isArray(endpoints) ? endpoints : [])
    .map((e) => String(e || '').trim())
    .filter((e) => WS_URL.test(e));
  if (cleanEndpoints.length) payload.e = cleanEndpoints;
  if (invite) payload.t = String(invite);
  if (scale && VALID_SCALES.has(scale)) payload.s = scale;
  if (strategy && VALID_STRATEGIES.has(strategy)) payload.r = strategy;
  if (bootstrap && bootstrap !== 'public') payload.b = String(bootstrap);
  if (!payload.k && !payload.e) {
    throw new Error('Join code requires at least dhtKey or one ws:// / wss:// endpoint');
  }
  return JOIN_SCHEME + toBase64Url(JSON.stringify(payload));
}

function normalizeJoinObject(obj) {
  const dhtKey = obj.dhtKey ?? obj.k ?? null;
  if (dhtKey !== null && (typeof dhtKey !== 'string' || !HEX64.test(dhtKey))) {
    throw new Error('Invalid dhtKey in join code');
  }
  const rawEndpoints = obj.endpoints ?? obj.e ?? [];
  const endpoints = Array.isArray(rawEndpoints)
    ? rawEndpoints.map((e) => String(e || '').trim()).filter((e) => WS_URL.test(e))
    : [];
  if (!dhtKey && !endpoints.length) {
    throw new Error('Join code contains neither a DHT key nor any ws:// / wss:// endpoints');
  }
  const scale = VALID_SCALES.has(obj.scale ?? obj.s) ? (obj.scale ?? obj.s) : '2';
  const strategy = VALID_STRATEGIES.has(obj.strategy ?? obj.r) ? (obj.strategy ?? obj.r) : 'split';
  const invite = typeof (obj.invite ?? obj.t) === 'string' ? (obj.invite ?? obj.t) : '';
  const bootstrap = typeof (obj.bootstrap ?? obj.b) === 'string' && (obj.bootstrap ?? obj.b) ? (obj.bootstrap ?? obj.b) : null;
  return {
    dhtKey: dhtKey ? dhtKey.toLowerCase() : null,
    endpoints,
    invite,
    scale,
    strategy,
    bootstrap,
  };
}

export function decodeJoinCode(raw) {
  const text = String(raw || '').trim();
  if (!text) throw new Error('Join code is empty');

  if (text.startsWith('doomswarm://')) {
    const hashIdx = text.indexOf('#');
    let encoded = '';
    if (hashIdx >= 0) {
      encoded = text.slice(hashIdx + 1).trim();
    } else {
      const qIdx = text.indexOf('?');
      if (qIdx >= 0) {
        const params = new URLSearchParams(text.slice(qIdx + 1));
        encoded = (params.get('code') || params.get('c') || '').trim();
      }
    }
    if (!encoded) throw new Error('Missing join payload in doomswarm:// URI');
    let parsed;
    try {
      parsed = JSON.parse(fromBase64Url(encoded));
    } catch {
      throw new Error('Malformed base64/JSON in doomswarm:// join code');
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Malformed join code object');
    }
    return normalizeJoinObject(parsed);
  }

  if (text.startsWith('{')) {
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new Error('Malformed JSON join code');
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Malformed JSON join code');
    }
    return normalizeJoinObject(parsed);
  }

  if (WS_URL.test(text)) {
    let invite = '';
    let base = text;
    try {
      const u = new URL(text);
      invite = u.searchParams.get('invite') || '';
      if (invite) {
        u.searchParams.delete('invite');
        base = u.toString();
      }
    } catch {
      throw new Error('Invalid WebSocket endpoint URL');
    }
    return { dhtKey: null, endpoints: [base], invite, scale: '2', strategy: 'split', bootstrap: null };
  }

  if (HEX64.test(text)) {
    return { dhtKey: text.toLowerCase(), endpoints: [], invite: '', scale: '2', strategy: 'split', bootstrap: null };
  }

  throw new Error('Unrecognized join code (expected doomswarm://join#..., ws(s):// URL, JSON, or 64-hex DHT key)');
}
