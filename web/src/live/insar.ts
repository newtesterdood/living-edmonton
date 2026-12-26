import * as THREE from 'three';
import { toLat, toLon, toX, toZ } from '../../../shared/geo.ts';
import type { Engine } from '../engine/engine.ts';
import { h } from '../ui/dom.ts';

interface InsarGranule {
  title: string;
  frame: string;
  start: string;
  end: string;
  sizeMb: string;
  url: string;
  poly: [number, number][];
}

export class InsarQuery {
  private wrap: HTMLElement;
  private statusEl!: HTMLElement;
  private listEl!: HTMLElement;
  private startEl!: HTMLInputElement;
  private endEl!: HTMLInputElement;
  private radEl!: HTMLInputElement;
  private radVal!: HTMLElement;
  private group = new THREE.Group();

  constructor(private en: Engine) {
    this.group.renderOrder = 47;
    this.en.scene.add(this.group);
    this.wrap = this.buildUI();
    document.body.append(this.wrap);
    addEventListener('keydown', (e) => {
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement || e.target instanceof HTMLSelectElement) return;
      if (e.key === 'i' || e.key === 'I') this.wrap.classList.toggle('open');
    });
  }

  private buildUI(): HTMLElement {
    const today = new Date().toISOString().slice(0, 10);
    const sixMoAgo = new Date(Date.now() - 180 * 86400e3).toISOString().slice(0, 10);

    const style = h('style', {}, `
      .in-wrap{position:fixed;left:16px;bottom:56px;z-index:34;font:12px/1.35 'Instrument Sans Variable',system-ui,sans-serif;color:#f3efe6}
      .in-tog{background:rgba(16,18,22,.82);backdrop-filter:blur(10px);border:1px solid rgba(255,255,255,.16);color:#f3efe6;padding:6px 11px;border-radius:999px;cursor:pointer;font-weight:500}
      .in-tog:hover{background:rgba(28,32,38,.92)}
      .in-card{display:none;margin-top:8px;width:308px;max-height:52vh;overflow:auto;background:rgba(16,18,22,.92);backdrop-filter:blur(14px);border:1px solid rgba(255,255,255,.14);border-radius:12px;padding:12px;box-shadow:0 14px 40px rgba(0,0,0,.45)}
      @media(max-width:760px){.in-wrap{left:12px;bottom:92px}.in-card{width:calc(100vw - 24px);max-width:308px}}
      .in-wrap.open .in-card{display:block}
      .in-row{display:flex;gap:6px;align-items:center;margin:6px 0}
      .in-row label{font-size:11px;color:#b8b1a3;min-width:52px}
      .in-row input[type=date]{flex:1;background:rgba(255,255,255,.07);border:1px solid rgba(255,255,255,.14);color:#f3efe6;border-radius:6px;padding:4px 6px;font:inherit;font-size:11px}
      .in-row input[type=range]{flex:1;accent-color:#c96f8f}
      .in-btn{background:#c96f8f;border:0;color:#fff;padding:6px 10px;border-radius:7px;cursor:pointer;font-size:11.5px;font-weight:600;flex:1}
      .in-clr{background:rgba(255,255,255,.08);border:1px solid rgba(255,255,255,.12);color:#e9e4d8;padding:6px 9px;border-radius:7px;cursor:pointer;font-size:11px}
      .in-meta{font-size:11px;color:#b8b1a3;margin:6px 0}
      .in-list{display:flex;flex-direction:column;gap:5px;margin-top:6px}
      .in-item{background:rgba(255,255,255,.05);border:1px solid rgba(255,255,255,.08);border-radius:7px;padding:6px 8px;font-size:11px}
      .in-item b{color:#f3efe6}
      .in-item a{color:#e9a2bb;text-decoration:none;font-size:10px}
    `);

    const tog = h('button', { class: 'in-tog', onclick: () => this.wrap.classList.toggle('open'), title: 'Query NASA OPERA DISP-S1 InSAR (Shortcut: I)' }, 'InSAR Query');
    this.startEl = h('input', { type: 'date', value: sixMoAgo }) as HTMLInputElement;
    this.endEl = h('input', { type: 'date', value: today }) as HTMLInputElement;
    this.radVal = h('span', { style: 'min-width:44px;text-align:right;font-size:11px' }, '2.0 km');
    this.radEl = h('input', { type: 'range', min: '0.5', max: '15', step: '0.5', value: '2' }) as HTMLInputElement;
    this.radEl.addEventListener('input', () => { this.radVal.textContent = `${Number(this.radEl.value).toFixed(1)} km`; this.drawRegionBox(); });

    this.statusEl = h('div', { class: 'in-meta' }, 'Set a date range & region radius around the current view focus, then query NASA OPERA DISP-S1.');
    this.listEl = h('div', { class: 'in-list' });

    const qBtn = h('button', { class: 'in-btn', onclick: () => void this.query() }, 'Ask InSAR API');
    const cBtn = h('button', { class: 'in-clr', onclick: () => this.clear() }, 'Clear');

    const card = h('div', { class: 'in-card' },
      h('div', { class: 'in-row' }, h('label', {}, 'Start'), this.startEl),
      h('div', { class: 'in-row' }, h('label', {}, 'End'), this.endEl),
      h('div', { class: 'in-row' }, h('label', {}, 'Region'), this.radEl, this.radVal),
      h('div', { class: 'in-row' }, qBtn, cBtn),
      this.statusEl,
      this.listEl,
    );
    return h('div', { class: 'in-wrap' }, style, tog, card);
  }

  private clear() {
    while (this.group.children.length) {
      const c = this.group.children.pop() as THREE.Line;
      c.geometry?.dispose();
    }
    this.listEl.replaceChildren();
    this.statusEl.textContent = 'Cleared.';
  }

  private regionBounds() {
    const half = Number(this.radEl.value) * 1000;
    const fx = this.en.rig.focus.x, fz = this.en.rig.focus.z;
    return {
      fx, fz, half,
      west: toLon(fx - half), east: toLon(fx + half),
      north: toLat(fz - half), south: toLat(fz + half),
    };
  }

  private drawRegionBox(granules: InsarGranule[] = []) {
    while (this.group.children.length) {
      const c = this.group.children.pop() as THREE.Line;
      c.geometry?.dispose();
    }
    const b = this.regionBounds();
    const yAt = (x: number, z: number) => (this.en.city.heightData ? this.en.city.height(x, z) : 0) + 6;
    const corners: [number, number][] = [
      [b.fx - b.half, b.fz - b.half],
      [b.fx + b.half, b.fz - b.half],
      [b.fx + b.half, b.fz + b.half],
      [b.fx - b.half, b.fz + b.half],
      [b.fx - b.half, b.fz - b.half],
    ];
    const rPts: number[] = [];
    for (const [x, z] of corners) rPts.push(x, yAt(x, z), z);
    const rGeo = new THREE.BufferGeometry().setAttribute('position', new THREE.Float32BufferAttribute(rPts, 3));
    const rLine = new THREE.Line(rGeo, new THREE.LineBasicMaterial({ color: 0xf2b632, transparent: true, opacity: 0.95, depthTest: false }));
    rLine.renderOrder = 48;
    this.group.add(rLine);

    for (const g of granules) {
      if (g.poly.length < 3) continue;
      const pts: number[] = [];
      for (const [lon, lat] of g.poly) {
        const x = toX(lon), z = toZ(lat);
        pts.push(x, yAt(x, z) + 2, z);
      }
      const pGeo = new THREE.BufferGeometry().setAttribute('position', new THREE.Float32BufferAttribute(pts, 3));
      const pLine = new THREE.Line(pGeo, new THREE.LineBasicMaterial({ color: 0xc96f8f, transparent: true, opacity: 0.85, depthTest: false }));
      pLine.renderOrder = 47;
      this.group.add(pLine);
    }
  }

  private async query() {
    const b = this.regionBounds();
    const start = this.startEl.value;
    const end = this.endEl.value;
    if (!start || !end) { this.statusEl.textContent = 'Pick both start and end dates.'; return; }

    this.drawRegionBox();
    this.statusEl.textContent = 'Querying NASA CMR (OPERA_L3_DISP-S1_V1)…';
    this.listEl.replaceChildren();

    const params = new URLSearchParams({
      short_name: 'OPERA_L3_DISP-S1_V1',
      bounding_box: `${b.west.toFixed(4)},${b.south.toFixed(4)},${b.east.toFixed(4)},${b.north.toFixed(4)}`,
      temporal: `${start}T00:00:00Z,${end}T23:59:59Z`,
      sort_key: '-end_date',
      page_size: '15',
    });

    try {
      const r = await fetch(`https://cmr.earthdata.nasa.gov/search/granules.json?${params}`);
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const d = await r.json();
      const entries = d?.feed?.entry ?? [];
      if (!entries.length) {
        this.statusEl.textContent = `No OPERA DISP-S1 displacement granules for this region & range (${start} → ${end}).`;
        return;
      }

      const granules: InsarGranule[] = entries.map((e: any) => {
        const title = String(e.title ?? '');
        const frame = title.split('_').find((p) => /^F\d+$/.test(p)) ?? title.slice(0, 14);
        const polys = e.polygons?.[0]?.[0];
        const poly: [number, number][] = [];
        if (typeof polys === 'string') {
          const toks = polys.trim().split(/\s+/).map(Number);
          for (let i = 0; i + 1 < toks.length; i += 2) poly.push([toks[i + 1], toks[i]]);
        }
        const nc = (e.links ?? []).find((l: any) => String(l.href ?? '').startsWith('https://') && String(l.href ?? '').endsWith('.nc'));
        return {
          title,
          frame,
          start: String(e.time_start ?? '').slice(0, 10),
          end: String(e.time_end ?? '').slice(0, 10),
          sizeMb: e.granule_size ? `${Number(e.granule_size).toFixed(1)} MB` : '',
          url: nc?.href ?? '',
          poly,
        };
      });

      this.drawRegionBox(granules);
      const uniqueFrames = [...new Set(granules.map((g) => g.frame))];
      this.statusEl.textContent = `Found ${granules.length} granules across ${uniqueFrames.length} frame(s): ${uniqueFrames.join(', ')}. (Raster .nc requires free NASA Earthdata token.)`;
      this.listEl.replaceChildren(...granules.slice(0, 8).map((g) =>
        h('div', { class: 'in-item' },
          h('b', {}, `${g.frame} · `),
          `${g.start} → ${g.end}${g.sizeMb ? ` (${g.sizeMb})` : ''}`,
          g.url ? h('div', {}, h('a', { href: g.url, target: '_blank', rel: 'noopener noreferrer' }, 'Download NetCDF (.nc)')) : null,
        ),
      ));
    } catch (err: any) {
      this.statusEl.textContent = `InSAR query failed: ${err?.message ?? err}`;
    }
  }
}
