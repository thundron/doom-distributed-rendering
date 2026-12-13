// Unit and live-HTTP tests for the swarm dashboard. Run: node --test swarm/monitor.test.mjs
import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import {
  sparkline, meterBar, formatDuration, formatEventLine, renderDashboard, parseSseBlock, backoffMs, parseArgs, fit,
} from './monitor.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const MONITOR = path.join(here, 'monitor.mjs')
const ANSI = /\x1b\[[0-9;?]*[A-Za-z]/
const SECRET_KEY = 'f'.repeat(64)

test('keet: Keet-verified identities render a keet:<short>✓ badge in the roster and event lines', () => {
  const keetPlayer = {
    sessionId: 'u-keet-1', handle: 'Keet', keyShort: 'deadbeef', keetShort: 'k3tshort', authKind: 'keet',
    verified: true, origin: 'pear-snake', room: null, slot: null,
  }
  const snap = { swarmId: 'abcdef1234567890', maxUsers: 8, activeUsers: 1, workers: [], rooms: [], players: [keetPlayer], events: [] }
  const plain = renderDashboard(snap, {}, { cols: 140, rows: 40, color: false })
  assert.match(plain, /keet:k3tshort✓/)
  assert.equal(plain.includes('deadbeef'), false)
  const colored = renderDashboard(snap, {}, { cols: 140, rows: 40, color: true })
  assert.match(colored, /\x1b\[36mkeet:k3tshort✓\x1b\[0m/)

  const line = formatEventLine({ type: 'identify', at: 1_700_000_000_000, userId: 'u-keet-1', handle: 'Keet', keetShort: 'k3tshort', authKind: 'keet', verified: true }, { color: false })
  assert.match(line, /keet:k3tshort✓/)
  assert.equal(formatEventLine({ type: 'join', at: 1_700_000_000_000, userId: 'u-2', handle: 'Ada', keyShort: 'a1b2c3d4', verified: true }, { color: false }).includes('keet:'), false)
})
const populated = {
  swarmId: 'abcdef1234567890',
  maxUsers: 8,
  activeUsers: 3,
  defaultScale: '2',
  defaultStrategy: 'split',
  defaultMode: 'coop',
  totalSlots: 8,
  usedSlots: 5,
  fps: 58.4,
  kbps: 12.3,
  frames: 1234,
  uptimeSec: 192,
  workers: [
    { id: 'worker-0', layerId: 'layer-0', via: 'direct', activeSlots: 2, maxSlots: 4, meanRenderMs: 4.8, painted: 600, healthy: true },
    { id: 'worker-1', layerId: 'layer-0', via: 'direct', activeSlots: 0, maxSlots: 4, meanRenderMs: null, painted: 0, healthy: true },
    { id: 'worker-2', layerId: 'layer-1', via: 'dht', activeSlots: 3, maxSlots: 4, meanRenderMs: 21.5, painted: 634, healthy: true },
    { id: 'worker-3', layerId: 'layer-1', via: 'direct', activeSlots: 0, maxSlots: 4, meanRenderMs: 0, painted: 0, healthy: false },
  ],
  players: [
    { sessionId: 'sess-aaaaaaaaaa', handle: 'Alice', keyShort: 'a1b2c3d4', verified: true, sourceGame: 'pear-snake',
      room: 'coop-0', slot: 0, via: 'dht', strategy: 'split', scale: '2', workers: ['worker-0', 'worker-1'],
      fps: 60, rttMs: 23, kbps: 14.2, connectedAt: Date.now() - 192000, key: SECRET_KEY },
    { sessionId: 'sess-bbbbbbbbbb', handle: 'Bob', keyShort: 'e5f6a7b8', verified: false, sourceGame: null,
      room: 'coop-0', slot: 1, via: 'ws', strategy: 'tiles', scale: '1', workers: ['worker-2'],
      fps: 45, rttMs: 61, kbps: 8.1, connectedAt: Date.now() - 65000 },
  ],
  rooms: [
    { id: 'coop-0', mode: 'coop', players: 2, capacity: 4, tic: 1200, catchUpPct: 3 },
    { id: 'dm-0', mode: 'deathmatch', players: 0, capacity: 4, tic: 88, catchUpPct: 0 },
  ],
}

const transferState = {
  startedAt: Date.now() - 192000,
  now: Date.now(),
  status: 'SSE LIVE',
  throughput: [4, 6, 9, 12, 11, 12.3],
  renderSeries: { 'worker-2': [18, 21, 22, 21.5] },
  totals: { joins: 3, transfers: 1, frames: 1234 },
  events: [
    { type: 'join', at: '12:00:01', userId: 'u-1', handle: 'Alice', keyShort: 'a1b2c3d4', verified: true, via: 'dht', origin: 'pear-snake', room: 'coop-0', slot: 0 },
    { type: 'identity', at: '12:00:02', userId: 'u-1', handle: 'Alice', keyShort: 'a1b2c3d4', verified: true },
    { type: 'transfer', at: '12:00:09', userId: 'u-1', from: 'pear-snake', to: 'coop-0 P1' },
    { type: 'switch', at: '12:00:10', room: 'coop-0', field: 'strategy', from: 'split', to: 'tiles' },
    { type: 'restart', at: '12:00:20', room: 'dm-0', tic: 0 },
    { type: 'worker', at: '12:00:25', workerId: 'worker-3', layer: 'layer-1', state: 'down' },
    { type: 'leave', at: '12:00:30', userId: 'u-2', handle: 'Bob', reason: 'disconnect' },
  ],
}

const stripAll = (s) => s.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '')

describe('pure helpers', () => {
  test('sparkline renders block levels scaled to the series range', () => {
    assert.equal(sparkline([0, 1, 2, 3, 4, 5, 6, 7]), '▁▂▃▄▅▆▇█')
    assert.equal(sparkline([7, 0]), '█▁')
    assert.equal(sparkline([], 12), '')
    assert.equal(sparkline([1, 2, 3, 4, 5], 3), '▁▄█')
    assert.equal(sparkline([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 4).length, 4)
  })

  test('sparkline handles constant and zero series without dividing by zero', () => {
    assert.equal(sparkline([0, 0, 0]), '▁▁▁')
    assert.equal(sparkline([5, 5, 5]), '▅▅▅')
  })

  test('meterBar renders filled and empty cells', () => {
    assert.equal(meterBar(4, 10, 10), '████░░░░░░')
    assert.equal(meterBar(0, 10, 10), '░░░░░░░░░░')
    assert.equal(meterBar(10, 10, 10), '██████████')
    assert.equal(meterBar(99, 10, 4), '████')
    assert.equal(meterBar(3, 0, 4), '░░░░')
  })

  test('formatDuration uses seconds, minutes and hours', () => {
    assert.equal(formatDuration(42), '42s')
    assert.equal(formatDuration(192), '3m12s')
    assert.equal(formatDuration(3900), '1h05m')
    assert.equal(formatDuration(-5), '0s')
    assert.equal(formatDuration(NaN), '0s')
  })

  test('formatEventLine renders crisp single-line events with stable prefixes', () => {
    const join = formatEventLine(transferState.events[0], { color: false })
    assert.equal(join, '[12:00:01] + JOIN   u-1 "Alice" [a1b2c3d4✓] via=dht from=pear-snake room=coop-0 P1')
    assert.equal(formatEventLine({ type: 'identity', at: '12:00:02', userId: 'u-1', handle: 'Al', keyShort: 'a1b2c3d4', verified: false }, { color: false }),
      '[12:00:02] ~ ID     u-1 "Al" [a1b2c3d4?] unverified')
    assert.match(formatEventLine(transferState.events[2], { color: false }), /^\[12:00:09\] ⇄ XFER {3}u-1 pear-snake → coop-0 P1$/)
    assert.match(formatEventLine(transferState.events[3], { color: false }), /^\[12:00:10\] ~ SWITCH coop-0 strategy split→tiles$/)
    assert.match(formatEventLine(transferState.events[4], { color: false }), /^\[12:00:20\] ↻ RESTART dm-0 tic=0$/)
    assert.match(formatEventLine(transferState.events[5], { color: false }), /^\[12:00:25\] \+ WORKER worker-3 layer-1 DOWN$/)
    assert.match(formatEventLine(transferState.events[6], { color: false }), /^\[12:00:30\] - LEAVE {2}u-2 "Bob" reason=disconnect$/)
  })

  test('formatEventLine strips control characters from untrusted text', () => {
    const line = formatEventLine({ type: 'join', at: '12:00:00', userId: 'u\x1b[2J', handle: 'Eve\x1b[31m\n', keyShort: 'a1b2c3d4', verified: true }, { color: false })
    assert.equal(line.includes('\x1b'), false)
    assert.equal(line.includes('\n'), false)
  })

  test('fit truncates and pads by visible width, ignoring ANSI codes', () => {
    const colored = '\x1b[32mabcdef\x1b[0m'
    assert.equal([...stripAll(fit(colored, 4))].length, 4)
    assert.equal(stripAll(fit('ab', 5)), 'ab   ')
  })

  test('parseSseBlock and backoffMs', () => {
    assert.deepEqual(parseSseBlock('event: status\ndata: {"a":1}'), { event: 'status', data: '{"a":1}' })
    assert.deepEqual(parseSseBlock(': keepalive'), null)
    assert.equal(backoffMs(1), 1000)
    assert.equal(backoffMs(3), 4000)
    assert.equal(backoffMs(99), 30000)
  })

  test('parseArgs validates url and refresh interval', () => {
    assert.equal(parseArgs(['--url', 'http://127.0.0.1:8081/', '--plain']).url, 'http://127.0.0.1:8081')
    assert.equal(parseArgs(['--url', 'http://x', '--refresh-ms', '250']).refreshMs, 250)
    assert.throws(() => parseArgs(['--url', 'ftp://x']))
    assert.throws(() => parseArgs(['--url', 'http://x', '--refresh-ms', '5']))
    assert.throws(() => parseArgs(['--bogus']))
  })
})

describe('renderDashboard', () => {
  test('populated multi-worker, multi-player and pear-snake transfer snapshot', () => {
    const frame = renderDashboard(populated, transferState, { cols: 100, rows: 40, color: false })
    const lines = frame.split('\n')
    assert.ok(lines.length <= 40)
    for (const line of lines) assert.equal([...line].length, 100, `line width: ${line}`)
    assert.match(frame, /DOOM SWARM MONITOR/)
    assert.match(frame, /Swarm abcdef12/)
    assert.match(frame, /players 3\/8/)
    assert.match(frame, /5\/8/)
    assert.match(frame, /worker-0/)
    assert.match(frame, /● OK/)
    assert.match(frame, /○ IDLE/)
    assert.match(frame, /▲ HOT/)
    assert.match(frame, /✖ DOWN/)
    assert.match(frame, /DIRECT/)
    assert.match(frame, /DHT/)
    assert.match(frame, /\[COOP\]/)
    assert.match(frame, /P1 Alice/)
    assert.match(frame, /coop-0/)
    assert.match(frame, /Alice/)
    assert.match(frame, /a1b2c3d4✓/)
    assert.match(frame, /e5f6a7b8\?/)
    assert.match(frame, /⇄ XFER/)
    assert.match(frame, /\+ WORKER/)
    assert.match(frame, /↻ RESTART/)
    assert.match(frame, /SSE LIVE/)
    assert.match(frame, /\[q \/ Ctrl-C\] Quit/)
    assert.match(frame, /╭/)
    assert.match(frame, /╰/)
  })

  test('never prints full keys, worker keys or secrets', () => {
    const frame = renderDashboard(populated, transferState, { cols: 200, rows: 60, color: false })
    assert.equal(frame.includes(SECRET_KEY), false)
  })

  test('empty snapshot shows placeholders and does not throw', () => {
    const frame = renderDashboard({}, {}, { cols: 80, rows: 30, color: false })
    assert.match(frame, /\(no active rooms\)/)
    assert.match(frame, /\(waiting for players…\)/)
    assert.match(frame, /\(no workers reported\)/)
    assert.match(frame, /\(no events yet\)/)
    assert.match(frame, /RECONNECTING/)
  })

  test('narrow 80-column terminal keeps every line exactly 80 columns', () => {
    const frame = renderDashboard(populated, transferState, { cols: 80, rows: 32, color: false })
    const lines = frame.split('\n')
    assert.ok(lines.length <= 32)
    for (const line of lines) assert.equal([...line].length, 80, line)
    assert.match(frame, /HANDLE/)
  })

  test('small height is clipped to the requested rows with the footer kept', () => {
    const frame = renderDashboard(populated, transferState, { cols: 80, rows: 20, color: false })
    const lines = frame.split('\n')
    assert.ok(lines.length <= 20)
    assert.match(lines[lines.length - 1], /\[q \/ Ctrl-C\] Quit/)
  })

  test('color false produces no ANSI escape sequences', () => {
    const frame = renderDashboard(populated, transferState, { cols: 120, rows: 40, color: false })
    assert.equal(ANSI.test(frame), false)
  })

  test('color true styles output', () => {
    const frame = renderDashboard(populated, transferState, { cols: 120, rows: 40, color: true })
    assert.equal(ANSI.test(frame), true)
  })

  test('shows paused indicator and the client/join-code hints without tokens', () => {
    const frame = renderDashboard(populated, {
      ...transferState, paused: true, clientFile: 'dist/doom-client.html', joinCodeFile: 'dist/swarm-join.txt', endpointCount: 2,
    }, { cols: 120, rows: 40, color: false })
    assert.match(frame, /PAUSED/)
    assert.match(frame, /client dist\/doom-client\.html/)
    assert.match(frame, /join-code dist\/swarm-join\.txt/)
    assert.match(frame, /endpoints 2/)
  })
})

/** Mock gateway: /status.json (polling) plus an SSE /events stream that the test drives. */
function mockGateway({ eventsStatus = 200 } = {}) {
  const sockets = new Set()
  const streams = new Set()
  const server = createServer((req, res) => {
    if (req.url === '/status.json') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(populated))
      return
    }
    if (req.url === '/events' && eventsStatus === 200) {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
      streams.add(res)
      res.on('close', () => streams.delete(res))
      res.write('event: status\ndata: ' + JSON.stringify(populated) + '\n\n')
      return
    }
    res.writeHead(404, { 'content-type': 'application/json' })
    res.end('{"ok":false}')
  })
  server.on('connection', (s) => {
    sockets.add(s)
    s.on('close', () => sockets.delete(s))
  })
  return {
    server,
    streams,
    send(block) {
      for (const res of streams) res.write(block)
    },
    close() {
      for (const res of streams) res.end()
      for (const s of sockets) s.destroy()
      return new Promise((resolve) => server.close(resolve))
    },
  }
}

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)))
}

function runPlain(url, extra = []) {
  const child = spawn(process.execPath, [MONITOR, '--url', url, '--plain', '--refresh-ms', '100', ...extra], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, NO_COLOR: '1' },
  })
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', (d) => { stdout += d })
  child.stderr.on('data', (d) => { stderr += d })
  const exited = new Promise((resolve) => child.on('exit', (code, signal) => resolve({ code, signal })))
  const waitFor = async (pattern, timeoutMs = 8000) => {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      if (pattern.test(stdout)) return true
      await new Promise((r) => setTimeout(r, 25))
    }
    return false
  }
  return { child, exited, waitFor, output: () => stdout, errors: () => stderr }
}

describe('live HTTP integration (mock gateway)', () => {
  test('plain mode streams SSE events and exits 0 on gateway shutdown', async () => {
    const gw = mockGateway()
    const port = await listen(gw.server)
    try {
      const run = runPlain(`http://127.0.0.1:${port}`)
      assert.ok(await run.waitFor(/status SSE LIVE/), `no status line; stderr=${run.errors()}`)
      gw.send('event: join\ndata: ' + JSON.stringify({ type: 'join', at: '12:00:01', userId: 'u-1', handle: 'Alice', keyShort: 'a1b2c3d4', verified: true, via: 'dht', origin: 'pear-snake', room: 'coop-0', slot: 0 }) + '\n\n')
      gw.send('event: transfer\ndata: ' + JSON.stringify({ type: 'transfer', at: '12:00:02', userId: 'u-1', from: 'pear-snake', to: 'coop-0 P1' }) + '\n\n')
      assert.ok(await run.waitFor(/\+ JOIN {3}u-1 "Alice" \[a1b2c3d4✓\]/), run.output())
      assert.ok(await run.waitFor(/⇄ XFER/), run.output())
      assert.equal(run.output().includes('\x1b'), false, 'plain mode must not emit ANSI or alt-screen codes')
      assert.equal(run.output().includes('\x1b[?1049h'), false)

      gw.send('event: shutdown\ndata: {"type":"shutdown"}\n\n')
      const { code, signal } = await run.exited
      assert.equal(code, 0, run.errors())
      assert.equal(signal, null)
      assert.match(run.output(), /gateway shut down/)
    } finally {
      await gw.close()
    }
  })

  test('falls back to polling /status.json when /events is unavailable and exits 0 on SIGTERM', async () => {
    const gw = mockGateway({ eventsStatus: 404 })
    const port = await listen(gw.server)
    try {
      const run = runPlain(`http://127.0.0.1:${port}`)
      assert.ok(await run.waitFor(/status POLLING/), `no polling status; stderr=${run.errors()}`)
      assert.ok(await run.waitFor(/status POLLING {2}players 3\/8/), run.output())
      run.child.kill('SIGTERM')
      const { code } = await run.exited
      assert.equal(code, 0, run.errors())
    } finally {
      await gw.close()
    }
  })

  test('exits 2 with usage on invalid arguments', async () => {
    const child = spawn(process.execPath, [MONITOR, '--url', 'ftp://nope'], { stdio: ['ignore', 'pipe', 'pipe'] })
    let stderr = ''
    child.stderr.on('data', (d) => { stderr += d })
    const code = await new Promise((resolve) => child.on('exit', resolve))
    assert.equal(code, 2)
    assert.match(stderr, /Usage: node swarm\/monitor\.mjs/)
  })
})
