/*
 * Satellite imagery underlay. Web map tiles are Web Mercator; quiz maps are
 * equirectangular (city → continent) or Natural Earth (world). Rather than
 * pretend those line up, tiles are stitched into a mosaic and reprojected onto
 * a canvas in the scene's own projection, then dropped into the SVG as an
 * <image> — so it pans and zooms with the map for free.
 *
 *  - equirectangular: x and y are separable, so each output row is one
 *    drawImage of a mosaic row strip (exact, and fast)
 *  - Natural Earth: latitude depends only on y, so one Newton solve per row,
 *    then a per-pixel lookup
 *
 * Two layers: a base image covering the whole home view (plus the zoom-out
 * margin), and a sharper detail image re-rendered for the viewport whenever
 * the view settles zoomed in. Imagery.mount / view / unmount are called by the
 * engine; the toggle and source picker live here too.
 */
(function () {
  'use strict';

  const SVG_NS = 'http://www.w3.org/2000/svg';
  const STORE_KEY = 'mapgames.imagery';
  const MAX_LAT = 85.0511287798;
  const MAX_TILES = 160;
  const POLAR = [226, 233, 238]; // fill past Mercator's ±85° edge (it's ice anyway)

  // every source is CORS-enabled — required, since tiles are read back from a canvas
  const SOURCES = {
    esri: {
      label: 'Esri World Imagery', maxZ: 18,
      url: (z, x, y) => `https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/${z}/${y}/${x}`,
      credit: 'Imagery © Esri, Maxar, Earthstar Geographics, and the GIS User Community',
    },
    s2: {
      label: 'Sentinel-2 cloudless', maxZ: 14,
      url: (z, x, y) => `https://tiles.maps.eox.at/wmts/1.0.0/s2cloudless-2020_3857/default/g/${z}/${y}/${x}.jpg`,
      credit: 'Sentinel-2 cloudless 2020 by EOX IT Services GmbH (contains modified Copernicus Sentinel data 2020)',
    },
    nasa: {
      label: 'NASA Blue Marble', maxZ: 8,
      url: (z, x, y) => `https://gibs.earthdata.nasa.gov/wmts/epsg3857/best/BlueMarble_ShadedRelief_Bathymetry/default/GoogleMapsCompatible_Level8/${z}/${y}/${x}.jpeg`,
      credit: 'Blue Marble imagery courtesy NASA Earth Observatory / GIBS',
    },
  };
  const FALLBACK_ORDER = ['esri', 's2', 'nasa'];

  // ---------- settings ----------
  function loadSettings() {
    let s = {};
    try { s = JSON.parse(localStorage.getItem(STORE_KEY)) || {}; } catch { /* private mode */ }
    const q = new URLSearchParams(location.search).get('imagery');
    if (q === 'satellite' || q === 'on') s.on = true;
    else if (q === 'off' || q === 'map') s.on = false;
    else if (q && SOURCES[q]) { s.on = true; s.source = q; }
    return { on: !!s.on, source: SOURCES[s.source] ? s.source : 'esri' };
  }
  let settings = loadSettings();
  function saveSettings() {
    try { localStorage.setItem(STORE_KEY, JSON.stringify(settings)); } catch { /* private mode */ }
  }

  // ---------- tiles ----------
  const tileCache = new Map(); // key → Promise<HTMLImageElement|null>
  function loadImage(url) {
    return new Promise((resolve) => {
      const img = new Image();
      img.crossOrigin = 'anonymous';
      img.decoding = 'async';
      const t = setTimeout(() => resolve(null), 6000);
      img.onload = () => { clearTimeout(t); resolve(img); };
      img.onerror = () => { clearTimeout(t); resolve(null); };
      img.src = url;
    });
  }

  /*
   * Esri answers past its coverage with a 200 and a flat grey "Map data not yet
   * available" tile. A real photo is never that flat and that grey, so treat one
   * as missing and fall back to the parent tile, upscaled.
   */
  const probe = document.createElement('canvas');
  probe.width = probe.height = 16;
  const probeCtx = probe.getContext('2d', { willReadFrequently: true });
  function looksLikePlaceholder(img) {
    try {
      probeCtx.drawImage(img, 0, 0, 16, 16);
      const d = probeCtx.getImageData(0, 0, 16, 16).data;
      let sum = 0, sumSq = 0, chroma = 0;
      for (let i = 0; i < d.length; i += 4) {
        const v = (d[i] + d[i + 1] + d[i + 2]) / 3;
        sum += v; sumSq += v * v;
        chroma += Math.max(d[i], d[i + 1], d[i + 2]) - Math.min(d[i], d[i + 1], d[i + 2]);
      }
      const n = d.length / 4, mean = sum / n, sd = Math.sqrt(Math.max(0, sumSq / n - mean * mean));
      return sd < 6 && chroma / n < 4 && mean > 180 && mean < 240;
    } catch { return false; }
  }

  function fetchTile(source, z, x, y) {
    const key = `${source}/${z}/${x}/${y}`;
    if (!tileCache.has(key)) {
      if (tileCache.size > 400) tileCache.delete(tileCache.keys().next().value);
      tileCache.set(key, loadImage(SOURCES[source].url(z, x, y)).then((img) => {
        // a network failure may be transient, so forget it; a placeholder is permanent
        if (!img) tileCache.delete(key);
        return img && z >= 10 && source === 'esri' && looksLikePlaceholder(img) ? null : img;
      }));
    }
    return tileCache.get(key);
  }

  /*
   * Resolves to something drawable for tile (z,x,y): the tile itself, else the
   * same tile from another source, else the nearest ancestor's matching quarter.
   * → {img, sx, sy, sw} (source rect of a square crop) or null
   */
  async function resolveTile(source, z, x, y, depth = 0) {
    const order = [source, ...FALLBACK_ORDER.filter((s) => s !== source)];
    for (const s of order) {
      if (z > SOURCES[s].maxZ) continue;
      const img = await fetchTile(s, z, x, y);
      if (img) return { img, sx: 0, sy: 0, sw: img.naturalWidth };
      if (depth > 0) break; // ancestors: primary source only, keep requests bounded
    }
    if (z === 0 || depth > 5) return null;
    const parent = await resolveTile(source, z - 1, x >> 1, y >> 1, depth + 1);
    if (!parent) return null;
    const half = parent.sw / 2;
    return { img: parent.img, sx: parent.sx + (x & 1) * half, sy: parent.sy + (y & 1) * half, sw: half };
  }

  // ---------- reprojection ----------
  const mercY = (lat) => {
    const p = Math.max(-MAX_LAT, Math.min(MAX_LAT, lat)) * Math.PI / 180;
    return (1 - Math.log(Math.tan(Math.PI / 4 + p / 2)) / Math.PI) / 2; // 0..1, north = 0
  };
  const mercX = (lon) => (lon + 180) / 360; // unwrapped lon → may leave 0..1, wraps per tile

  // sample the rect through the inverse projection to find what part of the globe it shows
  function geoExtent(frame, rect) {
    let minLon = Infinity, maxLon = -Infinity, minLat = Infinity, maxLat = -Infinity;
    const N = 24;
    for (let i = 0; i <= N; i++) {
      for (let j = 0; j <= N; j++) {
        const ll = Geo.unproject(frame, rect.x + (rect.w * i) / N, rect.y + (rect.h * j) / N);
        if (!ll) continue;
        if (ll[0] < minLon) minLon = ll[0];
        if (ll[0] > maxLon) maxLon = ll[0];
        if (ll[1] < minLat) minLat = ll[1];
        if (ll[1] > maxLat) maxLat = ll[1];
      }
    }
    if (minLon === Infinity) return null;
    if (frame.world) {
      // latitude depends on y alone, so take it exactly from the rect's top and
      // bottom rows; sampling misses the outline's curved top and leaves the Arctic
      // outside the mosaic
      const yLimit = Geo.naturalEarth1(0, 90)[1];
      const latAt = (sy) => Geo.naturalEarth1Inverse(0,
        Math.max(-yLimit, Math.min(yLimit, frame.maxY - sy / frame.scale)))[1];
      maxLat = latAt(rect.y); minLat = latAt(rect.y + rect.h);
      // the outline's flanks can hide between samples
      minLon = Math.max(minLon - 3, (frame.g == null ? -180 : frame.g)); maxLon += 3;
    }
    return { minLon, maxLon, minLat, maxLat };
  }

  function pickZoom(ext, outW, outH, maxZ) {
    const xSpan = Math.max(1e-9, mercX(ext.maxLon) - mercX(ext.minLon));
    const ySpan = Math.max(1e-9, mercY(ext.minLat) - mercY(ext.maxLat));
    // enough source pixels to cover the output in both axes (Mercator stretches y up north)
    let z = Math.ceil(Math.log2(Math.max(outW / (256 * xSpan), outH / (256 * ySpan))));
    z = Math.max(0, Math.min(maxZ, z));
    while (z > 0) {
      const n = 2 ** z;
      const cols = Math.floor(mercX(ext.maxLon) * n) - Math.floor(mercX(ext.minLon) * n) + 1;
      const rows = Math.min(n - 1, Math.floor(mercY(ext.minLat) * n)) - Math.max(0, Math.floor(mercY(ext.maxLat) * n)) + 1;
      if (cols * rows <= MAX_TILES) break;
      z--;
    }
    return z;
  }

  async function buildMosaic(source, ext, z, isStale) {
    const n = 2 ** z;
    const tx0 = Math.floor(mercX(ext.minLon) * n), tx1 = Math.floor(mercX(ext.maxLon) * n);
    const ty0 = Math.max(0, Math.floor(mercY(ext.maxLat) * n));
    const ty1 = Math.min(n - 1, Math.floor(mercY(ext.minLat) * n));
    const cols = tx1 - tx0 + 1, rows = ty1 - ty0 + 1;
    const canvas = document.createElement('canvas');
    canvas.width = cols * 256; canvas.height = rows * 256;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.fillStyle = `rgb(${POLAR})`;
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    const jobs = [];
    let drawn = 0;
    for (let ty = ty0; ty <= ty1; ty++) {
      for (let tx = tx0; tx <= tx1; tx++) {
        const wx = ((tx % n) + n) % n; // wrap around the antimeridian
        jobs.push(resolveTile(source, z, wx, ty).then((t) => {
          if (!t || isStale()) return;
          ctx.drawImage(t.img, t.sx, t.sy, t.sw, t.sw, (tx - tx0) * 256, (ty - ty0) * 256, 256, 256);
          drawn++;
        }));
      }
    }
    await Promise.all(jobs);
    return { canvas, ctx, ox: tx0 * 256, oy: ty0 * 256, size: n * 256, drawn };
  }

  // paint the mosaic into an outW×outH canvas showing SVG rect `rect`
  function reproject(frame, rect, outW, outH, mosaic) {
    const out = document.createElement('canvas');
    out.width = outW; out.height = outH;
    const octx = out.getContext('2d');
    const { size, ox, oy } = mosaic;
    const rawX = (sx) => frame.minX + sx / frame.scale;
    const rawY = (sy) => frame.maxY - sy / frame.scale;
    const unwrap = (lon) => (frame.g == null ? lon : lon + 180 + frame.g);

    if (!frame.world) {
      octx.imageSmoothingQuality = 'high';
      const lon0 = unwrap(rawX(rect.x) / frame.k), lon1 = unwrap(rawX(rect.x + rect.w) / frame.k);
      const sx = mercX(lon0) * size - ox, sw = (mercX(lon1) - mercX(lon0)) * size;
      for (let j = 0; j < outH; j++) {
        const latTop = rawY(rect.y + (rect.h * j) / outH);
        const latBot = rawY(rect.y + (rect.h * (j + 1)) / outH);
        if (latBot >= 90 || latTop <= -90) continue; // off the globe: leave clear
        if (latBot >= MAX_LAT || latTop <= -MAX_LAT) {
          octx.fillStyle = `rgb(${POLAR})`;
          octx.fillRect(0, j, outW, 1);
          continue;
        }
        const syTop = mercY(latTop) * size - oy, syBot = mercY(latBot) * size - oy;
        octx.drawImage(mosaic.canvas, sx, syTop, sw, Math.max(0.01, syBot - syTop), 0, j, outW, 1);
      }
      return out;
    }

    // Natural Earth: per-row latitude, per-pixel longitude, bilinear sample
    const src = mosaic.ctx.getImageData(0, 0, mosaic.canvas.width, mosaic.canvas.height);
    const sd = src.data, SW = mosaic.canvas.width, SH = mosaic.canvas.height;
    const img = octx.createImageData(outW, outH);
    const d = img.data;
    for (let j = 0; j < outH; j++) {
      const y = rawY(rect.y + (rect.h * (j + 0.5)) / outH);
      const ll0 = Geo.naturalEarth1Inverse(0, y);
      if (!ll0) continue;
      const lat = ll0[1], p = lat * Math.PI / 180, p2 = p * p, p4 = p2 * p2;
      const xk = 0.8707 - 0.131979 * p2 - 0.013791 * p4 + p4 * p4 * p2 * (0.003971 - 0.001529 * p2);
      const polar = Math.abs(lat) > MAX_LAT;
      const polarFade = polar ? Math.min(1, (Math.abs(lat) - MAX_LAT) / 3) : 0;
      const my = mercY(lat) * size - oy - 0.5;
      const y0 = Math.max(0, Math.min(SH - 1, Math.floor(my))), y1 = Math.min(SH - 1, y0 + 1), fy = Math.min(1, Math.max(0, my - y0));
      for (let i = 0; i < outW; i++) {
        const l = rawX(rect.x + (rect.w * (i + 0.5)) / outW) / xk; // radians
        if (Math.abs(l) > Math.PI) continue;
        const o = (j * outW + i) * 4;
        d[o + 3] = 255;
        const mx = mercX(unwrap(l * 180 / Math.PI)) * size - ox - 0.5;
        const x0 = Math.max(0, Math.min(SW - 1, Math.floor(mx))), x1 = Math.min(SW - 1, x0 + 1), fx = Math.min(1, Math.max(0, mx - x0));
        const a = (y0 * SW + x0) * 4, b = (y0 * SW + x1) * 4, c = (y1 * SW + x0) * 4, e = (y1 * SW + x1) * 4;
        for (let k = 0; k < 3; k++) {
          const top = sd[a + k] + (sd[b + k] - sd[a + k]) * fx;
          const bot = sd[c + k] + (sd[e + k] - sd[c + k]) * fx;
          const v = top + (bot - top) * fy;
          // past Mercator's edge: fade the last real row into ice instead of a hard band
          d[o + k] = polar ? v + (POLAR[k] - v) * polarFade : v;
        }
      }
    }
    octx.putImageData(img, 0, 0);
    return out;
  }

  const toUrl = (canvas, alpha) => new Promise((resolve) => {
    canvas.toBlob((b) => resolve(b ? URL.createObjectURL(b) : null),
      alpha ? 'image/png' : 'image/jpeg', 0.9);
  });

  // ---------- the live layer ----------
  let m = null; // mounted state: {svg, group, frame, home, view, base, detail, seq, ...}
  let settleTimer = null;

  function setStatus(text) {
    const s = document.getElementById('imagery-status');
    if (s) { s.textContent = text || ''; s.hidden = !text; }
  }

  function placeImage(slot, url, rect) {
    if (!m) { URL.revokeObjectURL(url); return; }
    let node = m[slot];
    if (!node) {
      node = document.createElementNS(SVG_NS, 'image');
      node.setAttribute('preserveAspectRatio', 'none');
      node.classList.add('imagery-img', 'imagery-img--' + slot);
      if (slot === 'base') m.group.prepend(node); else m.group.append(node);
      m[slot] = node;
    } else if (node.dataset.url) {
      URL.revokeObjectURL(node.dataset.url);
    }
    node.dataset.url = url;
    node.setAttribute('href', url);
    node.setAttribute('x', rect.x); node.setAttribute('y', rect.y);
    node.setAttribute('width', rect.w); node.setAttribute('height', rect.h);
    node.dataset.key = rect.key;
  }

  async function renderInto(slot, rect, outW, outH) {
    const mount = m, token = m.token, seq = ++m.seq[slot];
    const stale = () => !m || m.token !== token || m.seq[slot] !== seq;
    const src = SOURCES[settings.source];
    const ext = geoExtent(m.frame, rect);
    if (!ext) return;
    const z = pickZoom(ext, outW, outH, src.maxZ);
    rect.key = `${settings.source}|${z}|${outW}x${outH}|${rect.x.toFixed(2)},${rect.y.toFixed(2)},${rect.w.toFixed(2)}`;
    if (m[slot]?.dataset.key === rect.key) return;
    mount.pending++; setStatus('Loading imagery…');
    try {
      const mosaic = await buildMosaic(settings.source, ext, z, stale);
      if (stale()) return;
      if (!mosaic.drawn) { // offline, or a sandbox whose CSP blocks the tile hosts
        mount.failed = true;
        return;
      }
      const canvas = reproject(m.frame, rect, outW, outH, mosaic);
      const overPole = !m.frame.world && (Geo.unproject(m.frame, 0, rect.y)[1] > 90 ||
        Geo.unproject(m.frame, 0, rect.y + rect.h)[1] < -90);
      const url = await toUrl(canvas, m.frame.world || overPole);
      if (!url) return;
      if (stale()) { URL.revokeObjectURL(url); return; }
      placeImage(slot, url, rect);
      mount.loaded = true;
      applySettingsToDom();
    } catch (err) {
      // a tainted canvas or a dead network leaves the vector map as it was
      console.warn('imagery:', err);
    } finally {
      // a quiz that was left mid-load must not touch the next one's status
      if (--mount.pending === 0 && m === mount) {
        setStatus(mount.failed ? 'Satellite imagery couldn’t load' : '');
        if (mount.failed && !mount.loaded) applySettingsToDom();
        mount.failed = false;
      }
    }
  }

  function pixelBudget() {
    const r = m.svg.getBoundingClientRect();
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    return { w: Math.max(400, r.width * dpr), h: Math.max(300, r.height * dpr) };
  }

  // what the svg really shows for a view: `meet` letterboxes, so a tall map in a
  // wide window shows well beyond view.w (and vice versa)
  function visibleRect(v) {
    const r = m.svg.getBoundingClientRect();
    const aspect = r.width && r.height ? r.width / r.height : v.w / v.h;
    const w = Math.max(v.w, v.h * aspect), h = Math.max(v.h, v.w / aspect);
    return { x: v.x - (w - v.w) / 2, y: v.y - (h - v.h) / 2, w, h };
  }

  function renderBase() {
    const home = visibleRect(m.home);
    // zoom-out reaches 1.5× home, so cover that margin too
    const rect = { x: home.x - home.w * 0.25, y: home.y - home.h * 0.25, w: home.w * 1.5, h: home.h * 1.5 };
    const px = pixelBudget();
    const fit = Math.min(px.w / home.w, px.h / home.h) * 1.5; // output px per map unit, a bit over
    const outW = Math.round(Math.min(3200, rect.w * fit));
    const outH = Math.round(Math.min(3200, outW * (rect.h / rect.w)));
    renderInto('base', rect, outW, outH);
  }

  function renderDetail() {
    const view = visibleRect(m.view), home = visibleRect(m.home);
    if (view.w > home.w * 0.75) { // base is sharp enough; drop any stale detail
      if (m.detail) { URL.revokeObjectURL(m.detail.dataset.url); m.detail.remove(); m.detail = null; }
      m.seq.detail++;
      return;
    }
    const pad = 0.2;
    const rect = { x: view.x - view.w * pad, y: view.y - view.h * pad, w: view.w * (1 + 2 * pad), h: view.h * (1 + 2 * pad) };
    const px = pixelBudget();
    const fit = Math.min(px.w / view.w, px.h / view.h);
    const outW = Math.round(Math.min(3600, rect.w * fit));
    const outH = Math.round(Math.min(3600, outW * (rect.h / rect.w)));
    renderInto('detail', rect, outW, outH);
  }

  function clearImages() {
    if (!m) return;
    for (const slot of ['base', 'detail']) {
      if (m[slot]) { URL.revokeObjectURL(m[slot].dataset.url); m[slot].remove(); m[slot] = null; }
      m.seq[slot]++;
    }
  }

  function refresh() {
    if (!m) return;
    if (!settings.on) { clearImages(); setStatus(''); return; }
    renderBase();
    renderDetail();
  }

  function applySettingsToDom() {
    // satellite styling over no imagery is just a dark, unreadable map
    const dead = m && m.failed && !m.loaded && !m.pending;
    document.documentElement.dataset.imagery = settings.on && !dead ? 'satellite' : 'map';
    const btn = document.getElementById('btn-imagery');
    if (btn) {
      btn.setAttribute('aria-pressed', String(settings.on));
      btn.title = settings.on ? 'Switch to map view (S)' : 'Switch to satellite view (S)';
    }
    const sel = document.getElementById('imagery-source');
    if (sel) { sel.value = settings.source; sel.hidden = !settings.on; }
    const credit = document.getElementById('imagery-credit');
    if (credit) { credit.textContent = SOURCES[settings.source].credit; credit.hidden = !settings.on || dead; }
  }

  function set(patch) {
    const sourceChanged = patch.source && patch.source !== settings.source;
    settings = { ...settings, ...patch };
    saveSettings();
    applySettingsToDom();
    if (sourceChanged) clearImages();
    refresh();
  }

  function bindControls() {
    const btn = document.getElementById('btn-imagery');
    btn?.addEventListener('click', () => set({ on: !settings.on }));
    const sel = document.getElementById('imagery-source');
    if (sel) {
      sel.replaceChildren(...Object.entries(SOURCES).map(([id, s]) => {
        const o = document.createElement('option');
        o.value = id; o.textContent = s.label;
        return o;
      }));
      sel.addEventListener('change', () => set({ source: sel.value }));
    }
    document.addEventListener('keydown', (ev) => {
      if (ev.key !== 's' && ev.key !== 'S') return;
      if (ev.metaKey || ev.ctrlKey || ev.altKey || ev.repeat) return;
      if (ev.target.closest?.('input, textarea, select, [contenteditable]')) return;
      if (document.getElementById('view-play')?.hidden) return;
      set({ on: !settings.on });
    });
    applySettingsToDom();
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bindControls);
  else bindControls();

  // the map's box changes on window resizes and also when the header reflows
  // (fonts, a wrapping HUD on phones), so watch the element itself
  let resizeTimer = null;
  const resizeObserver = typeof ResizeObserver === 'function' ? new ResizeObserver(() => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => { if (m && settings.on) refresh(); }, 300);
  }) : null;

  window.Imagery = {
    SOURCES,
    get settings() { return { ...settings }; },
    set,
    mount({ svg, layer, frame, home }) {
      this.unmount();
      const group = document.createElementNS(SVG_NS, 'g');
      group.classList.add('imagery');
      layer.prepend(group);
      m = { svg, group, frame, home: { ...home }, view: { ...home }, base: null, detail: null,
        seq: { base: 0, detail: 0 }, token: Symbol('mount'), pending: 0, failed: false, loaded: false };
      applySettingsToDom();
      // wait a frame so the svg has its laid-out size for the pixel budget
      requestAnimationFrame(() => refresh());
      resizeObserver?.observe(svg);
    },
    view(v) {
      if (!m) return;
      m.view = { ...v };
      clearTimeout(settleTimer);
      if (settings.on) settleTimer = setTimeout(renderDetail, 260);
    },
    unmount() {
      clearTimeout(settleTimer);
      if (!m) return;
      clearImages();
      resizeObserver?.unobserve(m.svg);
      m.group.remove();
      m = null;
      setStatus('');
    },
  };
})();
