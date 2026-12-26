import * as THREE from 'three';
import { LineSegments2 } from 'three/addons/lines/LineSegments2.js';
import { LineSegmentsGeometry } from 'three/addons/lines/LineSegmentsGeometry.js';
import { LineMaterial } from 'three/addons/lines/LineMaterial.js';
import { LAYERS, addLayer, type Layer } from './layers.ts';

/**
 * Baked spatial overlays beside a city's tiles (subsurface utilities, LRT tunnels, corridors, breaks, etc.).
 * /city/o/meta.json lists them; each is /city/o/<id>.json in metres east (x) and north (n) of city.json center:
 *   { lines?: [[x,n,x,n,...], ...], lineD?: number[], lineM?: Record<string,string>[],
 *     points?: [x,n,...], pointM?: Record<string,string>[] }
 *
 * Subsurface geometry modeled to City of Calgary / EPCOR (Edmonton) / ASTM C478 proportions:
 *  - Continuous pipes: cylindrical barrels scaled by diameter (`lineD`) + sphere elbow caps at every bend vertex
 *  - Cut-and-cover LRT tunnels: chamfered concrete rigid-frame box (`ExtrudeGeometry`, ~8.6 m × 5.4 m ratio)
 *  - Precast manholes: 4-part `LatheGeometry` (base slab → 1.2 m barrel → tapered cone → grade rings) + cast-iron lid
 *  - Fire hydrants: `LatheGeometry` barrel + domed bonnet + collar silhouette
 *  - Outfall headwalls: concrete flared portal block
 *  - Stations: chamfered underground platform volume + vertical access shaft
 *  - Architectural muted engineering palette aligned with the surface city model
 */
export interface OverlayInfo {
  id: string;
  name: string;
  color: string;
  group?: Layer['group'];
  note?: string;
  depthM?: number;
  width?: number;
  pointSize?: number;
  risers?: boolean;
  source?: string;
}

export interface OverlayHit {
  overlayId: string;
  name: string;
  color: string;
  kind: 'line' | 'point';
  depthM: number;
  source?: string;
  note?: string;
  x: number;
  z: number;
  meta: Record<string, string>;
  hl: number[];
}

const META_LABELS: Record<string, string> = {
  n: 'Name',
  t: 'Type',
  d: 'Diameter',
  m: 'Material',
  y: 'Year / Date',
  z: 'Pressure zone',
  l: 'Length',
  e: 'Rim elevation',
  r: 'Road / Street',
  s: 'Status',
  b: 'Building type',
  k: 'Break type',
  a: 'Address',
  o: 'Owner',
  c: 'Code / Direction',
  p: 'Stop #',
};

export function formatOverlayMeta(meta: Record<string, string>): [string, string][] {
  const order = ['n', 'p', 't', 'd', 'm', 'y', 'z', 'l', 'e', 'k', 's', 'b', 'a', 'r', 'o', 'c'];
  const out: [string, string][] = [];
  for (const k of order) if (meta[k]) out.push([META_LABELS[k] ?? k, meta[k]]);
  for (const [k, v] of Object.entries(meta)) if (!order.includes(k) && v) out.push([META_LABELS[k] ?? k, v]);
  return out;
}

// ---------------------------------------------------------------------------
// Parametric engineering unit geometries (built once, instanced thousands of times)
// ---------------------------------------------------------------------------

// Pipe barrel aligned along +Z (length 1, radius 1)
const GEO_PIPE = new THREE.CylinderGeometry(1, 1, 1, 12, 1, false);
GEO_PIPE.rotateX(Math.PI / 2);

// Pipe elbow / bend cap joint (radius 1)
const GEO_ELBOW = new THREE.SphereGeometry(1, 10, 8);

// Cut-and-cover chamfered twin-track LRT tunnel cross-section (normalized width 1.6, height 1.0, length 1 along Z)
const GEO_TUNNEL = (() => {
  const w = 0.8, h = 0.5, ch = 0.14;
  const s = new THREE.Shape();
  s.moveTo(-w + ch, -h);
  s.lineTo(w - ch, -h);
  s.lineTo(w, -h + ch);
  s.lineTo(w, h - ch);
  s.lineTo(w - ch, h);
  s.lineTo(-w + ch, h);
  s.lineTo(-w, h - ch);
  s.lineTo(-w, -h + ch);
  s.closePath();
  const g = new THREE.ExtrudeGeometry(s, { depth: 1, bevelEnabled: false, steps: 1 });
  g.translate(0, 0, -0.5);
  return g;
})();

// Precast concrete manhole profile (ASTM C478): height 0→1, base radius 1.0 → 0.52 neck → 0.56 collar
const GEO_MANHOLE = (() => {
  const pts = [
    new THREE.Vector2(0.0, 0.0),
    new THREE.Vector2(1.12, 0.0),   // base slab flange
    new THREE.Vector2(1.12, 0.07),
    new THREE.Vector2(1.0, 0.07),   // 1200-1800 mm barrel
    new THREE.Vector2(1.0, 0.62),
    new THREE.Vector2(0.52, 0.86),  // tapered cone section
    new THREE.Vector2(0.52, 0.94),  // grade adjustment neck rings
    new THREE.Vector2(0.58, 0.96),
    new THREE.Vector2(0.58, 1.0),   // frame seat
    new THREE.Vector2(0.0, 1.0),
  ];
  return new THREE.LatheGeometry(pts, 14);
})();

// Cast-iron Type 6 / 6A manhole cover & frame collar
const GEO_LID = new THREE.CylinderGeometry(0.62, 0.64, 0.16, 16);

// Fire hydrant stepped barrel + flange + domed bonnet
const GEO_HYDRANT = (() => {
  const pts = [
    new THREE.Vector2(0.0, 0.0),
    new THREE.Vector2(0.95, 0.0),
    new THREE.Vector2(0.95, 0.08),
    new THREE.Vector2(0.62, 0.12),
    new THREE.Vector2(0.58, 0.66),
    new THREE.Vector2(0.78, 0.68), // top flange collar
    new THREE.Vector2(0.78, 0.74),
    new THREE.Vector2(0.58, 0.78),
    new THREE.Vector2(0.42, 0.92), // domed bonnet
    new THREE.Vector2(0.18, 0.97),
    new THREE.Vector2(0.18, 1.0),  // operating nut
    new THREE.Vector2(0.0, 1.0),
  ];
  return new THREE.LatheGeometry(pts, 12);
})();

// Concrete outfall headwall with wingwalls
const GEO_OUTFALL = (() => {
  const s = new THREE.Shape();
  s.moveTo(-0.85, -0.5);
  s.lineTo(0.85, -0.5);
  s.lineTo(0.72, 0.5);
  s.lineTo(-0.72, 0.5);
  s.closePath();
  const g = new THREE.ExtrudeGeometry(s, { depth: 0.9, bevelEnabled: true, bevelThickness: 0.06, bevelSize: 0.05, bevelSegments: 1 });
  g.translate(0, 0, -0.45);
  return g;
})();

const GEO_SHAFT = new THREE.CylinderGeometry(1, 1, 1, 12);
// Break repair marker: flanged clamp collar on the main + slim vertical indicator pin to street grade
const GEO_CLAMP = new THREE.CylinderGeometry(1, 1, 1, 12);
const GEO_PIN = new THREE.CylinderGeometry(0.16, 0.16, 1, 8);
const GEO_PIN_CAP = new THREE.OctahedronGeometry(1, 0);
const Z_AXIS = new THREE.Vector3(0, 0, 1);

function classifyOverlay(id: string): 'tunnel' | 'corridor' | 'manhole' | 'outfall' | 'hydrant' | 'station' | 'break' | 'pipe' {
  if (/lrt-tracks|tunnel/i.test(id)) return 'tunnel';
  if (/corridor/i.test(id)) return 'corridor';
  if (/manhole/i.test(id)) return 'manhole';
  if (/outfall/i.test(id)) return 'outfall';
  if (/hydrant/i.test(id)) return 'hydrant';
  if (/station/i.test(id)) return 'station';
  if (/break/i.test(id)) return 'break';
  return 'pipe';
}

// Muted architectural engineering palette aligned with the surface model
function engineeringColor(id: string, fallback: string): THREE.Color {
  if (/water-mains/i.test(id)) return new THREE.Color('#4f8fb8');        // muted PVC / ductile blue
  if (/water-services/i.test(id)) return new THREE.Color('#74a8c4');     // lighter steel blue
  if (/drainage-storm/i.test(id)) return new THREE.Color('#668c82');     // sulphate-resistant RCP teal-concrete
  if (/drainage-combined/i.test(id)) return new THREE.Color('#9e6862');  // muted oxide slate
  if (/drainage-sanitary|sanitary-services/i.test(id)) return new THREE.Color('#9e7b5c'); // matte clay/terracotta
  if (/lrt-tracks/i.test(id)) return new THREE.Color('#8c96a0');         // precast tunnel concrete
  if (/lrt-stations/i.test(id)) return new THREE.Color('#6b8fb0');       // architectural station blue-slate
  if (/corridor/i.test(id)) return new THREE.Color('#a69262');           // weathered brass/concrete
  if (/manhole/i.test(id)) return new THREE.Color('#9aa3a8');            // precast concrete
  if (/outfall/i.test(id)) return new THREE.Color('#8b9694');            // concrete headwall
  if (/hydrant/i.test(id)) return new THREE.Color('#b85d4d');            // classic muted red hydrant
  if (/break/i.test(id)) return new THREE.Color('#d4a23b');              // amber alert ring
  return new THREE.Color(fallback);
}

function defaultDiamM(id: string): number {
  if (/sanitary-services/i.test(id)) return 0.25;
  if (/water-services/i.test(id)) return 0.18;
  if (/water-mains/i.test(id)) return 0.45;
  if (/drainage-storm/i.test(id)) return 0.65;
  if (/drainage-combined/i.test(id)) return 0.85;
  if (/drainage-sanitary/i.test(id)) return 0.55;
  if (/corridor/i.test(id)) return 1.8;
  return 0.45;
}

interface BuiltOverlay {
  info: OverlayInfo;
  group: THREE.Group;
  coreMats: THREE.MeshStandardMaterial[];
  shaftMats: THREE.MeshStandardMaterial[];
  pickLines: { verts: Float32Array; meta: Record<string, string>; cx: number; cz: number }[];
  pickPts: Float32Array;
  pickPtMeta: Record<string, string>[];
}

export class Overlays {
  private infos = new Map<string, OverlayInfo>();
  private built = new Map<string, BuiltOverlay | 'loading'>();
  private v = '';
  private xray = -1;
  private hlGroup = new THREE.Group();
  private _hover: OverlayHit | null = null;
  private _selected: OverlayHit | null = null;
  private _v0 = new THREE.Vector3();
  private _v1 = new THREE.Vector3();
  private _mid = new THREE.Vector3();
  private _dir = new THREE.Vector3();
  private _quat = new THREE.Quaternion();
  private _scl = new THREE.Vector3();
  private _mat4 = new THREE.Matrix4();

  constructor(private scene: THREE.Scene, private height: (x: number, z: number) => number) {
    this.hlGroup.renderOrder = 49;
    this.scene.add(this.hlGroup);
  }

  get hover(): OverlayHit | null { return this._hover; }
  set hover(h: OverlayHit | null) {
    if (h === this._hover) return;
    this._hover = h;
    this.refreshHighlight();
  }

  get selected(): OverlayHit | null { return this._selected; }
  set selected(h: OverlayHit | null) {
    if (h === this._selected) return;
    this._selected = h;
    this.refreshHighlight();
  }

  private refreshHighlight() {
    while (this.hlGroup.children.length) {
      const c = this.hlGroup.children.pop()!;
      if ((c as any).geometry) (c as any).geometry.dispose();
    }
    const h = this._selected ?? this._hover;
    if (!h || !h.hl.length) return;
    const isSel = h === this._selected;
    if (h.kind === 'line' && h.hl.length >= 6) {
      const segs: number[] = [];
      for (let i = 0; i + 5 < h.hl.length; i += 3) {
        segs.push(h.hl[i], h.hl[i + 1], h.hl[i + 2], h.hl[i + 3], h.hl[i + 4], h.hl[i + 5]);
      }
      if (segs.length) {
        const geo = new LineSegmentsGeometry().setPositions(segs);
        const mat = new LineMaterial({
          color: isSel ? 0xfff3c4 : 0xffffff,
          linewidth: isSel ? 5.2 : 3.8,
          transparent: true,
          opacity: isSel ? 1.0 : 0.85,
          depthTest: false,
          depthWrite: false,
        });
        const m = new LineSegments2(geo, mat);
        m.renderOrder = 49;
        m.frustumCulled = false;
        this.hlGroup.add(m);
      }
    } else if (h.kind === 'point' && h.hl.length >= 3) {
      const geo = new THREE.RingGeometry(4.2, 6.2, 24).rotateX(-Math.PI / 2);
      const mat = new THREE.MeshBasicMaterial({
        color: isSel ? 0xfff3c4 : 0xffffff,
        side: THREE.DoubleSide,
        transparent: true,
        opacity: 1.0,
        depthTest: false,
      });
      const m = new THREE.Mesh(geo, mat);
      m.position.set(h.hl[0], h.hl[1] + 0.5, h.hl[2]);
      m.renderOrder = 49;
      this.hlGroup.add(m);
    }
  }

  async load(): Promise<boolean> {
    try {
      const r = await fetch('/city/o/meta.json', { priority: 'low' });
      if (!r.ok) return false;
      const m = (await r.json()) as { v: string; overlays: OverlayInfo[] };
      this.v = m.v;
      for (const o of m.overlays) {
        this.infos.set(o.id, o);
        addLayer({
          id: 'o:' + o.id,
          name: o.name,
          group: o.group ?? 'Under the city',
          on: false,
          icon: 'dot',
          color: /^#[0-9a-f]{6}$/i.test(o.color) ? o.color : '#8c96a0',
          far: 99,
          note: o.note,
          overlay: o.id,
        });
      }
      return m.overlays.length > 0;
    } catch {
      return false;
    }
  }

  sync() {
    for (const l of LAYERS) {
      if (!l.overlay) continue;
      const b = this.built.get(l.overlay);
      if (b && b !== 'loading') {
        b.group.visible = l.on;
        if (!l.on && this._hover?.overlayId === l.overlay) this.hover = null;
        if (!l.on && this._selected?.overlayId === l.overlay) this.selected = null;
      } else if (!b && l.on) {
        this.built.set(l.overlay, 'loading');
        void this.build(l).then((res) => {
          if (res) {
            res.group.visible = l.on;
            this.built.set(l.overlay!, res);
            this.scene.add(res.group);
            if (this.xray >= 0) this.applyXray(res, this.xray);
          } else {
            this.built.delete(l.overlay!);
          }
        });
      }
    }
  }

  update(xray: number) {
    if (Math.abs(xray - this.xray) < 0.01) return;
    this.xray = xray;
    for (const b of this.built.values()) {
      if (b && b !== 'loading') this.applyXray(b, xray);
    }
  }

  private applyXray(b: BuiltOverlay, xray: number) {
    const op = 0.78 + 0.22 * xray;
    const em = 0.08 + 0.14 * xray;
    for (const m of b.coreMats) {
      m.opacity = op;
      m.emissiveIntensity = em;
    }
    for (const m of b.shaftMats) m.opacity = 0.35 + 0.35 * xray;
  }

  pick(sx: number, sy: number, cam: THREE.Camera, w: number, h: number): OverlayHit | null {
    const ptThresh = 11;
    const lnThresh = 8;
    let bestDist = Infinity;
    let best: OverlayHit | null = null;

    const proj = (x: number, y: number, z: number, out: THREE.Vector3): boolean => {
      out.set(x, y, z).project(cam);
      if (out.z < -1 || out.z > 1) return false;
      out.x = (out.x * 0.5 + 0.5) * w;
      out.y = (-out.y * 0.5 + 0.5) * h;
      return true;
    };

    for (const b of this.built.values()) {
      if (!b || b === 'loading' || !b.group.visible) continue;
      const depthM = b.info.depthM ?? 0;

      const np = b.pickPts.length / 3;
      for (let i = 0; i < np; i++) {
        const px = b.pickPts[i * 3];
        const py = b.pickPts[i * 3 + 1];
        const pz = b.pickPts[i * 3 + 2];
        if (!proj(px, py, pz, this._v0)) continue;
        const d = Math.hypot(this._v0.x - sx, this._v0.y - sy);
        if (d < ptThresh && d < bestDist) {
          bestDist = d;
          best = {
            overlayId: b.info.id,
            name: b.info.name,
            color: b.info.color,
            kind: 'point',
            depthM,
            source: b.info.source,
            note: b.info.note,
            x: px,
            z: pz,
            meta: b.pickPtMeta[i] ?? {},
            hl: [px, py, pz],
          };
        }
      }

      for (const pl of b.pickLines) {
        const v = pl.verts;
        for (let i = 0; i + 5 < v.length; i += 3) {
          if (!proj(v[i], v[i + 1], v[i + 2], this._v0)) continue;
          if (!proj(v[i + 3], v[i + 4], v[i + 5], this._v1)) continue;
          const vx = this._v1.x - this._v0.x;
          const vy = this._v1.y - this._v0.y;
          const len2 = vx * vx + vy * vy;
          let t = 0;
          if (len2 > 1e-4) t = Math.max(0, Math.min(1, ((sx - this._v0.x) * vx + (sy - this._v0.y) * vy) / len2));
          const cx = this._v0.x + t * vx;
          const cy = this._v0.y + t * vy;
          const d = Math.hypot(cx - sx, cy - sy);
          if (d < lnThresh && d + 1.5 < bestDist) {
            bestDist = d + 1.5;
            best = {
              overlayId: b.info.id,
              name: b.info.name,
              color: b.info.color,
              kind: 'line',
              depthM,
              source: b.info.source,
              note: b.info.note,
              x: pl.cx,
              z: pl.cz,
              meta: pl.meta,
              hl: Array.from(v),
            };
          }
        }
      }
    }
    return best;
  }

  private async build(l: Layer): Promise<BuiltOverlay | null> {
    try {
      const info = this.infos.get(l.overlay!) ?? { id: l.overlay!, name: l.name, color: l.color, note: l.note };
      const r = await fetch(`/city/o/${l.overlay}.json?v=${this.v}`);
      if (!r.ok) return null;
      const d = (await r.json()) as {
        lines?: number[][];
        lineD?: number[];
        lineM?: Record<string, string>[];
        points?: number[];
        pointM?: Record<string, string>[];
      };

      const g = new THREE.Group();
      const kind = classifyOverlay(info.id);
      const col = engineeringColor(info.id, l.color);
      const depthM = info.depthM ?? 0;
      const yOff = depthM > 0 ? -depthM : 2.5;
      const coreMats: THREE.MeshStandardMaterial[] = [];
      const shaftMats: THREE.MeshStandardMaterial[] = [];
      const pickLines: BuiltOverlay['pickLines'] = [];

      // 1. Line features -> continuous cylindrical pipes + elbow caps, or chamfered LRT tunnel boxes
      const lines = d.lines ?? [];
      if (lines.length) {
        const hasD = Array.isArray(d.lineD) && d.lineD.some((v) => v > 0);
        const baseD = defaultDiamM(info.id);
        const segs: { ax: number; ay: number; az: number; bx: number; by: number; bz: number; diamM: number }[] = [];
        const joints: { x: number; y: number; z: number; r: number }[] = [];
        const isBox = kind === 'tunnel' || kind === 'corridor';

        for (let idx = 0; idx < lines.length; idx++) {
          const s = lines[idx];
          const diamM = hasD && (d.lineD![idx] ?? 0) > 0 ? Math.max(0.18, d.lineD![idx] / 1000) : baseD;
          const rPipe = Math.max(0.65, diamM * 1.9);
          const verts: number[] = [];
          let sumX = 0, sumZ = 0, cnt = 0;

          for (let i = 0; i + 3 < s.length; i += 2) {
            const x0 = s[i], n0 = s[i + 1], x1 = s[i + 2], n1 = s[i + 3];
            const k = Math.max(1, Math.ceil(Math.hypot(x1 - x0, n1 - n0) / 40));
            for (let j = 0; j < k; j++) {
              const f0 = j / k, f1 = (j + 1) / k;
              const ax = x0 + (x1 - x0) * f0, an = n0 + (n1 - n0) * f0;
              const bx = x0 + (x1 - x0) * f1, bn = n0 + (n1 - n0) * f1;
              const ay = this.height(ax, -an) + yOff;
              const by = this.height(bx, -bn) + yOff;
              segs.push({ ax, ay, az: -an, bx, by, bz: -bn, diamM });
              if (!isBox && j === 0 && joints.length < 32000) joints.push({ x: ax, y: ay, z: -an, r: rPipe * 1.03 });
              if (j === 0) verts.push(ax, ay, -an);
              verts.push(bx, by, -bn);
              sumX += ax; sumZ += -an; cnt++;
            }
          }
          if (!isBox && s.length >= 4 && joints.length < 32000) {
            const lx = s[s.length - 2], ln = s[s.length - 1];
            joints.push({ x: lx, y: this.height(lx, -ln) + yOff, z: -ln, r: rPipe * 1.03 });
          }
          if (cnt > 0 && verts.length >= 6) {
            pickLines.push({ verts: new Float32Array(verts), meta: d.lineM?.[idx] ?? {}, cx: sumX / cnt, cz: sumZ / cnt });
          }
        }

        // Calm matte concrete / satin PVC engineering material
        const mat = new THREE.MeshStandardMaterial({
          color: col,
          emissive: col,
          emissiveIntensity: 0.10,
          roughness: isBox || /storm|sanitary/.test(info.id) ? 0.78 : 0.42,
          metalness: isBox ? 0.08 : /water/.test(info.id) ? 0.25 : 0.1,
          transparent: true,
          opacity: 0.90,
          depthTest: false,
          depthWrite: false,
        });
        coreMats.push(mat);

        const maxSegs = Math.min(segs.length, 32000);
        const inst = new THREE.InstancedMesh(isBox ? GEO_TUNNEL : GEO_PIPE, mat, maxSegs);
        for (let i = 0; i < maxSegs; i++) {
          const sg = segs[i];
          this._v0.set(sg.ax, sg.ay, sg.az);
          this._v1.set(sg.bx, sg.by, sg.bz);
          const len = this._v0.distanceTo(this._v1);
          if (len < 0.05) {
            this._mat4.makeScale(0, 0, 0);
            inst.setMatrixAt(i, this._mat4);
            continue;
          }
          this._mid.addVectors(this._v0, this._v1).multiplyScalar(0.5);
          this._dir.subVectors(this._v1, this._v0).normalize();
          this._quat.setFromUnitVectors(Z_AXIS, this._dir);
          if (isBox) {
            // Twin-track rigid-frame LRT box ~8.6 m wide × 5.4 m tall ratio
            const h = kind === 'tunnel' ? 5.4 : 4.2;
            this._scl.set(h, h, len + 0.6);
          } else {
            const r = Math.max(0.65, sg.diamM * 1.9);
            this._scl.set(r, r, len + 0.05);
          }
          this._mat4.compose(this._mid, this._quat, this._scl);
          inst.setMatrixAt(i, this._mat4);
        }
        inst.instanceMatrix.needsUpdate = true;
        inst.renderOrder = 44;
        inst.frustumCulled = false;
        g.add(inst);

        // Smooth elbow caps at pipe bends so runs look continuous
        if (!isBox && joints.length) {
          const jInst = new THREE.InstancedMesh(GEO_ELBOW, mat, joints.length);
          for (let i = 0; i < joints.length; i++) {
            const jt = joints[i];
            this._mat4.compose(this._v0.set(jt.x, jt.y, jt.z), this._quat.identity(), this._scl.set(jt.r, jt.r, jt.r));
            jInst.setMatrixAt(i, this._mat4);
          }
          jInst.instanceMatrix.needsUpdate = true;
          jInst.renderOrder = 44;
          jInst.frustumCulled = false;
          g.add(jInst);
        }
      }

      // 2. Point features -> ASTM C478 / municipal engineering shapes
      const rawPts = d.points ?? [];
      const Q: number[] = [];
      const np = Math.min(rawPts.length / 2, 6000);
      if (np > 0) {
        const matMain = new THREE.MeshStandardMaterial({
          color: col,
          emissive: col,
          emissiveIntensity: kind === 'break' ? 0.35 : 0.08,
          roughness: kind === 'hydrant' ? 0.38 : 0.78,
          metalness: kind === 'hydrant' ? 0.45 : 0.08,
          transparent: true,
          opacity: 0.92,
          depthTest: false,
          depthWrite: false,
        });
        coreMats.push(matMain);

        const ironMat = new THREE.MeshStandardMaterial({
          color: new THREE.Color('#3b4046'),
          roughness: 0.55,
          metalness: 0.65,
          transparent: true,
          opacity: 0.95,
          depthTest: false,
          depthWrite: false,
        });
        coreMats.push(ironMat);

        const shaftMat = new THREE.MeshStandardMaterial({
          color: col,
          roughness: 0.85,
          metalness: 0.05,
          transparent: true,
          opacity: 0.48,
          depthTest: false,
          depthWrite: false,
        });
        shaftMats.push(shaftMat);

        const pts: { x: number; gh: number; y: number; z: number }[] = [];
        for (let i = 0; i < np; i++) {
          const x = rawPts[i * 2], n = rawPts[i * 2 + 1];
          const gh = this.height(x, -n);
          const y = gh + (depthM > 0 ? -depthM : 3);
          pts.push({ x, gh, y, z: -n });
          Q.push(x, y, -n);
        }

        if (kind === 'manhole') {
          // 4-part ASTM C478 precast concrete barrel + cone + neck rings + cast-iron Type 6 lid
          const mh = new THREE.InstancedMesh(GEO_MANHOLE, matMain, np);
          const lid = new THREE.InstancedMesh(GEO_LID, ironMat, np);
          for (let i = 0; i < np; i++) {
            const p = pts[i];
            const h = Math.max(2.2, p.gh - p.y);
            this._mat4.compose(this._v0.set(p.x, p.y, p.z), this._quat.identity(), this._scl.set(1.25, h, 1.25));
            mh.setMatrixAt(i, this._mat4);
            this._mat4.compose(this._v0.set(p.x, p.gh + 0.05, p.z), this._quat.identity(), this._scl.set(1.25, 1.2, 1.25));
            lid.setMatrixAt(i, this._mat4);
          }
          mh.instanceMatrix.needsUpdate = lid.instanceMatrix.needsUpdate = true;
          mh.renderOrder = 43; lid.renderOrder = 45;
          mh.frustumCulled = lid.frustumCulled = false;
          g.add(mh, lid);
        } else if (kind === 'station') {
          const box = new THREE.InstancedMesh(GEO_TUNNEL, matMain, np);
          const shaft = new THREE.InstancedMesh(GEO_SHAFT, shaftMat, np);
          for (let i = 0; i < np; i++) {
            const p = pts[i];
            const h = Math.max(2.5, p.gh - p.y);
            this._mat4.compose(this._v0.set(p.x, p.y, p.z), this._quat.identity(), this._scl.set(12, 8.5, 28));
            box.setMatrixAt(i, this._mat4);
            this._mat4.compose(this._v0.set(p.x, p.y + h * 0.5, p.z), this._quat.identity(), this._scl.set(2.0, h, 2.0));
            shaft.setMatrixAt(i, this._mat4);
          }
          box.instanceMatrix.needsUpdate = shaft.instanceMatrix.needsUpdate = true;
          shaft.renderOrder = 43; box.renderOrder = 45;
          box.frustumCulled = shaft.frustumCulled = false;
          g.add(shaft, box);
        } else if (kind === 'outfall') {
          const head = new THREE.InstancedMesh(GEO_OUTFALL, matMain, np);
          for (let i = 0; i < np; i++) {
            const p = pts[i];
            this._mat4.compose(this._v0.set(p.x, p.y, p.z), this._quat.identity(), this._scl.set(4.5, 4.2, 4.5));
            head.setMatrixAt(i, this._mat4);
          }
          head.instanceMatrix.needsUpdate = true;
          head.renderOrder = 45;
          head.frustumCulled = false;
          g.add(head);
        } else if (kind === 'hydrant') {
          const hyd = new THREE.InstancedMesh(GEO_HYDRANT, matMain, np);
          for (let i = 0; i < np; i++) {
            const p = pts[i];
            this._mat4.compose(this._v0.set(p.x, p.gh, p.z), this._quat.identity(), this._scl.set(1.15, 3.4, 1.15));
            hyd.setMatrixAt(i, this._mat4);
          }
          hyd.instanceMatrix.needsUpdate = true;
          hyd.renderOrder = 45;
          hyd.frustumCulled = false;
          g.add(hyd);
        } else {
          // Water main breaks: compact repair clamp collar + thin vertical pin + small faceted cap
          const clamp = new THREE.InstancedMesh(GEO_CLAMP, matMain, np);
          const pin = new THREE.InstancedMesh(GEO_PIN, shaftMat, np);
          const cap = new THREE.InstancedMesh(GEO_PIN_CAP, matMain, np);
          for (let i = 0; i < np; i++) {
            const p = pts[i];
            const h = Math.max(1.8, p.gh - p.y);
            this._mat4.compose(this._v0.set(p.x, p.y, p.z), this._quat.identity(), this._scl.set(2.0, 1.4, 2.0));
            clamp.setMatrixAt(i, this._mat4);
            this._mat4.compose(this._v0.set(p.x, p.y + h * 0.5, p.z), this._quat.identity(), this._scl.set(1.0, h, 1.0));
            pin.setMatrixAt(i, this._mat4);
            this._mat4.compose(this._v0.set(p.x, p.gh + 0.9, p.z), this._quat.identity(), this._scl.set(1.2, 1.2, 1.2));
            cap.setMatrixAt(i, this._mat4);
          }
          clamp.instanceMatrix.needsUpdate = pin.instanceMatrix.needsUpdate = cap.instanceMatrix.needsUpdate = true;
          pin.renderOrder = 43; clamp.renderOrder = 44; cap.renderOrder = 45;
          clamp.frustumCulled = pin.frustumCulled = cap.frustumCulled = false;
          g.add(clamp, pin, cap);
        }
      }

      return {
        info,
        group: g,
        coreMats,
        shaftMats,
        pickLines,
        pickPts: new Float32Array(Q),
        pickPtMeta: d.pointM ?? [],
      };
    } catch {
      return null;
    }
  }
}
