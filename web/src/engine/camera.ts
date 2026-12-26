import * as THREE from 'three';

export interface Pose { x: number; z: number; dist: number; az: number; tilt: number }
const clamp = (v: number, a: number, b: number) => Math.min(b, Math.max(a, v));
const ease = (t: number) => (t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2);

/** Long-lens orbit camera with optional eye-level Street View (1.7 m height, 62° FOV, 360° drag-look & walk). */
export class CameraRig {
  cam = new THREE.PerspectiveCamera(20, 1, 10, 200000);
  /** az: compass bearing the camera looks toward; tilt: degrees above the horizon */
  pose: Pose = { x: 900, z: -300, dist: 6400, az: 318, tilt: 42 };
  goal: Pose = { ...this.pose };
  focus = new THREE.Vector3(); private focusY = 10;
  follow: (() => THREE.Vector3 | null) | null = null;
  onUser: (() => void) | null = null; onFollowLost: (() => void) | null = null;
  onStreetChange: ((on: boolean) => void) | null = null;

  // Street View (person-scale) state
  street = false;
  streetElev = 1.7; // metres above ground (1.7 m eye level … 250 m rooftop/drone)
  private streetYaw = 0;
  private streetPitch = 2; // slight upward look toward buildings
  private savedPose: Pose | null = null;

  private fly: { a: Pose; b: Pose; t: number; T: number; hop: number } | null = null;
  private ptr = new Map<number, { x: number; y: number }>(); private mode: 'pan' | 'rot' | null = null; private grab: THREE.Vector3 | null = null; private pinch = 0; private pinchAng = 0; private vel = { x: 0, z: 0 }; private moved = 0;
  private keys = new Set<string>(); drift = 0; private followBlend = 0;
  constructor(private el: HTMLElement, private groundAt: (r: THREE.Ray, o?: THREE.Vector3) => THREE.Vector3 | null, private h: (x: number, z: number) => number) {
    el.addEventListener('pointerdown', (e) => {
      el.setPointerCapture(e.pointerId); this.ptr.set(e.pointerId, { x: e.clientX, y: e.clientY }); this.moved = 0; this.vel.x = this.vel.z = 0;
      if (this.street) { this.mode = 'rot'; return; }
      if (this.ptr.size === 1) { this.mode = e.button === 2 || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey || e.button === 1 ? 'rot' : 'pan'; this.grab = this.rayGround(e.clientX, e.clientY); } else { this.mode = null; const [a, b] = [...this.ptr.values()]; this.pinch = Math.hypot(a.x - b.x, a.y - b.y); this.pinchAng = Math.atan2(b.y - a.y, b.x - a.x); }
    });
    el.addEventListener('pointermove', (e) => {
      const p = this.ptr.get(e.pointerId); if (!p) return; const dx = e.clientX - p.x, dy = e.clientY - p.y; this.moved += Math.abs(dx) + Math.abs(dy);
      if (this.street && this.ptr.size === 1) {
        p.x = e.clientX; p.y = e.clientY;
        this.streetYaw -= dx * 0.22;
        this.streetPitch = clamp(this.streetPitch - dy * 0.18, -55, 75);
        this.goal.az = this.streetYaw;
        this.pose.az = this.streetYaw;
        return;
      }
      if (this.ptr.size === 2) {
        p.x = e.clientX; p.y = e.clientY; const [a, b] = [...this.ptr.values()], d = Math.hypot(a.x - b.x, a.y - b.y), ang = Math.atan2(b.y - a.y, b.x - a.x); this.user();
        if (this.street) {
          const step = (d - this.pinch) * 0.35;
          const rad = (this.streetYaw * Math.PI) / 180;
          this.goal.x += Math.sin(rad) * step; this.goal.z -= Math.cos(rad) * step;
          this.pose.x = this.goal.x; this.pose.z = this.goal.z;
          this.pinch = d; this.pinchAng = ang; return;
        }
        if (this.pinch > 0) this.goal.dist = clamp(this.goal.dist * (this.pinch / Math.max(d, 1)), 120, 130000);
        const dd = Math.abs(d - this.pinch);
        let da = ang - this.pinchAng; if (da > Math.PI) da -= 2 * Math.PI; if (da < -Math.PI) da += 2 * Math.PI;
        if (Math.abs(da) > 0.004) this.goal.az -= (da * 180) / Math.PI;
        if (dd < 5) this.goal.tilt = clamp(this.goal.tilt + dy * 0.14, 10, 89);
        this.pinch = d; this.pinchAng = ang; return;
      }
      if (this.moved < 4) return; p.x = e.clientX; p.y = e.clientY;
      if (this.mode === 'rot') { this.user(true); this.goal.az -= dx * 0.28; this.goal.tilt = clamp(this.goal.tilt + dy * 0.2, 12, 89); }
      else if (this.mode === 'pan') { this.user(); const g = this.rayGround(e.clientX, e.clientY); if (g && this.grab) { const mx = this.grab.x - g.x, mz = this.grab.z - g.z; this.goal.x += mx; this.goal.z += mz; this.pose.x += mx; this.pose.z += mz; this.vel.x = this.vel.x * 0.6 + mx * 0.4; this.vel.z = this.vel.z * 0.6 + mz * 0.4; this.place(); } else this.grab = g; }
    });
    const up = (e: PointerEvent) => { if (this.ptr.delete(e.pointerId) && !this.street && this.mode === 'pan' && this.moved > 4) { this.goal.x += this.vel.x * 7; this.goal.z += this.vel.z * 7; } this.mode = null; if (!this.street && this.ptr.size === 1) { const [p] = this.ptr.values(); this.mode = 'pan'; this.grab = this.rayGround(p.x, p.y); } };
    el.addEventListener('pointerup', up); el.addEventListener('pointercancel', up); el.addEventListener('contextmenu', (e) => e.preventDefault());
    el.addEventListener('wheel', (e) => {
      e.preventDefault(); this.user(true);
      if (this.street) {
        const step = clamp(-e.deltaY * (e.deltaMode ? 18 : 1), -120, 120) * 0.22;
        const rad = (this.streetYaw * Math.PI) / 180;
        this.goal.x += Math.sin(rad) * step; this.goal.z -= Math.cos(rad) * step;
        return;
      }
      const k = Math.exp(clamp(e.deltaY * (e.deltaMode ? 18 : 1), -240, 240) * (e.ctrlKey ? 0.006 : 0.0016)), nd = clamp(this.goal.dist * k, 220, 130000), f = nd / this.goal.dist;
      if (!this.follow) { const g = this.rayGround(e.clientX, e.clientY); if (g && g.distanceTo(this.focus) < this.goal.dist * 1.5) { this.goal.x += (g.x - this.goal.x) * (1 - f); this.goal.z += (g.z - this.goal.z) * (1 - f); } } this.goal.dist = nd;
    }, { passive: false });
    addEventListener('keydown', (e) => { if ((e.target as HTMLElement).closest?.('input,textarea')) return; if (!e.metaKey && !e.ctrlKey) this.keys.add(e.key.toLowerCase()); }); addEventListener('keyup', (e) => this.keys.delete(e.key.toLowerCase())); addEventListener('blur', () => this.keys.clear());
  }

  /** Toggle person-scale Street View (~1.7 m eye height, 62° FOV, drag to look 360°, WASD/scroll to walk). */
  setStreetView(on: boolean, at?: { x: number; z: number; yaw?: number }) {
    if (on === this.street && !at) return;
    if (on) {
      if (!this.street) this.savedPose = { ...this.pose };
      this.street = true;
      this.fly = null;
      this.follow = null;
      if (at) {
        this.pose.x = this.goal.x = at.x;
        this.pose.z = this.goal.z = at.z;
      }
      this.streetYaw = at?.yaw ?? this.pose.az;
      this.streetPitch = 2;
      this.goal.az = this.pose.az = this.streetYaw;
      this.cam.fov = 62;
    } else {
      this.street = false;
      this.cam.fov = 20;
      if (this.savedPose) {
        this.goal = { ...this.savedPose };
        this.pose = { ...this.savedPose };
        this.savedPose = null;
      }
    }
    this.place();
    this.onStreetChange?.(this.street);
  }

  get wasDrag() { return this.moved > 6; }
  private user(keepFollow = false) { this.fly = null; this.drift = 0; if (!keepFollow && this.follow) { this.follow = null; this.onFollowLost?.(); } this.onUser?.(); }
  ray(cx: number, cy: number) { const r = this.el.getBoundingClientRect(), v = new THREE.Vector2(((cx - r.left) / r.width) * 2 - 1, -((cy - r.top) / r.height) * 2 + 1), rc = new THREE.Raycaster(); rc.setFromCamera(v, this.cam); return rc.ray; }
  private rayGround(cx: number, cy: number) { return this.groundAt(this.ray(cx, cy), new THREE.Vector3()); }
  flyTo(p: Partial<Pose>, T?: number) {
    if (this.street) this.setStreetView(false);
    const a = { ...this.pose }, b = { ...this.goal, ...p }; b.az = a.az + ((((b.az - a.az) % 360) + 540) % 360) - 180; const d = Math.hypot(b.x - a.x, b.z - a.z), hop = Math.max(0, d * 1.1 - Math.max(a.dist, b.dist)) * 0.8;
    this.follow = null; this.fly = { a, b, t: 0, T: T ?? clamp(0.9 + Math.log10(1 + d / 400) * 0.9, 0.9, 4), hop }; this.goal = { ...b };
  }
  startFollow(fn: () => THREE.Vector3 | null) { if (this.street) this.setStreetView(false); this.follow = fn; this.fly = null; this.followBlend = 0; }
  snap(p: Partial<Pose>) { if (this.street) this.setStreetView(false); Object.assign(this.pose, p); Object.assign(this.goal, p); this.fly = null; }
  /** Set eye height above local ground in Street View (clamped 1.7 m – 250 m). */
  setStreetElev(m: number) {
    this.streetElev = clamp(m, 1.7, 250);
    if (this.street) this.place();
  }

  private place() {
    const p = this.pose;
    if (this.street) {
      const groundY = Math.max(0, this.h(p.x, p.z));
      const eyeY = groundY + Math.max(1.7, this.streetElev);
      const yr = (this.streetYaw * Math.PI) / 180;
      const pr = (this.streetPitch * Math.PI) / 180;
      this.focus.set(p.x, eyeY, p.z);
      this.cam.position.set(p.x, eyeY, p.z);
      const tx = p.x + Math.sin(yr) * Math.cos(pr) * 100;
      const ty = eyeY + Math.sin(pr) * 100;
      const tz = p.z - Math.cos(yr) * Math.cos(pr) * 100;
      this.cam.up.set(0, 1, 0);
      this.cam.lookAt(tx, ty, tz);
      this.cam.near = 0.35;
      this.cam.far = 22000;
      this.cam.updateProjectionMatrix();
      this.cam.updateMatrixWorld(true);
      return;
    }
    const t = (p.tilt * Math.PI) / 180, a = (p.az * Math.PI) / 180; this.focus.set(p.x, this.focusY, p.z);
    const cx = p.x - Math.sin(a) * Math.cos(t) * p.dist;
    const cz = p.z + Math.cos(a) * Math.cos(t) * p.dist;
    const gCam = Math.max(0, this.h(cx, cz), this.h(cx * 0.8 + p.x * 0.2, cz * 0.8 + p.z * 0.2));
    const cy = Math.max(this.focusY + Math.sin(t) * p.dist, gCam + 12);
    this.cam.position.set(cx, cy, cz); this.cam.up.set(0, 1, 0);
    this.cam.lookAt(this.focus); this.cam.near = Math.max(0.5, Math.min(40, p.dist * 0.01)); this.cam.far = Math.max(16000, p.dist * (p.tilt < 25 ? 9 : 5) + 12000); this.cam.updateProjectionMatrix(); this.cam.updateMatrixWorld(true);
  }
  update(dt: number) {
    const g = this.goal, p = this.pose;
    if (this.keys.size) {
      const K = (k: string) => this.keys.has(k);
      const fw = (K('arrowup') || K('w') ? 1 : 0) - (K('arrowdown') || K('s') ? 1 : 0);
      const rt = (K('arrowright') || K('d') ? 1 : 0) - (K('arrowleft') || K('a') ? 1 : 0);
      if (this.street) {
        const s = 22 * dt, a = (this.streetYaw * Math.PI) / 180;
        if (fw || rt) { g.x += (Math.sin(a) * fw + Math.cos(a) * rt) * s; g.z += (-Math.cos(a) * fw + Math.sin(a) * rt) * s; }
        const ro = (K('q') ? 1 : 0) - (K('e') ? 1 : 0);
        if (ro) this.streetYaw += ro * 60 * dt;
      } else {
        const s = g.dist * 0.42 * dt, a = (g.az * Math.PI) / 180;
        if (fw || rt) { this.user(); g.x += (Math.sin(a) * fw + Math.cos(a) * rt) * s; g.z += (-Math.cos(a) * fw + Math.sin(a) * rt) * s; }
        const ro = (K('q') ? 1 : 0) - (K('e') ? 1 : 0); if (ro) { this.user(true); g.az += ro * 55 * dt; } const ti = (K('r') ? 1 : 0) - (K('f') ? 1 : 0); if (ti) { this.user(true); g.tilt = clamp(g.tilt + ti * 34 * dt, 12, 89); }
        const zo = (K('-') || K('_') ? 1 : 0) - (K('=') || K('+') ? 1 : 0); if (zo) { this.user(true); g.dist = clamp(g.dist * Math.exp(zo * dt * 1.4), 220, 130000); }
      }
    }
    if (this.street) {
      g.x = clamp(g.x, -26000, 29000); g.z = clamp(g.z, -27000, 25000);
      const k = 1 - Math.exp(-dt * 12);
      p.x += (g.x - p.x) * k; p.z += (g.z - p.z) * k;
      this.place();
      return;
    }
    if (this.drift) g.az += this.drift * dt;
    if (this.fly) {
      const f = this.fly; f.t = Math.min(1, f.t + dt / f.T); const e = ease(f.t), L = (a: number, b: number) => a + (b - a) * e; p.x = L(f.a.x, f.b.x); p.z = L(f.a.z, f.b.z); p.az = L(f.a.az, f.b.az); p.tilt = L(f.a.tilt, f.b.tilt); p.dist = Math.exp(L(Math.log(f.a.dist), Math.log(f.b.dist))) + Math.sin(f.t * Math.PI) ** 2 * f.hop; if (f.t >= 1) this.fly = null; else { Object.assign(g, f.b); }
    } else {
      if (this.follow) { const v = this.follow(); if (!v) { this.follow = null; this.onFollowLost?.(); } else { g.x = v.x; g.z = v.z; this.followBlend = Math.min(1, this.followBlend + dt * 0.7); } }
      g.x = clamp(g.x, -26000, 29000); g.z = clamp(g.z, -27000, 25000);
      const k = 1 - Math.exp(-dt * 9), kp = this.follow ? 1 - Math.exp(-dt * (2 + 10 * this.followBlend)) : this.mode === 'pan' ? 1 : 1 - Math.exp(-dt * 6); p.x += (g.x - p.x) * kp; p.z += (g.z - p.z) * kp; p.dist *= Math.exp((Math.log(g.dist) - Math.log(p.dist)) * k); p.az += (g.az - p.az) * k; p.tilt += (g.tilt - p.tilt) * k;
    }
    const fy = this.follow?.()?.y ?? Math.max(0, this.h(p.x, p.z)); this.focusY += (fy - this.focusY) * (1 - Math.exp(-dt * 4)); this.place();
  }
  resize(w: number, h: number) { this.cam.aspect = w / h; this.place(); }
}
