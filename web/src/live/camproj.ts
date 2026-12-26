import * as THREE from 'three';
import { toX, toZ } from '../../../shared/geo.ts';
import type { Engine } from '../engine/engine.ts';
import { U } from '../engine/env.ts';
import { h } from '../ui/dom.ts';

export interface CameraPose {
  id: string;
  label: string;
  url: string;
  lat: number;
  lon: number;
  compass?: string;
  quadrant?: string;
  yaw: number;    // degrees clockwise from north (0 = N, 90 = E, 180 = S, 270 = W)
  pitch: number;  // degrees above horizon (negative = looking down)
  fov: number;    // vertical FOV in degrees
  height: number; // mounting height above local ground, metres
  far?: number;
  landmarks?: string[];
}

const MAX_SLOTS = 5;
const MAX_CACHE = 24;
const RT_SIZE = 384;

interface ProjSlot {
  pose: CameraPose | null;
  cam: THREE.PerspectiveCamera;
  rt: THREE.WebGLRenderTarget;
  helper: THREE.LineSegments;
  dirty: boolean;
}

export class CamProjector {
  poses: CameraPose[] = [];
  active: CameraPose | null = null;
  blanket = false;
  blanketCount = 5;
  alpha = 0.88;
  only = false;

  private slots: ProjSlot[] = [];
  private texCache = new Map<string, { tex: THREE.Texture; ts: number }>();
  private emptyTex: THREE.DataTexture;
  private loader = new THREE.TextureLoader();
  private refreshTimer = 0;
  private blanketCheck = 0;
  private lastBlanketKey = '';
  private lastBuilt = -1;

  private panel: HTMLElement;
  private elevBar!: HTMLElement;
  private elevVal!: HTMLElement;
  private onlyBtn!: HTMLButtonElement;
  private blanketBtn!: HTMLButtonElement;
  private streetBtn!: HTMLButtonElement;
  private offBtn!: HTMLButtonElement;
  private statusEl!: HTMLElement;
  private selEl!: HTMLSelectElement;
  private filterEl!: HTMLInputElement;
  private countEl!: HTMLElement;
  private sliders: Record<'cams' | 'yaw' | 'pitch' | 'fov' | 'height' | 'alpha', HTMLInputElement> = {} as any;
  private vals: Record<'cams' | 'yaw' | 'pitch' | 'fov' | 'height' | 'alpha', HTMLElement> = {} as any;
  private btns = new Map<string, HTMLButtonElement>();
  private heroRow!: HTMLElement;

  constructor(private en: Engine) {
    this.emptyTex = new THREE.DataTexture(new Uint8Array([0, 0, 0, 255]), 1, 1);
    this.emptyTex.needsUpdate = true;

    for (let i = 0; i < MAX_SLOTS; i++) {
      const rt = new THREE.WebGLRenderTarget(RT_SIZE, RT_SIZE, { depthBuffer: true });
      const dt = new THREE.DepthTexture(RT_SIZE, RT_SIZE, THREE.UnsignedIntType);
      dt.minFilter = dt.magFilter = THREE.NearestFilter;
      rt.depthTexture = dt;

      const helper = new THREE.LineSegments(
        new THREE.BufferGeometry(),
        new THREE.LineBasicMaterial({ color: 0xffd078, transparent: true, opacity: 0.6, depthTest: true }),
      );
      helper.visible = false;
      helper.renderOrder = 48;
      helper.frustumCulled = false;
      this.en.scene.add(helper);

      this.slots.push({
        pose: null,
        cam: new THREE.PerspectiveCamera(48, 4 / 3, 2, 850),
        rt,
        helper,
        dirty: true,
      });

      this.uTex(i).value = this.emptyTex;
      this.uDepth(i).value = dt;
    }

    U.uProjCount.value = 0;
    U.uProjOn.value = 0;
    U.uProjOnly.value = 0;
    U.uProjAlpha.value = this.alpha;

    this.panel = this.buildUI();
    document.body.append(this.panel);
    this.en.rig.onStreetChange = (on) => {
      this.streetBtn.classList.toggle('on', on);
      this.elevBar.style.display = on ? 'flex' : 'none';
    };

    addEventListener('keydown', (e) => {
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement || e.target instanceof HTMLSelectElement) return;
      if (e.key === 'c' || e.key === 'C') this.panel.classList.toggle('open');
      else if (e.key === 'v' || e.key === 'V') this.en.rig.setStreetView(!this.en.rig.street);
    });
  }

  private uTex(i: number) { return (U as any)[`uProjTex${i}`]; }
  private uDepth(i: number) { return (U as any)[`uProjDepth${i}`]; }
  private uMat(i: number) { return (U as any)[`uProjMat${i}`]; }
  private uPos(i: number) { return (U as any)[`uProjPos${i}`]; }
  private uFar(i: number) { return (U as any)[`uProjFar${i}`]; }

  private cachePut(id: string, tex: THREE.Texture) {
    const prev = this.texCache.get(id);
    if (prev && prev.tex !== tex) {
      const inUse = [0, 1, 2, 3, 4].some((i) => this.uTex(i).value === prev.tex);
      if (!inUse) prev.tex.dispose();
    }
    this.texCache.delete(id);
    this.texCache.set(id, { tex, ts: Date.now() });
    if (this.texCache.size > MAX_CACHE) {
      for (const [k, entry] of this.texCache) {
        if (this.texCache.size <= MAX_CACHE) break;
        const inUse = this.slots.some((s) => s.pose?.id === k) || [0, 1, 2, 3, 4].some((i) => this.uTex(i).value === entry.tex);
        if (!inUse) {
          entry.tex.dispose();
          this.texCache.delete(k);
        }
      }
    }
  }

  private buildUI(): HTMLElement {
    const style = h('style', {}, `
      .cp-wrap{position:fixed;left:16px;bottom:16px;z-index:35;font:12px/1.35 'Instrument Sans Variable',system-ui,sans-serif;color:#f3efe6}
      .cp-pills{display:flex;gap:6px;align-items:center}
      .cp-tog{background:rgba(16,18,22,.82);backdrop-filter:blur(10px);border:1px solid rgba(255,255,255,.16);color:#f3efe6;padding:6px 11px;border-radius:999px;cursor:pointer;font-weight:500;letter-spacing:.01em}
      .cp-tog:hover{background:rgba(28,32,38,.92)}
      .cp-tog.on{background:#e9c98c;color:#14161a;border-color:#e9c98c;font-weight:600}
      .cp-card{display:none;margin-top:8px;width:318px;background:rgba(16,18,22,.9);backdrop-filter:blur(14px);border:1px solid rgba(255,255,255,.14);border-radius:12px;padding:12px;box-shadow:0 14px 40px rgba(0,0,0,.45)}
      @media(max-width:760px){.cp-wrap{left:12px;bottom:52px}.cp-card{width:calc(100vw - 24px);max-width:318px;max-height:52vh;overflow:auto}}
      .cp-wrap.open .cp-card{display:block}
      .cp-row{display:flex;flex-wrap:wrap;gap:5px;margin-bottom:8px;align-items:center}
      .cp-btn{background:rgba(255,255,255,.07);border:1px solid rgba(255,255,255,.12);color:#e9e4d8;padding:4px 8px;border-radius:7px;cursor:pointer;font-size:11px}
      .cp-btn:hover{background:rgba(255,255,255,.14)}
      .cp-btn.on{background:#e9c98c;color:#14161a;border-color:#e9c98c;font-weight:600}
      .cp-inp,.cp-sel{width:100%;box-sizing:border-box;background:rgba(255,255,255,.07);border:1px solid rgba(255,255,255,.14);color:#f3efe6;border-radius:7px;padding:5px 8px;font:inherit;font-size:11px;margin-bottom:6px}
      .cp-sel option{background:#181b20;color:#f3efe6}
      .cp-sl{display:grid;grid-template-columns:56px 1fr 42px;align-items:center;gap:6px;margin:4px 0;font-size:11px;color:#d6d0c4}
      .cp-sl input{width:100%;accent-color:#e9c98c}
      .cp-sl span:last-child{text-align:right;font-variant-numeric:tabular-nums;color:#f3efe6}
      .cp-meta{font-size:11px;color:#b8b1a3;margin:2px 0 8px}
      .cp-cnt{font-size:10px;color:#9a9387;margin-left:auto}
    `);
    const tog = h('button', { class: 'cp-tog', onclick: () => this.panel.classList.toggle('open'), title: 'Shortcut: C' }, 'Camera Projection');
    this.streetBtn = h('button', { class: 'cp-tog', onclick: () => this.en.rig.setStreetView(!this.en.rig.street), title: 'Person-scale eye-level view (Shortcut: V)' }, 'Street View') as HTMLButtonElement;
    this.elevVal = h('span', { style: 'min-width:42px;text-align:right;font-size:11px;font-variant-numeric:tabular-nums' }, '1.7m');
    const elevInp = h('input', { type: 'range', min: '1.7', max: '250', step: '0.5', value: '1.7', style: 'width:110px;accent-color:#e9c98c' }) as HTMLInputElement;
    elevInp.addEventListener('input', () => {
      const m = Number(elevInp.value);
      this.elevVal.textContent = `${m < 10 ? m.toFixed(1) : Math.round(m)}m`;
      this.en.rig.setStreetElev(m);
    });
    this.elevBar = h('div', { class: 'cp-tog', style: 'display:none;align-items:center;gap:8px;padding:4px 10px' }, h('span', { style: 'font-size:11px;opacity:.8' }, 'Elev'), elevInp, this.elevVal);
    const pills = h('div', { class: 'cp-pills' }, tog, this.streetBtn, this.elevBar);

    this.heroRow = h('div', { class: 'cp-row' });
    this.offBtn = h('button', { class: 'cp-btn on', onclick: () => this.select(null) }, 'Off') as HTMLButtonElement;
    this.blanketBtn = h('button', { class: 'cp-btn', onclick: () => this.setBlanket(!this.blanket), title: 'Automatically project nearest cameras around your view (cached as you move)' }, `Blanket (${this.blanketCount})`) as HTMLButtonElement;
    this.countEl = h('span', { class: 'cp-cnt' }, '');
    this.heroRow.append(this.offBtn, this.blanketBtn);

    this.filterEl = h('input', { class: 'cp-inp', type: 'search', placeholder: 'Filter all cameras…' }) as HTMLInputElement;
    this.filterEl.addEventListener('input', () => this.fillSelect());

    this.selEl = h('select', { class: 'cp-sel' }) as HTMLSelectElement;
    this.selEl.addEventListener('change', () => this.select(this.selEl.value || null));

    this.onlyBtn = h('button', { class: 'cp-btn', onclick: () => this.setOnly(!this.only), title: 'Keep underlying city as a dark ghost model and light up only projected areas' }, 'Ghost + Projected') as HTMLButtonElement;
    const navRow = h('div', { class: 'cp-row', style: 'margin-bottom:6px' },
      h('button', { class: 'cp-btn', onclick: () => this.step(-1) }, '◀ Prev'),
      h('button', { class: 'cp-btn', onclick: () => this.step(1) }, 'Next ▶'),
      this.onlyBtn,
      this.countEl,
    );

    this.statusEl = h('div', { class: 'cp-meta' }, 'Tap Blanket (5) or pick a camera. Frames cache as you pan.');
    const mk = (k: 'cams' | 'alpha' | 'yaw' | 'pitch' | 'fov' | 'height', label: string, min: number, max: number, step: number, val: number, unit: string) => {
      const out = h('span', {}, `${val}${unit}`);
      const inp = h('input', { type: 'range', min: String(min), max: String(max), step: String(step), value: String(val) }) as HTMLInputElement;
      inp.addEventListener('input', () => {
        const n = +inp.value;
        out.textContent = `${n}${unit}`;
        if (k === 'cams') {
          this.blanketCount = n;
          this.blanketBtn.textContent = `Blanket (${n})`;
          if (this.blanket) this.pickNearest(true);
          return;
        }
        if (k === 'alpha') { this.alpha = n / 100; U.uProjAlpha.value = this.alpha; return; }
        if (!this.active) return;
        this.active[k] = n;
        this.slots[0].dirty = true;
      });
      this.sliders[k] = inp; this.vals[k] = out;
      return h('div', { class: 'cp-sl' }, h('span', {}, label), inp, out);
    };
    const acts = h('div', { class: 'cp-row', style: 'margin-top:8px;margin-bottom:0' },
      h('button', { class: 'cp-btn', onclick: () => this.flyTo() }, 'Fly to cam'),
      h('button', { class: 'cp-btn', onclick: () => this.refreshAll(true) }, 'Refresh'),
      h('button', { class: 'cp-btn', onclick: () => { void navigator.clipboard?.writeText(JSON.stringify(this.active ?? this.poses, null, 2)); this.statusEl.textContent = this.active ? `Copied ${this.active.id} pose JSON.` : 'Copied all poses JSON.'; } }, 'Copy JSON'),
    );
    const card = h('div', { class: 'cp-card' }, this.heroRow, this.filterEl, this.selEl, navRow, this.statusEl,
      mk('cams', 'Cameras', 1, MAX_SLOTS, 1, this.blanketCount, ''),
      mk('alpha', 'Blend', 0, 100, 1, 88, '%'),
      mk('yaw', 'Yaw', 0, 359, 1, 0, '°'),
      mk('pitch', 'Pitch', -45, 25, 0.5, -10, '°'),
      mk('fov', 'FOV', 20, 90, 1, 48, '°'),
      mk('height', 'Height', 3, 60, 0.5, 11, 'm'),
      acts,
    );
    return h('div', { class: 'cp-wrap', style: 'display:none' }, style, pills, card);
  }

  private fillSelect() {
    const q = this.filterEl.value.trim().toLowerCase();
    const list = q ? this.poses.filter((p) => p.id.toLowerCase().includes(q) || p.label.toLowerCase().includes(q) || (p.quadrant ?? '').toLowerCase().includes(q)) : this.poses;
    this.selEl.replaceChildren(h('option', { value: '' }, `— ${list.length} cameras —`));
    for (const p of list) {
      const dir = p.compass ?? p.quadrant ?? '';
      const opt = h('option', { value: p.id }, `${p.id.toUpperCase()} · ${p.label}${dir ? ` (${dir})` : ''}`) as HTMLOptionElement;
      if (this.active?.id === p.id) opt.selected = true;
      this.selEl.append(opt);
    }
    this.countEl.textContent = `${list.length} / ${this.poses.length}`;
  }

  setOnly(on: boolean) {
    this.only = on;
    this.onlyBtn.classList.toggle('on', on);
    U.uProjOnly.value = on ? 1 : 0;
  }

  setBlanket(on: boolean) {
    clearInterval(this.refreshTimer);
    this.blanket = on;
    this.blanketBtn.classList.toggle('on', on);
    if (!on) { this.select(null); return; }
    this.active = null;
    this.offBtn.classList.remove('on');
    for (const b of this.btns.values()) b.classList.remove('on');
    if (this.selEl) this.selEl.value = '';
    this.lastBlanketKey = '';
    this.blanketCheck = 0;
    this.pickNearest(true);
    this.refreshTimer = window.setInterval(() => this.refreshAll(false), 30000);
  }

  private step(delta: number) {
    if (!this.poses.length) return;
    const idx = this.active ? this.poses.findIndex((p) => p.id === this.active!.id) : -1;
    const next = (idx + delta + this.poses.length) % this.poses.length;
    this.select(this.poses[next].id);
  }

  async load(): Promise<boolean> {
    try {
      const r = await fetch('/camera-poses.json');
      if (!r.ok) return false;
      const list = await r.json();
      if (!Array.isArray(list) || !list.length) return false;
      this.poses = list;
      const heroes = this.poses.filter((p) => p.landmarks?.length).slice(0, 3);
      for (const p of (heroes.length ? heroes : this.poses.slice(0, 3))) {
        const b = h('button', { class: 'cp-btn', onclick: () => this.select(p.id) }, p.id.toUpperCase()) as HTMLButtonElement;
        b.title = p.label;
        this.btns.set(p.id, b);
        this.heroRow.append(b);
      }
      this.fillSelect();
      this.panel.style.display = 'block';
      return true;
    } catch {
      return false;
    }
  }

  select(id: string | null) {
    clearInterval(this.refreshTimer);
    this.blanket = false;
    this.blanketBtn.classList.remove('on');
    this.offBtn.classList.toggle('on', !id);
    for (const [k, b] of this.btns) b.classList.toggle('on', k === id);
    if (this.selEl) this.selEl.value = id ?? '';
    if (!id) {
      this.active = null;
      for (let i = 0; i < MAX_SLOTS; i++) {
        this.slots[i].pose = null;
        this.slots[i].helper.visible = false;
        this.uTex(i).value = this.emptyTex;
      }
      U.uProjCount.value = 0;
      U.uProjOn.value = 0;
      U.uProjOnly.value = 0;
      this.statusEl.textContent = 'Projection off.';
      return;
    }
    const p = this.poses.find((x) => x.id === id);
    if (!p) return;
    this.active = p;
    for (let i = 1; i < MAX_SLOTS; i++) {
      this.slots[i].pose = null;
      this.slots[i].helper.visible = false;
      this.uTex(i).value = this.emptyTex;
    }
    this.slots[0].pose = p;
    this.slots[0].dirty = true;
    this.slots[0].helper.visible = true;
    U.uProjCount.value = 1;
    U.uProjOn.value = 1;
    U.uProjOnly.value = this.only ? 1 : 0;

    this.sliders.yaw.value = String(p.yaw); this.vals.yaw.textContent = `${p.yaw}°`;
    this.sliders.pitch.value = String(p.pitch); this.vals.pitch.textContent = `${p.pitch}°`;
    this.sliders.fov.value = String(p.fov); this.vals.fov.textContent = `${p.fov}°`;
    this.sliders.height.value = String(p.height); this.vals.height.textContent = `${p.height}m`;
    const dir = p.compass ?? p.quadrant ?? '';
    this.statusEl.textContent = `${p.label}${dir ? ` (${dir})` : ''} · loading frame…`;
    this.loadSlot(0, p, true);
    this.refreshTimer = window.setInterval(() => this.refreshAll(false), 30000);
    this.flyTo();
  }

  refreshForEntity(entity: { label?: string; props?: Record<string, any> }) {
    if (!this.poses.length) return;
    const imgUrl = typeof entity.props?.image === 'string' ? entity.props.image.trim() : '';
    const lbl = (entity.label ?? '').trim().toLowerCase();
    const pose = this.poses.find((p) => (imgUrl && p.url === imgUrl) || (lbl && p.label.toLowerCase() === lbl));
    if (!pose) return;

    if (this.blanket) {
      const idx = this.slots.findIndex((s) => s.pose?.id === pose.id);
      if (idx >= 0) {
        this.slots[idx].dirty = true;
        this.loadSlot(idx, pose, true);
        this.statusEl.textContent = `Refreshed ${pose.id.toUpperCase()} · cache: ${this.texCache.size}/${MAX_CACHE}`;
        return;
      }
    }
    this.select(pose.id);
  }

  private pickNearest(force = false) {
    if (!this.poses.length) return;
    const fx = this.en.rig.focus.x, fz = this.en.rig.focus.z;
    const nearest = [...this.poses]
      .map((p) => ({ p, d: Math.hypot(toX(p.lon) - fx, toZ(p.lat) - fz) }))
      .sort((a, b) => a.d - b.d)
      .slice(0, this.blanketCount)
      .map((x) => x.p);
    const key = nearest.map((p) => p.id).join(',');
    if (!force && key === this.lastBlanketKey) return;
    this.lastBlanketKey = key;

    for (let i = 0; i < MAX_SLOTS; i++) {
      const p = nearest[i] ?? null;
      const slot = this.slots[i];
      if (!p) {
        slot.pose = null;
        slot.helper.visible = false;
        this.uTex(i).value = this.emptyTex;
        continue;
      }
      const changed = slot.pose?.id !== p.id;
      slot.pose = p;
      slot.dirty = true;
      slot.helper.visible = true;
      const cached = this.texCache.get(p.id);
      if (cached) {
        this.uTex(i).value = cached.tex;
        if (Date.now() - cached.ts > 30000) this.loadSlot(i, p, false);
      } else if (changed || this.uTex(i).value === this.emptyTex) {
        this.loadSlot(i, p, false);
      }
    }
    U.uProjCount.value = nearest.length;
    U.uProjOn.value = nearest.length > 0 ? 1 : 0;
    U.uProjOnly.value = this.only ? 1 : 0;
    U.uProjAlpha.value = this.alpha;
    this.statusEl.textContent = `Blanket: ${nearest.map((p) => p.id.toUpperCase()).join(' · ')} (${this.texCache.size} cached)`;
  }

  private refreshAll(bust = false) {
    for (let i = 0; i < MAX_SLOTS; i++) {
      const p = this.slots[i].pose;
      if (p) this.loadSlot(i, p, bust);
    }
  }

  private loadSlot(idx: number, p: CameraPose, bust = false) {
    const slot = this.slots[idx];
    const ts = bust ? Date.now() : Math.floor(Date.now() / 15000);
    const src = `/api/img?u=${encodeURIComponent(p.url)}&t=${ts}`;
    this.loader.load(src, (t) => {
      t.colorSpace = THREE.SRGBColorSpace;
      t.wrapS = t.wrapT = THREE.ClampToEdgeWrapping;
      t.minFilter = THREE.LinearFilter;
      t.magFilter = THREE.LinearFilter;
      t.generateMipmaps = false;
      this.cachePut(p.id, t);
      if (slot.pose?.id !== p.id) return;
      this.uTex(idx).value = t;
      slot.dirty = true;
      if (!this.blanket && this.active?.id === p.id) {
        const dir = p.compass ?? p.quadrant ?? '';
        const lm = p.landmarks?.length ? ` · ${p.landmarks.slice(0, 3).join(', ')}` : '';
        this.statusEl.textContent = `${p.label}${dir ? ` (${dir})` : ''}${lm}`;
      }
    }, undefined, () => {
      if (!this.blanket && this.active?.id === p.id) this.statusEl.textContent = `Could not load ${p.id} image via /api/img.`;
    });
  }

  flyTo() {
    const p = this.active ?? this.slots[0].pose;
    if (!p) return;
    const x = toX(p.lon), z = toZ(p.lat);
    const yr = (p.yaw * Math.PI) / 180;
    this.en.rig.flyTo({
      x: x + Math.sin(yr) * 140,
      z: z - Math.cos(yr) * 140,
      dist: 340,
      az: p.yaw,
      tilt: 24,
    }, 1.4);
  }

  update(dt = 0) {
    if (this.blanket) {
      this.blanketCheck += dt;
      if (this.blanketCheck > 1.2) {
        this.blanketCheck = 0;
        this.pickNearest(false);
      }
    }
    const cityRebuilt = this.en.city.built !== this.lastBuilt;
    if (cityRebuilt) this.lastBuilt = this.en.city.built;

    for (let i = 0; i < MAX_SLOTS; i++) {
      const slot = this.slots[i];
      const p = slot.pose;
      if (!p) continue;
      if (!slot.dirty && !cityRebuilt) continue;
      slot.dirty = false;

      const x = toX(p.lon), z = toZ(p.lat);
      const ground = this.en.city.heightData ? this.en.city.height(x, z) : 0;
      const y = ground + p.height;
      const yr = (p.yaw * Math.PI) / 180, pr = (p.pitch * Math.PI) / 180;
      const far = p.far ?? 800;

      slot.cam.fov = p.fov;
      slot.cam.aspect = 4 / 3;
      slot.cam.near = 2;
      slot.cam.far = far;
      slot.cam.position.set(x, y, z);
      const dir = new THREE.Vector3(Math.sin(yr) * Math.cos(pr), Math.sin(pr), -Math.cos(yr) * Math.cos(pr));
      slot.cam.up.set(0, 1, 0);
      slot.cam.lookAt(x + dir.x * 100, y + dir.y * 100, z + dir.z * 100);
      slot.cam.updateMatrixWorld(true);
      slot.cam.updateProjectionMatrix();

      this.uPos(i).value.set(x, y, z);
      this.uFar(i).value = far;
      this.uMat(i).value.multiplyMatrices(slot.cam.projectionMatrix, slot.cam.matrixWorldInverse);
      this.en.drawDepth(slot.cam, slot.rt);
      this.updateHelper(slot, far);
    }
  }

  private updateHelper(slot: ProjSlot, far: number) {
    const inv = new THREE.Matrix4().multiplyMatrices(slot.cam.matrixWorld, slot.cam.projectionMatrixInverse);
    const d = Math.min(far, 180);
    const ndc = (a: number, b: number, c: number) => new THREE.Vector3(a, b, c).applyMatrix4(inv);
    const o = slot.cam.position.clone();
    const k = d / far;
    const corners = [ndc(-1, -1, 1), ndc(1, -1, 1), ndc(1, 1, 1), ndc(-1, 1, 1)].map((v) => v.clone().sub(o).multiplyScalar(k).add(o));
    const pts: number[] = [];
    for (let i = 0; i < 4; i++) {
      const a = corners[i], b = corners[(i + 1) % 4];
      pts.push(o.x, o.y, o.z, a.x, a.y, a.z, a.x, a.y, a.z, b.x, b.y, b.z);
    }
    slot.helper.geometry.dispose();
    slot.helper.geometry = new THREE.BufferGeometry().setAttribute('position', new THREE.Float32BufferAttribute(pts, 3));
  }
}
