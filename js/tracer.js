/*
 * Image → SVG Studio — tracing engine
 *
 * Pipeline:
 *   1. optional blur (denoise)
 *   2. colour quantization (exact palette for flat images, k-means++ in CIELAB otherwise)
 *   3. speckle removal (small connected regions merged into their dominant neighbour)
 *   4. per-colour contour tracing on the pixel-edge grid (outer contours + holes)
 *   5. corner detection, smoothing and curve fitting (Schneider cubic Bézier fitting),
 *      straight-line polygons (Ramer–Douglas–Peucker) or exact pixel outlines
 *
 * Works both inside a Web Worker (importScripts) and on the main thread.
 */
(function (global) {
  'use strict';

  /* ------------------------------------------------------------------ */
  /* Colour helpers                                                      */
  /* ------------------------------------------------------------------ */

  const LIN = new Float64Array(256);
  for (let i = 0; i < 256; i++) {
    const c = i / 255;
    LIN[i] = c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  }
  function labF(t) { return t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116; }
  function rgbToLab(r, g, b, out, o) {
    const R = LIN[r], G = LIN[g], B = LIN[b];
    const x = labF((R * 0.4124564 + G * 0.3575761 + B * 0.1804375) / 0.95047);
    const y = labF(R * 0.2126729 + G * 0.7151522 + B * 0.0721750);
    const z = labF((R * 0.0193339 + G * 0.1191920 + B * 0.9503041) / 1.08883);
    out[o] = 116 * y - 16;
    out[o + 1] = 500 * (x - y);
    out[o + 2] = 200 * (y - z);
  }

  function mulberry32(a) {
    return function () {
      a |= 0; a = (a + 0x6D2B79F5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  /* ------------------------------------------------------------------ */
  /* Blur (two-pass box blur ≈ gaussian), alpha preserved                */
  /* ------------------------------------------------------------------ */

  function blurPass(src, dst, w, h, r, horizontal) {
    const len = horizontal ? w : h;
    const lines = horizontal ? h : w;
    const step = horizontal ? 4 : w * 4;
    const div = 2 * r + 1;
    for (let l = 0; l < lines; l++) {
      const base = horizontal ? l * w * 4 : l * 4;
      for (let c = 0; c < 3; c++) {
        let sum = 0;
        for (let i = -r; i <= r; i++) {
          const k = Math.min(len - 1, Math.max(0, i));
          sum += src[base + k * step + c];
        }
        for (let i = 0; i < len; i++) {
          dst[base + i * step + c] = sum / div;
          const add = Math.min(len - 1, i + r + 1);
          const rem = Math.max(0, i - r);
          sum += src[base + add * step + c] - src[base + rem * step + c];
        }
      }
      for (let i = 0; i < len; i++) dst[base + i * step + 3] = src[base + i * step + 3];
    }
  }

  function blur(data, w, h, r) {
    r = Math.round(r);
    if (r <= 0) return data;
    const a = new Uint8ClampedArray(data);
    const b = new Uint8ClampedArray(data.length);
    for (let it = 0; it < 2; it++) {
      blurPass(a, b, w, h, r, true);
      blurPass(b, a, w, h, r, false);
    }
    return a;
  }

  /* ------------------------------------------------------------------ */
  /* Quantization                                                        */
  /* ------------------------------------------------------------------ */

  // Returns { labels: Uint8Array (255 = transparent), palette: [{r,g,b}] }
  function quantize(data, w, h, opts) {
    const n = w * h;
    const k = Math.max(2, Math.min(64, opts.colors | 0));
    const aT = opts.alphaThreshold;
    const labels = new Uint8Array(n).fill(255);
    const rng = mulberry32(opts.seed || 12345);

    // Exact palette shortcut: flat images with <= k distinct colours
    const uniq = new Map();
    let opaque = 0;
    for (let i = 0; i < n; i++) {
      const o = i * 4;
      if (data[o + 3] < aT) continue;
      opaque++;
      if (uniq.size <= k) {
        const key = (data[o] << 16) | (data[o + 1] << 8) | data[o + 2];
        if (!uniq.has(key)) uniq.set(key, uniq.size);
      }
    }
    if (opaque === 0) return { labels, palette: [] };

    if (uniq.size <= k) {
      const palette = [];
      for (const key of uniq.keys()) palette.push({ r: (key >> 16) & 255, g: (key >> 8) & 255, b: key & 255 });
      for (let i = 0; i < n; i++) {
        const o = i * 4;
        if (data[o + 3] < aT) continue;
        labels[i] = uniq.get((data[o] << 16) | (data[o + 1] << 8) | data[o + 2]);
      }
      return { labels, palette };
    }

    // ---- sample pixels
    const maxS = 50000;
    let sIdx;
    if (opaque <= maxS) {
      sIdx = new Int32Array(opaque);
      let j = 0;
      for (let i = 0; i < n; i++) if (data[i * 4 + 3] >= aT) sIdx[j++] = i;
    } else {
      sIdx = new Int32Array(maxS);
      let j = 0, guard = 0;
      while (j < maxS && guard < maxS * 50) {
        const p = (rng() * n) | 0;
        guard++;
        if (data[p * 4 + 3] >= aT) sIdx[j++] = p;
      }
      sIdx = sIdx.subarray(0, j);
    }
    const ns = sIdx.length;
    const S = new Float64Array(ns * 3);
    for (let j = 0; j < ns; j++) {
      const o = sIdx[j] * 4;
      rgbToLab(data[o], data[o + 1], data[o + 2], S, j * 3);
    }

    // ---- k-means++ init
    const C = new Float64Array(k * 3);
    let first = (rng() * ns) | 0;
    C[0] = S[first * 3]; C[1] = S[first * 3 + 1]; C[2] = S[first * 3 + 2];
    const D = new Float64Array(ns).fill(Infinity);
    for (let c = 1; c < k; c++) {
      const px = C[(c - 1) * 3], py = C[(c - 1) * 3 + 1], pz = C[(c - 1) * 3 + 2];
      let sum = 0;
      for (let j = 0; j < ns; j++) {
        const dx = S[j * 3] - px, dy = S[j * 3 + 1] - py, dz = S[j * 3 + 2] - pz;
        const d = dx * dx + dy * dy + dz * dz;
        if (d < D[j]) D[j] = d;
        sum += D[j];
      }
      let pick = 0;
      if (sum > 0) {
        let r = rng() * sum;
        for (pick = 0; pick < ns - 1; pick++) { r -= D[pick]; if (r <= 0) break; }
      }
      C[c * 3] = S[pick * 3]; C[c * 3 + 1] = S[pick * 3 + 1]; C[c * 3 + 2] = S[pick * 3 + 2];
    }

    // ---- Lloyd iterations
    const sums = new Float64Array(k * 3);
    const cnt = new Float64Array(k);
    for (let it = 0; it < 20; it++) {
      sums.fill(0); cnt.fill(0);
      for (let j = 0; j < ns; j++) {
        const x = S[j * 3], y = S[j * 3 + 1], z = S[j * 3 + 2];
        let best = 0, bd = Infinity;
        for (let c = 0; c < k; c++) {
          const dx = x - C[c * 3], dy = y - C[c * 3 + 1], dz = z - C[c * 3 + 2];
          const d = dx * dx + dy * dy + dz * dz;
          if (d < bd) { bd = d; best = c; }
        }
        sums[best * 3] += x; sums[best * 3 + 1] += y; sums[best * 3 + 2] += z; cnt[best]++;
      }
      let moved = 0;
      for (let c = 0; c < k; c++) {
        if (!cnt[c]) continue;
        const nx = sums[c * 3] / cnt[c], ny = sums[c * 3 + 1] / cnt[c], nz = sums[c * 3 + 2] / cnt[c];
        const dx = nx - C[c * 3], dy = ny - C[c * 3 + 1], dz = nz - C[c * 3 + 2];
        moved = Math.max(moved, dx * dx + dy * dy + dz * dz);
        C[c * 3] = nx; C[c * 3 + 1] = ny; C[c * 3 + 2] = nz;
      }
      if (moved < 0.02) break;
    }

    // ---- assign every pixel; palette colour = mean RGB of members
    const rs = new Float64Array(k), gs = new Float64Array(k), bs = new Float64Array(k), counts = new Float64Array(k);
    let cache = new Map();
    const lab = new Float64Array(3);
    for (let i = 0; i < n; i++) {
      const o = i * 4;
      if (data[o + 3] < aT) continue;
      const r = data[o], g = data[o + 1], b = data[o + 2];
      const key = (r << 16) | (g << 8) | b;
      let l = cache.get(key);
      if (l === undefined) {
        rgbToLab(r, g, b, lab, 0);
        let bd = Infinity; l = 0;
        for (let c = 0; c < k; c++) {
          const dx = lab[0] - C[c * 3], dy = lab[1] - C[c * 3 + 1], dz = lab[2] - C[c * 3 + 2];
          const d = dx * dx + dy * dy + dz * dz;
          if (d < bd) { bd = d; l = c; }
        }
        if (cache.size > 300000) cache = new Map();
        cache.set(key, l);
      }
      labels[i] = l;
      rs[l] += r; gs[l] += g; bs[l] += b; counts[l]++;
    }
    const palette = [];
    for (let c = 0; c < k; c++) {
      palette.push(counts[c]
        ? { r: Math.round(rs[c] / counts[c]), g: Math.round(gs[c] / counts[c]), b: Math.round(bs[c] / counts[c]) }
        : null);
    }
    return { labels, palette };
  }

  /* ------------------------------------------------------------------ */
  /* Anti-alias cleanup                                                  */
  /* ------------------------------------------------------------------ */

  // Anti-aliased edges produce thin bands of "in-between" colors (e.g. pink
  // between white text and a red background). A pixel whose palette color lies
  // on the line between two different neighbouring colors is reassigned to the
  // nearer of the two. Bands >= 3 px wide are untouched, so real details stay.
  function cleanAntialias(labels, w, h, palette, passes, radius) {
    const R = Math.max(1, Math.min(4, radius | 0));
    const K = palette.length;
    if (K < 3) return;
    const L = new Float64Array(K * 3);
    for (let c = 0; c < K; c++) if (palette[c]) rgbToLab(palette[c].r, palette[c].g, palette[c].b, L, c * 3);
    const memo = new Int8Array(K * K * K); // 0 = unknown, -1 = no, 1 = choose a, 2 = choose b
    function between(c, a, b) {
      const key = (c * K + a) * K + b;
      if (memo[key]) return memo[key];
      let res = -1;
      if (palette[c] && palette[a] && palette[b]) {
        const ax = L[a * 3], ay = L[a * 3 + 1], az = L[a * 3 + 2];
        const ux = L[b * 3] - ax, uy = L[b * 3 + 1] - ay, uz = L[b * 3 + 2] - az;
        const l2 = ux * ux + uy * uy + uz * uz;
        if (l2 > 144) {
          const cx = L[c * 3] - ax, cy = L[c * 3 + 1] - ay, cz = L[c * 3 + 2] - az;
          const t = (cx * ux + cy * uy + cz * uz) / l2;
          if (t > 0.03 && t < 0.97) {
            const dx = cx - t * ux, dy = cy - t * uy, dz = cz - t * uz;
            const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
            if (d <= Math.max(5, 0.3 * Math.sqrt(l2))) res = t < 0.5 ? 1 : 2;
          }
        }
      }
      memo[key] = res;
      return res;
    }
    const nb = new Int32Array(16);
    for (let pass = 0; pass < passes; pass++) {
      const src = labels.slice();
      let changed = 0;
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const p = y * w + x;
          const c = src[p];
          if (c === 255) continue;
          let m = 0;
          for (let dy = -R; dy <= R; dy++) {
            const yy = y + dy;
            if (yy < 0 || yy >= h) continue;
            for (let dx = -R; dx <= R; dx++) {
              const xx = x + dx;
              if ((!dx && !dy) || xx < 0 || xx >= w) continue;
              const l = src[yy * w + xx];
              if (l === c || l === 255) continue;
              let dup = false;
              for (let k = 0; k < m; k++) if (nb[k] === l) { dup = true; break; }
              if (!dup && m < 16) nb[m++] = l;
            }
          }
          if (m < 2) continue;
          let target = -1;
          for (let i = 0; i < m && target < 0; i++) {
            for (let j = i + 1; j < m; j++) {
              const r = between(c, nb[i], nb[j]);
              if (r > 0) { target = r === 1 ? nb[i] : nb[j]; break; }
            }
          }
          if (target >= 0) { labels[p] = target; changed++; }
        }
      }
      if (!changed) break;
    }
  }

  /* ------------------------------------------------------------------ */
  /* Speckle removal                                                     */
  /* ------------------------------------------------------------------ */

  function removeSpeckles(labels, w, h, minArea) {
    if (minArea <= 1) return;
    const n = w * h;
    const comp = new Int32Array(n);
    const order = new Int32Array(n);
    const nbCount = new Int32Array(256);
    for (let pass = 0; pass < 2; pass++) {
      comp.fill(-1);
      let pos = 0, compId = 0, changed = 0;
      for (let s = 0; s < n; s++) {
        if (comp[s] !== -1) continue;
        const lab = labels[s];
        const start = pos;
        comp[s] = compId; order[pos++] = s;
        let read = start;
        while (read < pos) {
          const p = order[read++];
          const x = p % w;
          if (x > 0 && comp[p - 1] === -1 && labels[p - 1] === lab) { comp[p - 1] = compId; order[pos++] = p - 1; }
          if (x < w - 1 && comp[p + 1] === -1 && labels[p + 1] === lab) { comp[p + 1] = compId; order[pos++] = p + 1; }
          if (p >= w && comp[p - w] === -1 && labels[p - w] === lab) { comp[p - w] = compId; order[pos++] = p - w; }
          if (p < n - w && comp[p + w] === -1 && labels[p + w] === lab) { comp[p + w] = compId; order[pos++] = p + w; }
        }
        const size = pos - start;
        if (size < minArea) {
          // find dominant neighbouring label
          const touched = [];
          for (let q = start; q < pos; q++) {
            const p = order[q];
            const x = p % w;
            const nbs = [x > 0 ? p - 1 : -1, x < w - 1 ? p + 1 : -1, p >= w ? p - w : -1, p < n - w ? p + w : -1];
            for (let t = 0; t < 4; t++) {
              const nb = nbs[t];
              if (nb < 0) continue;
              const nl = labels[nb];
              if (nl === lab) continue;
              if (nbCount[nl] === 0) touched.push(nl);
              nbCount[nl]++;
            }
          }
          let best = -1, bc = 0;
          for (const t of touched) {
            if (nbCount[t] > bc) { bc = nbCount[t]; best = t; }
            nbCount[t] = 0;
          }
          if (best >= 0) {
            for (let q = start; q < pos; q++) labels[order[q]] = best;
            changed++;
          }
        }
        compId++;
      }
      if (!changed) break;
    }
  }

  /* ------------------------------------------------------------------ */
  /* Contour tracing on the pixel-edge grid                              */
  /* ------------------------------------------------------------------ */

  // Directions: 0=E 1=S 2=W 3=N. Edges are oriented with the filled side on
  // the right, so outer contours run clockwise (screen space) and holes run
  // counter-clockwise — perfect for the nonzero fill rule.
  const DX = [1, 0, -1, 0], DY = [0, 1, 0, -1];

  function traceMask(mask, w, h) {
    const W = w + 1, H = h + 1;
    const out = new Uint8Array(W * H);
    for (let y = 0; y <= h; y++) {
      for (let x = 0; x < w; x++) {
        const a = y > 0 ? mask[(y - 1) * w + x] : 0;
        const b = y < h ? mask[y * w + x] : 0;
        if (b && !a) out[y * W + x] |= 1;
        else if (a && !b) out[y * W + x + 1] |= 4;
      }
    }
    for (let y = 0; y < h; y++) {
      for (let x = 0; x <= w; x++) {
        const l = x > 0 ? mask[y * w + x - 1] : 0;
        const r = x < w ? mask[y * w + x] : 0;
        if (l && !r) out[y * W + x] |= 2;
        else if (r && !l) out[(y + 1) * W + x] |= 8;
      }
    }
    const orig = out.slice();
    const loops = [];
    for (let v = 0; v < W * H; v++) {
      while (out[v]) {
        let d = 0;
        while (!(out[v] & (1 << d))) d++;
        const startV = v, startD = d;
        const pts = [];
        let cur = v;
        for (let guard = 0; guard < 4 * W * H; guard++) {
          out[cur] &= ~(1 << d);
          const cx = cur % W, cy = (cur / W) | 0;
          pts.push(cx, cy);
          const nv = (cy + DY[d]) * W + cx + DX[d];
          const o = orig[nv];
          const r = (d + 1) & 3, l = (d + 3) & 3;
          let nd = -1;
          if (o & (1 << r)) nd = r;          // prefer right turn (keeps regions 4-connected)
          else if (o & (1 << d)) nd = d;
          else if (o & (1 << l)) nd = l;
          if (nd < 0) break;
          if (nv === startV && nd === startD) break;
          if (!(out[nv] & (1 << nd))) break;
          cur = nv; d = nd;
        }
        loops.push(pts);
      }
    }
    return loops;
  }

  function loopArea(pts) {
    const n = pts.length >> 1;
    let a = 0;
    for (let i = 0, j = n - 1; i < n; j = i++) a += pts[j * 2] * pts[i * 2 + 1] - pts[i * 2] * pts[j * 2 + 1];
    return a / 2;
  }

  /* ------------------------------------------------------------------ */
  /* Number formatting                                                   */
  /* ------------------------------------------------------------------ */

  function makeFmt(prec) {
    const p = Math.pow(10, prec);
    return function (v) {
      let r = Math.round(v * p) / p;
      if (r === 0) r = 0; // no "-0"
      return String(r);
    };
  }

  /* ------------------------------------------------------------------ */
  /* Exact pixel outlines                                                */
  /* ------------------------------------------------------------------ */

  function pixelPath(pts, fmt) {
    const n = pts.length >> 1;
    const cx = [], cy = [];
    for (let i = 0; i < n; i++) {
      const p = (i + n - 1) % n, q = (i + 1) % n;
      const d1x = pts[i * 2] - pts[p * 2], d1y = pts[i * 2 + 1] - pts[p * 2 + 1];
      const d2x = pts[q * 2] - pts[i * 2], d2y = pts[q * 2 + 1] - pts[i * 2 + 1];
      if (d1x !== d2x || d1y !== d2y) { cx.push(pts[i * 2]); cy.push(pts[i * 2 + 1]); }
    }
    if (!cx.length) return { d: '', nodes: 0 };
    let d = 'M' + fmt(cx[0]) + ' ' + fmt(cy[0]);
    for (let i = 1; i < cx.length; i++) {
      if (cx[i] === cx[i - 1]) d += 'V' + fmt(cy[i]);
      else d += 'H' + fmt(cx[i]);
    }
    return { d: d + 'Z', nodes: cx.length };
  }

  /* ------------------------------------------------------------------ */
  /* Vector math for curve fitting                                       */
  /* ------------------------------------------------------------------ */

  function norm(x, y) {
    const l = Math.hypot(x, y);
    return l > 1e-12 ? [x / l, y / l] : [0, 0];
  }

  function bezPoint(b, t) {
    const mt = 1 - t, a = mt * mt * mt, c1 = 3 * mt * mt * t, c2 = 3 * mt * t * t, d = t * t * t;
    return [a * b[0][0] + c1 * b[1][0] + c2 * b[2][0] + d * b[3][0],
            a * b[0][1] + c1 * b[1][1] + c2 * b[2][1] + d * b[3][1]];
  }
  function bezD1(b, t) {
    const mt = 1 - t, a = 3 * mt * mt, c = 6 * mt * t, d = 3 * t * t;
    return [a * (b[1][0] - b[0][0]) + c * (b[2][0] - b[1][0]) + d * (b[3][0] - b[2][0]),
            a * (b[1][1] - b[0][1]) + c * (b[2][1] - b[1][1]) + d * (b[3][1] - b[2][1])];
  }
  function bezD2(b, t) {
    const a = 6 * (1 - t), c = 6 * t;
    return [a * (b[2][0] - 2 * b[1][0] + b[0][0]) + c * (b[3][0] - 2 * b[2][0] + b[1][0]),
            a * (b[2][1] - 2 * b[1][1] + b[0][1]) + c * (b[3][1] - 2 * b[2][1] + b[1][1])];
  }

  function chordParam(pts) {
    const u = [0];
    for (let i = 1; i < pts.length; i++) u.push(u[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]));
    const L = u[u.length - 1] || 1;
    for (let i = 0; i < u.length; i++) u[i] /= L;
    return u;
  }

  function generateBezier(pts, u, t1, t2) {
    const f = pts[0], l = pts[pts.length - 1];
    let c00 = 0, c01 = 0, c11 = 0, x0 = 0, x1 = 0;
    for (let i = 0; i < pts.length; i++) {
      const t = u[i], mt = 1 - t;
      const b0 = mt * mt * mt, b1 = 3 * mt * mt * t, b2 = 3 * mt * t * t, b3 = t * t * t;
      const a1x = t1[0] * b1, a1y = t1[1] * b1, a2x = t2[0] * b2, a2y = t2[1] * b2;
      c00 += a1x * a1x + a1y * a1y;
      c01 += a1x * a2x + a1y * a2y;
      c11 += a2x * a2x + a2y * a2y;
      const tx = pts[i][0] - (f[0] * (b0 + b1) + l[0] * (b2 + b3));
      const ty = pts[i][1] - (f[1] * (b0 + b1) + l[1] * (b2 + b3));
      x0 += a1x * tx + a1y * ty;
      x1 += a2x * tx + a2y * ty;
    }
    const det = c00 * c11 - c01 * c01;
    let aL = Math.abs(det) > 1e-12 ? (x0 * c11 - x1 * c01) / det : 0;
    let aR = Math.abs(det) > 1e-12 ? (c00 * x1 - c01 * x0) / det : 0;
    const segLen = Math.hypot(l[0] - f[0], l[1] - f[1]);
    const eps = 1e-6 * segLen;
    if (aL < eps || aR < eps || aL > segLen * 2 || aR > segLen * 2) { aL = aR = segLen / 3; }
    return [f, [f[0] + t1[0] * aL, f[1] + t1[1] * aL], [l[0] + t2[0] * aR, l[1] + t2[1] * aR], l];
  }

  function maxError(pts, bez, u) {
    let max = 0, split = (pts.length / 2) | 0;
    for (let i = 1; i < pts.length - 1; i++) {
      const p = bezPoint(bez, u[i]);
      const d = (p[0] - pts[i][0]) ** 2 + (p[1] - pts[i][1]) ** 2;
      if (d >= max) { max = d; split = i; }
    }
    return [max, split];
  }

  function reparam(bez, pts, u) {
    const out = new Array(u.length);
    for (let i = 0; i < u.length; i++) {
      const t = u[i];
      const p = bezPoint(bez, t), d1 = bezD1(bez, t), d2 = bezD2(bez, t);
      const dx = p[0] - pts[i][0], dy = p[1] - pts[i][1];
      const num = dx * d1[0] + dy * d1[1];
      const den = d1[0] * d1[0] + d1[1] * d1[1] + dx * d2[0] + dy * d2[1];
      let nt = Math.abs(den) > 1e-12 ? t - num / den : t;
      out[i] = Math.min(1, Math.max(0, nt));
    }
    return out;
  }

  function fitCubic(pts, t1, t2, err2, out, depth) {
    if (pts.length === 2 || depth > 24) {
      const f = pts[0], l = pts[pts.length - 1];
      const d = Math.hypot(l[0] - f[0], l[1] - f[1]) / 3;
      out.push([f, [f[0] + t1[0] * d, f[1] + t1[1] * d], [l[0] + t2[0] * d, l[1] + t2[1] * d], l]);
      return;
    }
    let u = chordParam(pts);
    let bez = generateBezier(pts, u, t1, t2);
    let [err, split] = maxError(pts, bez, u);
    if (err < err2) { out.push(bez); return; }
    if (err < err2 * 9) {
      for (let i = 0; i < 12; i++) {
        const up = reparam(bez, pts, u);
        bez = generateBezier(pts, up, t1, t2);
        [err, split] = maxError(pts, bez, up);
        if (err < err2) { out.push(bez); return; }
        u = up;
      }
    }
    split = Math.max(1, Math.min(pts.length - 2, split));
    const k = Math.max(1, Math.min(3, split, pts.length - 1 - split));
    const tc = norm(pts[split - k][0] - pts[split + k][0], pts[split - k][1] - pts[split + k][1]);
    fitCubic(pts.slice(0, split + 1), t1, tc, err2, out, depth + 1);
    fitCubic(pts.slice(split), [-tc[0], -tc[1]], t2, err2, out, depth + 1);
  }

  function rdp(pts, tol2, first, last, keep) {
    let max = 0, idx = -1;
    const ax = pts[first][0], ay = pts[first][1], bx = pts[last][0], by = pts[last][1];
    const dx = bx - ax, dy = by - ay, L2 = dx * dx + dy * dy;
    for (let i = first + 1; i < last; i++) {
      let d;
      if (L2 === 0) d = (pts[i][0] - ax) ** 2 + (pts[i][1] - ay) ** 2;
      else {
        const c = (pts[i][0] - ax) * dy - (pts[i][1] - ay) * dx;
        d = c * c / L2;
      }
      if (d > max) { max = d; idx = i; }
    }
    if (max > tol2 && idx > 0) {
      rdp(pts, tol2, first, idx, keep);
      keep.push(idx);
      rdp(pts, tol2, idx, last, keep);
    }
  }

  /* ------------------------------------------------------------------ */
  /* Smooth outlines (curves or straight lines)                          */
  /* ------------------------------------------------------------------ */

  function smoothPath(pts, opts, fmt) {
    const n = pts.length >> 1;
    if (n < 8) return pixelPath(pts, fmt);
    const vx = i => pts[(((i % n) + n) % n) * 2];
    const vy = i => pts[(((i % n) + n) % n) * 2 + 1];

    // --- corner detection on the raw staircase
    const r = Math.max(1, Math.min(3, (n / 4) | 0));
    const thr = opts.cornerAngle * Math.PI / 180;
    const ang = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      const ax = vx(i) - vx(i - r), ay = vy(i) - vy(i - r);
      const bx = vx(i + r) - vx(i), by = vy(i + r) - vy(i);
      ang[i] = Math.abs(Math.atan2(ax * by - ay * bx, ax * bx + ay * by));
    }
    const corner = new Uint8Array(n);
    if (opts.cornerAngle < 180) {
      for (let i = 0; i < n; i++) {
        const a = ang[i];
        if (a < thr) continue;
        let ok = true;
        for (let j = 1; j <= r && ok; j++) {
          if (ang[(i - j + n) % n] >= a) ok = false;
          else if (ang[(i + j) % n] > a) ok = false;
        }
        if (ok) corner[i] = 1;
      }
    }

    // --- point list: edge midpoints, plus the true vertex at corners
    let P = [], C = [];
    for (let i = 0; i < n; i++) {
      if (corner[i]) { P.push([vx(i), vy(i)]); C.push(1); }
      P.push([(vx(i) + vx(i + 1)) / 2, (vy(i) + vy(i + 1)) / 2]); C.push(0);
    }
    const m = P.length;

    // --- light smoothing (corners stay fixed)
    for (let s = 0; s < opts.smoothing; s++) {
      const Q = new Array(m);
      for (let j = 0; j < m; j++) {
        if (C[j]) { Q[j] = P[j]; continue; }
        const a = P[(j - 1 + m) % m], b = P[j], c = P[(j + 1) % m];
        Q[j] = [(a[0] + 2 * b[0] + c[0]) / 4, (a[1] + 2 * b[1] + c[1]) / 4];
      }
      P = Q;
    }

    // --- split into open runs between break points
    let breaks = [];
    for (let j = 0; j < m; j++) if (C[j]) breaks.push(j);
    const smoothBreaks = breaks.length === 0;
    if (smoothBreaks) breaks = [0, (m / 2) | 0];

    const segs = [];
    for (let b = 0; b < breaks.length; b++) {
      const a = breaks[b], e = breaks[(b + 1) % breaks.length];
      const len = ((e - a + m) % m) || m;
      const seg = [];
      for (let k = 0; k <= len; k++) seg.push(P[(a + k) % m]);
      segs.push(seg);
    }

    const tangentAt = (j) => {
      const a = P[(j - 3 + m) % m], c = P[(j + 3) % m];
      return norm(c[0] - a[0], c[1] - a[1]);
    };

    const start = segs[0][0];
    let d = 'M' + fmt(start[0]) + ' ' + fmt(start[1]);
    let nodes = 0;
    const tol = Math.max(0.05, opts.tolerance);

    for (let s = 0; s < segs.length; s++) {
      const seg = segs[s];
      if (opts.mode === 'lines') {
        const keep = [0];
        rdp(seg, tol * tol, 0, seg.length - 1, keep);
        keep.push(seg.length - 1);
        for (let k = 1; k < keep.length; k++) {
          const p = seg[keep[k]];
          if (s === segs.length - 1 && k === keep.length - 1) break; // Z closes the path
          d += 'L' + fmt(p[0]) + ' ' + fmt(p[1]);
          nodes++;
        }
        continue;
      }
      let t1, t2;
      if (smoothBreaks) {
        const a = breaks[s], e = breaks[(s + 1) % breaks.length];
        t1 = tangentAt(a);
        const te = tangentAt(e);
        t2 = [-te[0], -te[1]];
      } else {
        const k = Math.min(3, seg.length - 1);
        const f = seg[0], l = seg[seg.length - 1];
        t1 = norm(seg[k][0] - f[0], seg[k][1] - f[1]);
        t2 = norm(seg[seg.length - 1 - k][0] - l[0], seg[seg.length - 1 - k][1] - l[1]);
      }
      const beziers = [];
      fitCubic(seg, t1, t2, tol * tol, beziers, 0);
      const flat = Math.max(0.05, tol * 0.2);
      for (const bz of beziers) {
        const [p0, p1, p2, p3] = bz;
        const dx = p3[0] - p0[0], dy = p3[1] - p0[1], L = Math.hypot(dx, dy);
        let straight = false;
        if (L > 1e-9) {
          const d1 = Math.abs((p1[0] - p0[0]) * dy - (p1[1] - p0[1]) * dx) / L;
          const d2 = Math.abs((p2[0] - p0[0]) * dy - (p2[1] - p0[1]) * dx) / L;
          straight = d1 < flat && d2 < flat;
        }
        if (straight) {
          if (s === segs.length - 1 && bz === beziers[beziers.length - 1]) { nodes++; continue; } // Z closes the path
          d += 'L' + fmt(p3[0]) + ' ' + fmt(p3[1]);
        }
        else d += 'C' + fmt(p1[0]) + ' ' + fmt(p1[1]) + ' ' + fmt(p2[0]) + ' ' + fmt(p2[1]) + ' ' + fmt(p3[0]) + ' ' + fmt(p3[1]);
        nodes++;
      }
    }
    return { d: d + 'Z', nodes };
  }

  function traceLayer(mask, w, h, opts) {
    const loops = traceMask(mask, w, h);
    const fmt = makeFmt(opts.precision);
    const minA = opts.minArea > 1 ? opts.minArea * 0.5 : 0;
    const parts = [];
    let paths = 0, nodes = 0;
    for (const pts of loops) {
      if (minA && Math.abs(loopArea(pts)) < minA) continue;
      const r = opts.mode === 'pixel' ? pixelPath(pts, fmt) : smoothPath(pts, opts, fmt);
      if (!r.d) continue;
      parts.push(r.d);
      paths++;
      nodes += r.nodes;
    }
    return { d: parts.join(''), paths, nodes };
  }

  /* ------------------------------------------------------------------ */
  /* Engine (keeps quantization between runs so palette edits are fast)  */
  /* ------------------------------------------------------------------ */

  const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());

  class VectorEngine {
    constructor() {
      this.img = null;
      this.quantKey = null;
      this.quantId = 0;
      this.labels = null;
      this.palette = [];
      this.borderLabel = -1;
      this.cache = new Map();
      this.cacheKey = null;
    }

    load(w, h, data) {
      this.img = { w, h, data };
      this.quantKey = null;
      this.cache.clear();
    }

    process(opts, mapping, quantIdHint, progress) {
      if (!this.img) throw new Error('No image loaded');
      const t0 = now();
      const { w, h } = this.img;
      const n = w * h;
      progress = progress || function () {};

      const qk = JSON.stringify([opts.colors, opts.blur, opts.alphaThreshold, opts.minArea, !!opts.antialias, opts.aaRadius || 1, opts.seed || 0]);
      if (qk !== this.quantKey) {
        progress('Smoothing', 0.02);
        const src = blur(this.img.data, w, h, opts.blur);
        progress('Quantizing colors', 0.08);
        const q = quantize(src, w, h, opts);
        if (opts.antialias) {
          progress('Cleaning anti-aliased edges', 0.25);
          cleanAntialias(q.labels, w, h, q.palette, 3, opts.aaRadius || 1);
        }
        progress('Removing speckles', 0.3);
        removeSpeckles(q.labels, w, h, opts.minArea);

        // compact + sort palette by coverage (largest first = bottom layer)
        const K = q.palette.length;
        const counts = new Float64Array(K);
        for (let i = 0; i < n; i++) if (q.labels[i] !== 255) counts[q.labels[i]]++;
        const idx = [];
        for (let c = 0; c < K; c++) if (counts[c] > 0 && q.palette[c]) idx.push(c);
        idx.sort((a, b) => counts[b] - counts[a]);
        const remap = new Uint8Array(256).fill(255);
        idx.forEach((c, i) => { remap[c] = i; });
        for (let i = 0; i < n; i++) q.labels[i] = remap[q.labels[i]];
        this.palette = idx.map(c => ({ r: q.palette[c].r, g: q.palette[c].g, b: q.palette[c].b, count: counts[c] }));
        this.labels = q.labels;

        // most common colour along the border (background guess)
        const bc = new Float64Array(256);
        for (let x = 0; x < w; x++) { bc[this.labels[x]]++; bc[this.labels[(h - 1) * w + x]]++; }
        for (let y = 0; y < h; y++) { bc[this.labels[y * w]]++; bc[this.labels[y * w + w - 1]]++; }
        let best = -1, bv = 0;
        for (let c = 0; c < this.palette.length; c++) if (bc[c] > bv) { bv = bc[c]; best = c; }
        this.borderLabel = best;

        this.quantKey = qk;
        this.quantId++;
        this.cache.clear();
        mapping = null;
      } else if (quantIdHint !== this.quantId) {
        mapping = null;
      }

      const K = this.palette.length;
      const map = new Int16Array(K);
      for (let i = 0; i < K; i++) {
        const v = mapping && mapping[i] != null ? mapping[i] : i;
        map[i] = v >= 0 && v < K ? v : -1;
      }

      // coverage of every target colour after merges/removals
      const tcount = new Float64Array(K);
      for (let i = 0; i < K; i++) if (map[i] >= 0) tcount[map[i]] += this.palette[i].count;
      const order = [];
      for (let i = 0; i < K; i++) if (tcount[i] > 0) order.push(i);
      order.sort((a, b) => tcount[b] - tcount[a] || a - b);
      const rank = new Int16Array(K).fill(-1);
      order.forEach((l, i) => { rank[l] = i; });

      const tk = JSON.stringify([opts.mode, opts.tolerance, opts.cornerAngle, opts.smoothing, opts.precision, opts.minArea]);
      if (tk !== this.cacheKey) { this.cache.clear(); this.cacheKey = tk; }

      const stacked = opts.stacking !== 'cutout';
      const layers = [];
      const mask = new Uint8Array(n);
      const incl = new Uint8Array(256);
      for (let i = 0; i < order.length; i++) {
        const L = order[i];
        incl.fill(0);
        const members = [];
        for (let o = 0; o < K; o++) {
          const t = map[o];
          if (t < 0) continue;
          if (stacked ? rank[t] >= i : t === L) { incl[o] = 1; members.push(o); }
        }
        const sig = members.join(',');
        let res = this.cache.get(sig);
        if (!res) {
          progress('Tracing color ' + (i + 1) + ' / ' + order.length, 0.35 + 0.65 * (i / order.length));
          const labels = this.labels;
          for (let p = 0; p < n; p++) mask[p] = incl[labels[p]];
          res = traceLayer(mask, w, h, opts);
          this.cache.set(sig, res);
        }
        if (res.paths) layers.push({ idx: L, d: res.d, paths: res.paths, nodes: res.nodes });
      }

      return {
        quantId: this.quantId,
        width: w,
        height: h,
        palette: this.palette.map(p => ({ r: p.r, g: p.g, b: p.b, count: p.count })),
        borderLabel: this.borderLabel,
        layers,
        ms: Math.round(now() - t0),
      };
    }
  }

  global.VectorEngine = VectorEngine;
  global.VectorTracer = { quantize, cleanAntialias, removeSpeckles, traceMask, traceLayer, blur };
})(typeof self !== 'undefined' ? self : this);
