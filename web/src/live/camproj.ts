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

export class CamProjector {
  poses: CameraPose[] = [];
  active: CameraPose | null = null;
  alpha = 0.85;
  only = false;
  private onlyBtn!: HTMLButtonElement;
  private cam = new THREE.PerspectiveCamera(48, 4 / 3, 2, 850);
  private rt: THREE.WebGLRenderTarget;
  private tex: THREE.Texture | null = null;
  private prevTex: THREE.Texture | null = null;
  private emptyTex: THREE.DataTexture;
  private fadeT = 1;
  private readonly fadeSec = 0.9;
  private helper: THREE.LineSegments;
  private loader = new THREE.TextureLoader();
  private refreshTimer = 0;
  private panel: HTMLElement;
  private dirty = true;
  private lastBuilt = -1;
  private statusEl!: HTMLElement;
  private selEl!: HTMLSelectElement;
  private filterEl!: HTMLInputElement;
  private countEl!: HTMLElement;
  private sliders: Record<'yaw' | 'pitch' | 'fov' | 'height' | 'alpha', HTMLInputElement> = {} as any;
  private vals: Record<'yaw' | 'pitch' | 'fov' | 'height' | 'alpha', HTMLElement> = {} as any;
  private btns = new Map<string, HTMLButtonElement>();
  private offBtn!: HTMLButtonElement;
  private heroRow!: HTMLElement;

  constructor(private en: Engine) {
    this.rt = new THREE.WebGLRenderTarget(512, 512, { depthBuffer: true });
    const dt = new THREE.DepthTexture(512, 512, THREE.UnsignedIntType);
    dt.minFilter = dt.magFilter = THREE.NearestFilter;
    this.rt.depthTexture = dt;
    U.uProjDepth.value = dt;

    // 1x1 fallback texture so samplers are always bound
    this.emptyTex = new THREE.DataTexture(new Uint8Array([0, 0, 0, 255]), 1, 1);
    this.emptyTex.needsUpdate = true;
    U.uProjTex.value = this.emptyTex;
    U.uProjTexPrev.value = this.emptyTex;
    U.uProjMix.value = 1;

    this.helper = new THREE.LineSegments(
      new THREE.BufferGeometry(),
      new THREE.LineBasicMaterial({ color: 0xffd078, transparent: true, opacity: 0.75, depthTest: true }),
    );
    this.helper.visible = false;
    this.helper.renderOrder = 48;
    this.helper.frustumCulled = false;
    this.en.scene.add(this.helper);

    this.panel = this.buildUI();
    document.body.append(this.panel);
    addEventListener('keydown', (e) => {
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement || e.target instanceof HTMLSelectElement) return;
      if (e.key === 'c' || e.key === 'C') this.panel.classList.toggle('open');
    });
  }

  private buildUI(): HTMLElement {
    const style = h('style', {}, `
      .cp-wrap{position:fixed;left:16px;bottom:16px;z-index:25;font:12px/1.35 'Instrument Sans Variable',system-ui,sans-serif;color:#f3efe6}
      .cp-tog{background:rgba(16,18,22,.82);backdrop-filter:blur(10px);border:1px solid rgba(255,255,255,.16);color:#f3efe6;padding:6px 11px;border-radius:999px;cursor:pointer;font-weight:500;letter-spacing:.01em}
      .cp-tog:hover{background:rgba(28,32,38,.92)}
      .cp-card{display:none;margin-top:8px;width:308px;background:rgba(16,18,22,.9);backdrop-filter:blur(14px);border:1px solid rgba(255,255,255,.14);border-radius:12px;padding:12px;box-shadow:0 14px 40px rgba(0,0,0,.45)}
      .cp-wrap.open .cp-card{display:block}
      .cp-row{display:flex;flex-wrap:wrap;gap:5px;margin-bottom:8px;align-items:center}
      .cp-btn{background:rgba(255,255,255,.07);border:1px solid rgba(255,255,255,.12);color:#e9e4d8;padding:4px 8px;border-radius:7px;cursor:pointer;font-size:11px}
      .cp-btn:hover{background:rgba(255,255,255,.14)}
      .cp-btn.on{background:#e9c98c;color:#14161a;border-color:#e9c98c;font-weight:600}
      .cp-inp,.cp-sel{width:100%;box-sizing:border-box;background:rgba(255,255,255,.07);border:1px solid rgba(255,255,255,.14);color:#f3efe6;border-radius:7px;padding:5px 8px;font:inherit;font-size:11px;margin-bottom:6px}
      .cp-sel option{background:#181b20;color:#f3efe6}
      .cp-sl{display:grid;grid-template-columns:52px 1fr 42px;align-items:center;gap:6px;margin:4px 0;font-size:11px;color:#d6d0c4}
      .cp-sl input{width:100%;accent-color:#e9c98c}
      .cp-sl span:last-child{text-align:right;font-variant-numeric:tabular-nums;color:#f3efe6}
      .cp-meta{font-size:11px;color:#b8b1a3;margin:2px 0 8px}
      .cp-cnt{font-size:10px;color:#9a9387;margin-left:auto}
    `);
    const tog = h('button', { class: 'cp-tog', onclick: () => this.panel.classList.toggle('open'), title: 'Shortcut: C' }, 'Camera Projection');
    this.heroRow = h('div', { class: 'cp-row' });
    this.offBtn = h('button', { class: 'cp-btn on', onclick: () => this.select(null) }, 'Off') as HTMLButtonElement;
    this.countEl = h('span', { class: 'cp-cnt' }, '');
    this.heroRow.append(this.offBtn);

    this.filterEl = h('input', { class: 'cp-inp', type: 'search', placeholder: 'Filter all cameras (e.g. Deerfoot, Memorial, 108)…' }) as HTMLInputElement;
    this.filterEl.addEventListener('input', () => this.fillSelect());

    this.selEl = h('select', { class: 'cp-sel' }) as HTMLSelectElement;
    this.selEl.addEventListener('change', () => this.select(this.selEl.value || null));

    this.onlyBtn = h('button', { class: 'cp-btn', onclick: () => this.setOnly(!this.only), title: 'Hide geometry not seen by the active camera' }, 'Projected only') as HTMLButtonElement;
    const navRow = h('div', { class: 'cp-row', style: 'margin-bottom:6px' },
      h('button', { class: 'cp-btn', onclick: () => this.step(-1) }, '◀ Prev'),
      h('button', { class: 'cp-btn', onclick: () => this.step(1) }, 'Next ▶'),
      this.onlyBtn,
      this.countEl,
    );

    this.statusEl = h('div', { class: 'cp-meta' }, 'Pick a camera to project onto 3D.');
    const mk = (k: 'alpha' | 'yaw' | 'pitch' | 'fov' | 'height', label: string, min: number, max: number, step: number, val: number, unit: string) => {
      const out = h('span', {}, `${val}${unit}`);
      const inp = h('input', { type: 'range', min: String(min), max: String(max), step: String(step), value: String(val) }) as HTMLInputElement;
      inp.addEventListener('input', () => {
        const n = +inp.value;
        out.textContent = `${n}${unit}`;
        if (k === 'alpha') { this.alpha = n / 100; U.uProjAlpha.value = this.alpha; return; }
        if (!this.active) return;
        this.active[k] = n;
        this.dirty = true;
      });
      this.sliders[k] = inp; this.vals[k] = out;
      return h('div', { class: 'cp-sl' }, h('span', {}, label), inp, out);
    };
    const acts = h('div', { class: 'cp-row', style: 'margin-top:8px;margin-bottom:0' },
      h('button', { class: 'cp-btn', onclick: () => this.flyTo() }, 'Fly to cam'),
      h('button', { class: 'cp-btn', onclick: () => this.refreshFrame() }, 'Refresh'),
      h('button', { class: 'cp-btn', onclick: () => { void navigator.clipboard?.writeText(JSON.stringify(this.active ?? this.poses, null, 2)); this.statusEl.textContent = this.active ? `Copied ${this.active.id} pose JSON.` : 'Copied all poses JSON.'; } }, 'Copy JSON'),
    );
    const card = h('div', { class: 'cp-card' }, this.heroRow, this.filterEl, this.selEl, navRow, this.statusEl,
      mk('alpha', 'Blend', 0, 100, 1, 85, '%'),
      mk('yaw', 'Yaw', 0, 359, 1, 0, '°'),
      mk('pitch', 'Pitch', -45, 25, 0.5, -10, '°'),
      mk('fov', 'FOV', 20, 90, 1, 48, '°'),
      mk('height', 'Height', 3, 60, 0.5, 11, 'm'),
      acts,
    );
    return h('div', { class: 'cp-wrap', style: 'display:none' }, style, tog, card);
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
      // Show up to 3 landmark/calibrated hero cameras as quick buttons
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
    this.offBtn.classList.toggle('on', !id);
    for (const [k, b] of this.btns) b.classList.toggle('on', k === id);
    if (this.selEl) this.selEl.value = id ?? '';
    if (!id) {
      this.active = null;
      this.prevTex?.dispose();
      this.prevTex = null;
      this.tex?.dispose();
      this.tex = null;
      U.uProjTex.value = this.emptyTex;
      U.uProjTexPrev.value = this.emptyTex;
      U.uProjMix.value = 1;
      this.fadeT = 1;
      U.uProjOn.value = 0;
      U.uProjOnly.value = 0;
      this.helper.visible = false;
      this.statusEl.textContent = 'Projection off.';
      return;
    }
    const p = this.poses.find((x) => x.id === id);
    if (!p) return;
    this.active = p;
    this.sliders.yaw.value = String(p.yaw); this.vals.yaw.textContent = `${p.yaw}°`;
    this.sliders.pitch.value = String(p.pitch); this.vals.pitch.textContent = `${p.pitch}°`;
    this.sliders.fov.value = String(p.fov); this.vals.fov.textContent = `${p.fov}°`;
    this.sliders.height.value = String(p.height); this.vals.height.textContent = `${p.height}m`;
    const dir = p.compass ?? p.quadrant ?? '';
    this.statusEl.textContent = `${p.label}${dir ? ` (${dir})` : ''} · loading frame…`;
    this.dirty = true;
    this.helper.visible = true;
    this.refreshFrame();
    this.refreshTimer = window.setInterval(() => this.refreshFrame(), 30000);
    this.flyTo();
  }

  private refreshFrame() {
    if (!this.active) return;
    const p = this.active;
    const src = `/api/img?u=${encodeURIComponent(p.url)}&t=${Math.floor(Date.now() / 15000)}`;
    this.loader.load(src, (t) => {
      if (this.active?.id !== p.id) { t.dispose(); return; }
      t.colorSpace = THREE.SRGBColorSpace;
      t.wrapS = t.wrapT = THREE.ClampToEdgeWrapping;
      t.minFilter = THREE.LinearFilter;
      t.magFilter = THREE.LinearFilter;
      t.generateMipmaps = false;
      if (this.tex) {
        this.prevTex?.dispose();
        this.prevTex = this.tex;
        U.uProjTexPrev.value = this.prevTex;
        this.fadeT = 0;
        U.uProjMix.value = 0;
      } else {
        U.uProjTexPrev.value = t;
        this.fadeT = 1;
        U.uProjMix.value = 1;
      }
      this.tex = t;
      U.uProjTex.value = t;
      U.uProjAlpha.value = this.alpha;
      U.uProjOn.value = 1;
      U.uProjOnly.value = this.only ? 1 : 0;
      const dir = p.compass ?? p.quadrant ?? '';
      const lm = p.landmarks?.length ? ` · ${p.landmarks.slice(0, 3).join(', ')}` : '';
      this.statusEl.textContent = `${p.label}${dir ? ` (${dir})` : ''}${lm}`;
      this.dirty = true;
    }, undefined, () => {
      if (this.active?.id === p.id) this.statusEl.textContent = `Could not load ${p.id} image via /api/img.`;
    });
  }

  flyTo() {
    if (!this.active) return;
    const p = this.active, x = toX(p.lon), z = toZ(p.lat);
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
    if (this.fadeT < 1) {
      this.fadeT = Math.min(1, this.fadeT + dt / this.fadeSec);
      const s = this.fadeT * this.fadeT * (3 - 2 * this.fadeT);
      U.uProjMix.value = s;
      if (this.fadeT >= 1 && this.prevTex) {
        U.uProjTexPrev.value = this.tex ?? this.emptyTex;
        this.prevTex.dispose();
        this.prevTex = null;
      }
    }
    if (!this.active) return;
    const p = this.active;
    if (!this.dirty && this.en.city.built === this.lastBuilt) return;
    this.dirty = false;
    this.lastBuilt = this.en.city.built;

    const x = toX(p.lon), z = toZ(p.lat);
    const ground = this.en.city.heightData ? this.en.city.height(x, z) : 0;
    const y = ground + p.height;
    const yr = (p.yaw * Math.PI) / 180, pr = (p.pitch * Math.PI) / 180;
    const far = p.far ?? 800;

    this.cam.fov = p.fov;
    this.cam.aspect = 4 / 3;
    this.cam.near = 2;
    this.cam.far = far;
    this.cam.position.set(x, y, z);
    const dir = new THREE.Vector3(
      Math.sin(yr) * Math.cos(pr),
      Math.sin(pr),
      -Math.cos(yr) * Math.cos(pr),
    );
    this.cam.up.set(0, 1, 0);
    this.cam.lookAt(x + dir.x * 100, y + dir.y * 100, z + dir.z * 100);
    this.cam.updateMatrixWorld(true);
    this.cam.updateProjectionMatrix();

    U.uProjPos.value.set(x, y, z);
    U.uProjFar.value = far;
    U.uProjMat.value.multiplyMatrices(this.cam.projectionMatrix, this.cam.matrixWorldInverse);
    this.en.drawDepth(this.cam, this.rt);
    this.updateHelper(far);
  }

  private updateHelper(far: number) {
    const inv = new THREE.Matrix4().multiplyMatrices(this.cam.matrixWorld, this.cam.projectionMatrixInverse);
    const d = Math.min(far, 180);
    const ndc = (a: number, b: number, c: number) => new THREE.Vector3(a, b, c).applyMatrix4(inv);
    const o = this.cam.position.clone();
    const k = d / far;
    const corners = [ndc(-1, -1, 1), ndc(1, -1, 1), ndc(1, 1, 1), ndc(-1, 1, 1)].map((v) => v.clone().sub(o).multiplyScalar(k).add(o));
    const pts: number[] = [];
    for (let i = 0; i < 4; i++) {
      const a = corners[i], b = corners[(i + 1) % 4];
      pts.push(o.x, o.y, o.z, a.x, a.y, a.z, a.x, a.y, a.z, b.x, b.y, b.z);
    }
    this.helper.geometry.dispose();
    this.helper.geometry = new THREE.BufferGeometry().setAttribute('position', new THREE.Float32BufferAttribute(pts, 3));
  }
}
