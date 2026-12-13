#!/usr/bin/env node
// Capture real cross-architecture WAN DoomSwarm frames + per-frame timing stats
// for paper figures, GIF, and MP4 visualization.
//
// Runs strictly outside timed benchmarks: connects to active left/right/spare
// HyperDHT workers via DoomSwarm's openSession('recovery'), steps N frames with
// a live switch at --switch-at, verifies every single frame against a fresh local
// full renderer, and writes raw RGB24 frames + per-frame metadata JSON.
//
// Usage: node scripts/capture-wan-frames.mjs [--doom-repo PATH] --out-dir PATH [--frames 90] [--switch-at 46]
// --doom-repo defaults to this checkout (the repository root).

import { createHash } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

function parseArgs(argv) {
  const opts = { frames: 90, switchAt: 46, doomRepo: REPO_ROOT, outDir: null }
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i]
    const val = argv[++i]
    if (!val) throw new Error(`${flag} requires a value`)
    if (flag === '--frames') opts.frames = Number(val)
    else if (flag === '--switch-at') opts.switchAt = Number(val)
    else if (flag === '--doom-repo') opts.doomRepo = resolve(val)
    else if (flag === '--out-dir') opts.outDir = resolve(val)
    else throw new Error(`unexpected flag: ${flag}`)
  }
  if (!opts.outDir) {
    throw new Error('Usage: node scripts/capture-wan-frames.mjs [--doom-repo PATH] --out-dir PATH [--frames 90] [--switch-at 46]')
  }
  return opts
}

function toRgb24(palette, indices) {
  const rgb = Buffer.allocUnsafe(indices.length * 3)
  for (let i = 0; i < indices.length; i++) {
    const p = indices[i] * 3
    const o = i * 3
    rgb[o] = palette[p]
    rgb[o + 1] = palette[p + 1]
    rgb[o + 2] = palette[p + 2]
  }
  return rgb
}

const opts = parseArgs(process.argv.slice(2))
const { openSession, WIDTH, HEIGHT } = await import(pathToFileURL(join(opts.doomRepo, 'session', 'index.mjs')).href)
const { scriptCommand } = await import(pathToFileURL(join(opts.doomRepo, 'session', 'bench.mjs')).href)

await mkdir(opts.outDir, { recursive: true })

const session = await openSession({ mode: 'recovery' })
const frames = []
try {
  for (let seq = 1; seq <= opts.frames; seq++) {
    if (seq === opts.switchAt) session.useSpare()
    const command = scriptCommand(seq)
    const frame = await session.step(command)
    frames.push({ command, frame })
  }
} finally {
  await session.close()
}

// Verify every captured frame against a fresh local full renderer and persist RGB24 + stats
const ref = await openSession({ mode: 'local' })
const actualHash = createHash('sha256')
const refHash = createHash('sha256')
const metaRows = []
let mismatchedFrames = 0
try {
  for (const { command, frame } of frames) {
    const expected = await ref.step(command)
    actualHash.update(frame.palette).update(frame.indices)
    refHash.update(expected.palette).update(expected.indices)
    const match = frame.palette.equals(expected.palette) && frame.indices.equals(expected.indices)
    if (!match) mismatchedFrames++
    const rgb = toRgb24(frame.palette, frame.indices)
    const fileName = `frame_${String(command.seq).padStart(4, '0')}.rgb`
    await writeFile(join(opts.outDir, fileName), rgb)
    metaRows.push({
      seq: command.seq,
      file: fileName,
      source: frame.timing.source,
      elapsedMs: Number(frame.timing.elapsedMs.toFixed(3)),
      leftMs: frame.timing.leftMs != null ? Number(frame.timing.leftMs.toFixed(3)) : null,
      rightMs: frame.timing.rightMs != null ? Number(frame.timing.rightMs.toFixed(3)) : null,
      skewMs: frame.timing.skewMs != null ? Number(frame.timing.skewMs.toFixed(3)) : null,
      exactMatch: match,
    })
  }
} finally {
  await ref.close()
}

const manifest = {
  width: WIDTH,
  height: HEIGHT,
  totalFrames: frames.length,
  switchAt: opts.switchAt,
  mismatchedFrames,
  allExactMatch: mismatchedFrames === 0,
  sha256: actualHash.digest('hex'),
  referenceSha256: refHash.digest('hex'),
  frames: metaRows,
}
await writeFile(join(opts.outDir, 'frames_meta.json'), JSON.stringify(manifest, null, 2) + '\n')
console.log(
  `[capture-wan-frames] Saved ${frames.length} RGB frames -> ${opts.outDir} ` +
  `(switchAt=${opts.switchAt}, allExactMatch=${manifest.allExactMatch}, sha256=${manifest.sha256.slice(0, 12)}...)`
)
if (mismatchedFrames > 0) process.exitCode = 1
