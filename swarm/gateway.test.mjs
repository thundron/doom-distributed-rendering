import test from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import WebSocket from 'ws'
import { canonicalJson, createSwarmRoot, encodeToken, issueGrant, keyPairFromSeed, signChallenge } from '../shared/auth.mjs'
import { decodeFrameV2, KEY } from '../client/protocol.mjs'
import { startWorker } from '../transport/worker.mjs'
import { request as httpRequest } from 'node:http'
import { createSwarmGateway, parseGatewayArgs, safeHostHeader } from './gateway.mjs'
import { createPlayerIdentity, linkKeetMnemonic, signPlayerChallenge, signPlayerChallengeKeet } from '../shared/identity.mjs'

const standIn = fileURLToPath(new URL('../transport/fixtures/stand-in.mjs', import.meta.url))
const staticPalette = fileURLToPath(new URL('./gateway-fixture-engine.mjs', import.meta.url))
const wad = standIn // engines ignore the WAD contents

const root = createSwarmRoot()
const other = createSwarmRoot()
const gwKp = keyPairFromSeed()
const gwGrant = issueGrant(root, { kind: 'gateway', subject: gwKp.publicKeyHex })
const invite = encodeToken(issueGrant(root, { kind: 'client', subject: '*' }))

async function waitFor(fn, ms = 10000, what = 'condition') {
  const end = Date.now() + ms
  for (;;) {
    const v = fn()
    if (v) return v
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`)
    await new Promise(r => setTimeout(r, 20))
  }
}

async function startWorkers(n, binary, extra = {}) {
  const out = []
  for (let i = 0; i < n; i++) {
    out.push(await startWorker({ role: 'any', swarmId: root.swarmId, maxSlots: 2, directHost: '127.0.0.1', disableDht: true, binary, wad, ...extra }))
  }
  return out
}

async function gateway(workers, opts = {}) {
  const gw = createSwarmGateway({
    root, keyPair: gwKp, grant: gwGrant, disableDht: true, host: '127.0.0.1', port: 0, workers, onError: () => {}, ...opts,
  })
  await gw.listen()
  return gw
}

// Player client: decodes v2 frames, ACKs each with `painted` like the HTML client does.
function player(gw, { token = invite, swarm = root.swarmId, origin = 'null', config = null, ack = true } = {}) {
  const qs = new URLSearchParams()
  if (swarm) qs.set('swarm', swarm)
  if (token) qs.set('invite', token)
  const ws = new WebSocket(`ws://127.0.0.1:${gw.port()}/play?${qs}`, { headers: { Origin: origin } })
  const p = { ws, frames: [], texts: [], status: null, palette: null, lastSeq: -1, closed: null }
  p.opened = new Promise((res, rej) => {
    ws.once('open', () => { if (config) ws.send(JSON.stringify({ type: 'config', ...config })); res() })
    ws.once('unexpected-response', (_req, r) => { p.status = r.statusCode; rej(Object.assign(new Error(`HTTP ${r.statusCode}`), { status: r.statusCode })) })
    ws.once('error', rej)
  })
  p.opened.catch(() => {})
  ws.on('message', (data, binary) => {
    if (!binary) { p.texts.push(JSON.parse(data.toString())); return }
    const f = decodeFrameV2(data, { lastSeq: p.lastSeq, cachedPalette: p.palette })
    if (!f) return
    p.lastSeq = f.seq
    p.palette = f.palette
    p.frames.push(f)
    if (ack) ws.send(JSON.stringify({ type: 'painted', seq: f.seq }))
  })
  ws.on('close', (code) => { p.closed = code })
  p.swarm = () => p.texts.filter(t => t.type === 'swarm').at(-1)
  p.close = () => new Promise(r => { if (ws.readyState === ws.CLOSED) return r(); ws.once('close', r); ws.close() })
  return p
}

const layerOf = (gw, id) => gw.status().layers.find(l => l.id === id)
const workerStat = (gw, id) => gw.status().workers.find(w => w.id === id)

test('invite auth: unauthorized/forged/wrong-swarm rejected 403; signed invite from file:// (Origin: null) streams', { timeout: 30000 }, async () => {
  const workers = await startWorkers(2, standIn)
  const gw = await gateway(workers.map((w, i) => ({ id: `w${i}`, key: w.key, directAddr: w.directAddr, maxSlots: 2 })))
  try {
    const forgedGrant = { ...issueGrant(root, { kind: 'client' }), label: 'tampered' }
    const cases = [
      { token: '' },
      { token: encodeToken(forgedGrant) },
      { token: encodeToken(issueGrant(other, { kind: 'client' })) },
      { swarm: other.swarmId },
      { token: encodeToken(issueGrant(root, { kind: 'worker' })) },
    ]
    for (const c of cases) {
      const p = player(gw, c)
      await assert.rejects(p.opened, (e) => e.status === 403)
    }
    const p = player(gw, { origin: 'null', config: { scale: '2', strategy: 'split' } })
    await p.opened
    await waitFor(() => p.frames.length >= 2, 10000, 'frames')
    assert.equal(p.frames[0].width, 160)
    assert.equal(p.frames[0].height, 100)
    await p.close()
    await waitFor(() => gw.status().usedSlots === 0, 5000, 'release')
  } finally {
    await gw.close()
    await Promise.all(workers.map(w => w.close()))
  }
})

test('multi-user MMO layer packing, spillover, palette caching, HUD stats and release', { timeout: 60000 }, async () => {
  const workers = await startWorkers(4, staticPalette)
  const gw = await gateway(workers.map((w, i) => ({ id: `w${i}`, key: w.key, directAddr: w.directAddr, maxSlots: 2, layerId: i < 2 ? 'layer-0' : 'layer-1' })))
  const players = []
  try {
    const u1 = player(gw, { config: { scale: '2', strategy: 'split' } })
    const u2 = player(gw, { config: { scale: '2', strategy: 'split' } })
    players.push(u1, u2)
    await Promise.all([u1.opened, u2.opened])
    await waitFor(() => u1.frames.length >= 3 && u2.frames.length >= 3, 15000, 'u1/u2 frames')
    const l0 = layerOf(gw, 'layer-0')
    assert.equal(l0.usedSlots, 4)
    assert.equal(workerStat(gw, 'w0').activeSlots, 2)
    assert.equal(workerStat(gw, 'w1').activeSlots, 2)
    assert.equal(layerOf(gw, 'layer-1').usedSlots, 0)
    for (const s of gw.status().sessions) {
      assert.equal(s.layerId, 'layer-0')
      assert.notEqual(s.candidates[0].workerId, s.candidates[1].workerId)
      assert.ok(s.candidates.every(c => c.via === 'direct'))
    }
    for (const u of [u1, u2]) {
      assert.equal(u.frames[0].width, 160)
      assert.equal(u.frames[0].height, 100)
      assert.equal(u.frames[0].hadPalette, true)
      assert.equal(u.frames[1].hadPalette, false)
      assert.equal(u.frames[1].palette.length, 768)
    }
    const hud = await waitFor(() => u1.swarm(), 5000, 'swarm HUD')
    assert.equal(hud.layerId, 'layer-0')
    assert.equal(hud.via, 'direct')
    assert.equal(hud.scale, '2')
    assert.equal(hud.strategy, 'split')
    assert.equal(hud.workers.length, 2)
    for (const w of hud.workers) {
      assert.equal(w.via, 'direct')
      assert.equal(w.maxSlots, 2)
      assert.ok(typeof w.painted === 'number')
    }
    await waitFor(() => (u1.swarm()?.workers ?? []).every(w => w.painted > 0 && w.activeSlots === 2), 5000, 'painted stats')

    const u3 = player(gw, { config: { scale: '2', strategy: 'split' } })
    players.push(u3)
    await u3.opened
    await waitFor(() => u3.frames.length >= 2, 15000, 'u3 frames')
    assert.equal(layerOf(gw, 'layer-1').usedSlots, 2)
    assert.equal((await waitFor(() => u3.swarm(), 5000, 'u3 HUD')).layerId, 'layer-1')
    const before = [u1.frames.length, u2.frames.length]
    await waitFor(() => u1.frames.length > before[0] + 2 && u2.frames.length > before[1] + 2, 10000, 'concurrent streaming')
    assert.equal(gw.status().activeUsers, 3)

    await u1.close()
    await waitFor(() => layerOf(gw, 'layer-0').usedSlots === 2, 5000, 'u1 release')
    assert.equal(workerStat(gw, 'w0').activeSlots, 1)
    assert.equal(workerStat(gw, 'w1').activeSlots, 1)
    const n2 = u2.frames.length
    await waitFor(() => u2.frames.length > n2 + 2, 10000, 'u2 continues')
  } finally {
    await Promise.all(players.map(p => p.close()))
    await gw.close()
    await Promise.all(workers.map(w => w.close()))
  }
})

test('live config switches 160x100 -> 320x200 on the same WebSocket', { timeout: 30000 }, async () => {
  const workers = await startWorkers(2, staticPalette)
  const gw = await gateway(workers.map((w, i) => ({ id: `w${i}`, key: w.key, directAddr: w.directAddr, maxSlots: 2 })))
  const p = player(gw, { config: { scale: '2', strategy: 'split' } })
  try {
    await p.opened
    await waitFor(() => p.frames.length >= 2, 10000, 'half-res frames')
    assert.equal(p.frames.at(-1).width, 160)
    p.ws.send(JSON.stringify({ type: 'config', scale: '1' }))
    await waitFor(() => p.frames.some(f => f.width === 320), 10000, 'full-res frames')
    const full = p.frames.find(f => f.width === 320)
    assert.equal(full.height, 200)
    assert.equal(full.hadPalette, true)
    assert.equal(p.closed, null)
    assert.equal(gw.status().sessions[0].scale, '1')
    assert.equal(gw.status().usedSlots, 2)
  } finally {
    await p.close()
    await gw.close()
    await Promise.all(workers.map(w => w.close()))
  }
})

test('POST /api/workers/register: signed worker joins; forged/wrong-swarm/stale rejected', { timeout: 30000 }, async () => {
  const gw = await gateway([])
  try {
    const kp = keyPairFromSeed()
    const grant = issueGrant(root, { kind: 'worker', subject: kp.publicKeyHex, maxSlots: 3 })
    const sign = (body, seed = kp.seed) => {
      const msg = canonicalJson({ workerId: body.workerId, publicKey: body.publicKey, directAddr: body.directAddr ?? null, roles: body.roles ?? body.grant.roles, maxSlots: body.maxSlots ?? body.grant.maxSlots, ts: body.ts })
      return { ...body, sig: signChallenge(Buffer.from(msg), seed).toString('hex') }
    }
    const post = async (body) => {
      const r = await fetch(`http://127.0.0.1:${gw.port()}/api/workers/register`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
      return { status: r.status, body: await r.json() }
    }
    const base = { workerId: 'remote-1', publicKey: kp.publicKeyHex, directAddr: '127.0.0.1:9999', maxSlots: 10, grant, layerId: 'layer-7', ts: Date.now() }
    const ok = await post(sign(base))
    assert.equal(ok.status, 200)
    assert.deepEqual(ok.body, { ok: true, workerId: 'remote-1', layerId: 'layer-7' })
    const w = gw.status().workers.find(x => x.id === 'remote-1')
    assert.equal(w.maxSlots, 3)
    assert.equal(w.via, 'direct')

    const intruder = keyPairFromSeed()
    const rejects = [
      sign(base, intruder.seed), // forged signature
      { ...sign(base), maxSlots: 2 }, // tampered after signing
      sign({ ...base, grant: issueGrant(other, { kind: 'worker', subject: kp.publicKeyHex }) }), // wrong swarm
      sign({ ...base, grant: { ...grant, maxSlots: 99 } }), // forged grant
      sign({ ...base, ts: Date.now() - 300_000 }), // stale
      sign({ ...base, grant: issueGrant(root, { kind: 'client' }) }), // wrong kind
    ]
    for (const body of rejects) assert.equal((await post({ ...body, workerId: 'evil' })).status, 403)
    assert.ok(!gw.status().workers.some(x => x.id === 'evil'))
  } finally {
    await gw.close()
  }
})

// Raw HTTP GET so the test controls the Host header exactly (fetch/undici manages Host itself).
function rawGet(port, path, host) {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, path, method: 'GET', headers: { host } }, (res) => {
      let body = ''
      res.setEncoding('utf8')
      res.on('data', (c) => { body += c })
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }))
    })
    req.on('error', reject)
    req.end()
  })
}

test('GET /status.json is public-safe: no directAddr, worker key, or session candidates leak; programmatic status() keeps them', { timeout: 15000 }, async () => {
  const keyA = 'cd'.repeat(32)
  const keyB = 'ef'.repeat(32)
  const gw = await gateway([
    { id: 'lan-a', key: keyA, directAddr: '192.168.77.5:9999', maxSlots: 2, layerId: 'layer-0' },
    { id: 'lan-b', key: keyB, directAddr: '10.20.30.40:9998', maxSlots: 2, layerId: 'layer-0' },
  ])
  try {
    gw.scheduler.assignSession('sess-public', { strategy: 'split', scale: '2' })
    assert.equal(gw.status().sessions.length, 1)
    assert.equal(gw.status().sessions[0].candidates[0].directAddr !== undefined, true)
    assert.equal(gw.status().workers.find(w => w.id === 'lan-a').directAddr, '192.168.77.5:9999')

    const r = await fetch(`http://127.0.0.1:${gw.port()}/status.json`)
    assert.equal(r.status, 200)
    const text = await r.text()
    for (const leak of ['192.168.77.5', '10.20.30.40', keyA, keyB, 'directAddr', '"key"', 'candidates', 'sessions', 'sess-public']) {
      assert.ok(!text.includes(leak), `status.json leaked ${leak}`)
    }
    const st = JSON.parse(text)
    assert.deepEqual(Object.keys(st).sort(), ['activeUsers', 'defaultMode', 'defaultScale', 'defaultStrategy', 'freeSlots', 'layers', 'maxUsers', 'players', 'recentEvents', 'rooms', 'swarmId', 'throughput', 'totalSlots', 'totals', 'uptimeSec', 'usedSlots', 'workers'])
    assert.deepEqual(st.workers.map(w => w.id).sort(), ['lan-a', 'lan-b'])
    assert.deepEqual(Object.keys(st.workers[0]).sort(), ['activeSlots', 'healthy', 'id', 'layerId', 'maxSlots', 'meanRenderMs', 'painted', 'renderHistory', 'via'])
    assert.deepEqual(Object.keys(st.totals).sort(), ['bytesSent', 'framesSent', 'joins', 'leaves', 'transfers'])
    assert.deepEqual(st.players, [])
    assert.deepEqual(st.recentEvents, [])
    assert.deepEqual(Object.keys(st.throughput).sort(), ['fps', 'historyKbps', 'kbps'])
    assert.equal(typeof st.uptimeSec, 'number')
    for (const leak of ['192.168.77.5', '10.20.30.40', keyA, keyB, 'directAddr', 'sessions', '"key"', 'secret', 'invite', 'seed']) {
      assert.ok(!text.includes(leak), `enriched status.json leaked ${leak}`)
    }
    assert.equal(st.usedSlots, 2)
    assert.equal(st.layers[0].freeSlots, st.layers[0].totalSlots - st.layers[0].usedSlots)
  } finally {
    await gw.close()
  }
})

test('malicious Host headers are never reflected into /client.html; valid host[:port] and [IPv6] are; security headers set', { timeout: 15000 }, async () => {
  const gw = await gateway([])
  try {
    const port = gw.port()
    const bad = [
      'evil.example/steal', 'x@evil.example', 'evil.example?x=1', 'evil.example#frag', 'evil .example',
      '<script>alert(1)</script>', 'a'.repeat(256), 'evil.example:99999', 'evil.example:', '[::1', '[not-ip]:80',
    ]
    // Control characters are rejected by the Node HTTP client itself, so validate those directly.
    for (const host of ['evil.example\u0007', 'evil.example\r\nX: 1', '[fe80::1%eth0]:80', 'user@host']) {
      assert.equal(safeHostHeader(host), null, `safeHostHeader accepted ${JSON.stringify(host)}`)
    }
    assert.equal(safeHostHeader('example.com:8080'), 'example.com:8080')
    assert.equal(safeHostHeader('192.168.1.5'), '192.168.1.5')
    assert.equal(safeHostHeader('[2001:db8::1]:443'), '[2001:db8::1]:443')
    for (const host of bad) {
      const r = await rawGet(port, '/client.html', host)
      assert.equal(r.status, 200)
      assert.ok(!r.body.includes(`ws://${host}/play`), `reflected ${host.slice(0, 40)}`)
      assert.ok(!r.body.includes(host), `echoed ${host.slice(0, 40)}`)
      assert.equal(safeHostHeader(host), null, `safeHostHeader accepted ${host.slice(0, 40)}`)
    }
    const ok = await rawGet(port, '/client.html', 'localhost:4321')
    assert.ok(ok.body.includes('ws://localhost:4321/play'))
    const v6 = await rawGet(port, '/', '[::1]:4321')
    assert.ok(v6.body.includes('ws://[::1]:4321/play'))
    assert.equal(v6.headers['x-frame-options'], 'DENY')
    assert.equal(v6.headers['x-content-type-options'], 'nosniff')
    assert.equal(v6.headers['referrer-policy'], 'no-referrer')
    const js = await fetch(`http://127.0.0.1:${port}/status.json`)
    assert.equal(js.headers.get('x-content-type-options'), 'nosniff')
    assert.equal(js.headers.get('referrer-policy'), 'no-referrer')
    assert.equal(parseGatewayArgs(['--no-public-client'])['no-public-client'], true)
  } finally {
    await gw.close()
  }
})

test('serveClient:false returns 404 JSON on / and /client.html while /status.json and /play keep working', { timeout: 30000 }, async () => {
  const workers = await startWorkers(2, staticPalette)
  const gw = await gateway(workers.map((w, i) => ({ id: `w${i}`, key: w.key, directAddr: w.directAddr, maxSlots: 2 })), { serveClient: false })
  const p = player(gw, { config: { scale: '2', strategy: 'split' } })
  try {
    const base = `http://127.0.0.1:${gw.port()}`
    for (const path of ['/', '/client.html', '/client.html?download=1']) {
      const r = await fetch(base + path)
      assert.equal(r.status, 404, path)
      assert.deepEqual(await r.json(), { ok: false, error: 'not found' })
    }
    const s = await fetch(`${base}/status.json`)
    assert.equal(s.status, 200)
    await p.opened
    await waitFor(() => p.frames.length >= 2, 10000, 'frames with serveClient false')
  } finally {
    await p.close()
    await gw.close()
    await Promise.all(workers.map(w => w.close()))
  }
})

test('GET /client.html serves standalone HTML; /status.json has live stats and no secrets', { timeout: 15000 }, async () => {
  const gw = await gateway([{ id: 'w0', key: 'ab'.repeat(32), directAddr: '127.0.0.1:1', maxSlots: 2 }], { publicEndpoints: ['wss://doom.example/play'] })
  try {
    const base = `http://127.0.0.1:${gw.port()}`
    const r = await fetch(`${base}/client.html?download=1`)
    assert.equal(r.status, 200)
    assert.match(r.headers.get('content-type'), /text\/html/)
    assert.match(r.headers.get('content-disposition'), /doom-client\.html/)
    const html = await r.text()
    assert.match(html, /^<!doctype html>/)
    assert.ok(html.includes(`ws://127.0.0.1:${gw.port()}/play`))
    assert.ok(html.includes('wss://doom.example/play'))
    assert.ok(html.includes(root.swarmId))
    assert.ok(!html.includes(root.seed))
    const s = await fetch(`${base}/status.json`)
    assert.equal(s.headers.get('access-control-allow-origin'), '*')
    assert.equal(s.headers.get('cache-control'), 'no-store')
    const text = await s.text()
    const st = JSON.parse(text)
    assert.equal(st.swarmId, root.swarmId)
    assert.equal(st.activeUsers, 0)
    assert.equal(st.maxUsers, 32)
    assert.equal(st.totalSlots, 2)
    assert.equal(st.layers.length, 1)
    for (const secret of [root.seed, gwKp.seedHex, gwKp.secretKey.toString('hex'), gwGrant.sig]) assert.ok(!text.includes(secret))
    assert.ok(!/seed|secret|\.wad|\.mjs/i.test(text))
  } finally {
    await gw.close()
  }
})

test('live strategy switching across split -> tiles -> adaptive -> race-full -> full works on 4 workers without disconnect', { timeout: 25000 }, async () => {
  const workers = await startWorkers(4, staticPalette, { maxSlots: 4 })
  const gw = await gateway(
    workers.map((w, i) => ({ id: `w${i}`, key: w.key, directAddr: w.directAddr, maxSlots: 4, layerId: i < 2 ? 'layer-0' : 'layer-1' })),
    { defaultLayerSize: 2, defaultScale: '2', defaultStrategy: 'split' },
  )
  const ws = new WebSocket(`ws://127.0.0.1:${gw.port()}/play?invite=${encodeURIComponent(invite)}`)
  const texts = []
  const frames = []
  let closed = false
  let cachedPalette = null
  let lastSeq = -1
  ws.on('close', () => { closed = true })
  ws.on('message', (data, isBinary) => {
    if (!isBinary) { texts.push(JSON.parse(data.toString('utf8'))); return }
    const f = decodeFrameV2(new Uint8Array(data), { lastSeq, cachedPalette })
    if (f) {
      lastSeq = f.seq
      cachedPalette = f.palette
      frames.push(f)
      ws.send(JSON.stringify({ type: 'painted', seq: f.seq }))
    }
  })
  try {
    await waitFor(() => frames.length >= 2, 10000, 'initial split frames')
    for (const strat of ['tiles', 'adaptive', 'race-full', 'full']) {
      const before = frames.length
      ws.send(JSON.stringify({ type: 'config', strategy: strat }))
      await waitFor(() => frames.length >= before + 2 && texts.some(t => t.type === 'status' && t.text.includes(`· ${strat} ·`)), 10000, `frames after switching to ${strat}`)
      assert.equal(closed, false, `ws stayed open after switching to ${strat}`)
    }
    assert.equal(texts.filter(t => t.type === 'error').length, 0)
  } finally {
    ws.terminate()
    await gw.close()
    await Promise.all(workers.map(w => w.close()))
  }
})

test('impossible strategy switch reverts cleanly instead of disconnecting the player', { timeout: 15000 }, async () => {
  const workers = await startWorkers(1, staticPalette, { maxSlots: 4 })
  const gw = await gateway(
    [{ id: 'w0', key: workers[0].key, directAddr: workers[0].directAddr, maxSlots: 4, layerId: 'layer-0' }],
    { defaultLayerSize: 1, defaultScale: '2', defaultStrategy: 'full' },
  )
  const ws = new WebSocket(`ws://127.0.0.1:${gw.port()}/play?invite=${encodeURIComponent(invite)}`)
  const texts = []
  const frames = []
  let closed = false
  let cachedPalette = null
  let lastSeq = -1
  ws.on('close', () => { closed = true })
  ws.on('message', (data, isBinary) => {
    if (!isBinary) { texts.push(JSON.parse(data.toString('utf8'))); return }
    const f = decodeFrameV2(new Uint8Array(data), { lastSeq, cachedPalette })
    if (f) {
      lastSeq = f.seq
      cachedPalette = f.palette
      frames.push(f)
      ws.send(JSON.stringify({ type: 'painted', seq: f.seq }))
    }
  })
  try {
    await waitFor(() => frames.length >= 2, 10000, 'initial full frames')
    const before = frames.length
    ws.send(JSON.stringify({ type: 'config', strategy: 'race-full' }))
    await waitFor(() => texts.some(t => t.type === 'error' && t.reverted?.strategy === 'full'), 5000, 'reverted error notice')
    await waitFor(() => frames.length >= before + 2, 10000, 'frames continue after rollback')
    assert.equal(closed, false, 'websocket must remain open after rollback')
  } finally {
    ws.terminate()
    await gw.close()
    await Promise.all(workers.map(w => w.close()))
  }
})

test('multiplayer coop room: late joiner catches up via MSIM without interrupting P1, cross-player inputs sync, scale switch keeps slot', { timeout: 40000 }, async () => {
  const workers = await startWorkers(4, staticPalette, { maxSlots: 4 })
  const gw = await gateway(
    workers.map((w, i) => ({ id: `w${i}`, key: w.key, directAddr: w.directAddr, maxSlots: 4, layerId: i < 2 ? 'layer-0' : 'layer-1' })),
    { defaultLayerSize: 2, defaultScale: '2', defaultStrategy: 'split' },
  )
  const players = []
  try {
    const p1 = player(gw, { config: { scale: '2', strategy: 'split', mode: 'coop' } })
    players.push(p1)
    await p1.opened
    await waitFor(() => p1.frames.length >= 10, 15000, 'p1 initial coop frames')
    const hud1 = await waitFor(() => p1.swarm(), 5000, 'p1 HUD')
    assert.equal(hud1.mode, 'coop')
    assert.equal(hud1.roomId, 'coop-0')
    assert.equal(hud1.playerSlot, 0)
    assert.equal(hud1.playerColor, 'Green')
    assert.equal(hud1.roomPlayers, 1)
    assert.equal(hud1.roomCapacity, 4)
    assert.equal(gw.status().rooms.length, 1)
    assert.equal(gw.status().rooms[0].id, 'coop-0')
    assert.equal(gw.status().rooms[0].players, 1)
    assert.ok(gw.status().rooms[0].tic >= 10)

    // Late joiner enters the running coop-0 room and catches up via MSIM without interrupting P1.
    const p1BeforeJoin = p1.frames.length
    const p2 = player(gw, { config: { scale: '2', strategy: 'split', mode: 'coop' } })
    players.push(p2)
    await p2.opened
    await waitFor(() => p2.frames.length >= 3 && p1.frames.length >= p1BeforeJoin + 3, 15000, 'p2 catch-up + p1 uninterrupted')
    const hud2 = await waitFor(() => p2.swarm(), 5000, 'p2 HUD')
    assert.equal(hud2.mode, 'coop')
    assert.equal(hud2.roomId, 'coop-0')
    assert.equal(hud2.playerSlot, 1)
    assert.equal(hud2.playerColor, 'Indigo')
    assert.equal(hud2.roomPlayers, 2)
    assert.equal(hud2.roomCapacity, 4)
    await waitFor(() => p1.swarm()?.roomPlayers === 2, 5000, 'p1 HUD updated to 2 players')
    assert.equal(gw.status().rooms[0].players, 2)

    // Verify P1 and P2 share the exact tic timeline & distinct POVs:
    // For the same seq, fixture pixels differ by (player1 - player0) * 31 = 31 (mod 256).
    const p1BySeq = new Map(p1.frames.map(f => [f.seq, f]))
    const shared = p2.frames.find(f => p1BySeq.has(f.seq))
    assert.ok(shared, 'p1 and p2 share synchronized room tics')
    assert.equal((shared.indices[0] - p1BySeq.get(shared.seq).indices[0]) & 255, 31)

    // Send input from P2 (forward = 50 -> weight (1+1)*50 = 100 per tic); verify P1's rendered frames reflect P2's input!
    const p1IdxBeforeInput = p1.frames.length
    p2.ws.send(JSON.stringify({ type: 'input', keys: KEY.forward }))
    await waitFor(() => {
      for (let i = Math.max(1, p1IdxBeforeInput); i < p1.frames.length; i++) {
        const prev = p1.frames[i - 1]
        const cur = p1.frames[i]
        if (cur.seq === prev.seq + 1 && ((cur.indices[0] - prev.indices[0]) & 255) === 101) return true
      }
      return false
    }, 10000, 'p1 frames reflect p2 input')
    p2.ws.send(JSON.stringify({ type: 'release' }))

    // P2 switches scale inside coop-0 -> keeps same room & playerSlot=1, while P1 stays uninterrupted!
    const p1BeforeScale = p1.frames.length
    p2.ws.send(JSON.stringify({ type: 'config', scale: '1' }))
    await waitFor(() => p2.frames.some(f => f.width === 320), 15000, 'p2 full-res frame in room')
    await waitFor(() => p1.frames.length >= p1BeforeScale + 2, 10000, 'p1 uninterrupted during p2 scale switch')
    const hud2After = await waitFor(() => p2.swarm()?.scale === '1' && p2.swarm(), 5000, 'p2 HUD scale 1')
    assert.equal(hud2After.roomId, 'coop-0')
    assert.equal(hud2After.playerSlot, 1)
    assert.equal(hud2After.playerColor, 'Indigo')
    assert.equal(p1.frames.at(-1).width, 160)
    assert.equal(p1.closed, null)
    assert.equal(p2.closed, null)
    assert.equal(p1.texts.filter(t => t.type === 'error').length, 0)
    assert.equal(p2.texts.filter(t => t.type === 'error').length, 0)
  } finally {
    await Promise.all(players.map(p => p.close()))
    await gw.close()
    await Promise.all(workers.map(w => w.close()))
  }
})

test('simultaneous coop join + live mode switching coop -> deathmatch -> solo -> coop without disconnect', { timeout: 40000 }, async () => {
  const workers = await startWorkers(4, staticPalette, { maxSlots: 4 })
  const gw = await gateway(
    workers.map((w, i) => ({ id: `w${i}`, key: w.key, directAddr: w.directAddr, maxSlots: 4, layerId: i < 2 ? 'layer-0' : 'layer-1' })),
    { defaultLayerSize: 2, defaultScale: '2', defaultStrategy: 'split' },
  )
  const players = []
  try {
    // Two simultaneous clients join coop -> same coop-0 room with slots 0 (Green) and 1 (Indigo).
    const p1 = player(gw, { config: { scale: '2', strategy: 'split', mode: 'coop' } })
    const p2 = player(gw, { config: { scale: '2', strategy: 'split', mode: 'coop' } })
    players.push(p1, p2)
    await Promise.all([p1.opened, p2.opened])
    await waitFor(() => p1.frames.length >= 2 && p2.frames.length >= 2, 15000, 'simultaneous coop frames')
    await waitFor(() => p1.swarm()?.roomPlayers === 2 && p2.swarm()?.roomPlayers === 2, 5000, 'both HUDs report 2 players')
    assert.equal(p1.swarm().roomId, 'coop-0')
    assert.equal(p2.swarm().roomId, 'coop-0')
    assert.deepEqual([p1.swarm().playerSlot, p2.swarm().playerSlot].sort(), [0, 1])
    assert.deepEqual([p1.swarm().playerColor, p2.swarm().playerColor].sort(), ['Green', 'Indigo'])

    await p2.close()
    await waitFor(() => gw.status().rooms.length === 1 && gw.status().rooms[0].players === 1, 5000, 'p2 left coop-0')

    // Switch p1 live: coop -> deathmatch -> solo -> coop on the same WebSocket.
    const beforeDm = p1.frames.length
    p1.ws.send(JSON.stringify({ type: 'config', mode: 'deathmatch' }))
    await waitFor(() => p1.frames.length >= beforeDm + 2 && p1.swarm()?.mode === 'deathmatch', 15000, 'switched to deathmatch')
    assert.equal(p1.swarm().roomId, 'dm-0')
    assert.equal(p1.swarm().playerSlot, 0)
    assert.equal(p1.swarm().playerColor, 'Green')
    assert.equal(gw.status().rooms.length, 1)
    assert.equal(gw.status().rooms[0].id, 'dm-0')

    const beforeSolo = p1.frames.length
    p1.ws.send(JSON.stringify({ type: 'config', mode: 'solo' }))
    await waitFor(() => p1.frames.length >= beforeSolo + 2 && p1.swarm()?.mode === 'solo', 15000, 'switched to solo')
    assert.equal(p1.swarm().roomId, null)
    assert.equal(p1.swarm().playerSlot, null)
    assert.equal(p1.swarm().playerColor, null)
    assert.equal(p1.swarm().roomPlayers, 1)
    assert.equal(p1.swarm().roomCapacity, 1)
    assert.deepEqual(gw.status().rooms, [])

    const beforeCoop = p1.frames.length
    p1.ws.send(JSON.stringify({ type: 'config', mode: 'coop' }))
    await waitFor(() => p1.frames.length >= beforeCoop + 2 && p1.swarm()?.mode === 'coop', 15000, 'switched back to coop')
    assert.equal(p1.swarm().roomId, 'coop-0')
    assert.equal(p1.swarm().playerSlot, 0)
    assert.equal(p1.swarm().playerColor, 'Green')
    assert.equal(p1.closed, null)
    assert.equal(p1.texts.filter(t => t.type === 'error').length, 0)
  } finally {
    await Promise.all(players.map(p => p.close()))
    await gw.close()
    await Promise.all(workers.map(w => w.close()))
  }
})

test('room restart resets tic timeline for all members; leaving frees slot and destroys empty rooms', { timeout: 40000 }, async () => {
  const workers = await startWorkers(4, staticPalette, { maxSlots: 4 })
  const gw = await gateway(
    workers.map((w, i) => ({ id: `w${i}`, key: w.key, directAddr: w.directAddr, maxSlots: 4, layerId: i < 2 ? 'layer-0' : 'layer-1' })),
    { defaultLayerSize: 2, defaultScale: '2', defaultStrategy: 'split' },
  )
  const players = []
  try {
    const p1 = player(gw, { config: { scale: '2', strategy: 'split', mode: 'coop' } })
    const p2 = player(gw, { config: { scale: '2', strategy: 'split', mode: 'coop' } })
    players.push(p1, p2)
    await Promise.all([p1.opened, p2.opened])
    await waitFor(() => p1.frames.length >= 6 && p2.frames.length >= 6 && (gw.status().rooms[0]?.tic ?? 0) >= 12, 15000, 'room running')
    const p1Slot = p1.swarm().playerSlot
    const p2Slot = p2.swarm().playerSlot

    // Restart the room: both players reset to tic 1 cleanly while keeping monotonic wireSeq and same room/slots.
    p1.ws.send(JSON.stringify({ type: 'restart' }))
    await waitFor(() => p1.texts.some(t => t.type === 'status' && t.text.includes('restarting'))
      && p2.texts.some(t => t.type === 'status' && t.text.includes('restarting')), 5000, 'restart status broadcast')
    assert.ok(gw.status().rooms[0].tic < 12, 'room tic reset on restart')
    const afterRestart1 = p1.frames.length
    const afterRestart2 = p2.frames.length
    await waitFor(() => p1.frames.length >= afterRestart1 + 2 && p2.frames.length >= afterRestart2 + 2, 15000, 'frames resume after restart')
    assert.ok(p1.frames.slice(afterRestart1).some(f => f.hadPalette === true), 'p1 receives fresh palette after restart')
    assert.ok(p2.frames.slice(afterRestart2).some(f => f.hadPalette === true), 'p2 receives fresh palette after restart')
    assert.equal(p1.swarm().roomId, 'coop-0')
    assert.equal(p2.swarm().roomId, 'coop-0')
    assert.equal(p1.swarm().playerSlot, p1Slot)
    assert.equal(p2.swarm().playerSlot, p2Slot)
    assert.equal(p1.closed, null)
    assert.equal(p2.closed, null)

    // Leaving frees the slot so a new player reclaims it; leaving all destroys the room.
    const freedSlot = p1Slot
    await p1.close()
    await waitFor(() => gw.status().rooms.length === 1 && gw.status().rooms[0].players === 1, 5000, 'p1 slot freed')

    const p3 = player(gw, { config: { scale: '2', strategy: 'split', mode: 'coop' } })
    players.push(p3)
    await p3.opened
    await waitFor(() => p3.frames.length >= 2 && p3.swarm(), 15000, 'p3 joins freed slot')
    assert.equal(p3.swarm().roomId, 'coop-0')
    assert.equal(p3.swarm().playerSlot, freedSlot)

    await Promise.all([p2.close(), p3.close()])
    await waitFor(() => gw.status().rooms.length === 0 && gw.status().usedSlots === 0, 5000, 'empty room destroyed and slots released')
  } finally {
    await Promise.all(players.map(p => p.close()))
    await gw.close()
    await Promise.all(workers.map(w => w.close()))
  }
})

const SMALL_HISTORY = 8

async function coopGateway(workerCount = 4) {
  const workers = await startWorkers(workerCount, staticPalette, { maxSlots: 4 })
  const gw = await gateway(
    workers.map((w, i) => ({ id: `w${i}`, key: w.key, directAddr: w.directAddr, maxSlots: 4, layerId: i < 2 ? 'layer-0' : 'layer-1' })),
    { defaultLayerSize: 2, defaultScale: '2', defaultStrategy: 'split', maxRoomHistory: SMALL_HISTORY },
  )
  return { workers, gw }
}

test('room past maxRoomHistory: sole player scale switch resets room and stays connected', { timeout: 40000 }, async () => {
  const { workers, gw } = await coopGateway()
  const p1 = player(gw, { config: { scale: '2', strategy: 'split', mode: 'coop' } })
  try {
    await p1.opened
    await waitFor(() => gw.status().rooms[0]?.tic > SMALL_HISTORY + 2 && p1.frames.length >= 2, 15000, 'room past history cap')
    const framesBefore = p1.frames.length
    p1.ws.send(JSON.stringify({ type: 'config', scale: '1' }))
    await waitFor(() => p1.frames.some(f => f.width === 320) && p1.frames.length > framesBefore + 2, 15000, 'full-res frames after reset')
    assert.equal(p1.closed, null)
    assert.equal(p1.frames.at(-1).width, 320)
    assert.equal(p1.frames.at(-1).height, 200)
    assert.equal(p1.texts.filter(t => t.type === 'error').length, 0)
    assert.equal(gw.status().rooms.length, 1)
    assert.ok(gw.status().rooms[0].tic <= SMALL_HISTORY + 2, 'room timeline reset')
  } finally {
    await p1.close()
    await gw.close()
    await Promise.all(workers.map(w => w.close()))
  }
})

test('room past maxRoomHistory: second player scale switch is refused without disrupting either player', { timeout: 40000 }, async () => {
  const { workers, gw } = await coopGateway()
  const p1 = player(gw, { config: { scale: '2', strategy: 'split', mode: 'coop' } })
  const p2 = player(gw, { config: { scale: '2', strategy: 'split', mode: 'coop' } })
  try {
    await Promise.all([p1.opened, p2.opened])
    await waitFor(() => gw.status().rooms[0]?.players === 2 && gw.status().rooms[0]?.tic > SMALL_HISTORY + 2 && p1.frames.length >= 2 && p2.frames.length >= 2, 15000, 'two players past history cap')
    const p1Before = p1.frames.length
    const p2Before = p2.frames.length
    p2.ws.send(JSON.stringify({ type: 'config', scale: '1' }))
    const err = await waitFor(() => p2.texts.find(t => t.type === 'error'), 5000, 'p2 refusal error')
    assert.equal(err.reverted.scale, '2')
    await waitFor(() => p1.frames.length > p1Before + 2 && p2.frames.length > p2Before + 2, 10000, 'both keep streaming')
    assert.equal(p1.closed, null)
    assert.equal(p2.closed, null)
    assert.equal(p2.frames.at(-1).width, 160)
    assert.equal(p1.texts.filter(t => t.type === 'error').length, 0)
    assert.equal(gw.status().rooms[0].players, 2)
  } finally {
    await Promise.all([p1.close(), p2.close()])
    await gw.close()
    await Promise.all(workers.map(w => w.close()))
  }
})

test('new player after coop-0 passes maxRoomHistory lands in a fresh room without disconnect', { timeout: 40000 }, async () => {
  const { workers, gw } = await coopGateway()
  const p1 = player(gw, { config: { scale: '2', strategy: 'split', mode: 'coop' } })
  const players = [p1]
  try {
    await p1.opened
    await waitFor(() => gw.status().rooms[0]?.tic > SMALL_HISTORY + 2 && p1.frames.length >= 2, 15000, 'coop-0 past history cap')
    // Join right around the boundary so coop-0 may overflow while the new player's fleet is still opening.
    const p2 = player(gw, { config: { scale: '2', strategy: 'split', mode: 'coop' } })
    players.push(p2)
    await p2.opened
    await waitFor(() => p2.frames.length >= 3 && p2.swarm(), 15000, 'p2 streams after join')
    assert.equal(p2.closed, null)
    assert.equal(p2.swarm().roomId, 'coop-1')
    assert.equal(p2.texts.filter(t => t.type === 'error').length, 0)
    const before = p1.frames.length
    await waitFor(() => p1.frames.length > before + 2, 10000, 'p1 uninterrupted')
    assert.equal(p1.closed, null)
  } finally {
    await Promise.all(players.map(p => p.close()))
    await gw.close()
    await Promise.all(workers.map(w => w.close()))
  }
})

async function until(fn, ms = 8000, what = 'condition') {
  const end = Date.now() + ms
  for (;;) {
    const v = await fn()
    if (v) return v
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`)
    await new Promise(r => setTimeout(r, 25))
  }
}

// Minimal SSE reader over fetch(): collects parsed { event, data } frames in the background.
async function openSse(gw) {
  const ac = new AbortController()
  const res = await fetch(`http://127.0.0.1:${gw.port()}/events`, { signal: ac.signal })
  const stream = { status: res.status, headers: res.headers, frames: [], done: false, abort: () => ac.abort() }
  if (res.status !== 200) { stream.done = true; await res.body?.cancel().catch(() => {}); return stream }
  const reader = res.body.getReader()
  const dec = new TextDecoder()
  let buf = ''
  stream.pump = (async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read()
        if (done) break
        buf += dec.decode(value, { stream: true })
        let idx
        while ((idx = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, idx)
          buf = buf.slice(idx + 2)
          const ev = /^event: (.*)$/m.exec(block)?.[1]
          const data = /^data: (.*)$/m.exec(block)?.[1]
          if (ev && data) stream.frames.push({ event: ev, data: JSON.parse(data) })
        }
      }
    } catch {}
    stream.done = true
  })()
  return stream
}

test('identity: signed identify verifies; tampered sig stays unverified; transfer, ping and events are public-safe', { timeout: 40000 }, async () => {
  const workers = await startWorkers(2, staticPalette)
  const gw = await gateway(workers.map((w, i) => ({ id: `w${i}`, key: w.key, directAddr: w.directAddr, maxSlots: 2 })))
  const base = `http://127.0.0.1:${gw.port()}`
  const statusOf = async () => (await fetch(`${base}/status.json`)).json()
  const sse = await openSse(gw)
  const p = player(gw, { config: { scale: '2', strategy: 'split' } })
  const q = player(gw, { config: { scale: '2', strategy: 'split' } })
  try {
    await Promise.all([p.opened, q.opened])
    const pw = await until(() => p.texts.find(t => t.type === 'welcome'), 5000, 'welcome')
    const qw = await until(() => q.texts.find(t => t.type === 'welcome'), 5000, 'welcome')
    assert.match(pw.challenge, /^[0-9a-f]{64}$/)
    assert.notEqual(pw.challenge, qw.challenge)

    const id = createPlayerIdentity({ seed: '66'.repeat(32), name: 'Ada' })
    const sig = signPlayerChallenge({ challenge: pw.challenge, name: 'Ada', sourceGame: 'pear-snake', seed: id.seed })
    p.ws.send(JSON.stringify({ type: 'identify', name: 'Ada', publicKey: id.publicKey, sourceGame: 'pear-snake', sig }))
    // Signature made over a different challenge must not verify (replay protection).
    const forged = signPlayerChallenge({ challenge: 'ee'.repeat(32), name: 'Mallory', sourceGame: 'pear-snake', seed: id.seed })
    q.ws.send(JSON.stringify({ type: 'identify', name: 'Mallory', publicKey: id.publicKey, sourceGame: 'pear-snake', sig: forged }))

    const st = await until(async () => {
      const s = await statusOf()
      const ada = s.players.find(x => x.name === 'Ada')
      const mal = s.players.find(x => x.name === 'Mallory')
      return ada?.verified && mal ? s : null
    }, 8000, 'identify in status')
    const ada = st.players.find(x => x.name === 'Ada')
    assert.equal(ada.verified, true)
    assert.equal(ada.publicKey, id.publicKey)
    assert.equal(ada.keyShort, id.shortId)
    assert.equal(ada.sourceGame, 'pear-snake')
    assert.equal(ada.via, 'ws')
    const mal = st.players.find(x => x.name === 'Mallory')
    assert.equal(mal.verified, false)
    assert.equal(mal.publicKey, null)
    assert.equal(mal.keyShort, null)

    await until(() => sse.frames.some(f => f.event === 'event' && f.data.kind === 'identify' && f.data.verified === true), 8000, 'identify SSE event')
    assert.equal(sse.frames[0].event, 'status')

    p.ws.send(JSON.stringify({ type: 'ping', t: 42, rtt: 17.5 }))
    await until(() => p.texts.some(t => t.type === 'pong' && t.t === 42), 5000, 'pong')
    p.ws.send(JSON.stringify({ type: 'transfer', target: 'pear-snake' }))
    const ack = await until(() => p.texts.find(t => t.type === 'transfer-ack'), 5000, 'transfer-ack')
    assert.equal(ack.target, 'pear-snake')
    assert.equal(ack.sessionId, pw.sessionId)

    const s2 = await until(async () => {
      const s = await statusOf()
      return s.totals.transfers >= 1 ? s : null
    }, 5000, 'transfer total')
    assert.equal(s2.totals.transfers, 1)
    assert.equal(s2.recentEvents.find(e => e.kind === 'transfer').target, 'pear-snake')
    assert.equal(s2.players.find(x => x.name === 'Ada').rttMs, 17.5)
    await until(() => sse.frames.some(f => f.event === 'event' && f.data.kind === 'transfer'), 5000, 'transfer SSE event')

    const text = JSON.stringify(s2)
    for (const leak of [id.seed, root.seed, invite, pw.challenge, qw.challenge, '127.0.0.1', 'directAddr', 'candidates', '"key"']) {
      assert.ok(!text.includes(leak), `status.json leaked ${leak}`)
    }
    for (const f of sse.frames) {
      const body = JSON.stringify(f.data)
      for (const leak of [id.seed, root.seed, invite, pw.challenge, '127.0.0.1', 'directAddr', 'candidates']) {
        assert.ok(!body.includes(leak), `SSE ${f.event} leaked ${leak}`)
      }
    }
    const s3 = await until(async () => {
      const s = await statusOf()
      return s.totals.framesSent > 0 && s.totals.bytesSent > 0 ? s : null
    }, 10000, 'frame totals')
    assert.equal(s3.players.find(x => x.name === 'Ada').framesSent > 0, true)
    assert.equal(s3.throughput.historyKbps.length <= 30, true)
    assert.ok(s3.workers.every(w => Array.isArray(w.renderHistory) && w.renderHistory.length <= 24))
    assert.ok(s3.recentEvents.length <= 50)
    assert.ok(s3.recentEvents.every(e => typeof e.seq === 'number' && typeof e.ts === 'number' && typeof e.kind === 'string'))
    const text3 = JSON.stringify(s3)
    for (const leak of [id.seed, root.seed, invite, pw.challenge, '127.0.0.1', 'directAddr']) {
      assert.ok(!text3.includes(leak), `enriched status.json leaked ${leak}`)
    }
  } finally {
    sse.abort()
    await p.close().catch(() => {})
    await q.close().catch(() => {})
    await gw.close()
    await Promise.all(workers.map(w => w.close()))
  }
})

const KEET_TEST_MNEMONIC = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'

test('identity: Keet-delegated identify verifies and surfaces keetId and authKind in status and events', { timeout: 40000 }, async () => {
  const workers = await startWorkers(2, staticPalette)
  const gw = await gateway(workers.map((w, i) => ({ id: `w${i}`, key: w.key, directAddr: w.directAddr, maxSlots: 2 })))
  const base = `http://127.0.0.1:${gw.port()}`
  const statusOf = async () => (await fetch(`${base}/status.json`)).json()
  const sse = await openSse(gw)
  const p = player(gw, { config: { scale: '2', strategy: 'split' } })
  try {
    await p.opened
    const pw = await until(() => p.texts.find(t => t.type === 'welcome'), 5000, 'welcome')
    const device = createPlayerIdentity({ seed: 'aa'.repeat(32), name: 'Keet' })
    const linked = linkKeetMnemonic(device, KEET_TEST_MNEMONIC, { epoch: Date.now() })
    const keetProof = signPlayerChallengeKeet({
      challenge: pw.challenge, name: 'Keet', sourceGame: 'pear-snake', seed: device.seed, keetDeviceProof: linked.keetDeviceProof,
    })
    p.ws.send(JSON.stringify({ type: 'identify', name: 'Keet', sourceGame: 'pear-snake', keetProof }))

    const st = await until(async () => {
      const s = await statusOf()
      return s.players.find(x => x.name === 'Keet' && x.authKind === 'keet') ? s : null
    }, 8000, 'keet identify in status')
    const k = st.players.find(x => x.name === 'Keet')
    assert.equal(k.verified, true)
    assert.equal(k.keetId, linked.keetId)
    assert.equal(k.keetShort, linked.keetId.slice(0, 8))
    assert.equal(k.publicKey, device.publicKey)
    await until(() => sse.frames.some(f => f.event === 'event' && f.data.kind === 'identify' && f.data.authKind === 'keet' && f.data.keetId === linked.keetId), 8000, 'keet identify SSE event')

    const text = JSON.stringify(st)
    for (const leak of [device.seed, KEET_TEST_MNEMONIC, pw.challenge, '127.0.0.1', 'directAddr', 'candidates']) {
      assert.ok(!text.includes(leak), `status.json leaked ${leak}`)
    }
  } finally {
    sse.abort()
    await p.close().catch(() => {})
    await gw.close()
    await Promise.all(workers.map(w => w.close()))
  }
})

test('GET /events: status snapshot, live event frames, 16-listener cap, clean close on gw.close()', { timeout: 30000 }, async () => {
  const gw = await gateway([])
  const streams = []
  try {
    const first = await openSse(gw)
    streams.push(first)
    assert.equal(first.status, 200)
    assert.match(first.headers.get('content-type'), /^text\/event-stream; charset=utf-8/)
    assert.equal(first.headers.get('cache-control'), 'no-store')
    assert.equal(first.headers.get('access-control-allow-origin'), '*')
    assert.equal(first.headers.get('x-content-type-options'), 'nosniff')
    await until(() => first.frames.length >= 1, 5000, 'initial status')
    assert.equal(first.frames[0].event, 'status')
    assert.equal(first.frames[0].data.swarmId, root.swarmId)

    // Live `event` frames are covered by the identity/transfer test above.
    // 16 listeners allowed; the 17th is refused with 503.
    for (let i = 0; i < 15; i++) streams.push(await openSse(gw))
    const over = await openSse(gw)
    assert.equal(over.status, 503)
    assert.equal(first.done, false)

    // Stream closes cleanly when the gateway closes.
    await gw.close()
    await until(() => first.done && streams.every(s => s.done), 5000, 'SSE streams closed')
  } finally {
    for (const s of streams) s.abort()
    await gw.close()
  }
})
