// Measure through ordinary authenticated HyperDHT worker connections, before
// benchmarking. No renderer state is reused: each peer starts a new engine.
import { execFileSync } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createClient } from '../transport/client.mjs'

function ping(address) {
  try {
    const output = execFileSync('ping', ['-n', '-q', '-c', '3', '-i', '0.1', '-W', '2', address], {
      encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' }, timeout: 5000,
    })
    const values = output.match(/= ([\d.]+)\/([\d.]+)\/([\d.]+)\/[\d.]+ ms/)
    if (!values) throw new Error('unrecognized ping summary')
    const [min, avg, max] = values.slice(1).map(Number)
    return { min, avg, max }
  } catch (error) {
    console.error(`Ping to ${address} unavailable: ${error.message}`)
    return null
  }
}

const links = JSON.parse(process.argv[2])
const client = await createClient({ bootstrap: process.env.DHT_BOOTSTRAP })
const measurements = {}
try {
  for (const [name, { role, address }] of Object.entries(links)) {
    const key = (await readFile(join(process.env.STATE_DIR, `${name}.key`), 'utf8')).trim()
    const beforeConnect = performance.now()
    const peer = await client.connect({ key, role })
    const connectMs = performance.now() - beforeConnect
    const stepToFrameMs = []
    const udxSrttMs = []
    try {
      for (let seq = 1; seq <= 5; seq++) {
        const start = performance.now()
        const frame = await peer.step({ seq, forward: 0, side: 0, turn: 0, buttons: 0 })
        if (frame.seq !== seq) throw new Error(`${name}: unexpected frame ${frame.seq}`)
        stepToFrameMs.push(performance.now() - start)
        // Optional transport telemetry: ACK-based UDX smoothed RTT (ms).
        const sample = peer.rttMs
        if (Number.isFinite(sample) && sample > 0) udxSrttMs.push(sample)
      }
    } finally {
      await peer.close()
    }
    measurements[name] = { connectMs, stepToFrameMs, udxSrttMs: udxSrttMs.length ? udxSrttMs : null,
      icmpRttMs: ping(address) }
  }
} finally {
  await client.close()
}
console.log(JSON.stringify(measurements))
