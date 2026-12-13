#!/usr/bin/env node
import { createInterface } from 'node:readline'
import { once } from 'node:events'
import { setImmediate } from 'node:timers/promises'
import { writeFileSync } from 'node:fs'
import { tileDims } from '../../shared/tiles.mjs'

const VALID_FLAGS = new Set(['--wad', '--tile', '--scale', '--players', '--player', '--deathmatch'])
const parsed = {}
const argv = process.argv.slice(2)
for (let i = 0; i < argv.length; i += 2) {
  const flag = argv[i]
  const val = argv[i + 1]
  if (!VALID_FLAGS.has(flag) || val === undefined || flag in parsed) process.exit(2)
  parsed[flag] = val
}
if (!('--wad' in parsed) || !('--tile' in parsed)) process.exit(2)
const wad = parsed['--wad']
const roleArg = parsed['--tile']
const scaleArg = parsed['--scale'] ?? '1'
const players = parsed['--players'] !== undefined ? Number(parsed['--players']) : 1
const player = parsed['--player'] !== undefined ? Number(parsed['--player']) : 0
const deathmatch = parsed['--deathmatch'] !== undefined ? Number(parsed['--deathmatch']) : 0
if (!Number.isInteger(players) || players < 1 || players > 4) process.exit(2)
if (!Number.isInteger(player) || player < 0 || player >= players) process.exit(2)
if (!Number.isInteger(deathmatch) || deathmatch < 0 || deathmatch > 2) process.exit(2)

// Value at output (row, col) depends only on absolute (x, y) so tiles stitch to full.
const { sx0, width, height, scaleX, scaleY } = (() => { try { return tileDims(roleArg, scaleArg) } catch { process.exit(2) } })()
if (wad.endsWith('.pid')) writeFileSync(wad, `${process.pid}\n`)
process.stdout.on('error', (err) => { if (err.code === 'EPIPE') process.exit(0); throw err })
process.stderr.write('stand-in engine logging to stderr\n')
process.on('SIGTERM', () => {}) // Exercise the adapter's forced teardown path when hung.

async function write(bytes) {
  if (!process.stdout.write(bytes)) await once(process.stdout, 'drain')
}

await write('RE')
await setImmediate()
await write('ADY\n')
const lines = createInterface({ input: process.stdin, crlfDelay: Infinity })
let expected = 1
let stateAcc = deathmatch * 17
for await (const line of lines) {
  if (line.startsWith('STEP ')) {
    const match = /^STEP (\d+) (-?\d+) (-?\d+) (-?\d+) (\d+)$/.exec(line)
    if (!match) process.exit(3)
    const [seq, forward, side, turn, buttons] = match.slice(1).map(Number)
    if (seq !== expected++) process.exit(4)
    if (buttons === 127) await new Promise(() => setInterval(() => {}, 10_000))
    if (buttons === 126) process.exit(5)

    const w = width
    const palette = Buffer.from(Array.from({ length: 768 }, (_, i) => (i * 3 + seq) & 255))
    const indices = Buffer.alloc(w * height)
    for (let r = 0; r < height; r++) {
      for (let c = 0; c < w; c++) indices[r * w + c] = r * scaleY * 7 + (sx0 + c) * scaleX + seq + forward - side + turn + buttons
    }
    await write('FRA')
    await setImmediate()
    await write(`ME ${buttons === 125 ? seq + 1 : seq}\n`)
    await write(palette.subarray(0, 17))
    await setImmediate()
    await write(Buffer.concat([palette.subarray(17), indices.subarray(0, 1000)]))
    await write(indices.subarray(1000))
    continue
  }

  const parts = line.split(' ')
  const op = parts[0]
  if ((op !== 'MSTEP' && op !== 'MSIM') || parts.length !== 2 + players * 4) process.exit(3)
  const nums = parts.slice(1).map(Number)
  if (nums.some((n) => !Number.isInteger(n))) process.exit(3)
  const seq = nums[0]
  if (seq !== expected++) process.exit(4)
  let stepMix = 0
  for (let p = 0; p < players; p++) {
    const off = 1 + p * 4
    const f = nums[off]
    const s = nums[off + 1]
    const t = nums[off + 2]
    const b = nums[off + 3]
    stepMix = (stepMix + (p + 1) * (f - s + t + b)) | 0
  }
  stateAcc = (stateAcc + stepMix) | 0
  if (op === 'MSIM') continue

  const w = width
  const palette = Buffer.from(Array.from({ length: 768 }, (_, i) => (i * 3 + seq) & 255))
  const indices = Buffer.alloc(w * height)
  const mix = (seq + player * 31 + stateAcc) | 0
  for (let r = 0; r < height; r++) {
    for (let c = 0; c < w; c++) indices[r * w + c] = r * scaleY * 7 + (sx0 + c) * scaleX + mix
  }
  await write('FRA')
  await setImmediate()
  await write(`ME ${seq}\n`)
  await write(palette.subarray(0, 17))
  await setImmediate()
  await write(Buffer.concat([palette.subarray(17), indices.subarray(0, 1000)]))
  await write(indices.subarray(1000))
}
