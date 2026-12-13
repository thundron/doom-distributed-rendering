// Multi-pass WebGL2 FSR 3-style Super-Resolution + Optical Flow Frame Generation + xBRZ renderer
// with Canvas2D fallback. Uses universal RGBA8 FBOs (no EXT_color_buffer_float dependency):
//   Pass 1 (35 Hz, src res):  Optical flow estimation with static/yaw/radial/strafe priors + sub-pixel refinement
//   Pass 2 (35 Hz, src res):  Edge-aware 5x5 bilateral flow smoothing
//   Pass 3 (35 Hz, sr res):   Directional EASU Lanczos / xBRZ contour reconstruction + YCoCg TAAU accumulation
//   Pass 4 (60-240 Hz, out):  FSR 3 bidirectional optical-flow frame interpolation + live yaw + FidelityFX RCAS
// No imports: this file is inlined verbatim into the standalone HTML client.

export const UPSCALE_MODES = Object.freeze(['nearest', 'bilinear', 'cas', 'xbrz']);
export const FRAMEGEN_MODES = Object.freeze(['off', 'blend', 'motion', 'extrapolate']);
export const FRAME_INTERVAL_MS = 1000 / 35;

const ALL_UPSCALE_MODES = UPSCALE_MODES;
const PALETTE_LEN = 768;
const LOOK_SCALE = 24;
const LIVE_YAW_CLAMP = 0.25;
const SR_MAX_W = 1280;
const SR_MAX_H = 800;
const FLOW_ZERO_U8 = 128;
const FLOW_CLEAR = [FLOW_ZERO_U8 / 255, FLOW_ZERO_U8 / 255, 1, 0];

// Doom angleturn (65536 = full turn) -> normalized horizontal UV shift at ~90 deg FOV.
export function yawUvShift(yawDelta) {
  return -(yawDelta / 65536.0) * 4.0;
}

export function yawUvLive(dxPixels) {
  const clamped = Math.max(-LIVE_YAW_CLAMP, Math.min(LIVE_YAW_CLAMP, yawUvShift(-dxPixels * LOOK_SCALE)));
  return clamped;
}

// Screen presentation vertex shader: top-left UV origin matching row 0 of uploaded Doom frames.
export const VERTEX_SHADER = `#version 300 es
layout(location = 0) in vec2 a_pos;
out vec2 v_uv;
void main() {
  // v_uv origin is top-left, matching row 0 of the uploaded frame texture.
  v_uv = vec2(a_pos.x * 0.5 + 0.5, 0.5 - a_pos.y * 0.5);
  gl_Position = vec4(a_pos, 0.0, 1.0);
}
`;

// Offscreen FBO vertex shader: keeps row 0 (t=0.0) at top of Doom frame across all FBO passes.
const FBO_VERTEX_SHADER = `#version 300 es
layout(location = 0) in vec2 a_pos;
out vec2 v_uv;
void main() {
  v_uv = a_pos * 0.5 + 0.5;
  gl_Position = vec4(a_pos, 0.0, 1.0);
}
`;

// Pass 1: Optical Flow Estimation FBO (runs once per 35 Hz server frame at source resolution).
// Encodes backward flow (curr -> prev) in RGBA8 with exact zero at 128/255:
//   R,G = flowTexels in [-8, +8] texels (1/16-texel precision)
//   B   = match confidence (0..1, drops on disocclusions/flashes/out-of-bounds)
//   A   = normalized motion magnitude (0..1)
export const FLOW_SHADER = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;

in vec2 v_uv;
out vec4 o_flow;

uniform sampler2D u_prevTex;
uniform sampler2D u_currTex;
uniform ivec2 u_size;
uniform float u_yawUv;

const float HUD_Y = 0.84;
const float MAX_FLOW = 8.0;
const float FLOW_ZERO = 128.0 / 255.0;
const float FLOW_SCALE = 127.0 / 255.0;
const vec3 LUMA = vec3(0.299, 0.587, 0.114);

vec2 encodeFlow(vec2 flowTexels) {
  return clamp(flowTexels / MAX_FLOW * FLOW_SCALE + FLOW_ZERO, 0.0, 1.0);
}

float colorDiff(vec3 a, vec3 b) {
  vec3 d = a - b;
  return abs(dot(d, LUMA)) * 0.75 + (abs(d.r) + abs(d.g) + abs(d.b)) * 0.0833333;
}

float patchCost(vec2 uv, vec2 flowTexels, vec2 inv, vec3 cC, vec3 cR, vec3 cL, vec3 cD, vec3 cU) {
  vec2 base = uv + flowTexels * inv;
  float s = colorDiff(texture(u_prevTex, base).rgb, cC);
  s += colorDiff(texture(u_prevTex, base + vec2( inv.x, 0.0)).rgb, cR);
  s += colorDiff(texture(u_prevTex, base + vec2(-inv.x, 0.0)).rgb, cL);
  s += colorDiff(texture(u_prevTex, base + vec2(0.0,  inv.y)).rgb, cD);
  s += colorDiff(texture(u_prevTex, base + vec2(0.0, -inv.y)).rgb, cU);
  return s;
}

void main() {
  vec2 uv = v_uv;
  if (uv.y >= HUD_Y) {
    o_flow = vec4(encodeFlow(vec2(0.0)), 1.0, 0.0);
    return;
  }

  vec2 sz = vec2(u_size);
  vec2 inv = 1.0 / sz;

  // Fetch the 5-tap cross in u_currTex once and reuse across all motion candidates.
  vec3 cC = texture(u_currTex, uv).rgb;
  vec3 cR = texture(u_currTex, uv + vec2( inv.x, 0.0)).rgb;
  vec3 cL = texture(u_currTex, uv + vec2(-inv.x, 0.0)).rgb;
  vec3 cD = texture(u_currTex, uv + vec2(0.0,  inv.y)).rgb;
  vec3 cU = texture(u_currTex, uv + vec2(0.0, -inv.y)).rgb;

  float lC = dot(cC, LUMA);
  float lR = dot(cR, LUMA);
  float lL = dot(cL, LUMA);
  float lD = dot(cD, LUMA);
  float lU = dot(cU, LUMA);
  float lMin = min(lC, min(min(lR, lL), min(lD, lU)));
  float lMax = max(lC, max(max(lR, lL), max(lD, lU)));
  float localRange = max(lMax - lMin, 0.05);

  // 1. Zero-motion prior with strong static regularization bonus (prevents wall/weapon boiling).
  vec2 bestFlow = vec2(0.0);
  float cZeroRaw = patchCost(uv, vec2(0.0), inv, cC, cR, cL, cD, cU);
  float bestScore = cZeroRaw - 0.055;
  float bestRaw = cZeroRaw;

  // 2. Camera yaw prior + half-yaw parallax prior.
  float yawTex = clamp(u_yawUv * sz.x, -MAX_FLOW, MAX_FLOW);
  if (abs(yawTex) > 0.25) {
    vec2 pYaw = vec2(yawTex, 0.0);
    float raw = patchCost(uv, pYaw, inv, cC, cR, cL, cD, cU);
    float sc = raw - 0.018;
    if (sc < bestScore) { bestScore = sc; bestRaw = raw; bestFlow = pYaw; }

    vec2 pYawHalf = vec2(yawTex * 0.5, 0.0);
    float rawH = patchCost(uv, pYawHalf, inv, cC, cR, cL, cD, cU);
    float scH = rawH - 0.008;
    if (scH < bestScore) { bestScore = scH; bestRaw = rawH; bestFlow = pYawHalf; }
  }

  // 3. Radial zoom / forward-walk and backward-walk priors around Doom horizon (0.5, 0.42).
  vec2 rad = uv - vec2(0.5, 0.42);
  vec2 pFwd1 = clamp(rad * -1.5, vec2(-MAX_FLOW), vec2(MAX_FLOW));
  vec2 pFwd2 = clamp(rad * -3.5, vec2(-MAX_FLOW), vec2(MAX_FLOW));
  vec2 pBack = clamp(rad *  1.5, vec2(-MAX_FLOW), vec2(MAX_FLOW));
  vec2 pComb = clamp(vec2(yawTex, 0.0) + rad * -1.5, vec2(-MAX_FLOW), vec2(MAX_FLOW));

  float r1 = patchCost(uv, pFwd1, inv, cC, cR, cL, cD, cU);
  if (r1 + 0.003 * length(pFwd1) < bestScore) { bestScore = r1 + 0.003 * length(pFwd1); bestRaw = r1; bestFlow = pFwd1; }
  float r2 = patchCost(uv, pFwd2, inv, cC, cR, cL, cD, cU);
  if (r2 + 0.003 * length(pFwd2) < bestScore) { bestScore = r2 + 0.003 * length(pFwd2); bestRaw = r2; bestFlow = pFwd2; }
  float r3 = patchCost(uv, pBack, inv, cC, cR, cL, cD, cU);
  if (r3 + 0.003 * length(pBack) < bestScore) { bestScore = r3 + 0.003 * length(pBack); bestRaw = r3; bestFlow = pBack; }
  if (abs(yawTex) > 0.25) {
    float r4 = patchCost(uv, pComb, inv, cC, cR, cL, cD, cU);
    if (r4 - 0.006 < bestScore) { bestScore = r4 - 0.006; bestRaw = r4; bestFlow = pComb; }
  }

  // Horizontal strafe priors (+/-3 texels) for fast lateral Doom strafing without yaw.
  vec2 pStrafeR = vec2( 3.0, 0.0);
  vec2 pStrafeL = vec2(-3.0, 0.0);
  float rsR = patchCost(uv, pStrafeR, inv, cC, cR, cL, cD, cU);
  if (rsR + 0.012 < bestScore) { bestScore = rsR + 0.012; bestRaw = rsR; bestFlow = pStrafeR; }
  float rsL = patchCost(uv, pStrafeL, inv, cC, cR, cL, cD, cU);
  if (rsL + 0.012 < bestScore) { bestScore = rsL + 0.012; bestRaw = rsL; bestFlow = pStrafeL; }

  // 4. Coarse diamond search (+/-2 texels around best prior).
  vec2 coarseCenter = bestFlow;
  vec2 cOffs[4] = vec2[4](vec2(2.0, 0.0), vec2(-2.0, 0.0), vec2(0.0, 2.0), vec2(0.0, -2.0));
  for (int i = 0; i < 4; i++) {
    vec2 cand = clamp(coarseCenter + cOffs[i], vec2(-MAX_FLOW), vec2(MAX_FLOW));
    float raw = patchCost(uv, cand, inv, cC, cR, cL, cD, cU);
    float sc = raw + 0.0025 * length(cand);
    if (sc < bestScore) { bestScore = sc; bestRaw = raw; bestFlow = cand; }
  }

  // 5. Fine diamond search (+/-1 texel around best coarse vector).
  vec2 fineCenter = bestFlow;
  vec2 fOffs[4] = vec2[4](vec2(1.0, 0.0), vec2(-1.0, 0.0), vec2(0.0, 1.0), vec2(0.0, -1.0));
  for (int i = 0; i < 4; i++) {
    vec2 cand = clamp(fineCenter + fOffs[i], vec2(-MAX_FLOW), vec2(MAX_FLOW));
    float raw = patchCost(uv, cand, inv, cC, cR, cL, cD, cU);
    float sc = raw + 0.002 * length(cand);
    if (sc < bestScore) { bestScore = sc; bestRaw = raw; bestFlow = cand; }
  }

  // 6. Continuous sub-pixel parabolic refinement (+/-0.5 texel around winning vector).
  if (cZeroRaw > 0.025 || dot(bestFlow, bestFlow) > 1e-4) {
    float c0 = bestRaw;
    float pR = patchCost(uv, clamp(bestFlow + vec2( 0.5, 0.0), vec2(-MAX_FLOW), vec2(MAX_FLOW)), inv, cC, cR, cL, cD, cU);
    float pL = patchCost(uv, clamp(bestFlow + vec2(-0.5, 0.0), vec2(-MAX_FLOW), vec2(MAX_FLOW)), inv, cC, cR, cL, cD, cU);
    float pD = patchCost(uv, clamp(bestFlow + vec2(0.0,  0.5), vec2(-MAX_FLOW), vec2(MAX_FLOW)), inv, cC, cR, cL, cD, cU);
    float pU = patchCost(uv, clamp(bestFlow + vec2(0.0, -0.5), vec2(-MAX_FLOW), vec2(MAX_FLOW)), inv, cC, cR, cL, cD, cU);
    float dxDen = max(pL + pR - 2.0 * c0, 0.025);
    float dyDen = max(pU + pD - 2.0 * c0, 0.025);
    vec2 sub = vec2(
      clamp(0.25 * (pL - pR) / dxDen, -0.5, 0.5),
      clamp(0.25 * (pU - pD) / dyDen, -0.5, 0.5)
    );
    vec2 refined = clamp(bestFlow + sub, vec2(-MAX_FLOW), vec2(MAX_FLOW));
    float refRaw = patchCost(uv, refined, inv, cC, cR, cL, cD, cU);
    if (refRaw < bestRaw) {
      bestFlow = refined;
      bestRaw = refRaw;
    }
  }

  // Confidence & disocclusion score (compares per-tap error against absolute and local contrast).
  float err = bestRaw * 0.2;
  float absConf = 1.0 - smoothstep(0.03, 0.18, err);
  float relConf = 1.0 - smoothstep(0.35, 1.35, err / max(localRange, 0.06));
  float conf = clamp(absConf * (0.45 + 0.55 * relConf), 0.0, 1.0);

  // Reject out-of-bounds or HUD-crossing flow targets.
  vec2 targetUv = uv + bestFlow * inv;
  float inBounds = step(0.0, targetUv.x) * step(targetUv.x, 1.0)
                 * step(0.0, targetUv.y) * step(targetUv.y, HUD_Y - inv.y * 0.5);
  conf *= inBounds;
  if (inBounds < 0.5) bestFlow = vec2(0.0);

  float mag = clamp(length(bestFlow) / MAX_FLOW, 0.0, 1.0);
  o_flow = vec4(encodeFlow(bestFlow), conf, mag);
}
`;

// Pass 2: Edge-Aware 5x5 Bilateral Flow Smoothing FBO (runs once per 35 Hz frame at source res).
// Produces a spatially coherent flow field with crisp boundaries around sprites, pillars, and walls.
export const FLOW_SMOOTH_SHADER = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;

in vec2 v_uv;
out vec4 o_flow;

uniform sampler2D u_flowTex;
uniform sampler2D u_currTex;
uniform ivec2 u_size;

const float HUD_Y = 0.84;
const float MAX_FLOW = 8.0;
const float FLOW_ZERO = 128.0 / 255.0;
const float FLOW_SCALE = 127.0 / 255.0;
const vec3 LUMA = vec3(0.299, 0.587, 0.114);

vec2 encodeFlow(vec2 flowTexels) {
  return clamp(flowTexels / MAX_FLOW * FLOW_SCALE + FLOW_ZERO, 0.0, 1.0);
}

vec2 decodeFlow(vec2 rg) {
  return ((rg - FLOW_ZERO) / FLOW_SCALE) * MAX_FLOW;
}

void main() {
  vec2 uv = v_uv;
  if (uv.y >= HUD_Y) {
    o_flow = vec4(encodeFlow(vec2(0.0)), 1.0, 0.0);
    return;
  }

  vec2 inv = 1.0 / vec2(u_size);
  vec4 centerPacked = texture(u_flowTex, uv);
  vec2 centerFlow = decodeFlow(centerPacked.rg);
  float centerConf = centerPacked.b;
  float centerLuma = dot(texture(u_currTex, uv).rgb, LUMA);

  vec2 flowSum = vec2(0.0);
  float confSum = 0.0;
  float wSum = 0.0;
  float wBaseSum = 0.0;

  for (int dy = -2; dy <= 2; dy++) {
    for (int dx = -2; dx <= 2; dx++) {
      vec2 nUv = uv + vec2(float(dx), float(dy)) * inv;
      if (nUv.x < 0.0 || nUv.x > 1.0 || nUv.y < 0.0 || nUv.y >= HUD_Y) continue;
      float spatialW = exp(-float(dx * dx + dy * dy) * 0.25);
      float nLuma = dot(texture(u_currTex, nUv).rgb, LUMA);
      float lumaDiff = abs(nLuma - centerLuma);
      float edgeW = exp(-lumaDiff * 14.0);
      vec4 nPacked = texture(u_flowTex, nUv);
      vec2 nFlow = decodeFlow(nPacked.rg);
      float nConf = nPacked.b;
      float baseW = spatialW * edgeW;
      float w = baseW * (0.04 + nConf);
      flowSum += nFlow * w;
      wSum += w;
      confSum += nConf * baseW;
      wBaseSum += baseW;
    }
  }

  vec2 smoothFlow = wSum > 1e-5 ? (flowSum / wSum) : centerFlow;
  smoothFlow = clamp(smoothFlow, vec2(-MAX_FLOW), vec2(MAX_FLOW));
  // Snap tiny sub-quantization noise back to exact zero so static pixels stay rock-steady.
  if (length(smoothFlow) < 0.03) smoothFlow = vec2(0.0);

  float avgConf = wBaseSum > 1e-5 ? (confSum / wBaseSum) : centerConf;
  float outConf = clamp(mix(centerConf, avgConf, 0.35), 0.0, 1.0);
  float outMag = clamp(length(smoothFlow) / MAX_FLOW, 0.0, 1.0);
  o_flow = vec4(encodeFlow(smoothFlow), outConf, outMag);
}
`;

// Pass 3: Super-Resolution (Directional EASU Anisotropic Lanczos OR xBRZ Edge-Directed Contour)
// + FSR 2/3 Temporal Accumulation (TAAU) with YCoCg Variance Clipping (runs once per 35 Hz frame).
export const UPSCALER_TAAU_SHADER = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;

in vec2 v_uv;
out vec4 o_color;

uniform sampler2D u_currTex;
uniform sampler2D u_prevSrTex;
uniform sampler2D u_flowTex;
uniform ivec2 u_srcSize;
uniform vec2 u_srSize;
uniform int u_mode;       // 2 = cas (FSR3 EASU+TAAU), 3 = xbrz (xBRZ+TAAU)
uniform int u_hasHistory; // 0 = spatial only, 1 = temporal TAAU enabled

const float HUD_Y = 0.84;
const float MAX_FLOW = 8.0;
const float FLOW_ZERO = 128.0 / 255.0;
const float FLOW_SCALE = 127.0 / 255.0;
const vec3 LUMA = vec3(0.299, 0.587, 0.114);

vec2 decodeFlow(vec2 rg) {
  return ((rg - FLOW_ZERO) / FLOW_SCALE) * MAX_FLOW;
}

vec3 fetchSrc(ivec2 p) {
  return texelFetch(u_currTex, clamp(p, ivec2(0), u_srcSize - ivec2(1)), 0).rgb;
}

// Crisp pixel-edge AA for static HUD status bar (zero temporal smear on digits/face).
vec3 sampleHudCrisp(vec2 uv) {
  vec2 sz = vec2(u_srcSize);
  vec2 p = uv * sz;
  vec2 cell = floor(p);
  vec2 f = p - cell;
  vec2 slope = sz / max(u_srSize, vec2(1.0));
  vec2 sharpF = clamp((f - 0.5) / max(slope, vec2(0.12)) + 0.5, 0.0, 1.0);
  vec2 uvCrisp = (cell + sharpF) / sz;
  return texture(u_currTex, uvCrisp).rgb;
}

// FSR 1.0-style Directional EASU Anisotropic Edge-Directed 12-tap Lanczos2 with 2x2 anti-ringing.
float easuWeight(vec2 d, vec2 edgeDir, vec2 gradDir, float aniso) {
  float along = dot(d, edgeDir) * mix(1.0, 0.55, aniso);
  float across = dot(d, gradDir) * mix(1.0, 1.38, aniso);
  float d2 = along * along + across * across;
  float lob = mix(0.5, 0.25, aniso);
  float d2c = min(d2, 1.0 / lob);
  float wB = 0.4 * d2c - 1.0;
  float wA = lob * d2c - 1.0;
  wB *= wB;
  wA *= wA;
  wB = 1.5625 * wB - 0.5625;
  return wB * wA;
}

vec3 sampleEasu(vec2 uv) {
  vec2 pos = uv * vec2(u_srcSize) - 0.5;
  ivec2 base = ivec2(floor(pos));
  vec2 f = pos - vec2(base);

  // 12-tap FSR EASU footprint:
  //       b   c
  //   e   f   g   h
  //   i   j   k   l
  //       n   o
  vec3 tb = fetchSrc(base + ivec2( 0, -1));
  vec3 tc = fetchSrc(base + ivec2( 1, -1));
  vec3 te = fetchSrc(base + ivec2(-1,  0));
  vec3 tf = fetchSrc(base + ivec2( 0,  0));
  vec3 tg = fetchSrc(base + ivec2( 1,  0));
  vec3 th = fetchSrc(base + ivec2( 2,  0));
  vec3 ti = fetchSrc(base + ivec2(-1,  1));
  vec3 tj = fetchSrc(base + ivec2( 0,  1));
  vec3 tk = fetchSrc(base + ivec2( 1,  1));
  vec3 tl = fetchSrc(base + ivec2( 2,  1));
  vec3 tn = fetchSrc(base + ivec2( 0,  2));
  vec3 to = fetchSrc(base + ivec2( 1,  2));

  float lb = dot(tb, LUMA), lc = dot(tc, LUMA);
  float le = dot(te, LUMA), lf = dot(tf, LUMA), lg = dot(tg, LUMA), lh = dot(th, LUMA);
  float li = dot(ti, LUMA), lj = dot(tj, LUMA), lk = dot(tk, LUMA), ll = dot(tl, LUMA);
  float ln = dot(tn, LUMA), lo = dot(to, LUMA);

  // Bilinearly-weighted 2x2 structure tensor across the inner quad (f, g, j, k).
  float wf = (1.0 - f.x) * (1.0 - f.y);
  float wg = f.x * (1.0 - f.y);
  float wj = (1.0 - f.x) * f.y;
  float wk = f.x * f.y;

  vec2 gf = vec2(lg - le, lj - lb);
  vec2 gg = vec2(lh - lf, lk - lc);
  vec2 gj = vec2(lk - li, ln - lf);
  vec2 gk = vec2(ll - lj, lo - lg);

  float Jxx = wf * gf.x * gf.x + wg * gg.x * gg.x + wj * gj.x * gj.x + wk * gk.x * gk.x;
  float Jyy = wf * gf.y * gf.y + wg * gg.y * gg.y + wj * gj.y * gj.y + wk * gk.y * gk.y;
  float Jxy = wf * gf.x * gf.y + wg * gg.x * gg.y + wj * gj.x * gj.y + wk * gk.x * gk.y;

  float trace = Jxx + Jyy;
  float diff = Jxx - Jyy;
  float disc = sqrt(max(diff * diff + 4.0 * Jxy * Jxy, 0.0));
  float lam1 = 0.5 * (trace + disc);
  float lam2 = 0.5 * (trace - disc);

  float aniso = clamp((lam1 - lam2) / max(lam1 + lam2 + 0.002, 1e-4), 0.0, 1.0);
  aniso *= smoothstep(0.0008, 0.008, lam1);

  vec2 gradVec = (Jxx >= Jyy) ? vec2(lam1 - Jyy, Jxy) : vec2(Jxy, lam1 - Jxx);
  float gLen = length(gradVec);
  vec2 gradDir = gLen > 1e-5 ? (gradVec / gLen) : vec2(1.0, 0.0);
  vec2 edgeDir = vec2(-gradDir.y, gradDir.x);

  vec3 colSum = vec3(0.0);
  float wSum = 0.0;
  float w;

  w = easuWeight(vec2( 0.0, -1.0) - f, edgeDir, gradDir, aniso); colSum += tb * w; wSum += w;
  w = easuWeight(vec2( 1.0, -1.0) - f, edgeDir, gradDir, aniso); colSum += tc * w; wSum += w;
  w = easuWeight(vec2(-1.0,  0.0) - f, edgeDir, gradDir, aniso); colSum += te * w; wSum += w;
  w = easuWeight(vec2( 0.0,  0.0) - f, edgeDir, gradDir, aniso); colSum += tf * w; wSum += w;
  w = easuWeight(vec2( 1.0,  0.0) - f, edgeDir, gradDir, aniso); colSum += tg * w; wSum += w;
  w = easuWeight(vec2( 2.0,  0.0) - f, edgeDir, gradDir, aniso); colSum += th * w; wSum += w;
  w = easuWeight(vec2(-1.0,  1.0) - f, edgeDir, gradDir, aniso); colSum += ti * w; wSum += w;
  w = easuWeight(vec2( 0.0,  1.0) - f, edgeDir, gradDir, aniso); colSum += tj * w; wSum += w;
  w = easuWeight(vec2( 1.0,  1.0) - f, edgeDir, gradDir, aniso); colSum += tk * w; wSum += w;
  w = easuWeight(vec2( 2.0,  1.0) - f, edgeDir, gradDir, aniso); colSum += tl * w; wSum += w;
  w = easuWeight(vec2( 0.0,  2.0) - f, edgeDir, gradDir, aniso); colSum += tn * w; wSum += w;
  w = easuWeight(vec2( 1.0,  2.0) - f, edgeDir, gradDir, aniso); colSum += to * w; wSum += w;

  vec3 min4 = min(min(tf, tg), min(tj, tk));
  vec3 max4 = max(max(tf, tg), max(tj, tk));
  return clamp(colSum / max(wSum, 1e-4), min4, max4);
}

// Perceptual YCbCr color distance for xBRZ edge rules.
float yuvDist(vec3 a, vec3 b) {
  vec3 d = abs(a - b);
  float dy = 0.299 * d.r + 0.587 * d.g + 0.114 * d.b;
  float du = 0.169 * d.r + 0.331 * d.g + 0.500 * d.b;
  float dv = 0.500 * d.r + 0.419 * d.g + 0.081 * d.b;
  return 4.0 * dy + 1.0 * du + 1.2 * dv;
}

// Edge-Directed xBRZ / ScaleFX contour reconstruction (45-deg and 26.5-deg diagonal rules).
vec3 sampleXbrz(vec2 uv) {
  vec2 sz = vec2(u_srcSize);
  vec2 p = uv * sz;
  ivec2 ip = ivec2(floor(p));
  vec2 fp = fract(p) - 0.5;
  int sx = fp.x >= 0.0 ? 1 : -1;
  int sy = fp.y >= 0.0 ? 1 : -1;
  float qx = abs(fp.x);
  float qy = abs(fp.y);

  vec3 E  = fetchSrc(ip);
  vec3 F  = fetchSrc(ip + ivec2( sx,  0));
  vec3 H  = fetchSrc(ip + ivec2(  0, sy));
  vec3 I  = fetchSrc(ip + ivec2( sx, sy));
  vec3 D  = fetchSrc(ip + ivec2(-sx,  0));
  vec3 B  = fetchSrc(ip + ivec2(  0,-sy));
  vec3 C  = fetchSrc(ip + ivec2( sx,-sy));
  vec3 G  = fetchSrc(ip + ivec2(-sx, sy));
  vec3 F4 = fetchSrc(ip + ivec2(2 * sx, 0));
  vec3 H5 = fetchSrc(ip + ivec2(0, 2 * sy));
  vec3 I4 = fetchSrc(ip + ivec2(2 * sx, sy));
  vec3 I5 = fetchSrc(ip + ivec2(sx, 2 * sy));

  float dEF = yuvDist(E, F);
  float dEH = yuvDist(E, H);
  float dFH = yuvDist(F, H);

  vec2 pxInSrc = sz / max(u_srSize, vec2(1.0));
  float aa = clamp(max(pxInSrc.x, pxInSrc.y) * 0.75, 0.06, 0.35);

  float wd1 = yuvDist(E, C) + yuvDist(E, G) + yuvDist(I, H5) + yuvDist(I, F4) + 4.0 * dFH;
  float wd2 = yuvDist(H, D) + yuvDist(F, B) + yuvDist(H, I5) + yuvDist(F, I4) + 4.0 * yuvDist(E, I);

  if (wd1 < wd2 && dEF > 0.025 && dEH > 0.025 && dFH < min(dEF, dEH) * 1.15) {
    vec3 cornerCol = (dEF <= dEH) ? F : H;
    float dFG = yuvDist(F, G);
    float dHC = yuvDist(H, C);
    bool shallow = (2.0 * dFG <= dHC) && (yuvDist(E, G) > 0.04) && (yuvDist(D, G) > 0.04);
    bool steep   = (2.0 * dHC <= dFG) && (yuvDist(E, C) > 0.04) && (yuvDist(B, C) > 0.04);

    float sd;
    if (shallow && !steep) {
      sd = (0.5 * qx + qy - 0.5) * 0.894427;
    } else if (steep && !shallow) {
      sd = (qx + 0.5 * qy - 0.5) * 0.894427;
    } else {
      sd = (qx + qy - 0.5) * 0.707107;
    }

    float edgeStrength = clamp((wd2 - wd1) / max(wd2 + 0.05, 0.05), 0.0, 1.0);
    float cov = smoothstep(-aa, aa, sd) * smoothstep(0.05, 0.35, edgeStrength);
    return mix(E, cornerCol, cov);
  }

  // Crisp C0-continuous pixel-edge AA on straight borders.
  float fx = smoothstep(0.5 - aa, 0.5, qx) * 0.5;
  float fy = smoothstep(0.5 - aa, 0.5, qy) * 0.5;
  return mix(mix(E, F, fx), mix(H, I, fx), fy);
}

// 5-tap Catmull-Rom history reprojection prevents bilinear softening during pans.
vec3 sampleHistoryCR5(vec2 uv) {
  vec2 sz = max(u_srSize, vec2(1.0));
  vec2 inv = 1.0 / sz;
  vec2 pos = uv * sz;
  vec2 tc1 = floor(pos - 0.5) + 0.5;
  vec2 f = pos - tc1;
  vec2 f2 = f * f;
  vec2 f3 = f2 * f;

  vec2 w0 = f2 - 0.5 * (f3 + f);
  vec2 w1 = 1.5 * f3 - 2.5 * f2 + 1.0;
  vec2 w3 = 0.5 * (f3 - f2);
  vec2 w2 = 1.0 - w0 - w1 - w3;

  vec2 w12 = w1 + w2;
  vec2 tc0 = (tc1 - 1.0) * inv;
  vec2 tc3 = (tc1 + 2.0) * inv;
  vec2 tc12 = (tc1 + w2 / max(w12, vec2(1e-5))) * inv;

  vec3 s0 = texture(u_prevSrTex, vec2(tc12.x, tc0.y)).rgb;
  vec3 s1 = texture(u_prevSrTex, vec2(tc0.x,  tc12.y)).rgb;
  vec3 s2 = texture(u_prevSrTex, vec2(tc12.x, tc12.y)).rgb;
  vec3 s3 = texture(u_prevSrTex, vec2(tc3.x,  tc12.y)).rgb;
  vec3 s4 = texture(u_prevSrTex, vec2(tc12.x, tc3.y)).rgb;

  float sw0 = w12.x * w0.y;
  float sw1 = w0.x  * w12.y;
  float sw2 = w12.x * w12.y;
  float sw3 = w3.x  * w12.y;
  float sw4 = w12.x * w3.y;
  vec3 cr = (s0 * sw0 + s1 * sw1 + s2 * sw2 + s3 * sw3 + s4 * sw4) / max(sw0 + sw1 + sw2 + sw3 + sw4, 1e-5);
  vec3 mn = min(min(min(s0, s1), min(s3, s4)), s2);
  vec3 mx = max(max(max(s0, s1), max(s3, s4)), s2);
  return clamp(cr, mn, mx);
}

vec3 rgbToYCoCg(vec3 c) {
  float Co = c.r - c.b;
  float tmp = c.b + 0.5 * Co;
  float Cg = c.g - tmp;
  float Y = tmp + 0.5 * Cg;
  return vec3(Y, Co, Cg);
}

vec3 yCoCgToRgb(vec3 ycc) {
  float tmp = ycc.x - 0.5 * ycc.z;
  float g = ycc.z + tmp;
  float b = tmp - 0.5 * ycc.y;
  float r = b + ycc.y;
  return clamp(vec3(r, g, b), 0.0, 1.0);
}

vec3 clipAabb(vec3 aabbMin, vec3 aabbMax, vec3 hist) {
  vec3 pClip = 0.5 * (aabbMax + aabbMin);
  vec3 eClip = 0.5 * (aabbMax - aabbMin) + vec3(1e-4);
  vec3 vClip = hist - pClip;
  vec3 aUnit = abs(vClip / eClip);
  float maUnit = max(aUnit.x, max(aUnit.y, aUnit.z));
  if (maUnit > 1.0) return pClip + vClip / maUnit;
  return hist;
}

void main() {
  vec2 uv = v_uv;
  if (uv.y >= HUD_Y) {
    o_color = vec4(clamp(sampleHudCrisp(uv), 0.0, 1.0), 1.0);
    return;
  }

  vec3 currSpatial = (u_mode == 3) ? sampleXbrz(uv) : sampleEasu(uv);
  if (u_hasHistory == 0) {
    o_color = vec4(clamp(currSpatial, 0.0, 1.0), 1.0);
    return;
  }

  // Reproject previous super-resolved history via smoothed optical flow.
  vec4 fPacked = texture(u_flowTex, uv);
  vec2 flowTexels = decodeFlow(fPacked.rg);
  float flowConf = fPacked.b;
  float flowMag = fPacked.a;
  vec2 histUv = uv + flowTexels / vec2(u_srcSize);

  bool validHist = histUv.x >= 0.0 && histUv.x <= 1.0 && histUv.y >= 0.0 && histUv.y < HUD_Y;
  if (!validHist) {
    o_color = vec4(clamp(currSpatial, 0.0, 1.0), 1.0);
    return;
  }

  // Compute local 3x3 YCoCg variance bounding box (mean +/- 1.25 * stddev intersected with min/max).
  ivec2 ic = clamp(ivec2(floor(uv * vec2(u_srcSize))), ivec2(0), u_srcSize - ivec2(1));
  vec3 m1 = vec3(0.0);
  vec3 m2 = vec3(0.0);
  vec3 boxMin = vec3(1e9);
  vec3 boxMax = vec3(-1e9);
  for (int dy = -1; dy <= 1; dy++) {
    for (int dx = -1; dx <= 1; dx++) {
      vec3 ycc = rgbToYCoCg(fetchSrc(ic + ivec2(dx, dy)));
      m1 += ycc;
      m2 += ycc * ycc;
      boxMin = min(boxMin, ycc);
      boxMax = max(boxMax, ycc);
    }
  }
  vec3 mean = m1 / 9.0;
  vec3 stddev = sqrt(max(m2 / 9.0 - mean * mean, vec3(0.0)));
  vec3 currYcc = rgbToYCoCg(currSpatial);
  vec3 vMin = min(currYcc, max(boxMin, mean - 1.25 * stddev));
  vec3 vMax = max(currYcc, min(boxMax, mean + 1.25 * stddev));

  vec3 histRgb = sampleHistoryCR5(histUv);
  vec3 histYcc = rgbToYCoCg(histRgb);
  vec3 clippedYcc = clipAabb(vMin, vMax, histYcc);
  vec3 historyClamped = yCoCgToRgb(clippedYcc);

  // Adaptive temporal feedback: ~0.78 history weight on stable/slow edges, ~0.18 on fast disocclusions.
  float motionFactor = 1.0 - smoothstep(0.05, 0.55, flowMag);
  float confFactor = smoothstep(0.15, 0.85, flowConf);
  float histWeight = mix(0.18, 0.78, confFactor * (0.45 + 0.55 * motionFactor));
  float clipPenalty = 1.0 - smoothstep(0.08, 0.35, length(histYcc - clippedYcc));
  histWeight *= (0.25 + 0.75 * clipPenalty);

  float feedback = 1.0 - histWeight;
  vec3 accumulated = mix(historyClamped, currSpatial, feedback);
  o_color = vec4(clamp(accumulated, 0.0, 1.0), 1.0);
}
`;

// Pass 4: Fast 60/120/240 Hz Presentation + FSR 3 Optical Flow Interpolation + FidelityFX RCAS.
export const FRAGMENT_SHADER = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;

in vec2 v_uv;
out vec4 o_color;

uniform sampler2D u_prevTex;
uniform sampler2D u_currTex;
uniform sampler2D u_prevSrTex;
uniform sampler2D u_currSrTex;
uniform sampler2D u_flowTex;
uniform ivec2 u_prevSize;
uniform ivec2 u_currSize;
uniform vec2 u_srSize;
uniform vec2 u_outSize;
uniform float u_alpha;
uniform float u_liveYawUv;
uniform int u_upscale;
uniform int u_frameGen;
uniform float u_split;

const float HUD_Y = 0.84;
const float DIVIDER_PX = 2.0;
const float MAX_FLOW = 8.0;
const float FLOW_ZERO = 128.0 / 255.0;
const float FLOW_SCALE = 127.0 / 255.0;

vec2 decodeFlow(vec2 rg) {
  return ((rg - FLOW_ZERO) / FLOW_SCALE) * MAX_FLOW;
}

vec3 sampleNearest(sampler2D tex, ivec2 size, vec2 uv) {
  ivec2 p = clamp(ivec2(floor(uv * vec2(size))), ivec2(0), size - ivec2(1));
  return texelFetch(tex, p, 0).rgb;
}

vec3 samplePrevSource(vec2 uv) {
  if (u_upscale == 0) return sampleNearest(u_prevTex, u_prevSize, uv);
  if (u_upscale == 1) return texture(u_prevTex, uv).rgb;
  return texture(u_prevSrTex, uv).rgb;
}

vec3 sampleCurrSource(vec2 uv) {
  if (u_upscale == 0) return sampleNearest(u_currTex, u_currSize, uv);
  if (u_upscale == 1) return texture(u_currTex, uv).rgb;
  return texture(u_currSrTex, uv).rgb;
}

// FidelityFX RCAS (Robust Contrast-Adaptive Sharpening) evaluated once at display resolution.
vec3 applyRcas(vec3 center, sampler2D tex, vec2 uvPos) {
  vec2 stepUv = 1.0 / max(u_srSize, vec2(1.0));
  vec2 maxUv = vec2(1.0, HUD_Y - stepUv.y * 0.5);
  vec3 N = texture(tex, clamp(uvPos + vec2(0.0, -stepUv.y), vec2(0.0), maxUv)).rgb;
  vec3 S = texture(tex, clamp(uvPos + vec2(0.0,  stepUv.y), vec2(0.0), maxUv)).rgb;
  vec3 E = texture(tex, clamp(uvPos + vec2( stepUv.x, 0.0), vec2(0.0), maxUv)).rgb;
  vec3 W = texture(tex, clamp(uvPos + vec2(-stepUv.x, 0.0), vec2(0.0), maxUv)).rgb;
  vec3 mn = min(min(min(N, S), min(E, W)), center);
  vec3 mx = max(max(max(N, S), max(E, W)), center);
  vec3 amp = sqrt(clamp(min(mn, 1.0 - mx) / max(mx, vec3(1e-4)), 0.0, 1.0));
  const float SHARP = -0.18;
  vec3 w = amp * SHARP;
  vec3 rcas = (center + w * (N + S + E + W)) / (1.0 + 4.0 * w);
  return clamp(rcas, max(vec3(0.0), mn - vec3(0.02)), min(vec3(1.0), mx + vec3(0.02)));
}

void main() {
  vec2 uv = v_uv;
  bool hud = uv.y >= HUD_Y;
  vec2 maxSceneUv = vec2(1.0, HUD_Y - 1e-4);
  vec2 uvq = uv;
  if (u_frameGen == 3 && !hud) {
    uvq = clamp(uv + vec2(u_liveYawUv, 0.0), vec2(0.0), maxSceneUv);
  }

  vec3 result;
  if (hud) {
    result = sampleCurrSource(uv);
  } else if (u_frameGen == 0) {
    vec3 curr = sampleCurrSource(uvq);
    result = (u_upscale >= 2) ? applyRcas(curr, u_currSrTex, uvq) : curr;
  } else if (u_frameGen == 1) {
    vec3 p = samplePrevSource(uvq);
    vec3 c = sampleCurrSource(uvq);
    result = mix(p, c, u_alpha);
    if (u_upscale >= 2) {
      vec3 dom = (u_alpha >= 0.5) ? c : p;
      vec3 detail = ((u_alpha >= 0.5) ? applyRcas(dom, u_currSrTex, uvq) : applyRcas(dom, u_prevSrTex, uvq)) - dom;
      result += detail * 0.65;
    }
  } else {
    // FSR 3 Bidirectional Optical Flow Frame Interpolation (+ live yaw when u_frameGen == 3).
    vec4 fPacked = texture(u_flowTex, uvq);
    vec2 flowUv = decodeFlow(fPacked.rg) / vec2(u_currSize);
    float flowConf = fPacked.b;

    vec2 uvPrev = clamp(uvq + flowUv * u_alpha, vec2(0.0), maxSceneUv);
    vec2 uvCurr = clamp(uvq - flowUv * (1.0 - u_alpha), vec2(0.0), maxSceneUv);

    vec3 wp = samplePrevSource(uvPrev);
    vec3 wc = sampleCurrSource(uvCurr);
    vec3 warped = mix(wp, wc, u_alpha);

    vec3 p0 = samplePrevSource(uvq);
    vec3 c0 = sampleCurrSource(uvq);
    vec3 temporalFallback = mix(p0, c0, u_alpha);

    float colorGate = 1.0 - smoothstep(0.08, 0.28, length(wp - wc));
    float confGate = smoothstep(0.12, 0.60, flowConf);
    float gate = colorGate * confGate;
    result = mix(temporalFallback, warped, gate);

    if (u_upscale >= 2) {
      vec3 dom = (u_alpha >= 0.5) ? wc : wp;
      vec3 rcasDom = (u_alpha >= 0.5) ? applyRcas(dom, u_currSrTex, uvCurr) : applyRcas(dom, u_prevSrTex, uvPrev);
      result += (rcasDom - dom) * (0.35 + 0.65 * gate);
    }
  }

  if (u_split > 0.0) {
    if (uv.x < u_split) result = sampleNearest(u_currTex, u_currSize, uv);
    if (abs(gl_FragCoord.x - u_split * u_outSize.x) < DIVIDER_PX * 0.5) result = vec3(1.0);
  }
  o_color = vec4(clamp(result, 0.0, 1.0), 1.0);
}
`;

function validFrame(frame) {
  const w = frame?.width;
  const h = frame?.height;
  if (!Number.isInteger(w) || !Number.isInteger(h) || w < 1 || h < 1) throw new Error('Invalid frame size');
  if (!frame.indices || frame.indices.length !== w * h) throw new Error('Invalid index length');
  if (!frame.palette || frame.palette.length !== PALETTE_LEN) throw new Error('Invalid palette length');
}

function checkOptions(options) {
  const out = {};
  if (options.upscale !== undefined) {
    if (!ALL_UPSCALE_MODES.includes(options.upscale)) throw new Error(`Unknown upscale mode ${options.upscale}`);
    out.upscale = options.upscale;
  }
  if (options.frameGen !== undefined) {
    if (!FRAMEGEN_MODES.includes(options.frameGen)) throw new Error(`Unknown frameGen mode ${options.frameGen}`);
    out.frameGen = options.frameGen;
  }
  if (options.compareSplit !== undefined) {
    const v = Number(options.compareSplit);
    out.compareSplit = Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : 0;
  }
  return out;
}

function compileShader(gl, type, source) {
  const shader = gl.createShader(type);
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(shader);
    gl.deleteShader(shader);
    throw new Error(`Shader compile failed: ${log}`);
  }
  return shader;
}

function createProgram(gl, vertSrc, fragSrc, uniformNames) {
  const vs = compileShader(gl, gl.VERTEX_SHADER, vertSrc);
  let fs = null;
  const program = gl.createProgram();
  try {
    fs = compileShader(gl, gl.FRAGMENT_SHADER, fragSrc);
    gl.attachShader(program, vs);
    gl.attachShader(program, fs);
    gl.bindAttribLocation(program, 0, 'a_pos');
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      throw new Error(`Link failed: ${gl.getProgramInfoLog(program)}`);
    }
    const u = {};
    for (const n of uniformNames) u[n] = gl.getUniformLocation(program, n);
    return { program, u };
  } catch (err) {
    gl.deleteProgram(program);
    throw err;
  } finally {
    gl.deleteShader(vs);
    if (fs) gl.deleteShader(fs);
  }
}

function createLinearTexture(gl) {
  const tex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  return tex;
}

function createFboTarget(gl, initialRgba) {
  const tex = createLinearTexture(gl);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(initialRgba));
  const fbo = gl.createFramebuffer();
  gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
  const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  if (status !== gl.FRAMEBUFFER_COMPLETE) {
    gl.deleteFramebuffer(fbo);
    gl.deleteTexture(tex);
    throw new Error(`FBO incomplete: 0x${status.toString(16)}`);
  }
  return { fbo, tex, w: 1, h: 1 };
}

function resizeFboTarget(gl, target, w, h, clearColor) {
  if (target.w === w && target.h === h) return false;
  gl.bindTexture(gl.TEXTURE_2D, target.tex);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
  gl.bindFramebuffer(gl.FRAMEBUFFER, target.fbo);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, target.tex, 0);
  if (clearColor) {
    gl.viewport(0, 0, w, h);
    gl.clearColor(clearColor[0], clearColor[1], clearColor[2], clearColor[3]);
    gl.clear(gl.COLOR_BUFFER_BIT);
  }
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  target.w = w;
  target.h = h;
  return true;
}

function clearFboTarget(gl, target, clearColor) {
  gl.bindFramebuffer(gl.FRAMEBUFFER, target.fbo);
  gl.viewport(0, 0, target.w, target.h);
  gl.clearColor(clearColor[0], clearColor[1], clearColor[2], clearColor[3]);
  gl.clear(gl.COLOR_BUFFER_BIT);
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
}

function initWebGL(canvas) {
  let gl = null;
  try {
    gl = canvas.getContext('webgl2', { antialias: false, alpha: false, premultipliedAlpha: false, preserveDrawingBuffer: false });
  } catch {
    gl = null;
  }
  if (!gl) return null;

  const createdPrograms = [];
  const createdTextures = [];
  const createdFbos = [];
  let vao = null;
  let buffer = null;

  try {
    const flowProg = createProgram(gl, FBO_VERTEX_SHADER, FLOW_SHADER, [
      'u_prevTex', 'u_currTex', 'u_size', 'u_yawUv',
    ]);
    createdPrograms.push(flowProg.program);

    const smoothProg = createProgram(gl, FBO_VERTEX_SHADER, FLOW_SMOOTH_SHADER, [
      'u_flowTex', 'u_currTex', 'u_size',
    ]);
    createdPrograms.push(smoothProg.program);

    const srProg = createProgram(gl, FBO_VERTEX_SHADER, UPSCALER_TAAU_SHADER, [
      'u_currTex', 'u_prevSrTex', 'u_flowTex', 'u_srcSize', 'u_srSize', 'u_mode', 'u_hasHistory',
    ]);
    createdPrograms.push(srProg.program);

    const presentProg = createProgram(gl, VERTEX_SHADER, FRAGMENT_SHADER, [
      'u_prevTex', 'u_currTex', 'u_prevSrTex', 'u_currSrTex', 'u_flowTex',
      'u_prevSize', 'u_currSize', 'u_srSize', 'u_outSize',
      'u_alpha', 'u_liveYawUv', 'u_upscale', 'u_frameGen', 'u_split',
    ]);
    createdPrograms.push(presentProg.program);

    // Static texture unit assignments per program.
    gl.useProgram(flowProg.program);
    gl.uniform1i(flowProg.u.u_prevTex, 0);
    gl.uniform1i(flowProg.u.u_currTex, 1);

    gl.useProgram(smoothProg.program);
    gl.uniform1i(smoothProg.u.u_flowTex, 0);
    gl.uniform1i(smoothProg.u.u_currTex, 1);

    gl.useProgram(srProg.program);
    gl.uniform1i(srProg.u.u_currTex, 0);
    gl.uniform1i(srProg.u.u_prevSrTex, 1);
    gl.uniform1i(srProg.u.u_flowTex, 2);

    gl.useProgram(presentProg.program);
    gl.uniform1i(presentProg.u.u_prevTex, 0);
    gl.uniform1i(presentProg.u.u_currTex, 1);
    gl.uniform1i(presentProg.u.u_prevSrTex, 2);
    gl.uniform1i(presentProg.u.u_currSrTex, 3);
    gl.uniform1i(presentProg.u.u_flowTex, 4);

    vao = gl.createVertexArray();
    buffer = gl.createBuffer();
    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

    // Source ping-pong RGBA8 textures (initialized to 1x1 so all bindings stay texture-complete).
    const slots = [0, 1].map(() => {
      const tex = createLinearTexture(gl);
      createdTextures.push(tex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([0, 0, 0, 255]));
      return { tex, w: 0, h: 0 };
    });

    const flowA = createFboTarget(gl, [FLOW_ZERO_U8, FLOW_ZERO_U8, 255, 0]);
    createdFbos.push(flowA.fbo);
    createdTextures.push(flowA.tex);

    const flowB = createFboTarget(gl, [FLOW_ZERO_U8, FLOW_ZERO_U8, 255, 0]);
    createdFbos.push(flowB.fbo);
    createdTextures.push(flowB.tex);

    const srSlots = [0, 1].map(() => {
      const t = createFboTarget(gl, [0, 0, 0, 255]);
      createdFbos.push(t.fbo);
      createdTextures.push(t.tex);
      t.w = 0;
      t.h = 0;
      return t;
    });

    gl.bindTexture(gl.TEXTURE_2D, null);
    return { gl, flowProg, smoothProg, srProg, presentProg, vao, buffer, slots, flowA, flowB, srSlots };
  } catch (error) {
    for (const f of createdFbos) gl.deleteFramebuffer(f);
    for (const t of createdTextures) gl.deleteTexture(t);
    if (buffer) gl.deleteBuffer(buffer);
    if (vao) gl.deleteVertexArray(vao);
    for (const p of createdPrograms) gl.deleteProgram(p);
    if (typeof console !== 'undefined') console.warn('WebGL2 unavailable, using Canvas2D fallback:', error.message);
    return null;
  }
}

function makeSurface(w, h) {
  if (typeof OffscreenCanvas === 'function') {
    try { return new OffscreenCanvas(w, h); } catch { /* fall through */ }
  }
  const doc = typeof document === 'undefined' ? null : document;
  if (doc && typeof doc.createElement === 'function') {
    const s = doc.createElement('canvas');
    s.width = w;
    s.height = h;
    return s;
  }
  return null;
}

export function createGpuRenderer(canvas) {
  const options = { upscale: 'cas', frameGen: 'motion', compareSplit: 0 };
  let liveYawUv = 0;
  // meta[i]: { w, h, arrivedMs, yawUv, seq, image?, surface? }
  const meta = [null, null];
  let currIdx = null;
  let prevIdx = null;
  let srCurrIdx = null;
  let srPrevIdx = null;
  let srValid = false;
  let srDirty = false;
  let disposed = false;
  let rgbaScratch = null;
  const gpu = initWebGL(canvas);
  const ctx2d = gpu ? null : canvas.getContext('2d', { alpha: false });
  const backend = gpu ? 'webgl2' : (ctx2d ? 'canvas2d' : 'none');

  function isSrMode(mode) {
    return mode === 'cas' || mode === 'xbrz';
  }

  function targetSrSize() {
    const cw = Math.max(1, canvas.width | 0);
    const ch = Math.max(1, canvas.height | 0);
    const scale = Math.min(1, SR_MAX_W / cw, SR_MAX_H / ch);
    return [Math.max(1, Math.round(cw * scale)), Math.max(1, Math.round(ch * scale))];
  }

  function unpackRGBA(frame) {
    const len = frame.width * frame.height * 4;
    if (!rgbaScratch || rgbaScratch.length !== len) rgbaScratch = new Uint8Array(len);
    const idx = frame.indices;
    const pal = frame.palette;
    const out = rgbaScratch;
    for (let i = 0, d = 0, n = idx.length; i < n; i++, d += 4) {
      const c = idx[i] * 3;
      out[d] = pal[c];
      out[d + 1] = pal[c + 1];
      out[d + 2] = pal[c + 2];
      out[d + 3] = 255;
    }
    return out;
  }

  function uploadGL(i, frame) {
    const { gl, slots } = gpu;
    const s = slots[i];
    const rgba = unpackRGBA(frame);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
    gl.bindTexture(gl.TEXTURE_2D, s.tex);
    if (s.w === frame.width && s.h === frame.height) {
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, frame.width, frame.height, gl.RGBA, gl.UNSIGNED_BYTE, rgba);
    } else {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, frame.width, frame.height, 0, gl.RGBA, gl.UNSIGNED_BYTE, rgba);
      s.w = frame.width;
      s.h = frame.height;
    }
  }

  // Runs Pass 1 (Optical Flow) + Pass 2 (Bilateral Flow Smoothing) at source resolution.
  function runFlowPasses(prevSlotIdx, currSlotIdx, w, h, yawUv) {
    const { gl, flowProg, smoothProg, vao, slots, flowA, flowB } = gpu;
    resizeFboTarget(gl, flowA, w, h, FLOW_CLEAR);
    resizeFboTarget(gl, flowB, w, h, FLOW_CLEAR);

    gl.bindVertexArray(vao);

    // Pass 1: Optical flow -> flowA
    gl.bindFramebuffer(gl.FRAMEBUFFER, flowA.fbo);
    gl.viewport(0, 0, w, h);
    gl.useProgram(flowProg.program);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, slots[prevSlotIdx].tex);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, slots[currSlotIdx].tex);
    gl.uniform2i(flowProg.u.u_size, w, h);
    gl.uniform1f(flowProg.u.u_yawUv, yawUv);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

    // Pass 2: Edge-aware bilateral flow smoothing -> flowB
    gl.bindFramebuffer(gl.FRAMEBUFFER, flowB.fbo);
    gl.viewport(0, 0, w, h);
    gl.useProgram(smoothProg.program);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, flowA.tex);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, slots[currSlotIdx].tex);
    gl.uniform2i(smoothProg.u.u_size, w, h);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  }

  function ensureSrBuffers() {
    const { gl, srSlots } = gpu;
    const [srW, srH] = targetSrSize();
    const r0 = resizeFboTarget(gl, srSlots[0], srW, srH, [0, 0, 0, 1]);
    const r1 = resizeFboTarget(gl, srSlots[1], srW, srH, [0, 0, 0, 1]);
    if (r0 || r1) {
      srPrevIdx = null;
      srCurrIdx = null;
      srValid = false;
      srDirty = true;
    }
    return [srW, srH];
  }

  // Runs Pass 3 (EASU / xBRZ + TAAU) into srSlots[targetSrIdx].
  // Always binds the opposite slot (1 - targetSrIdx) as u_prevSrTex to prevent any FBO feedback loop.
  function runSrPass(srcSlotIdx, targetSrIdx, hasHistory) {
    const { gl, srProg, vao, slots, flowB, srSlots } = gpu;
    const m = meta[srcSlotIdx];
    const dst = srSlots[targetSrIdx];
    const histIdx = targetSrIdx === 0 ? 1 : 0;
    const modeId = ALL_UPSCALE_MODES.indexOf(options.upscale);

    gl.bindVertexArray(vao);
    gl.bindFramebuffer(gl.FRAMEBUFFER, dst.fbo);
    gl.viewport(0, 0, dst.w, dst.h);
    gl.useProgram(srProg.program);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, slots[srcSlotIdx].tex);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, srSlots[histIdx].tex);
    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_2D, flowB.tex);
    gl.uniform2i(srProg.u.u_srcSize, m.w, m.h);
    gl.uniform2f(srProg.u.u_srSize, dst.w, dst.h);
    gl.uniform1i(srProg.u.u_mode, modeId);
    gl.uniform1i(srProg.u.u_hasHistory, hasHistory ? 1 : 0);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  }

  function rebuildSrFromCurrent(hasPrev) {
    ensureSrBuffers();
    if (hasPrev) {
      runSrPass(prevIdx, 0, false);
      runSrPass(currIdx, 1, true);
      srPrevIdx = 0;
      srCurrIdx = 1;
    } else {
      runSrPass(currIdx, 0, false);
      srPrevIdx = null;
      srCurrIdx = 0;
    }
    srValid = true;
    srDirty = false;
  }

  function fallbackPrepare(m, frame) {
    m.image = ctx2d.createImageData(frame.width, frame.height);
    m.image.data.set(unpackRGBA(frame));
    m.surface = makeSurface(frame.width, frame.height);
    if (m.surface) m.surface.getContext('2d').putImageData(m.image, 0, 0);
  }

  function fallbackRender(cur, prev, effective, alpha) {
    const W = canvas.width;
    const H = canvas.height;
    const c = ctx2d;
    if (!cur.surface) {
      c.putImageData(cur.image, 0, 0);
      return;
    }
    c.imageSmoothingEnabled = options.upscale !== 'nearest';
    c.globalAlpha = 1;
    if (effective !== 'off' && prev && prev.surface && alpha < 1) {
      c.drawImage(prev.surface, 0, 0, W, H);
      c.globalAlpha = alpha;
    }
    c.drawImage(cur.surface, 0, 0, W, H);
    c.globalAlpha = 1;
    if (options.compareSplit > 0) {
      const split = options.compareSplit * W;
      c.save();
      c.beginPath();
      c.rect(0, 0, split, H);
      c.clip();
      c.imageSmoothingEnabled = false;
      c.drawImage(cur.surface, 0, 0, W, H);
      c.restore();
      c.fillStyle = '#ffffff';
      c.fillRect(split - 1, 0, 2, H);
    }
  }

  return {
    backend,
    pushFrame(frame, nowMs = 0) {
      if (disposed) throw new Error('Renderer disposed');
      validFrame(frame);
      const target = currIdx === 0 ? 1 : 0;
      const m = {
        w: frame.width,
        h: frame.height,
        arrivedMs: nowMs,
        yawUv: yawUvShift(frame.yawDelta ?? 0),
        seq: frame.seq,
      };
      if (gpu) uploadGL(target, frame);
      else fallbackPrepare(m, frame);
      meta[target] = m;
      prevIdx = currIdx;
      currIdx = target;

      if (gpu) {
        const hasPrev = prevIdx !== null && meta[prevIdx] && meta[prevIdx].w === m.w && meta[prevIdx].h === m.h;
        if (hasPrev) {
          runFlowPasses(prevIdx, currIdx, m.w, m.h, m.yawUv);
        } else {
          resizeFboTarget(gpu.gl, gpu.flowA, m.w, m.h, FLOW_CLEAR);
          if (!resizeFboTarget(gpu.gl, gpu.flowB, m.w, m.h, FLOW_CLEAR)) {
            clearFboTarget(gpu.gl, gpu.flowB, FLOW_CLEAR);
          }
          srValid = false;
        }

        if (isSrMode(options.upscale)) {
          ensureSrBuffers();
          if (!srValid || srDirty || srCurrIdx === null || !hasPrev) {
            if (hasPrev) {
              rebuildSrFromCurrent(true);
            } else {
              const nextSr = srCurrIdx === 0 ? 1 : 0;
              runSrPass(currIdx, nextSr, false);
              srPrevIdx = null;
              srCurrIdx = nextSr;
              srValid = true;
              srDirty = false;
            }
          } else {
            const nextSr = srCurrIdx === 0 ? 1 : 0;
            runSrPass(currIdx, nextSr, true);
            srPrevIdx = srCurrIdx;
            srCurrIdx = nextSr;
          }
        } else {
          srValid = false;
        }
      }
    },
    setOptions(next = {}) {
      const validated = checkOptions(next);
      const prevUpscale = options.upscale;
      Object.assign(options, validated);
      if (validated.upscale !== undefined && validated.upscale !== prevUpscale) {
        if (isSrMode(validated.upscale)) {
          srDirty = true;
          srValid = false;
        } else {
          srValid = false;
        }
      }
    },
    setLiveYaw(dxPixels) {
      liveYawUv = Number.isFinite(dxPixels) ? yawUvLive(dxPixels) : 0;
    },
    render(nowMs = 0) {
      const empty = { presented: false, generated: false, backend, width: 0, height: 0 };
      if (disposed || backend === 'none' || currIdx === null) return empty;
      const cur = meta[currIdx];
      const hasPrev = prevIdx !== null && meta[prevIdx] && meta[prevIdx].w === cur.w && meta[prevIdx].h === cur.h;
      const effective = hasPrev ? options.frameGen : 'off';
      const alpha = Math.max(0, Math.min(1, (nowMs - cur.arrivedMs) / FRAME_INTERVAL_MS));
      const generated = effective !== 'off';
      if (!gpu) {
        fallbackRender(cur, hasPrev ? meta[prevIdx] : null, effective, alpha);
        return { presented: true, generated, backend, width: cur.w, height: cur.h };
      }

      if (isSrMode(options.upscale)) {
        ensureSrBuffers();
        if (srDirty || !srValid || srCurrIdx === null) {
          rebuildSrFromCurrent(hasPrev);
        }
      }

      const { gl, presentProg, vao, slots, srSlots, flowB } = gpu;
      const pi = hasPrev ? prevIdx : currIdx;
      const srCi = srCurrIdx !== null ? srCurrIdx : 0;
      const srPi = (hasPrev && srPrevIdx !== null) ? srPrevIdx : srCi;
      const pm = meta[pi];
      const srTexObj = srSlots[srCi];

      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(0, 0, canvas.width, canvas.height);
      gl.useProgram(presentProg.program);
      gl.bindVertexArray(vao);

      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, slots[pi].tex);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, slots[currIdx].tex);
      gl.activeTexture(gl.TEXTURE2);
      gl.bindTexture(gl.TEXTURE_2D, srSlots[srPi].tex);
      gl.activeTexture(gl.TEXTURE3);
      gl.bindTexture(gl.TEXTURE_2D, srSlots[srCi].tex);
      gl.activeTexture(gl.TEXTURE4);
      gl.bindTexture(gl.TEXTURE_2D, flowB.tex);

      gl.uniform2i(presentProg.u.u_prevSize, pm.w, pm.h);
      gl.uniform2i(presentProg.u.u_currSize, cur.w, cur.h);
      gl.uniform2f(presentProg.u.u_srSize, Math.max(1, srTexObj.w), Math.max(1, srTexObj.h));
      gl.uniform2f(presentProg.u.u_outSize, canvas.width, canvas.height);
      gl.uniform1f(presentProg.u.u_alpha, alpha);
      gl.uniform1f(presentProg.u.u_liveYawUv, effective === 'extrapolate' ? liveYawUv : 0);
      gl.uniform1i(presentProg.u.u_upscale, ALL_UPSCALE_MODES.indexOf(options.upscale));
      gl.uniform1i(presentProg.u.u_frameGen, FRAMEGEN_MODES.indexOf(effective));
      gl.uniform1f(presentProg.u.u_split, options.compareSplit);

      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      return { presented: true, generated, backend, width: cur.w, height: cur.h };
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      if (gpu) {
        const { gl, flowProg, smoothProg, srProg, presentProg, vao, buffer, slots, flowA, flowB, srSlots } = gpu;
        for (const s of slots) gl.deleteTexture(s.tex);
        gl.deleteFramebuffer(flowA.fbo);
        gl.deleteTexture(flowA.tex);
        gl.deleteFramebuffer(flowB.fbo);
        gl.deleteTexture(flowB.tex);
        for (const s of srSlots) {
          gl.deleteFramebuffer(s.fbo);
          gl.deleteTexture(s.tex);
        }
        gl.deleteBuffer(buffer);
        gl.deleteVertexArray(vao);
        gl.deleteProgram(flowProg.program);
        gl.deleteProgram(smoothProg.program);
        gl.deleteProgram(srProg.program);
        gl.deleteProgram(presentProg.program);
      }
      meta[0] = null;
      meta[1] = null;
      rgbaScratch = null;
    },
  };
}
