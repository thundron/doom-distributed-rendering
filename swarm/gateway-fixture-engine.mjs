#!/usr/bin/env node
// Test engine for gateway tests: same wire behaviour as transport/fixtures/stand-in.mjs
// but with a constant palette so palette caching across frames is observable.
import { createInterface } from 'node:readline'
import { once } from 'node:events'
import { tileDims } from '../shared/tiles.mjs'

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
const roleArg = parsed['--tile']
const scaleArg = parsed['--scale'] ?? '1'
const players = parsed['--players'] !== undefined ? Number(parsed['--players']) : 1
const player = parsed['--player'] !== undefined ? Number(parsed['--player']) : 0
const deathmatch = parsed['--deathmatch'] !== undefined ? Number(parsed['--deathmatch']) : 0
if (!Number.isInteger(players) || players < 1 || players > 4) process.exit(2)
if (!Number.isInteger(player) || player < 0 || player >= players) process.exit(2)
if (!Number.isInteger(deathmatch) || deathmatch < 0 || deathmatch > 2) process.exit(2)

const { sx0, width, height, scaleX, scaleY } = tileDims(roleArg, scaleArg)
process.stdout.on('error', (err) => { if (err.code === 'EPIPE') process.exit(0); throw err })
process.on('SIGTERM', () => process.exit(0))

async function write(bytes) {
  if (!process.stdout.write(bytes)) await once(process.stdout, 'drain')
}

const palette = Buffer.from(Array.from({ length: 768 }, (_, i) => (i * 3) & 255))
await write('READY\n')
let expected = 1
let stateAcc = deathmatch * 17
for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
  if (line.startsWith('STEP ')) {
    const m = /^STEP (\d+) (-?\d+) (-?\d+) (-?\d+) (\d+)$/.exec(line)
    if (!m) process.exit(3)
    const seq = Number(m[1])
    if (seq !== expected++) process.exit(4)
    const indices = Buffer.alloc(width * height)
    for (let r = 0; r < height; r++) {
      for (let c = 0; c < width; c++) indices[r * width + c] = r * scaleY * 7 + (sx0 + c) * scaleX + seq
    }
    await write(Buffer.concat([Buffer.from(`FRAME ${seq}\n`), palette, indices]))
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

  const indices = Buffer.alloc(width * height)
  const mix = (seq + player * 31 + stateAcc) | 0
  for (let r = 0; r < height; r++) {
    for (let c = 0; c < width; c++) indices[r * width + c] = r * scaleY * 7 + (sx0 + c) * scaleX + mix
  }
  await write(Buffer.concat([Buffer.from(`FRAME ${seq}\n`), palette, indices]))
}
