#!/usr/bin/env node
// Zero-dependency btop-style live dashboard for the Doom swarm gateway.
//
//   node swarm/monitor.mjs --url http://127.0.0.1:8080 [--plain] [--refresh-ms 1000]
//                          [--join-code-file PATH] [--client-file PATH] [--endpoints CSV]
//
// Pure helpers (sparkline, meterBar, formatDuration, formatEventLine, renderDashboard) are
// exported for tests. The CLI streams ${url}/events (SSE) and falls back to polling
// ${url}/status.json with reconnect backoff. Secrets, tokens, full keys and network
// addresses are never rendered: only short key fingerprints and local file paths appear.

import { pathToFileURL } from 'node:url'

const SPARK = '▁▂▃▄▅▆▇█'
const STATUS_EVERY_MS = 5000
const MAX_EVENTS = 200
const THROUGHPUT_SAMPLES = 120
const RENDER_SAMPLES = 60
const ANSI_AT = /\x1b\[[0-9;?]*[A-Za-z]/y
const ANSI_ALL = /\x1b\[[0-9;?]*[A-Za-z]/g
const CTRL_RE = /[\u0000-\u001f\u007f]/g
const COLORS = {
  reset: '\x1b[0m', bold: '\x1b[1m', dim: '\x1b[2m', red: '\x1b[31m', green: '\x1b[32m',
  yellow: '\x1b[33m', blue: '\x1b[34m', magenta: '\x1b[35m', cyan: '\x1b[36m', gray: '\x1b[90m',
}
const EVENT_KINDS = {
  join: { sym: '+', label: 'JOIN', tone: 'green' },
  identity: { sym: '~', label: 'ID', tone: 'cyan' },
  switch: { sym: '~', label: 'SWITCH', tone: 'yellow' },
  transfer: { sym: '⇄', label: 'XFER', tone: 'magenta' },
  leave: { sym: '-', label: 'LEAVE', tone: 'red' },
  worker: { sym: '+', label: 'WORKER', tone: 'blue' },
  restart: { sym: '↻', label: 'RESTART', tone: 'yellow' },
}
const UNKNOWN_KIND = { sym: '·', label: 'EVENT', tone: 'gray' }
const KIND_ALIASES = {
  joined: 'join', connect: 'join', identify: 'identity', verify: 'identity', verified: 'identity',
  crossover: 'transfer', xfer: 'transfer', disconnect: 'leave', left: 'leave',
  mode: 'switch', strategy: 'switch', restarted: 'restart', 'worker-up': 'worker', 'worker-down': 'worker',
}
const USAGE = `Usage: node swarm/monitor.mjs --url http://127.0.0.1:8080 [--plain] [--refresh-ms 1000]
                          [--join-code-file PATH] [--client-file PATH] [--endpoints CSV]

  --url URL              gateway base URL (default http://127.0.0.1:8080)
  --plain                timestamped event lines and status summaries, no alt screen
  --refresh-ms N         poll and redraw interval in milliseconds (100..60000, default 1000)
  --join-code-file PATH  show the join-code file path in the header hint
  --client-file PATH     show the client page path in the header hint
  --endpoints CSV        endpoint list; only its count is shown (addresses are never printed)
  -h, --help             show this help
Keys (TTY): q / Ctrl-C quit, r refresh, p pause, c clear log.
`

// ---------------------------------------------------------------- primitives

const toNum = (v) => (Number.isFinite(Number(v)) && v !== null && v !== '' ? Number(v) : 0)
const nullableNum = (v) => (v === null || v === undefined || v === '' || !Number.isFinite(Number(v)) ? null : Number(v))
const arr = (v) => (Array.isArray(v) ? v : [])
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v))
function clampInt(v, lo, hi, fallback) {
  const n = Math.floor(Number(v))
  return Number.isFinite(n) ? clamp(n, lo, hi) : fallback
}

/** Strip control characters (including ESC) from untrusted text and cap its length. */
export function clean(value, max = 64) {
  const text = String(value ?? '').replace(CTRL_RE, '')
  return [...text].slice(0, max).join('')
}

function paint(text, tone, color) {
  if (!color || !tone || !COLORS[tone]) return String(text)
  return COLORS[tone] + text + COLORS.reset
}

function stripAnsi(text) {
  return String(text).replace(ANSI_ALL, '')
}

function visWidth(text) {
  return [...stripAnsi(text)].length
}

/** ANSI-aware truncate-or-pad to exactly `width` visible columns. */
export function fit(text, width) {
  if (width <= 0) return ''
  const str = String(text)
  let out = ''
  let vis = 0
  let styled = false
  let i = 0
  while (i < str.length) {
    if (str.charCodeAt(i) === 0x1b) {
      ANSI_AT.lastIndex = i
      const m = ANSI_AT.exec(str)
      if (m) {
        out += m[0]
        i += m[0].length
        styled = true
        continue
      }
    }
    if (vis >= width) break
    const ch = String.fromCodePoint(str.codePointAt(i))
    out += ch
    i += ch.length
    vis++
  }
  if (styled) out += COLORS.reset
  if (vis < width) out += ' '.repeat(width - vis)
  return out
}

// ---------------------------------------------------------------- pure helpers

/** Unicode block sparkline of the last `width` values, scaled to the series' own range. */
export function sparkline(values, width = 12) {
  const n = Math.max(0, Math.floor(toNum(width)))
  const series = arr(values).map(toNum).slice(-n)
  if (n === 0 || series.length === 0) return ''
  const lo = Math.min(...series)
  const hi = Math.max(...series)
  const span = hi - lo
  return series
    .map((v) => {
      if (span === 0) return hi === 0 ? SPARK[0] : SPARK[4]
      return SPARK[Math.min(7, Math.floor(((v - lo) / span) * 7.999))]
    })
    .join('')
}

/** Filled/empty bar: `████░░░░░░` for used=4 total=10 width=10. */
export function meterBar(used, total, width = 10) {
  const w = Math.max(0, Math.floor(toNum(width)))
  const t = toNum(total)
  const ratio = t > 0 ? clamp(toNum(used) / t, 0, 1) : 0
  const filled = Math.round(ratio * w)
  return '█'.repeat(filled) + '░'.repeat(w - filled)
}

/** 42s, 3m12s, 1h05m. */
export function formatDuration(sec) {
  const s = Math.max(0, Math.floor(toNum(sec)))
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m${String(s % 60).padStart(2, '0')}s`
  return `${Math.floor(m / 60)}h${String(m % 60).padStart(2, '0')}m`
}

function clock(at) {
  if (typeof at === 'string' && /^\d{2}:\d{2}:\d{2}$/.test(at)) return at
  const ms = typeof at === 'number' ? at : Date.parse(at ?? '')
  if (!Number.isFinite(ms)) return '--:--:--'
  const d = new Date(ms)
  return [d.getHours(), d.getMinutes(), d.getSeconds()].map((n) => String(n).padStart(2, '0')).join(':')
}

function normalizeKind(type) {
  const t = clean(type ?? '', 24).toLowerCase()
  if (EVENT_KINDS[t]) return t
  return KIND_ALIASES[t] ?? null
}

const idOf = (e) => clean(e.userId ?? e.sessionId ?? e.id ?? '?', 16)
const handleOf = (e) => clean(e.handle ?? e.name ?? '', 16)
// Keet-delegated identities (authKind 'keet' or a keetShort) render as a crisp `keet:<short>✓` badge.
function keetShortOf(e) {
  return clean(e.keetShort ?? (e.authKind === 'keet' ? e.keyShort ?? '' : ''), 8)
}
function isKeet(e) {
  return e.authKind === 'keet' || Boolean(clean(e.keetShort ?? '', 8))
}
function userTag(e) {
  if (isKeet(e)) return `${idOf(e)} "${handleOf(e)}" [keet:${keetShortOf(e)}✓]`
  const key = clean(e.keyShort ?? '', 8)
  const keyPart = key ? ` [${key}${e.verified ? '✓' : '?'}]` : ''
  return `${idOf(e)} "${handleOf(e)}"${keyPart}`
}
function placeOf(e) {
  const room = e.room ?? e.roomId
  if (!room) return 'solo'
  const slot = e.slot ?? e.playerSlot
  return `${clean(room, 16)}${slot != null ? ` P${Number(slot) + 1}` : ''}`
}

const BODY = {
  join: (e) => `${userTag(e)} via=${clean(e.via ?? 'WS', 8).toLowerCase()} from=${clean(e.origin || e.sourceGame || '—', 16)} room=${placeOf(e)}`,
  identity: (e) => `${userTag(e)} ${e.verified ? 'verified' : 'unverified'}${e.sourceGame || e.origin ? ` from=${clean(e.sourceGame || e.origin, 16)}` : ''}`,
  switch: (e) => e.field
    ? `${clean(e.room ?? e.roomId ?? e.userId ?? '—', 16)} ${clean(e.field, 12)} ${clean(e.from ?? '?', 12)}→${clean(e.to ?? '?', 12)}`
    : `${userTag(e)} → ${clean(e.mode ?? '?', 10)} ${clean(e.strategy ?? '?', 10)} scale=${clean(e.scale ?? '?', 4)}`,
  transfer: (e) => `${handleOf(e) || isKeet(e) || e.keyShort ? userTag(e) : idOf(e)} ${clean(e.from ?? 'doomswarm', 16)} → ${clean(e.to ?? e.target ?? '?', 24)}`,
  leave: (e) => `${idOf(e)} "${handleOf(e)}"${e.reason ? ` reason=${clean(e.reason, 24)}` : e.connectedSec != null ? ` after ${formatDuration(e.connectedSec)}` : ''}`,
  worker: (e) => `${clean(e.workerId ?? e.id ?? '?', 24)} ${clean(e.layer ?? e.layerId ?? '', 16)} ${e.state === 'down' ? 'DOWN' : 'UP'}`,
  restart: (e) => `${clean(e.room ?? e.roomId ?? '?', 16)} tic=${toNum(e.tic)}`,
}

/** One crisp line: `[HH:MM:SS] + JOIN   u-1 "Alice" [a1b2c3d4✓] via=dht from=pear-snake room=coop-0 P1`. */
export function formatEventLine(ev, { color = true } = {}) {
  const e = ev && typeof ev === 'object' ? ev : {}
  const kind = normalizeKind(e.type ?? e.kind)
  const spec = kind ? EVENT_KINDS[kind] : { ...UNKNOWN_KIND, label: clean(e.type ?? 'EVENT', 12).toUpperCase() || 'EVENT' }
  const body = kind ? BODY[kind](e) : clean(e.message ?? e.type ?? '', 80)
  const time = paint(`[${clock(e.at ?? e.time ?? e.ts)}]`, 'gray', color)
  const head = paint(`${spec.sym} ${spec.label.padEnd(6)} `, spec.tone, color)
  return `${time} ${head}${body}`.trimEnd()
}

function transportLabel(value, fallback) {
  const t = clean(value ?? '', 12).toLowerCase()
  if (t === 'dht') return 'DHT'
  if (t === 'direct') return 'DIRECT'
  if (t === 'ws') return 'WS'
  return fallback
}

function slotIndex(v) {
  if (typeof v === 'number' && Number.isInteger(v) && v >= 0) return v
  const m = /^P(\d+)$/i.exec(String(v ?? ''))
  return m ? Number(m[1]) - 1 : null
}

const sumOf = (list, key) => list.reduce((n, x) => n + (x[key] ?? 0), 0)

/** Public projection of GET /status.json (and of SSE status frames), defensively normalized. */
export function normalizeSnapshot(raw) {
  const s = raw && typeof raw === 'object' ? raw : {}
  const workers = arr(s.workers).map((w) => ({
    id: clean(w?.id ?? '?', 24),
    layer: clean(w?.layerId ?? w?.layer ?? '—', 16),
    via: transportLabel(w?.via, '—'),
    activeSlots: toNum(w?.activeSlots),
    maxSlots: toNum(w?.maxSlots),
    meanRenderMs: nullableNum(w?.meanRenderMs),
    painted: toNum(w?.painted),
    healthy: w?.healthy === undefined ? undefined : Boolean(w.healthy),
    status: clean(w?.status ?? '', 12).toLowerCase(),
    renderHistory: arr(w?.renderHistory).map(toNum),
  }))
  const players = arr(s.players).map((p) => ({
    sessionId: clean(p?.sessionId ?? p?.id ?? '', 16),
    handle: clean(p?.handle ?? p?.name ?? 'anon', 16),
    keyShort: clean(p?.keyShort ?? '', 8),
    keetShort: clean(p?.keetShort ?? '', 8),
    authKind: clean(p?.authKind ?? '', 8),
    verified: Boolean(p?.verified),
    origin: clean(p?.sourceGame ?? p?.origin ?? '', 16),
    room: (p?.room ?? p?.roomId) ? clean(p.room ?? p.roomId, 16) : null,
    slot: slotIndex(p?.slot ?? p?.playerSlot),
    via: transportLabel(p?.via, 'WS'),
    strategy: clean(p?.strategy ?? '', 12),
    scale: clean(p?.scale ?? '', 6),
    workers: Array.isArray(p?.workers)
      ? p.workers.map((w) => clean(w, 24))
      : typeof p?.workers === 'number' && p.workers > 0
        ? [`${p.workers}w`]
        : [],
    fps: nullableNum(p?.fps ?? p?.serverFps),
    rttMs: nullableNum(p?.rttMs),
    kbps: nullableNum(p?.kbps),
    connectedAt: nullableNum(p?.connectedAt),
    connectedSec: nullableNum(p?.connectedSec),
  }))
  const rooms = arr(s.rooms).map((r) => ({
    id: clean(r?.id ?? '?', 16),
    mode: clean(r?.mode ?? 'coop', 12).toLowerCase(),
    players: toNum(r?.players),
    capacity: toNum(r?.capacity) || 4,
    tic: toNum(r?.tic),
    catchUpPct: clamp(toNum(r?.catchUpPct ?? r?.catchUp ?? r?.historyPct), 0, 100),
    members: arr(r?.members).map((m) => ({
      slot: slotIndex(m?.slot),
      handle: clean(m?.handle ?? m?.name ?? 'anon', 16),
    })),
  }))
  const fpsVal = nullableNum(s.fps ?? s.throughput?.fps)
  const kbpsVal = nullableNum(s.kbps ?? s.throughput?.kbps)
  const framesVal = nullableNum(s.frames ?? s.totals?.framesSent)
  return {
    swarmId: clean(s.swarmId ?? '', 32),
    maxUsers: toNum(s.maxUsers),
    activeUsers: toNum(s.activeUsers ?? players.length),
    defaultScale: clean(s.defaultScale ?? '', 6),
    defaultStrategy: clean(s.defaultStrategy ?? '', 12),
    defaultMode: clean(s.defaultMode ?? '', 12),
    totalSlots: toNum(s.totalSlots),
    usedSlots: toNum(s.usedSlots),
    fps: fpsVal ?? sumOf(players.filter((p) => p.fps != null), 'fps'),
    kbps: kbpsVal ?? sumOf(players.filter((p) => p.kbps != null), 'kbps'),
    historyKbps: arr(s.throughput?.historyKbps).map(toNum),
    frames: framesVal ?? sumOf(workers, 'painted'),
    totals: {
      joins: toNum(s.totals?.joins),
      transfers: toNum(s.totals?.transfers),
    },
    uptimeSec: nullableNum(s.uptimeSec),
    status: clean(s.status ?? '', 12).toLowerCase(),
    workers,
    players,
    rooms,
    recentEvents: arr(s.recentEvents),
  }
}

/** Health label for a worker: ● OK, ○ IDLE, ▲ HOT or ✖ DOWN. */
function health(w) {
  if (w.healthy === false || w.status === 'down') return ['✖ DOWN', 'red']
  if (w.activeSlots === 0) return ['○ IDLE', 'gray']
  if (w.meanRenderMs != null && w.meanRenderMs > 16) return ['▲ HOT', 'yellow']
  return ['● OK', 'green']
}

// ---------------------------------------------------------------- state reducers

/** Monitor state. Reducers below mutate it and return what changed; renderDashboard only reads it. */
export function createState(opts = {}) {
  const now = opts.now ?? Date.now()
  return {
    startedAt: now,
    now,
    events: [],
    totals: { joins: 0, transfers: 0, frames: 0 },
    throughput: [],
    renderSeries: {},
    snapshot: null,
    status: 'RECONNECTING',
    paused: false,
    shutdown: false,
    clientFile: opts.clientFile ?? null,
    joinCodeFile: opts.joinCodeFile ?? null,
    endpointCount: Number(opts.endpointCount ?? 0) || 0,
  }
}

function addEvent(state, raw, at) {
  if (!raw || typeof raw !== 'object') return null
  const type = normalizeKind(raw.type ?? raw.kind) ?? clean(raw.type ?? 'event', 12).toLowerCase()
  const ev = { ...raw, type, at: raw.at ?? raw.time ?? raw.ts ?? at }
  state.events.push(ev)
  if (state.events.length > MAX_EVENTS) state.events.splice(0, state.events.length - MAX_EVENTS)
  if (type === 'join') state.totals.joins++
  if (type === 'transfer') state.totals.transfers++
  return ev
}

/** Events implied by the change between two polled snapshots (used when SSE is not live). */
export function diffSnapshots(prev, next, at) {
  const out = []
  const before = new Map(prev.players.map((p) => [p.sessionId, p]))
  const after = new Map(next.players.map((p) => [p.sessionId, p]))
  for (const p of next.players) {
    if (!before.has(p.sessionId)) {
      out.push({ type: 'join', at, userId: p.sessionId, handle: p.handle, keyShort: p.keyShort,
        keetShort: p.keetShort, authKind: p.authKind, verified: p.verified, via: p.via, origin: p.origin, room: p.room, slot: p.slot })
    }
  }
  for (const p of prev.players) {
    if (!after.has(p.sessionId)) out.push({ type: 'leave', at, userId: p.sessionId, handle: p.handle })
  }
  for (const r of next.rooms) {
    const old = prev.rooms.find((x) => x.id === r.id)
    if (!old) continue
    if (old.mode !== r.mode) out.push({ type: 'switch', at, room: r.id, field: 'mode', from: old.mode, to: r.mode })
    if (r.tic < old.tic) out.push({ type: 'restart', at, room: r.id, tic: r.tic })
  }
  for (const w of next.workers) {
    const old = prev.workers.find((x) => x.id === w.id)
    if (old && w.healthy !== undefined && old.healthy !== w.healthy) {
      out.push({ type: 'worker', at, workerId: w.id, layer: w.layer, state: w.healthy ? 'up' : 'down' })
    }
  }
  return out
}

/** Apply a status snapshot; returns the events it produced (diffed when `diff` is true). */
export function applySnapshot(state, raw, at = Date.now(), { diff = true } = {}) {
  const next = normalizeSnapshot(raw)
  const added = []
  if (diff && state.snapshot) {
    for (const ev of diffSnapshots(state.snapshot, next, at)) {
      const e = addEvent(state, ev, at)
      if (e) added.push(e)
    }
  }
  if (!state.events.length && next.recentEvents.length) {
    for (const rawEv of next.recentEvents) {
      const e = addEvent(state, rawEv, at)
      if (e) added.push(e)
    }
  }
  state.snapshot = next
  state.now = at
  state.throughput.push(next.kbps)
  if (state.throughput.length > THROUGHPUT_SAMPLES) state.throughput.splice(0, state.throughput.length - THROUGHPUT_SAMPLES)
  for (const w of next.workers) {
    const series = state.renderSeries[w.id] ?? []
    series.push(w.meanRenderMs ?? 0)
    if (series.length > RENDER_SAMPLES) series.splice(0, series.length - RENDER_SAMPLES)
    state.renderSeries[w.id] = series
  }
  state.totals.frames = next.frames
  if (next.totals.joins > state.totals.joins) state.totals.joins = next.totals.joins
  if (next.totals.transfers > state.totals.transfers) state.totals.transfers = next.totals.transfers
  if (next.status === 'shutdown') state.shutdown = true
  return added
}

// ---------------------------------------------------------------- rendering

const TONES = COLORS

function box(title, content, width, color, height) {
  const inner = Math.max(1, width - 2)
  const rows = Math.max(1, height - 2)
  const border = (s) => paint(s, 'gray', color)
  const top = border('╭') + fit(`${paint('─' + title, 'bold', color)}${'─'.repeat(inner)}`, inner) + border('╮')
  const body = []
  for (let i = 0; i < rows; i++) {
    body.push(border('│') + fit(content[i] ?? '', inner) + border('│'))
  }
  return [top, ...body, border('╰') + border('─'.repeat(inner)) + border('╯')]
}

function limited(lines, max) {
  if (max <= 0) return []
  if (lines.length <= max) return lines
  const keep = Math.max(0, max - 1)
  return [...lines.slice(0, keep), `… +${lines.length - keep} more`]
}

function fitColumns(specs, inner) {
  let cur = specs.slice()
  const total = (list) => list.reduce((n, c) => n + c.w, 0) + Math.max(0, list.length - 1)
  while (total(cur) > inner) {
    const droppable = cur.filter((c) => c.drop != null)
    if (!droppable.length) break
    const victim = droppable.reduce((a, b) => (b.drop < a.drop ? b : a))
    cur = cur.filter((c) => c !== victim)
  }
  return cur
}

function tableRow(cols, values, color, header = false) {
  return cols.map((c) => fit(header ? paint(c.title, 'dim', color) : (values[c.key] ?? ''), c.w)).join(' ')
}

function headerContent(snap, st, uptime, color) {
  const swarm = snap.swarmId ? [...snap.swarmId].slice(0, 8).join('') : '—'
  const throughputSeries = st.throughput.length ? st.throughput : snap.historyKbps
  const joins = Math.max(st.totals.joins, snap.totals?.joins ?? 0)
  const transfers = Math.max(st.totals.transfers, snap.totals?.transfers ?? 0)
  const lines = [
    `Swarm ${swarm}  ·  up ${formatDuration(uptime)}  ·  players ${snap.activeUsers}/${snap.maxUsers}  ·  ` +
      `${snap.defaultMode || '—'} · ${snap.defaultStrategy || '—'} · scale ${snap.defaultScale || '—'}`,
    `Slots ${meterBar(snap.usedSlots, snap.totalSlots, 16)} ${snap.usedSlots}/${snap.totalSlots}   ` +
      `FPS ${snap.fps.toFixed(1)}   kb/s ${snap.kbps.toFixed(1)} ${sparkline(throughputSeries, 20)}`,
    `Totals  joins ${joins}  transfers ${transfers}  frames ${snap.frames}`,
  ]
  const hint = []
  if (st.clientFile) hint.push(`client ${st.clientFile}`)
  if (st.joinCodeFile) hint.push(`join-code ${st.joinCodeFile}`)
  if (st.endpointCount) hint.push(`endpoints ${st.endpointCount}`)
  if (hint.length) lines.push(paint(hint.join('  ·  '), 'dim', color))
  return lines
}

function workerLines(snap, st, inner, max, color) {
  const cols = fitColumns([
    { key: 'id', title: 'WORKER', w: 10 },
    { key: 'layer', title: 'LAYER', w: 8, drop: 2 },
    { key: 'via', title: 'XPORT', w: 6, drop: 3 },
    { key: 'health', title: 'HEALTH', w: 8 },
    { key: 'slots', title: 'SLOTS', w: 13 },
    { key: 'mean', title: 'MEAN', w: 7 },
    { key: 'spark', title: 'RENDER', w: 8 },
    { key: 'painted', title: 'PAINTED', w: 8, drop: 1 },
  ], inner)
  const header = tableRow(cols, {}, color, true)
  const body = snap.workers.length
    ? snap.workers.map((w) => {
      const [label, tone] = health(w)
      return tableRow(cols, {
        id: w.id,
        layer: w.layer,
        via: w.via,
        health: paint(label, tone, color),
        slots: `${meterBar(w.activeSlots, w.maxSlots, 8)} ${w.activeSlots}/${w.maxSlots}`,
        mean: w.meanRenderMs == null ? '—' : `${w.meanRenderMs.toFixed(1)}ms`,
        spark: sparkline(st.renderSeries[w.id] ?? w.renderHistory, 8),
        painted: String(w.painted),
      }, color)
    })
    : [paint('(no workers reported)', 'gray', color)]
  return limited([header, ...body], max)
}

function roomLines(snap, color, max) {
  if (!snap.rooms.length) return limited([paint('(no active rooms)', 'gray', color)], max)
  const rows = snap.rooms.map((r) => {
    const badge = r.mode === 'deathmatch' ? paint('[DM]', 'red', color)
      : r.mode === 'solo' ? paint('[SOLO]', 'green', color) : paint('[COOP]', 'cyan', color)
    const slots = []
    for (let i = 0; i < r.capacity; i++) {
      const p = snap.players.find((x) => x.room === r.id && x.slot === i)
        ?? r.members?.find((m) => m.slot === i)
      slots.push(p ? paint(`P${i + 1} ${p.handle}`, 'green', color) : paint(`P${i + 1} ·`, 'gray', color))
    }
    const pct = Math.round(r.catchUpPct)
    return `${fit(r.id, 8)} ${fit(badge, 6)} ${r.players}/${r.capacity}  ${slots.join('  ')}  ` +
      `tic ${r.tic}  ${meterBar(pct, 100, 8)} ${pct}%`
  })
  return limited(rows, max)
}

function playerLines(snap, now, inner, max, color) {
  const cols = fitColumns([
    { key: 'session', title: 'SESSION', w: 8, drop: 1 },
    { key: 'handle', title: 'HANDLE', w: 12 },
    { key: 'key', title: 'KEY', w: 14 },
    { key: 'origin', title: 'ORIGIN', w: 10, drop: 4 },
    { key: 'room', title: 'ROOM/SLOT', w: 11 },
    { key: 'via', title: 'VIA', w: 4 },
    { key: 'strat', title: 'STRAT·SCALE', w: 12, drop: 3 },
    { key: 'workers', title: 'WORKERS', w: 9, drop: 2 },
    { key: 'fps', title: 'FPS', w: 5 },
    { key: 'ping', title: 'PING', w: 7 },
    { key: 'kbps', title: 'KBPS', w: 7, drop: 5 },
    { key: 'conn', title: 'CONN', w: 7, drop: 6 },
  ], inner)
  const header = tableRow(cols, {}, color, true)
  const body = snap.players.length
    ? snap.players.map((p) => tableRow(cols, {
      session: [...p.sessionId].slice(0, 8).join(''),
      handle: p.handle,
      key: isKeet(p) ? paint(`keet:${keetShortOf(p)}✓`, 'cyan', color)
        : p.keyShort ? paint(`${p.keyShort}${p.verified ? '✓' : '?'}`, p.verified ? 'green' : 'yellow', color) : '—',
      origin: p.origin || '—',
      room: p.room ? `${p.room}${p.slot != null ? ` P${p.slot + 1}` : ''}` : 'solo',
      via: p.via,
      strat: `${p.strategy || '—'} · ${p.scale || '—'}`,
      workers: p.workers.join(',') || '—',
      fps: p.fps == null ? '—' : String(Math.round(p.fps)),
      ping: p.rttMs == null ? '—' : `${Math.round(p.rttMs)}ms`,
      kbps: p.kbps == null ? '—' : p.kbps.toFixed(1),
      conn: p.connectedSec != null ? formatDuration(p.connectedSec) : p.connectedAt == null ? '—' : formatDuration((now - p.connectedAt) / 1000),
    }, color))
    : [paint('(waiting for players…)', 'gray', color)]
  return limited([header, ...body], max)
}

function eventLines(snap, st, color, max) {
  const list = st.events.length ? st.events : snap.recentEvents
  if (!list.length) return limited([paint('(no events yet)', 'gray', color)], max)
  return limited(list.slice().reverse().map((e) => formatEventLine(e, { color })), max)
}

function footerLine(st, width, color) {
  const tone = st.status === 'SSE LIVE' ? 'green' : st.status === 'POLLING' ? 'yellow' : 'red'
  const keys = '[q / Ctrl-C] Quit  [r] Refresh  [p] Pause  [c] Clear log'
  const pause = st.paused ? paint('  PAUSED', 'yellow', color) : ''
  return fit(`${keys}${pause}   ${paint(`● ${st.status}`, tone, color)}`, width)
}

/** Allocate box heights: every section gets 3 rows first, then the spare rows fill rooms, workers, players and finally events. */
function allocate(budget, want) {
  const out = {}
  let left = budget
  for (const k of ['rooms', 'workers', 'players', 'events']) {
    out[k] = Math.min(3, want[k])
    left -= out[k]
  }
  for (const k of ['rooms', 'workers', 'players']) {
    const extra = clamp(want[k] - out[k], 0, Math.max(0, left))
    out[k] += extra
    left -= extra
  }
  out.events += Math.max(0, left)
  return out
}

/**
 * Full btop-style frame as a string of exactly `rows` lines at most, each `cols` visible columns.
 * Pure: depends only on its arguments.
 */
export function renderDashboard(snapshot, state = {}, { cols = 100, rows = 32, color = true } = {}) {
  const width = clampInt(cols, 40, 400, 100)
  const height = clampInt(rows, 12, 300, 32)
  const snap = normalizeSnapshot(snapshot)
  const st = { ...createState(), ...(state || {}) }
  const now = st.now ?? Date.now()
  const uptime = snap.uptimeSec ?? Math.max(0, (now - st.startedAt) / 1000)
  const header = box(' DOOM SWARM MONITOR ', headerContent(snap, st, uptime, color), width, color,
    headerContent(snap, st, uptime, color).length + 2)
  const inner = width - 2
  const footer = footerLine(st, width, color)
  const want = {
    rooms: 2 + Math.max(1, snap.rooms.length),
    workers: 3 + Math.max(1, snap.workers.length),
    players: 3 + Math.max(1, snap.players.length),
    events: 2 + Math.max(1, st.events.length || snap.recentEvents.length),
  }
  const h = allocate(height - header.length - 1, want)
  const body = [
    ...header,
    ...box(' ROOMS & LAYERS ', roomLines(snap, color, h.rooms - 2), width, color, h.rooms),
    ...box(' WORKERS / CONTAINERS ', workerLines(snap, st, inner, h.workers - 2, color), width, color, h.workers),
    ...box(' CONNECTED PLAYERS & IDENTITIES ', playerLines(snap, now, inner, h.players - 2, color), width, color, h.players),
    ...box(' LIVE EVENTS ', eventLines(snap, st, color, h.events - 2), width, color, h.events),
  ]
  return [...body.slice(0, height - 1), footer].join('\n')
}

// ---------------------------------------------------------------- runtime helpers

/** Parse one SSE block ("event:" / "data:" lines) into { event, data }, or null. */
export function parseSseBlock(block) {
  let event = 'message'
  const data = []
  for (const line of String(block).split('\n')) {
    if (!line || line.startsWith(':')) continue
    const colon = line.indexOf(':')
    const field = colon === -1 ? line : line.slice(0, colon)
    let value = colon === -1 ? '' : line.slice(colon + 1)
    if (value.startsWith(' ')) value = value.slice(1)
    if (field === 'event') event = value
    else if (field === 'data') data.push(value)
  }
  return data.length ? { event, data: data.join('\n') } : null
}

/** Reconnect delay: 1s, 2s, 4s ... capped at 30s. */
export function backoffMs(attempt) {
  return Math.min(30000, 1000 * 2 ** clamp(attempt - 1, 0, 5))
}

export function parseArgs(argv) {
  const opts = {
    url: 'http://127.0.0.1:8080', plain: false, refreshMs: 1000,
    joinCodeFile: null, clientFile: null, endpoints: [], help: false,
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    const value = () => {
      if (i + 1 >= argv.length) throw new Error(`${arg} requires a value`)
      i++
      return argv[i]
    }
    switch (arg) {
      case '--url': opts.url = value(); break
      case '--plain': opts.plain = true; break
      case '--refresh-ms': opts.refreshMs = Number(value()); break
      case '--join-code-file': opts.joinCodeFile = value(); break
      case '--client-file': opts.clientFile = value(); break
      case '--endpoints': opts.endpoints = value().split(',').map((s) => s.trim()).filter(Boolean); break
      case '-h': case '--help': opts.help = true; break
      default: throw new Error(`unknown argument: ${clean(arg, 40)}`)
    }
  }
  if (opts.help) return opts
  let url
  try { url = new URL(opts.url) } catch { throw new Error('--url must be an http:// or https:// URL') }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('--url must be an http:// or https:// URL')
  opts.url = opts.url.replace(/\/+$/, '')
  if (!Number.isInteger(opts.refreshMs) || opts.refreshMs < 100 || opts.refreshMs > 60000) {
    throw new Error('--refresh-ms must be an integer 100..60000')
  }
  return opts
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms)
    signal?.addEventListener('abort', () => { clearTimeout(timer); reject(new Error('aborted')) }, { once: true })
  })
}

async function streamSse(url, signal, onMessage, onOpen, fetchImpl) {
  const res = await fetchImpl(`${url}/events`, {
    headers: { accept: 'text/event-stream', 'cache-control': 'no-cache' }, signal,
  })
  if (!res.ok) throw new Error(`/events HTTP ${res.status}`)
  if (!(res.headers.get('content-type') || '').includes('text/event-stream')) throw new Error('/events is not an event stream')
  onOpen()
  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let buf = ''
  for (;;) {
    const { value, done } = await reader.read()
    if (done) return
    buf += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n')
    let idx
    while ((idx = buf.indexOf('\n\n')) !== -1) {
      const msg = parseSseBlock(buf.slice(0, idx))
      buf = buf.slice(idx + 2)
      if (msg) onMessage(msg)
    }
  }
}

/**
 * Run the dashboard. TTY: alternate screen, raw keys, SIGWINCH redraw, always restored in finally.
 * Plain: timestamped event lines plus periodic status summaries. Resolves with the exit code.
 */
export function runMonitor(opts) {
  const { url, plain, refreshMs, joinCodeFile, clientFile, endpoints = [], color = true, stdout, stdin, fetchImpl = globalThis.fetch } = opts
  const tty = !plain && Boolean(stdout.isTTY)
  const state = createState({ clientFile, joinCodeFile, endpointCount: endpoints.length })
  const ctrl = new AbortController()
  const sse = { live: false }
  let pollOk = false
  let done = false
  let exitCode = 0
  let resolveDone
  const finished = new Promise((resolve) => { resolveDone = resolve })
  const timers = []
  let attachedKeys = false
  let attachedRaw = false

  const emitEvents = (evs) => {
    if (!plain) return
    for (const e of evs) stdout.write(`${formatEventLine(e, { color: false })}\n`)
  }
  const setStatus = () => {
    state.status = sse.live ? 'SSE LIVE' : pollOk ? 'POLLING' : 'RECONNECTING'
  }
  const finish = (code, reason) => {
    if (done) return
    done = true
    exitCode = code
    if (plain && reason) stdout.write(`[${clock(Date.now())}] ${reason}\n`)
    ctrl.abort()
    resolveDone(code)
  }
  const drawFrame = () => {
    const frame = renderDashboard(state.snapshot ?? {}, state, {
      cols: stdout.columns || 100, rows: stdout.rows || 32, color,
    })
    stdout.write(`\x1b[H${frame.split('\n').map((l) => `${l}\x1b[K`).join('\r\n')}\x1b[J`)
  }
  const render = () => {
    if (tty && !state.paused && !done) drawFrame()
  }
  const statusLine = () => {
    const s = normalizeSnapshot(state.snapshot ?? {})
    return `[${clock(Date.now())}] status ${state.status}  players ${s.activeUsers}/${s.maxUsers}  ` +
      `slots ${s.usedSlots}/${s.totalSlots}  fps ${s.fps.toFixed(1)}  kb/s ${s.kbps.toFixed(1)}  ` +
      `workers ${s.workers.length}  rooms ${s.rooms.length}`
  }

  const onSse = (msg) => {
    let data
    try { data = JSON.parse(msg.data) } catch { return }
    if (msg.event === 'shutdown' || data?.type === 'shutdown') return finish(0, 'gateway shut down')
    if (msg.event === 'status') {
      if (normalizeSnapshot(data).status === 'shutdown') return finish(0, 'gateway shut down')
      applySnapshot(state, data, Date.now(), { diff: false })
      return
    }
    if (data && typeof data === 'object') emitEvents([addEvent(state, data, Date.now())].filter(Boolean))
    setStatus()
  }

  const pollOnce = async () => {
    if (done) return
    try {
      const res = await fetchImpl(`${url}/status.json`, { headers: { accept: 'application/json' }, signal: ctrl.signal })
      if (!res.ok) throw new Error(`/status.json HTTP ${res.status}`)
      const data = await res.json()
      pollOk = true
      if (normalizeSnapshot(data).status === 'shutdown') return finish(0, 'gateway shut down')
      emitEvents(applySnapshot(state, data, Date.now(), { diff: !sse.live }))
    } catch {
      if (done) return
      pollOk = false
    }
    setStatus()
    if (tty) render()
  }

  const sseLoop = async () => {
    let attempt = 0
    while (!done) {
      try {
        await streamSse(url, ctrl.signal, onSse, () => {
          sse.live = true
          attempt = 0
          setStatus()
        }, fetchImpl)
      } catch {
        // /events unavailable or dropped: polling keeps the dashboard fed meanwhile.
      }
      if (done) break
      sse.live = false
      setStatus()
      attempt++
      await sleep(backoffMs(attempt), ctrl.signal).catch(() => {})
    }
  }

  const onKey = (chunk) => {
    for (const ch of String(chunk)) {
      if (ch === 'q' || ch === '\u0003') return finish(0, null)
      if (ch === 'r') void pollOnce()
      if (ch === 'p') state.paused = !state.paused
      if (ch === 'c') state.events = []
    }
    render()
  }
  const onSignal = () => finish(0, null)
  const onResize = () => render()

  const restore = () => {
    for (const t of timers) clearInterval(t)
    timers.length = 0
    if (attachedKeys) {
      stdin.removeListener('data', onKey)
      if (attachedRaw && typeof stdin.setRawMode === 'function') {
        try { stdin.setRawMode(false) } catch { /* terminal already gone */ }
      }
      stdin.pause()
    }
    if (tty) stdout.write('\x1b[?25h\x1b[?1049l')
    process.removeListener('SIGINT', onSignal)
    process.removeListener('SIGTERM', onSignal)
    if (tty) process.removeListener('SIGWINCH', onResize)
  }

  void (async () => {
    try {
      if (tty) {
        stdout.write('\x1b[?1049h\x1b[?25l')
        if (stdin.isTTY && typeof stdin.setRawMode === 'function') {
          stdin.setRawMode(true)
          attachedRaw = true
        }
        stdin.setEncoding('utf8')
        stdin.on('data', onKey)
        stdin.resume()
        attachedKeys = true
        process.on('SIGWINCH', onResize)
        timers.push(setInterval(render, refreshMs))
      } else {
        stdout.write(`[${clock(Date.now())}] monitor started (plain)\n`)
        timers.push(setInterval(() => stdout.write(`${statusLine()}\n`), Math.max(refreshMs, STATUS_EVERY_MS)))
      }
      process.on('SIGINT', onSignal)
      process.on('SIGTERM', onSignal)
      timers.push(setInterval(() => { if (!sse.live) void pollOnce() }, refreshMs))
      void pollOnce()
      void sseLoop()
    } catch (err) {
      stdout.write(`monitor: ${clean(err?.message ?? err, 200)}\n`)
      finish(1, null)
    }
  })()

  return finished.finally(restore).then(() => exitCode)
}

const USAGE_ERR = (msg) => `monitor: ${msg}\n${USAGE}`

export async function main(argv = process.argv.slice(2), env = process.env, streams = {}) {
  const stdout = streams.stdout ?? process.stdout
  const stderr = streams.stderr ?? process.stderr
  const stdin = streams.stdin ?? process.stdin
  let opts
  try {
    opts = parseArgs(argv)
  } catch (err) {
    stderr.write(USAGE_ERR(err.message))
    return 2
  }
  if (opts.help) {
    stdout.write(USAGE)
    return 0
  }
  const plain = opts.plain || !stdout.isTTY
  return runMonitor({
    ...opts, plain, color: !env.NO_COLOR, stdout, stdin, fetchImpl: streams.fetchImpl ?? globalThis.fetch,
  })
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then(
    (code) => { process.exitCode = code },
    (err) => { process.stderr.write(`monitor: ${clean(err?.message ?? err, 200)}\n`); process.exitCode = 1 },
  )
}
