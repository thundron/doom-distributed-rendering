"use strict";

/**
 * Generates crisp DoomSwarm desktop icon assets using pure Node (zlib PNG encoder)
 * plus macOS `sips` + `iconutil` when running on darwin:
 *   - build/icon.png  (512x512 RGBA PNG)
 *   - build/icon.icns (macOS iconset bundle)
 */

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const zlib = require("node:zlib");
const { spawnSync } = require("node:child_process");

const DESKTOP_ROOT = path.resolve(__dirname, "..");
const BUILD_DIR = path.join(DESKTOP_ROOT, "build");
const PNG_PATH = path.join(BUILD_DIR, "icon.png");
const ICNS_PATH = path.join(BUILD_DIR, "icon.icns");

// Precompute CRC32 table for PNG chunks.
const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n += 1) {
  let c = n;
  for (let k = 0; k < 8; k += 1) {
    c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC_TABLE[n] = c >>> 0;
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, "ascii");
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function encodePng(width, height, rgba) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (stride + 1);
    raw[rowStart] = 0; // filter: none
    rgba.copy(raw, rowStart + 1, y * stride, (y + 1) * stride);
  }

  const compressed = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    sig,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", compressed),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function clamp(v, lo = 0, hi = 1) {
  return v < lo ? lo : v > hi ? hi : v;
}

function smoothstep(edge0, edge1, x) {
  const t = clamp((x - edge0) / (edge1 - edge0));
  return t * t * (3 - 2 * t);
}

function sdRoundedBox(px, py, bx, by, r) {
  const qx = Math.abs(px) - bx + r;
  const qy = Math.abs(py) - by + r;
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
}

function sdSegment(px, py, ax, ay, bx, by) {
  const pax = px - ax;
  const pay = py - ay;
  const bax = bx - ax;
  const bay = by - ay;
  const h = clamp((pax * bax + pay * bay) / (bax * bax + bay * bay));
  return Math.hypot(pax - bax * h, pay - bay * h);
}

function mix(a, b, t) {
  return a + (b - a) * t;
}

function renderDoomSwarmIcon(size = 512) {
  const rgba = Buffer.alloc(size * size * 4);

  // Hexagonal swarm nodes around an angular Doom-inspired core visor + crosshair.
  const ringNodes = [];
  for (let i = 0; i < 6; i += 1) {
    const ang = (i * Math.PI) / 3 - Math.PI / 6;
    ringNodes.push([Math.cos(ang) * 0.56, Math.sin(ang) * 0.56]);
  }

  for (let y = 0; y < size; y += 1) {
    const ny = ((y + 0.5) / size) * 2 - 1;
    for (let x = 0; x < size; x += 1) {
      const nx = ((x + 0.5) / size) * 2 - 1;

      // Squircle macOS-style app badge silhouette.
      const dBadge = sdRoundedBox(nx, ny, 0.88, 0.88, 0.23);
      const badgeAlpha = 1 - smoothstep(-0.008, 0.008, dBadge);
      if (badgeAlpha <= 0) continue;

      // Dark obsidian steel background with subtle fiery crimson-amber radial glow.
      const rCenter = Math.hypot(nx, ny + 0.06);
      const glow = Math.exp(-rCenter * rCenter * 2.4);
      let r = mix(13, 38, glow) + mix(0, 14, clamp(-ny * 0.5 + 0.5));
      let g = mix(15, 22, glow) + mix(0, 8, clamp(-ny * 0.5 + 0.5));
      let b = mix(22, 34, glow) + mix(0, 18, clamp(-ny * 0.5 + 0.5));

      // Subtle beveled border.
      const rim = smoothstep(-0.05, -0.015, dBadge) * (1 - smoothstep(-0.01, 0.005, dBadge));
      r = mix(r, 95, rim * 0.55);
      g = mix(g, 118, rim * 0.55);
      b = mix(b, 150, rim * 0.65);

      // Subtle scanline grid texture inside badge.
      const scan = ((y & 3) === 0 ? 1 : 0) * 0.04;
      r *= 1 - scan;
      g *= 1 - scan;
      b *= 1 - scan;

      // Swarm P2P hexagon edges (glowing cyan/violet network links).
      let minEdge = 99;
      for (let i = 0; i < 6; i += 1) {
        const a = ringNodes[i];
        const bPt = ringNodes[(i + 1) % 6];
        minEdge = Math.min(minEdge, sdSegment(nx, ny, a[0], a[1], bPt[0], bPt[1]));
        minEdge = Math.min(minEdge, sdSegment(nx, ny, a[0], a[1], 0, 0));
      }
      const edgeLine = 1 - smoothstep(0.012, 0.026, minEdge);
      const edgeHalo = Math.exp(-minEdge * minEdge * 420) * 0.45;
      const netColorT = clamp((nx + 0.7) / 1.4);
      const netR = mix(92, 179, netColorT);
      const netG = mix(200, 136, netColorT);
      const netB = mix(255, 255, netColorT);
      r = mix(r, netR, clamp(edgeLine * 0.65 + edgeHalo * 0.4));
      g = mix(g, netG, clamp(edgeLine * 0.65 + edgeHalo * 0.4));
      b = mix(b, netB, clamp(edgeLine * 0.65 + edgeHalo * 0.4));

      // Glowing outer swarm node dots.
      for (let i = 0; i < 6; i += 1) {
        const dNode = Math.hypot(nx - ringNodes[i][0], ny - ringNodes[i][1]);
        const nodeDot = 1 - smoothstep(0.048, 0.062, dNode);
        const nodeGlow = Math.exp(-dNode * dNode * 95) * 0.55;
        const isTop = i % 2 === 0;
        const nr = isTop ? 92 : 184;
        const ng = isTop ? 226 : 138;
        const nb = isTop ? 255 : 255;
        r = mix(r, nr, clamp(nodeGlow * 0.6));
        g = mix(g, ng, clamp(nodeGlow * 0.6));
        b = mix(b, nb, clamp(nodeGlow * 0.6));
        r = mix(r, 240, nodeDot * 0.9);
        g = mix(g, 248, nodeDot * 0.9);
        b = mix(b, 255, nodeDot * 0.95);
      }

      // Central fiery Doom-inspired angular shield/D-emblem core.
      const dCoreOuter = sdRoundedBox(nx, ny, 0.34, 0.34, 0.08);
      const coreFill = 1 - smoothstep(-0.008, 0.008, dCoreOuter);
      const coreBorder = smoothstep(-0.045, -0.02, dCoreOuter) * coreFill;
      if (coreFill > 0) {
        const fireT = clamp((-ny + 0.34) / 0.68);
        const coreR = mix(195, 255, fireT);
        const coreG = mix(42, 148, fireT);
        const coreB = mix(28, 42, fireT);
        r = mix(r, mix(24, coreR, 0.28), coreFill);
        g = mix(g, mix(14, coreG, 0.22), coreFill);
        b = mix(b, mix(18, coreB, 0.22), coreFill);
        r = mix(r, coreR, coreBorder * 0.95);
        g = mix(g, coreG, coreBorder * 0.95);
        b = mix(b, coreB, coreBorder * 0.95);
      }

      // Bold angular "D" glyph inside core (Doom visor silhouette).
      const dLeft = sdSegment(nx, ny, -0.15, -0.18, -0.15, 0.18);
      const dTop = sdSegment(nx, ny, -0.15, -0.18, 0.06, -0.18);
      const dTopDiag = sdSegment(nx, ny, 0.06, -0.18, 0.17, -0.07);
      const dRight = sdSegment(nx, ny, 0.17, -0.07, 0.17, 0.07);
      const dBotDiag = sdSegment(nx, ny, 0.17, 0.07, 0.06, 0.18);
      const dBot = sdSegment(nx, ny, 0.06, 0.18, -0.15, 0.18);
      const dGlyph = Math.min(dLeft, dTop, dTopDiag, dRight, dBotDiag, dBot);
      const glyphMask = 1 - smoothstep(0.032, 0.046, dGlyph);
      const glyphGlow = Math.exp(-dGlyph * dGlyph * 160) * 0.7;
      const gFire = clamp((-ny + 0.2) / 0.4);
      r = mix(r, 255, clamp(glyphGlow * 0.55));
      g = mix(g, mix(96, 198, gFire), clamp(glyphGlow * 0.55));
      b = mix(b, 48, clamp(glyphGlow * 0.35));
      r = mix(r, 255, glyphMask);
      g = mix(g, mix(124, 232, gFire), glyphMask);
      b = mix(b, mix(46, 118, gFire), glyphMask);

      // Center precision reticle dot.
      const dDot = Math.hypot(nx - 0.01, ny);
      const dotMask = 1 - smoothstep(0.025, 0.036, dDot);
      r = mix(r, 92, dotMask);
      g = mix(g, 224, dotMask);
      b = mix(b, 255, dotMask);

      const idx = (y * size + x) * 4;
      rgba[idx] = Math.round(clamp(r, 0, 255));
      rgba[idx + 1] = Math.round(clamp(g, 0, 255));
      rgba[idx + 2] = Math.round(clamp(b, 0, 255));
      rgba[idx + 3] = Math.round(clamp(badgeAlpha * 255, 0, 255));
    }
  }
  return rgba;
}

function buildIcnsFromPng(pngPath, icnsPath) {
  if (process.platform !== "darwin") {
    console.log("[icons] Skipping icon.icns generation on non-macOS host.");
    return false;
  }
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "doomswarm-iconset-"));
  const iconsetDir = path.join(tmpRoot, "icon.iconset");
  fs.mkdirSync(iconsetDir, { recursive: true });
  try {
    const entries = [
      ["icon_16x16.png", 16],
      ["icon_16x16@2x.png", 32],
      ["icon_32x32.png", 32],
      ["icon_32x32@2x.png", 64],
      ["icon_128x128.png", 128],
      ["icon_128x128@2x.png", 256],
      ["icon_256x256.png", 256],
      ["icon_256x256@2x.png", 512],
      ["icon_512x512.png", 512],
    ];
    for (const [name, px] of entries) {
      const out = path.join(iconsetDir, name);
      const res = spawnSync("sips", ["-z", String(px), String(px), pngPath, "--out", out], {
        stdio: "ignore",
      });
      if (res.status !== 0) {
        throw new Error(`sips failed for ${name} (exit ${res.status})`);
      }
    }
    const icnsRes = spawnSync("iconutil", ["-c", "icns", iconsetDir, "-o", icnsPath], {
      stdio: "inherit",
    });
    if (icnsRes.status !== 0) {
      throw new Error(`iconutil failed (exit ${icnsRes.status})`);
    }
    return true;
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

function main() {
  fs.mkdirSync(BUILD_DIR, { recursive: true });
  const rgba = renderDoomSwarmIcon(512);
  const png = encodePng(512, 512, rgba);
  fs.writeFileSync(PNG_PATH, png);
  console.log(`[icons] Wrote ${PNG_PATH} (${png.length} bytes)`);
  if (buildIcnsFromPng(PNG_PATH, ICNS_PATH)) {
    const stat = fs.statSync(ICNS_PATH);
    console.log(`[icons] Wrote ${ICNS_PATH} (${stat.size} bytes)`);
  }
}

if (require.main === module) {
  main();
}

module.exports = { encodePng, renderDoomSwarmIcon };
