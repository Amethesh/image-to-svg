/* Image → SVG Studio — UI */
(() => {
  'use strict';

  const $ = (s, el = document) => el.querySelector(s);
  const $$ = (s, el = document) => Array.from(el.querySelectorAll(s));

  /* ------------------------------------------------------------------ */
  /* Settings                                                            */
  /* ------------------------------------------------------------------ */

  const DEFAULTS = {
    colors: 16, blur: 0, alphaThreshold: 128, antialias: true,
    minArea: 10, maxSize: 1200, upscale: false,
    mode: 'curves', tolerance: 1, cornerAngle: 70, smoothing: 1,
    stacking: 'stacked', strokeWidth: 0, precision: 1,
  };

  const PRESETS = {
    illustration: { antialias: true, colors: 16, blur: 0, minArea: 10, maxSize: 1200, upscale: false, mode: 'curves', tolerance: 1, cornerAngle: 70, smoothing: 1, stacking: 'stacked', strokeWidth: 0 },
    logo: { antialias: true, colors: 8, blur: 0, minArea: 16, maxSize: 1600, upscale: false, mode: 'curves', tolerance: 0.8, cornerAngle: 60, smoothing: 1, stacking: 'stacked', strokeWidth: 0 },
    photo: { antialias: true, colors: 32, blur: 1, minArea: 24, maxSize: 1000, upscale: false, mode: 'curves', tolerance: 1.5, cornerAngle: 100, smoothing: 2, stacking: 'stacked', strokeWidth: 0 },
    poster: { antialias: true, colors: 6, blur: 2, minArea: 40, maxSize: 1000, upscale: false, mode: 'curves', tolerance: 1.6, cornerAngle: 80, smoothing: 2, stacking: 'stacked', strokeWidth: 0 },
    lineart: { antialias: true, colors: 2, blur: 0, minArea: 8, maxSize: 2000, upscale: false, mode: 'curves', tolerance: 0.7, cornerAngle: 60, smoothing: 1, stacking: 'cutout', strokeWidth: 0 },
    geometric: { antialias: true, colors: 12, blur: 1, minArea: 40, maxSize: 900, upscale: false, mode: 'lines', tolerance: 3, cornerAngle: 60, smoothing: 1, stacking: 'stacked', strokeWidth: 0 },
    pixel: { colors: 64, blur: 0, antialias: false, minArea: 0, maxSize: 2400, upscale: false, mode: 'pixel', stacking: 'cutout', strokeWidth: 0 },
  };

  const FORMAT = {
    blur: v => (v ? v + ' px' : 'off'),
    alphaThreshold: v => Math.round(v / 2.55) + '%',
    minArea: v => (v > 1 ? v + ' px²' : 'off'),
    maxSize: v => v + ' px',
    tolerance: v => (+v).toFixed(1) + ' px',
    cornerAngle: v => (v >= 180 ? 'none' : v + '°'),
    smoothing: v => (v ? v + '×' : 'off'),
    strokeWidth: v => (+v ? (+v).toFixed(2) : 'off'),
  };

  function loadOpts() {
    try {
      const saved = JSON.parse(localStorage.getItem('i2s-opts') || '{}');
      return Object.assign({}, DEFAULTS, saved);
    } catch (e) { return Object.assign({}, DEFAULTS); }
  }

  const state = {
    opts: loadOpts(),
    img: null, imgURL: null, name: 'image',
    origW: 0, origH: 0, procW: 0, procH: 0, loadedKey: null,
    result: null, quantId: -1, palette: [], borderLabel: -1,
    adjust: { hue: 0, sat: 0, light: 0, gray: false, invert: false, mono: null },
    view: 'vector', zoom: 1, fit: true, split: 50, outline: false, bg: 'checker',
    busy: false, pending: false, jobId: 0, selected: -1,
  };

  /* ------------------------------------------------------------------ */
  /* Color utilities                                                     */
  /* ------------------------------------------------------------------ */

  const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
  const toHex = (r, g, b) => '#' + [r, g, b].map(v => clamp(Math.round(v), 0, 255).toString(16).padStart(2, '0')).join('');
  function hexToRgb(hex) {
    let h = hex.replace('#', '');
    if (h.length === 3) h = h.split('').map(c => c + c).join('');
    const n = parseInt(h, 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  }
  function normHex(v) {
    v = String(v).trim().toLowerCase();
    if (!v.startsWith('#')) v = '#' + v;
    if (/^#[0-9a-f]{3}$/.test(v)) v = '#' + v.slice(1).split('').map(c => c + c).join('');
    return /^#[0-9a-f]{6}$/.test(v) ? v : null;
  }
  function rgbToHsl(r, g, b) {
    r /= 255; g /= 255; b /= 255;
    const max = Math.max(r, g, b), min = Math.min(r, g, b);
    let h = 0, s = 0;
    const l = (max + min) / 2;
    if (max !== min) {
      const d = max - min;
      s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
      if (max === r) h = (g - b) / d + (g < b ? 6 : 0);
      else if (max === g) h = (b - r) / d + 2;
      else h = (r - g) / d + 4;
      h /= 6;
    }
    return [h, s, l];
  }
  function hslToRgb(h, s, l) {
    if (s === 0) return [l * 255, l * 255, l * 255];
    const hue = (p, q, t) => {
      if (t < 0) t += 1; if (t > 1) t -= 1;
      if (t < 1 / 6) return p + (q - p) * 6 * t;
      if (t < 1 / 2) return q;
      if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
      return p;
    };
    const q = l < 0.5 ? l * (1 + s) : l + s - l * s, p = 2 * l - q;
    return [hue(p, q, h + 1 / 3) * 255, hue(p, q, h) * 255, hue(p, q, h - 1 / 3) * 255];
  }
  function adjusted(hex) {
    const a = state.adjust;
    if (a.mono) return a.mono;
    if (!a.hue && !a.sat && !a.light && !a.gray && !a.invert) return hex;
    let [r, g, b] = hexToRgb(hex);
    if (a.invert) { r = 255 - r; g = 255 - g; b = 255 - b; }
    if (a.gray) { const y = 0.299 * r + 0.587 * g + 0.114 * b; r = g = b = y; }
    let [h, s, l] = rgbToHsl(r, g, b);
    h = (h + a.hue / 360 + 1) % 1;
    s = clamp(s * (1 + a.sat / 100), 0, 1);
    l = a.light >= 0 ? l + (1 - l) * a.light / 100 : l * (1 + a.light / 100);
    return toHex(...hslToRgb(h, s, clamp(l, 0, 1)));
  }
  const rgbDist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

  /* ------------------------------------------------------------------ */
  /* Engine (Web Worker, with main-thread fallback for file://)          */
  /* ------------------------------------------------------------------ */

  let engine = null;

  function makeLocalEngine() {
    const eng = new window.VectorEngine();
    return {
      local: true,
      postMessage(m) {
        setTimeout(() => {
          if (m.type === 'load') { eng.load(m.width, m.height, new Uint8ClampedArray(m.buffer)); return; }
          try {
            const result = eng.process(m.opts, m.mapping, m.quantId, () => {});
            onEngineMessage({ data: { type: 'result', jobId: m.jobId, result } });
          } catch (err) {
            onEngineMessage({ data: { type: 'error', jobId: m.jobId, message: String(err.message || err) } });
          }
        }, 30);
      },
    };
  }

  function initEngine() {
    try {
      const w = new Worker('js/worker.js');
      w.onmessage = onEngineMessage;
      w.onerror = (e) => {
        e.preventDefault && e.preventDefault();
        console.warn('Worker unavailable, falling back to main thread.', e.message || e);
        engine = makeLocalEngine();
        state.loadedKey = null;
        state.busy = false;
        if (state.img) run();
      };
      engine = w;
    } catch (e) {
      engine = makeLocalEngine();
    }
  }

  function onEngineMessage(e) {
    const m = e.data;
    if (m.type === 'progress') {
      if (m.jobId === state.jobId) setBusy(true, m.stage, m.pct);
      return;
    }
    state.busy = false;
    if (m.type === 'error') {
      setBusy(false);
      toast('Vectorization failed: ' + m.message, true);
    } else if (m.type === 'result') {
      applyResult(m.result);
    }
    if (state.pending) { state.pending = false; run(); }
    else setBusy(false);
  }

  /* ------------------------------------------------------------------ */
  /* Image loading                                                       */
  /* ------------------------------------------------------------------ */

  function loadFile(file) {
    if (!file) return;
    if (!/^image\//.test(file.type) && !/\.(png|jpe?g|gif|webp|bmp|svg|ico|avif)$/i.test(file.name)) {
      toast('That file does not look like an image.', true);
      return;
    }
    const url = URL.createObjectURL(file);
    loadImageURL(url, file.name.replace(/\.[^.]+$/, '') || 'image', true);
  }

  function loadImageURL(url, name, revokeOld) {
    const img = new Image();
    img.onload = () => {
      if (state.imgURL && revokeOld && state.imgURL.startsWith('blob:')) URL.revokeObjectURL(state.imgURL);
      state.img = img;
      state.imgURL = url;
      state.name = name;
      state.origW = img.naturalWidth || 512;
      state.origH = img.naturalHeight || 512;
      state.loadedKey = null;
      state.result = null;
      state.fit = true;
      $('#orig-img').src = url;
      $('#dropzone').hidden = true;
      $('#canvas-wrap').hidden = false;
      $('#svg-host').innerHTML = '';
      layoutCanvas();
      run();
    };
    img.onerror = () => toast('Could not read that image.', true);
    img.src = url;
  }

  function prepareImage() {
    const o = state.opts;
    const maxDim = Math.max(state.origW, state.origH);
    let s = o.maxSize / maxDim;
    if (!o.upscale) s = Math.min(1, s);
    s = Math.min(s, 4);
    const w = Math.max(1, Math.round(state.origW * s));
    const h = Math.max(1, Math.round(state.origH * s));
    const smooth = o.mode !== 'pixel';
    const key = [w, h, smooth, state.imgURL].join('|');
    if (key === state.loadedKey) return;
    const c = document.createElement('canvas');
    c.width = w; c.height = h;
    const g = c.getContext('2d', { willReadFrequently: true });
    g.imageSmoothingEnabled = smooth;
    g.imageSmoothingQuality = 'high';
    g.drawImage(state.img, 0, 0, w, h);
    const data = g.getImageData(0, 0, w, h);
    engine.postMessage({ type: 'load', width: w, height: h, buffer: data.data.buffer }, [data.data.buffer]);
    state.procW = w; state.procH = h;
    state.loadedKey = key;
  }

  /* ------------------------------------------------------------------ */
  /* Running                                                             */
  /* ------------------------------------------------------------------ */

  let debounceTimer = 0;
  function schedule(delay = 220) {
    if (!$('#auto-update').checked) return;
    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(run, delay);
  }

  function computeMapping() {
    return state.palette.map((_, i) => resolveTarget(i));
  }
  function resolveTarget(i) {
    let guard = 0;
    while (state.palette[i].merged >= 0 && guard++ < 128) i = state.palette[i].merged;
    return state.palette[i].removed ? -1 : i;
  }

  function run() {
    clearTimeout(debounceTimer);
    if (!state.img || !engine) return;
    if (state.busy) { state.pending = true; return; }
    prepareImage();
    state.busy = true;
    state.jobId++;
    setBusy(true, 'Working…', 0.02);
    const o = state.opts;
    engine.postMessage({
      type: 'process',
      jobId: state.jobId,
      quantId: state.quantId,
      mapping: state.palette.length ? computeMapping() : null,
      opts: {
        colors: +o.colors, blur: +o.blur, alphaThreshold: +o.alphaThreshold, antialias: !!o.antialias, aaRadius: Math.max(1, Math.round(state.procW / state.origW)), minArea: +o.minArea,
        mode: o.mode, tolerance: +o.tolerance, cornerAngle: +o.cornerAngle, smoothing: +o.smoothing,
        stacking: o.stacking, precision: +o.precision,
      },
    });
  }

  function applyResult(res) {
    if (res.quantId !== state.quantId) {
      // New palette. Carry over edits (custom colors / removals) to similar colors.
      // Each edited old color is carried to at most one (its closest) new color.
      const old = state.palette.filter(o => o.color !== o.orig || o.removed);
      state.palette = res.palette.map((p) => {
        const orig = toHex(p.r, p.g, p.b);
        return { orig, color: orig, removed: false, merged: -1, count: p.count };
      });
      const claimed = new Map();
      for (const o of old) {
        let best = -1, bd = 18;
        state.palette.forEach((n, j) => {
          const d = rgbDist(hexToRgb(o.orig), hexToRgb(n.orig));
          if (d < bd) { bd = d; best = j; }
        });
        if (best >= 0 && (!claimed.has(best) || claimed.get(best).d > bd)) claimed.set(best, { o, d: bd });
      }
      for (const [j, { o }] of claimed) {
        state.palette[j].color = o.color;
        state.palette[j].removed = o.removed;
      }
      state.quantId = res.quantId;
      state.borderLabel = res.borderLabel;
      state.selected = -1;
      const carried = state.palette.some(p => p.removed || p.color !== p.orig);
      state.result = res;
      renderPalette();
      // if a removal was carried over, the trace needs the mapping applied
      if (carried && state.palette.some(p => p.removed)) { state.pending = true; state.carryMs = res.ms; }
    } else {
      res.ms += state.carryMs || 0;
      state.carryMs = 0;
      state.result = res;
      renderPalette();
    }
    renderSVG();
    $('#btn-download').disabled = $('#btn-png').disabled = $('#btn-copy').disabled = false;
    $('#btn-remove-bg').disabled = state.borderLabel < 0;
    $('#btn-restore').disabled = false;
  }

  /* ------------------------------------------------------------------ */
  /* SVG output                                                          */
  /* ------------------------------------------------------------------ */

  function buildSVG(preview) {
    const r = state.result;
    if (!r) return '';
    const sw = +state.opts.strokeWidth;
    let s = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${r.width} ${r.height}" width="${state.origW}" height="${state.origH}">`;
    if (!preview) s += '\n';
    for (const L of r.layers) {
      const c = adjusted(state.palette[L.idx].color);
      let attrs = `fill="${c}"`;
      if (sw > 0) attrs += ` stroke="${c}" stroke-width="${sw}" stroke-linejoin="round"`;
      if (preview) attrs += ` data-idx="${L.idx}"`;
      s += `<path ${attrs} d="${L.d}"/>`;
      if (!preview) s += '\n';
    }
    return s + '</svg>' + (preview ? '' : '\n');
  }

  function renderSVG() {
    const host = $('#svg-host');
    host.innerHTML = buildSVG(true);
    applyHighlight();
    updateStats();
  }

  // Fast path for color edits: update fills in place.
  let fillRaf = 0;
  function refreshFills() {
    cancelAnimationFrame(fillRaf);
    fillRaf = requestAnimationFrame(() => {
      const sw = +state.opts.strokeWidth;
      for (const p of $$('#svg-host path')) {
        const c = adjusted(state.palette[+p.dataset.idx].color);
        p.setAttribute('fill', c);
        if (sw > 0) p.setAttribute('stroke', c);
      }
      updateStats();
    });
  }

  let codeTimer = 0;
  function updateStats() {
    const r = state.result;
    if (!r) return;
    let paths = 0, nodes = 0;
    for (const L of r.layers) { paths += L.paths; nodes += L.nodes; }
    const svg = buildSVG(false);
    const kb = new Blob([svg]).size / 1024;
    $('#statusbar').innerHTML =
      `<b>${state.origW}×${state.origH}</b> px · traced at ${r.width}×${r.height} · ` +
      `<b>${r.layers.length}</b> colors · <b>${paths.toLocaleString()}</b> shapes · <b>${nodes.toLocaleString()}</b> segments · ` +
      `<b>${kb < 1024 ? kb.toFixed(1) + ' KB' : (kb / 1024).toFixed(2) + ' MB'}</b> · ${r.ms} ms`;
    clearTimeout(codeTimer);
    codeTimer = setTimeout(() => {
      const ta = $('#svg-code');
      ta.value = svg.length > 400000 ? svg.slice(0, 400000) + '\n<!-- … truncated in preview; use Copy code or Download SVG for the full file -->' : svg;
    }, 150);
  }

  /* ------------------------------------------------------------------ */
  /* Palette panel                                                       */
  /* ------------------------------------------------------------------ */

  function renderPalette() {
    const list = $('#palette-list');
    const P = state.palette;
    if (!P.length) {
      list.innerHTML = '<p class="empty">No opaque colors found.</p>';
      $('#color-count').textContent = '';
      return;
    }
    const total = P.reduce((a, p) => a + p.count, 0) || 1;
    const maxC = Math.max(...P.map(p => p.count));
    const active = P.map((p, i) => i).filter(i => !P[i].removed && P[i].merged < 0);
    $('#color-count').textContent = active.length + (active.length !== P.length ? ' / ' + P.length : '');

    let html = '';
    P.forEach((p, i) => {
      const pct = (p.count / total) * 100;
      const cls = ['swatch-row'];
      if (p.removed) cls.push('removed');
      if (p.merged >= 0) cls.push('merged');
      if (i === state.selected) cls.push('selected');
      const shown = adjusted(p.color);
      let meta = `<span class="cov" style="width:${Math.max(2, (p.count / maxC) * 60)}px"></span>${pct < 0.1 ? '&lt;0.1' : pct.toFixed(1)}%`;
      let actions;
      if (p.removed) {
        meta = 'removed · transparent';
        actions = `<button type="button" class="restore-btn" data-act="restore">Restore</button>`;
      } else if (p.merged >= 0) {
        const t = resolveTarget(i);
        meta = t >= 0 ? `merged into <span class="mini-swatch" style="--c:${adjusted(P[t].color)}"></span> ${P[t].color}` : 'merged (removed)';
        actions = `<button type="button" class="restore-btn" data-act="unmerge">Undo</button>`;
      } else {
        const opts = active.filter(j => j !== i).map(j => `<option value="${j}">${P[j].color}</option>`).join('');
        actions =
          `<select class="merge-sel" data-act="merge" title="Merge this color into another color"${opts ? '' : ' disabled'}><option value="">Merge…</option>${opts}</select>` +
          (p.color !== p.orig ? `<button type="button" class="icon-btn" data-act="reset" title="Reset to original color ${p.orig}">↺</button>` : '') +
          `<button type="button" class="icon-btn remove" data-act="remove" title="Remove this color (make it transparent)">✕</button>`;
      }
      html += `<div class="${cls.join(' ')}" data-idx="${i}">` +
        `<label class="swatch${p.color !== p.orig ? ' changed' : ''}" style="--c:${shown}" title="Change color"><input type="color" value="${p.color}" data-act="pick"${p.removed || p.merged >= 0 ? ' disabled' : ''}></label>` +
        `<div class="row-main"><input class="hex" value="${p.color}" maxlength="7" spellcheck="false" data-act="hex" aria-label="Hex color"${p.removed || p.merged >= 0 ? ' disabled' : ''}>` +
        `<span class="row-meta">${meta}</span></div>` +
        `<div class="row-actions">${actions}</div></div>`;
    });
    list.innerHTML = html;
  }

  function setColor(i, hex, live) {
    state.palette[i].color = hex;
    const row = $(`.swatch-row[data-idx="${i}"]`);
    if (row) {
      const sw = $('.swatch', row);
      sw.style.setProperty('--c', adjusted(hex));
      sw.classList.toggle('changed', hex !== state.palette[i].orig);
      const hx = $('.hex', row);
      if (document.activeElement !== hx) hx.value = hex;
    }
    refreshFills();
    if (!live) renderPalette();
  }

  function structuralChange() {
    renderPalette();
    run();
  }

  function bindPalette() {
    const list = $('#palette-list');
    list.addEventListener('input', (e) => {
      const row = e.target.closest('.swatch-row');
      if (!row) return;
      const i = +row.dataset.idx;
      if (e.target.dataset.act === 'pick') setColor(i, e.target.value, true);
      if (e.target.dataset.act === 'hex') {
        const v = normHex(e.target.value);
        if (v) setColor(i, v, true);
      }
    });
    list.addEventListener('change', (e) => {
      const row = e.target.closest('.swatch-row');
      if (!row) return;
      const i = +row.dataset.idx;
      const act = e.target.dataset.act;
      if (act === 'pick') setColor(i, e.target.value, false);
      else if (act === 'hex') {
        const v = normHex(e.target.value);
        if (v) setColor(i, v, false); else e.target.value = state.palette[i].color;
      } else if (act === 'merge' && e.target.value !== '') {
        state.palette[i].merged = +e.target.value;
        structuralChange();
      }
    });
    list.addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-act]');
      const row = e.target.closest('.swatch-row');
      if (!row) return;
      const i = +row.dataset.idx;
      if (!btn) { select(i, false); return; }
      const p = state.palette[i];
      switch (btn.dataset.act) {
        case 'remove': p.removed = true; structuralChange(); break;
        case 'restore': p.removed = false; structuralChange(); break;
        case 'unmerge': p.merged = -1; structuralChange(); break;
        case 'reset': setColor(i, p.orig, false); break;
      }
    });
    list.addEventListener('mouseover', (e) => {
      const row = e.target.closest('.swatch-row');
      hoverIdx = row ? +row.dataset.idx : -1;
      applyHighlight();
    });
    list.addEventListener('mouseleave', () => { hoverIdx = -1; applyHighlight(); });
    list.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && e.target.dataset.act === 'hex') e.target.blur();
    });

    $('#btn-remove-bg').addEventListener('click', () => {
      const b = state.borderLabel;
      if (b < 0 || !state.palette[b]) return;
      state.palette[b].removed = true;
      state.palette[b].merged = -1;
      structuralChange();
      toast('Background color removed — it is now transparent.');
    });
    $('#btn-restore').addEventListener('click', () => {
      state.palette.forEach(p => { p.removed = false; p.merged = -1; p.color = p.orig; });
      resetAdjust();
      structuralChange();
    });
  }

  let hoverIdx = -1;
  function applyHighlight() {
    const host = $('#svg-host');
    const target = hoverIdx >= 0 ? resolveTarget(hoverIdx) : -1;
    host.classList.toggle('hl', target >= 0);
    for (const p of $$('path', host)) p.classList.toggle('on', +p.dataset.idx === target);
  }

  function select(i, scroll) {
    state.selected = i;
    $$('.swatch-row').forEach(r => r.classList.toggle('selected', +r.dataset.idx === i));
    const row = $(`.swatch-row[data-idx="${i}"]`);
    if (row && scroll) {
      row.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
      row.classList.remove('flash'); void row.offsetWidth; row.classList.add('flash');
    }
  }

  /* ------------------------------------------------------------------ */
  /* Global recolor                                                      */
  /* ------------------------------------------------------------------ */

  function updateAdjustUI() {
    for (const inp of $$('[data-adj]')) {
      inp.value = state.adjust[inp.dataset.adj];
      const v = +inp.value;
      $(`[data-adj-for="${inp.dataset.adj}"]`).textContent = inp.dataset.adj === 'hue' ? v + '°' : (v > 0 ? '+' : '') + v + '%';
    }
    $('#adj-gray').setAttribute('aria-pressed', state.adjust.gray);
    $('#adj-invert').setAttribute('aria-pressed', state.adjust.invert);
    $('#adj-mono').setAttribute('aria-pressed', !!state.adjust.mono);
  }
  function resetAdjust() {
    Object.assign(state.adjust, { hue: 0, sat: 0, light: 0, gray: false, invert: false, mono: null });
    updateAdjustUI();
  }
  function adjustChanged() {
    updateAdjustUI();
    refreshFills();
    for (const row of $$('.swatch-row')) {
      const p = state.palette[+row.dataset.idx];
      $('.swatch', row).style.setProperty('--c', adjusted(p.color));
    }
  }
  function bindAdjust() {
    for (const inp of $$('[data-adj]')) {
      inp.addEventListener('input', () => { state.adjust[inp.dataset.adj] = +inp.value; adjustChanged(); });
    }
    $('#adj-gray').addEventListener('click', () => { state.adjust.gray = !state.adjust.gray; adjustChanged(); });
    $('#adj-invert').addEventListener('click', () => { state.adjust.invert = !state.adjust.invert; adjustChanged(); });
    const mono = $('#adj-mono-color');
    $('#adj-mono').addEventListener('click', () => {
      if (state.adjust.mono) { state.adjust.mono = null; adjustChanged(); return; }
      mono.click();
    });
    mono.addEventListener('input', () => { state.adjust.mono = mono.value; adjustChanged(); });
    $('#adj-reset').addEventListener('click', () => { resetAdjust(); adjustChanged(); });
    updateAdjustUI();
  }

  /* ------------------------------------------------------------------ */
  /* Settings panel                                                      */
  /* ------------------------------------------------------------------ */

  function syncSettingsUI() {
    const o = state.opts;
    for (const el of $$('[data-opt]')) {
      const k = el.dataset.opt;
      if (el.type === 'radio') el.checked = String(o[k]) === el.value;
      else if (el.type === 'checkbox') el.checked = !!o[k];
      else el.value = o[k];
    }
    for (const out of $$('output[data-for]')) {
      const k = out.dataset.for;
      out.textContent = FORMAT[k] ? FORMAT[k](o[k]) : o[k];
    }
    for (const f of $$('[data-show-if]')) {
      const [k, v] = f.dataset.showIf.split('!=');
      f.hidden = String(o[k]) === v;
    }
    for (const b of $$('#presets button')) {
      const p = PRESETS[b.dataset.preset];
      b.classList.toggle('on', Object.keys(p).every(k => String(p[k]) === String(o[k])));
    }
  }

  function saveOpts() {
    try { localStorage.setItem('i2s-opts', JSON.stringify(state.opts)); } catch (e) { /* ignore */ }
  }

  function bindSettings() {
    for (const el of $$('[data-opt]')) {
      const k = el.dataset.opt;
      const handler = (final) => {
        if (el.type === 'radio') { if (!el.checked) return; state.opts[k] = el.value; }
        else if (el.type === 'checkbox') state.opts[k] = el.checked;
        else state.opts[k] = +el.value;
        syncSettingsUI();
        saveOpts();
        if (k === 'strokeWidth') { renderSVG(); return; }
        schedule(final ? 60 : 300);
      };
      el.addEventListener('input', () => handler(false));
      el.addEventListener('change', () => handler(true));
    }
    $('#presets').addEventListener('click', (e) => {
      const b = e.target.closest('button[data-preset]');
      if (!b) return;
      Object.assign(state.opts, PRESETS[b.dataset.preset]);
      syncSettingsUI(); saveOpts();
      schedule(30);
    });
    $('#btn-run').addEventListener('click', run);
    $('#auto-update').addEventListener('change', (e) => { if (e.target.checked) schedule(30); });
    $('#btn-reset-settings').addEventListener('click', () => {
      state.opts = Object.assign({}, DEFAULTS);
      syncSettingsUI(); saveOpts(); schedule(30);
    });
    syncSettingsUI();
  }

  /* ------------------------------------------------------------------ */
  /* Stage: view modes, zoom, split compare, picking                     */
  /* ------------------------------------------------------------------ */

  function layoutCanvas() {
    if (!state.img) return;
    const vp = $('#viewport');
    if (state.fit) {
      const z = Math.min((vp.clientWidth - 48) / state.origW, (vp.clientHeight - 48) / state.origH);
      state.zoom = clamp(z, 0.02, 64);
    }
    const wrap = $('#canvas-wrap');
    wrap.style.width = Math.max(1, Math.round(state.origW * state.zoom)) + 'px';
    wrap.style.height = Math.max(1, Math.round(state.origH * state.zoom)) + 'px';
    wrap.classList.toggle('pixelated', state.zoom >= 3);
    $('#zoom-label').textContent = Math.round(state.zoom * 100) + '%';
  }

  function setZoom(z, anchor) {
    const vp = $('#viewport');
    const old = state.zoom;
    z = clamp(z, 0.02, 64);
    state.fit = false;
    // keep the point under the cursor stable
    const ax = anchor ? anchor.x : vp.clientWidth / 2, ay = anchor ? anchor.y : vp.clientHeight / 2;
    const cx = (vp.scrollLeft + ax), cy = (vp.scrollTop + ay);
    state.zoom = z;
    layoutCanvas();
    vp.scrollLeft = cx * (z / old) - ax;
    vp.scrollTop = cy * (z / old) - ay;
  }

  function setView(v) {
    state.view = v;
    const wrap = $('#canvas-wrap');
    wrap.classList.remove('view-vector', 'view-split', 'view-original');
    wrap.classList.add('view-' + v);
    $$('#view-mode button').forEach(b => b.classList.toggle('on', b.dataset.view === v));
    updateSplit();
  }
  function updateSplit() {
    const img = $('#orig-img');
    img.style.clipPath = state.view === 'split' ? `inset(0 ${100 - state.split}% 0 0)` : '';
    $('#split-handle').style.left = state.split + '%';
  }

  function bindStage() {
    $$('#view-mode button').forEach(b => b.addEventListener('click', () => setView(b.dataset.view)));
    $$('#bg-mode button').forEach(b => b.addEventListener('click', () => {
      state.bg = b.dataset.bg;
      $$('#bg-mode button').forEach(x => x.classList.toggle('on', x === b));
      const vp = $('#viewport');
      vp.classList.remove('bg-checker', 'bg-light', 'bg-dark');
      vp.classList.add('bg-' + state.bg);
    }));
    $('#btn-outline').addEventListener('click', (e) => {
      state.outline = !state.outline;
      e.currentTarget.setAttribute('aria-pressed', state.outline);
      $('#svg-host').classList.toggle('outline', state.outline);
    });
    $('#zoom-in').addEventListener('click', () => setZoom(state.zoom * 1.25));
    $('#zoom-out').addEventListener('click', () => setZoom(state.zoom / 1.25));
    $('#zoom-label').addEventListener('click', () => { state.fit = true; layoutCanvas(); });
    $('#viewport').addEventListener('wheel', (e) => {
      if (!state.img || !(e.ctrlKey || e.metaKey)) return;
      e.preventDefault();
      const r = $('#viewport').getBoundingClientRect();
      setZoom(state.zoom * Math.exp(-e.deltaY * 0.0015), { x: e.clientX - r.left, y: e.clientY - r.top });
    }, { passive: false });
    window.addEventListener('resize', () => { if (state.fit) layoutCanvas(); });

    const wrap = $('#canvas-wrap');
    let dragging = false;
    const splitAt = (e) => {
      const r = wrap.getBoundingClientRect();
      state.split = clamp(((e.clientX - r.left) / r.width) * 100, 0, 100);
      updateSplit();
    };
    wrap.addEventListener('pointerdown', (e) => {
      if (state.view === 'split') { dragging = true; wrap.setPointerCapture(e.pointerId); splitAt(e); }
    });
    wrap.addEventListener('pointermove', (e) => { if (dragging) splitAt(e); });
    wrap.addEventListener('pointerup', () => { dragging = false; });

    // click a shape -> select its color in the palette
    $('#svg-host').addEventListener('click', (e) => {
      if (state.view !== 'vector') return;
      const p = e.target.closest('path[data-idx]');
      if (!p) return;
      select(+p.dataset.idx, true);
    });
    setView('vector');
  }

  /* ------------------------------------------------------------------ */
  /* Input: file, drag & drop, paste, sample                             */
  /* ------------------------------------------------------------------ */

  function bindInput() {
    $('#file-input').addEventListener('change', (e) => { loadFile(e.target.files[0]); e.target.value = ''; });
    let depth = 0;
    window.addEventListener('dragenter', (e) => {
      if (!e.dataTransfer || !Array.from(e.dataTransfer.types).includes('Files')) return;
      depth++; document.body.classList.add('dragging');
    });
    window.addEventListener('dragleave', () => { depth = Math.max(0, depth - 1); if (!depth) document.body.classList.remove('dragging'); });
    window.addEventListener('dragover', (e) => e.preventDefault());
    window.addEventListener('drop', (e) => {
      e.preventDefault(); depth = 0; document.body.classList.remove('dragging');
      const f = e.dataTransfer && e.dataTransfer.files[0];
      if (f) loadFile(f);
    });
    window.addEventListener('paste', (e) => {
      const items = e.clipboardData ? Array.from(e.clipboardData.items) : [];
      const it = items.find(i => i.type.startsWith('image/'));
      if (it) { const f = it.getAsFile(); if (f) loadFile(new File([f], 'pasted.' + (f.type.split('/')[1] || 'png'), { type: f.type })); }
    });
    const sample = () => loadImageURL(makeSample(), 'sample', true);
    $('#btn-sample').addEventListener('click', sample);
    $('#btn-sample-2').addEventListener('click', sample);
  }

  function makeSample() {
    const c = document.createElement('canvas');
    c.width = 900; c.height = 600;
    const g = c.getContext('2d');
    const sky = g.createLinearGradient(0, 0, 0, 600);
    sky.addColorStop(0, '#2b1b54'); sky.addColorStop(0.45, '#e2557a'); sky.addColorStop(0.75, '#ffb470');
    g.fillStyle = sky; g.fillRect(0, 0, 900, 600);
    g.fillStyle = '#ffe08a'; g.beginPath(); g.arc(610, 300, 110, 0, Math.PI * 2); g.fill();
    g.fillStyle = '#fff4c9'; g.beginPath(); g.arc(610, 300, 70, 0, Math.PI * 2); g.fill();
    const mountains = [
      ['#5a2a6b', [[0, 420], [140, 250], [260, 380], [400, 210], [560, 400], [700, 280], [900, 430], [900, 600], [0, 600]]],
      ['#34184a', [[0, 480], [180, 340], [330, 470], [520, 330], [700, 480], [820, 400], [900, 450], [900, 600], [0, 600]]],
    ];
    for (const [col, pts] of mountains) {
      g.fillStyle = col; g.beginPath();
      pts.forEach(([x, y], i) => (i ? g.lineTo(x, y) : g.moveTo(x, y)));
      g.closePath(); g.fill();
    }
    g.fillStyle = '#1b0f2b'; g.fillRect(0, 520, 900, 80);
    g.fillStyle = '#1b0f2b';
    for (let i = 0; i < 9; i++) {
      const x = 40 + i * 105 + (i % 2) * 20, h = 70 + (i * 37) % 60;
      g.beginPath(); g.moveTo(x, 525); g.lineTo(x + 26, 525 - h); g.lineTo(x + 52, 525); g.closePath(); g.fill();
    }
    g.strokeStyle = '#1b0f2b'; g.lineWidth = 5; g.lineCap = 'round';
    for (const [x, y, s] of [[180, 150, 1], [230, 120, 0.8], [270, 165, 0.6]]) {
      g.beginPath(); g.moveTo(x - 20 * s, y); g.quadraticCurveTo(x - 10 * s, y - 14 * s, x, y);
      g.quadraticCurveTo(x + 10 * s, y - 14 * s, x + 20 * s, y); g.stroke();
    }
    g.fillStyle = '#ffffff'; g.font = 'bold 64px system-ui, sans-serif'; g.textAlign = 'left';
    g.fillText('SVG', 40, 90);
    return c.toDataURL('image/png');
  }

  /* ------------------------------------------------------------------ */
  /* Export                                                              */
  /* ------------------------------------------------------------------ */

  function download(blob, name) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  }

  function bindExport() {
    $('#btn-download').addEventListener('click', () => {
      if (!state.result) return;
      download(new Blob([buildSVG(false)], { type: 'image/svg+xml' }), state.name + '.svg');
    });
    $('#btn-copy').addEventListener('click', async () => {
      if (!state.result) return;
      const text = buildSVG(false);
      try {
        await navigator.clipboard.writeText(text);
      } catch (e) {
        const ta = document.createElement('textarea');
        ta.value = text; document.body.appendChild(ta); ta.select();
        document.execCommand('copy'); ta.remove();
      }
      toast('SVG code copied to clipboard.');
    });
    $('#btn-png').addEventListener('click', () => {
      if (!state.result) return;
      const url = URL.createObjectURL(new Blob([buildSVG(false)], { type: 'image/svg+xml' }));
      const img = new Image();
      img.onload = () => {
        const scale = clamp(2048 / Math.max(state.origW, state.origH), 1, 4);
        const c = document.createElement('canvas');
        c.width = Math.round(state.origW * scale); c.height = Math.round(state.origH * scale);
        c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
        URL.revokeObjectURL(url);
        c.toBlob(b => download(b, state.name + '.png'), 'image/png');
      };
      img.onerror = () => { URL.revokeObjectURL(url); toast('PNG export failed.', true); };
      img.src = url;
    });
  }

  /* ------------------------------------------------------------------ */
  /* Misc                                                                */
  /* ------------------------------------------------------------------ */

  function setBusy(on, label, pct) {
    $('#busy').hidden = !on;
    if (on) {
      if (label) $('#busy-label').textContent = label;
      if (pct != null) $('#busy-bar').style.width = Math.round(pct * 100) + '%';
    }
  }

  let toastTimer = 0;
  function toast(msg, error) {
    const t = $('#toast');
    t.textContent = msg;
    t.classList.toggle('error', !!error);
    t.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.remove('show'), error ? 5000 : 2600);
  }

  function bindTheme() {
    $('#btn-theme').addEventListener('click', () => {
      const t = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
      document.documentElement.dataset.theme = t;
      try { localStorage.setItem('i2s-theme', t); } catch (e) { /* ignore */ }
    });
  }

  function init() {
    initEngine();
    bindSettings();
    bindPalette();
    bindAdjust();
    bindStage();
    bindInput();
    bindExport();
    bindTheme();
    // expose for debugging / automation
    window.i2s = { state, run, loadImageURL };
  }

  init();
})();
