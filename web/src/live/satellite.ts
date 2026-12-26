import * as THREE from 'three';
import { CITY } from '../../../shared/city.ts';
import { toLat, toLon, toX, toZ } from '../../../shared/geo.ts';
import { U } from '../engine/env.ts';
import { layer } from './layers.ts';

/**
 * Live-streamed free map & imagery drapes projected DIRECTLY inside ground.ts and buildings.ts shaders
 * (`uOrthoTex` / `uOrthoBox`), including all keyless sources from God's Eye View plus municipal 7.5 cm:
 *  - `ortho75`:   City of Calgary (`CurrentOrthophoto`) / City of Edmonton (`2019_RGB_Pictometry`)
 *  - `osm`:       OpenStreetMap standard tiles (`tile.openstreetmap.org`)
 *  - `satellite`: Esri World Imagery (`services.arcgisonline.com`)
 *  - `nasaGibs`:  NASA GIBS VIIRS daily true-color WMTS (`gibs.earthdata.nasa.gov`)
 */
const ESRI_ATTR = 'Satellite: Esri, Maxar, Earthstar Geographics, and the GIS User Community';
const OSM_ATTR = 'Map: © OpenStreetMap contributors (ODbL)';
const GIBS_ATTR = 'Recent Imagery: NASA GIBS / VIIRS SNPP True Color';

const ORTHO_SERVICES: Record<string, { url: string; attr: string }> = {
  calgary: {
    url: 'https://gis.calgary.ca/arcgis/rest/services/pub_Orthophotos/CurrentOrthophoto/ImageServer/exportImage',
    attr: 'Orthophoto: City of Calgary Open Data (CurrentOrthophoto, 7.5 cm)',
  },
  edmonton: {
    url: 'https://gis.edmonton.ca/site1/rest/services/Imagery_Public/2019_RGB_Pictometry/ImageServer/exportImage',
    attr: 'Orthophoto: City of Edmonton Open Data (Imagery_Public)',
  },
};

function lonToTileX(lon: number, z: number): number { return ((lon + 180) / 360) * (1 << z); }
function latToTileY(lat: number, z: number): number {
  const rad = (lat * Math.PI) / 180;
  return ((1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2) * (1 << z);
}
function tileXToLon(x: number, z: number): number { return (x / (1 << z)) * 360 - 180; }
function tileYToLat(y: number, z: number): number {
  const n = Math.PI - (2 * Math.PI * y) / (1 << z);
  return (180 / Math.PI) * Math.atan(0.5 * (Math.exp(n) - Math.exp(-n)));
}

function yesterdayIso(): string {
  return new Date(Date.now() - 86400e3).toISOString().slice(0, 10);
}

interface TexEntry { tex: THREE.Texture; box: THREE.Vector4 }

export class SatelliteDrape {
  private emptyTex: THREE.DataTexture;
  private cache = new Map<string, TexEntry>();
  private tileCache = new Map<string, HTMLImageElement>();
  private loading = new Set<string>();
  private orthoKey = '';
  private xyzKeys = new Map<string, string>();
  private lastFx = 0;
  private lastFz = 0;
  private lastDist = 1800;
  private lastCheck = 0;
  private creditEl: HTMLElement;

  constructor(_scene: THREE.Scene, _height: (x: number, z: number) => number) {
    this.emptyTex = new THREE.DataTexture(new Uint8Array([0, 0, 0, 255]), 1, 1);
    this.emptyTex.needsUpdate = true;
    U.uOrthoTex.value = this.emptyTex;
    U.uOrthoOn.value = 0;
    U.uOrthoAlpha.value = 0.9;

    this.creditEl = document.createElement('div');
    this.creditEl.style.cssText =
      'position:fixed;right:14px;bottom:14px;z-index:20;font:10px/1.3 system-ui,sans-serif;color:rgba(243,239,230,.82);background:rgba(12,15,20,.68);backdrop-filter:blur(6px);padding:3px 8px;border-radius:6px;pointer-events:none;display:none;max-width:60vw;text-align:right';
    document.body.append(this.creditEl);
  }

  private apply(id: string, alpha: number, attr: string) {
    const entry = this.cache.get(id);
    this.creditEl.textContent = attr;
    this.creditEl.style.display = 'block';
    if (entry) {
      U.uOrthoTex.value = entry.tex;
      U.uOrthoBox.value.copy(entry.box);
      U.uOrthoAlpha.value = alpha;
      U.uOrthoOn.value = 1;
      return true;
    }
    return false;
  }

  private zoomForDist(dist: number): number {
    if (dist > 5500) return 13;
    if (dist > 2800) return 14;
    if (dist > 1400) return 15;
    if (dist > 700) return 16;
    if (dist > 320) return 17;
    return 18;
  }

  private osmUrl = (z: number, x: number, y: number) => `https://tile.openstreetmap.org/${z}/${x}/${y}.png`;
  private esriUrl = (z: number, x: number, y: number) => `https://services.arcgisonline.com/arcgis/rest/services/World_Imagery/MapServer/tile/${z}/${y}/${x}`;

  sync() {
    const svc = ORTHO_SERVICES[CITY.id];

    if (layer('ortho75').on && svc) {
      if (!this.apply('ortho75', 0.92, svc.attr) && !this.loading.has('ortho75')) {
        this.orthoKey = '';
        void this.loadOrtho(svc.url, this.lastFx, this.lastFz, this.lastDist > 3000 ? 5600 : 2400);
      }
      return;
    }

    if (layer('osm').on) {
      const z = this.zoomForDist(this.lastDist);
      if (!this.apply('osm', 0.90, `${OSM_ATTR} · z${z}`) && !this.loading.has('osm')) {
        this.xyzKeys.delete('osm');
        void this.loadXyzPatch('osm', z, this.lastFx, this.lastFz, 2, this.osmUrl);
      }
      return;
    }

    if (layer('satellite').on) {
      const z = this.zoomForDist(this.lastDist);
      if (!this.apply('satellite', 0.85, `${ESRI_ATTR} · z${z}`) && !this.loading.has('satellite')) {
        this.xyzKeys.delete('satellite');
        void this.loadXyzPatch('satellite', z, this.lastFx, this.lastFz, 2, this.esriUrl);
      }
      return;
    }

    if (layer('nasaGibs').on) {
      if (!this.apply('nasaGibs', 0.85, GIBS_ATTR) && !this.loading.has('nasaGibs')) {
        const day = yesterdayIso();
        void this.loadXyz('nasaGibs', 9, (z, x, y) => `https://gibs.earthdata.nasa.gov/wmts/epsg3857/best/VIIRS_SNPP_CorrectedReflectance_TrueColor/default/${day}/GoogleMapsCompatible_Level9/${z}/${y}/${x}.jpg`);
      }
      return;
    }

    this.creditEl.style.display = 'none';
    U.uOrthoOn.value = 0;
  }

  /** Dynamically refines active high-res drapes as the user zooms/pans. */
  update(fx: number, fz: number, dist: number, now: number) {
    this.lastFx = fx;
    this.lastFz = fz;
    this.lastDist = dist;

    if (layer('ortho75').on) {
      const svc = ORTHO_SERVICES[CITY.id];
      if (!svc || now - this.lastCheck < 900 || this.loading.has('ortho75')) return;
      this.lastCheck = now;

      const span = dist > 3000 ? 5600 : Math.max(154, Math.min(2400, Math.round((dist * 0.95) / 128) * 128));
      const qx = dist > 3000 ? Math.round(fx / 1200) * 1200 : Math.round(fx / (span * 0.25)) * (span * 0.25);
      const qz = dist > 3000 ? Math.round(fz / 1200) * 1200 : Math.round(fz / (span * 0.25)) * (span * 0.25);
      const key = `${qx},${qz},${span}`;
      if (key === this.orthoKey) return;
      this.orthoKey = key;
      void this.loadOrtho(svc.url, qx, qz, span);
      return;
    }

    const xyzId = layer('osm').on ? 'osm' : layer('satellite').on ? 'satellite' : '';
    if (!xyzId) return;
    if (now - this.lastCheck < 650 || this.loading.has(xyzId)) return;
    this.lastCheck = now;

    const z = this.zoomForDist(dist);
    const tcx = Math.floor(lonToTileX(toLon(fx), z));
    const tcy = Math.floor(latToTileY(toLat(fz), z));
    const key = `${z},${tcx},${tcy}`;
    if (key === this.xyzKeys.get(xyzId)) return;
    this.xyzKeys.set(xyzId, key);
    void this.loadXyzPatch(xyzId, z, fx, fz, 2, xyzId === 'osm' ? this.osmUrl : this.esriUrl);
  }

  private async loadXyzPatch(id: string, z: number, fx: number, fz: number, radius: number, urlFn: (z: number, x: number, y: number) => string) {
    this.loading.add(id);
    const tcx = Math.floor(lonToTileX(toLon(fx), z));
    const tcy = Math.floor(latToTileY(toLat(fz), z));
    const maxTile = (1 << z) - 1;
    const x0 = Math.max(0, tcx - radius), x1 = Math.min(maxTile, tcx + radius);
    const y0 = Math.max(0, tcy - radius), y1 = Math.min(maxTile, tcy + radius);
    const key = `${z},${tcx},${tcy}`;
    this.xyzKeys.set(id, key);
    try {
      const cols = Math.max(1, x1 - x0 + 1);
      const rows = Math.max(1, y1 - y0 + 1);
      const tilePx = 256;

      const canvas = document.createElement('canvas');
      canvas.width = cols * tilePx;
      canvas.height = rows * tilePx;
      const ctx = canvas.getContext('2d')!;

      const jobs: Promise<void>[] = [];
      for (let ty = y0; ty <= y1; ty++) {
        for (let tx = x0; tx <= x1; tx++) {
          const cx = (tx - x0) * tilePx;
          const cy = (ty - y0) * tilePx;
          const tkey = `${id}:${z}:${tx}:${ty}`;
          const cached = this.tileCache.get(tkey);
          if (cached) {
            ctx.drawImage(cached, cx, cy, tilePx, tilePx);
            continue;
          }
          jobs.push(new Promise<void>((resolve) => {
            const img = new Image();
            img.crossOrigin = 'anonymous';
            img.onload = () => {
              this.tileCache.set(tkey, img);
              if (this.tileCache.size > 160) {
                const oldest = this.tileCache.keys().next().value;
                if (oldest) this.tileCache.delete(oldest);
              }
              ctx.drawImage(img, cx, cy, tilePx, tilePx);
              resolve();
            };
            img.onerror = () => resolve();
            img.src = urlFn(z, tx, ty);
          }));
        }
      }
      await Promise.all(jobs);
      if (this.xyzKeys.get(id) !== key) return;

      const xMin = toX(tileXToLon(x0, z)), xMax = toX(tileXToLon(x1 + 1, z));
      const zMin = toZ(tileYToLat(y0, z)), zMax = toZ(tileYToLat(y1 + 1, z));
      const box = new THREE.Vector4(xMin, zMin, Math.max(1, xMax - xMin), Math.max(1, zMax - zMin));

      this.cache.get(id)?.tex.dispose();
      const tex = new THREE.CanvasTexture(canvas);
      tex.colorSpace = THREE.SRGBColorSpace;
      tex.minFilter = THREE.LinearMipmapLinearFilter;
      tex.magFilter = THREE.LinearFilter;
      tex.anisotropy = 4;
      this.cache.set(id, { tex, box });
      this.sync();
    } finally {
      this.loading.delete(id);
    }
  }

  private async loadXyz(id: string, z: number, urlFn: (z: number, x: number, y: number) => string) {
    this.loading.add(id);
    try {
      const b = CITY.bounds;
      const x0 = Math.floor(lonToTileX(b.west, z));
      const x1 = Math.floor(lonToTileX(b.east, z));
      const y0 = Math.floor(latToTileY(b.north, z));
      const y1 = Math.floor(latToTileY(b.south, z));
      const cols = Math.max(1, x1 - x0 + 1);
      const rows = Math.max(1, y1 - y0 + 1);
      const tilePx = 256;

      const canvas = document.createElement('canvas');
      canvas.width = cols * tilePx;
      canvas.height = rows * tilePx;
      const ctx = canvas.getContext('2d')!;

      const jobs: Promise<void>[] = [];
      for (let ty = y0; ty <= y1; ty++) {
        for (let tx = x0; tx <= x1; tx++) {
          const cx = (tx - x0) * tilePx;
          const cy = (ty - y0) * tilePx;
          jobs.push(new Promise<void>((resolve) => {
            const img = new Image();
            img.crossOrigin = 'anonymous';
            img.onload = () => { ctx.drawImage(img, cx, cy, tilePx, tilePx); resolve(); };
            img.onerror = () => resolve();
            img.src = urlFn(z, tx, ty);
          }));
        }
      }
      await Promise.all(jobs);

      const xMin = toX(tileXToLon(x0, z)), xMax = toX(tileXToLon(x1 + 1, z));
      const zMin = toZ(tileYToLat(y0, z)), zMax = toZ(tileYToLat(y1 + 1, z));
      const box = new THREE.Vector4(xMin, zMin, Math.max(1, xMax - xMin), Math.max(1, zMax - zMin));

      this.cache.get(id)?.tex.dispose();
      const tex = new THREE.CanvasTexture(canvas);
      tex.colorSpace = THREE.SRGBColorSpace;
      tex.minFilter = tex.magFilter = THREE.LinearFilter;
      this.cache.set(id, { tex, box });
      this.sync();
    } finally {
      this.loading.delete(id);
    }
  }

  private async loadOrtho(baseUrl: string, cx: number, cz: number, spanM: number) {
    this.loading.add('ortho75');
    try {
      const half = spanM / 2;
      const lonW = toLon(cx - half), lonE = toLon(cx + half);
      const latN = toLat(cz - half), latS = toLat(cz + half);
      // adjustAspectRatio=false keeps the server from expanding the latitude span in EPSG:4326 degrees
      // to match the square 2048x2048 output (which compressed the image north-south by ~1.68x at 53.5°N).
      const url = `${baseUrl}?bbox=${lonW},${latS},${lonE},${latN}&bboxSR=4326&imageSR=4326&size=2048,2048&adjustAspectRatio=false&format=jpg&f=image`;

      const img = await new Promise<HTMLImageElement | null>((resolve) => {
        const el = new Image();
        el.crossOrigin = 'anonymous';
        el.onload = () => resolve(el);
        el.onerror = () => resolve(null);
        el.src = url;
      });
      if (!img) return;

      const xMin = toX(lonW), xMax = toX(lonE);
      const zMin = toZ(latN), zMax = toZ(latS);
      const box = new THREE.Vector4(xMin, zMin, Math.max(1, xMax - xMin), Math.max(1, zMax - zMin));

      this.cache.get('ortho75')?.tex.dispose();
      const tex = new THREE.Texture(img);
      tex.needsUpdate = true;
      tex.colorSpace = THREE.SRGBColorSpace;
      tex.minFilter = tex.magFilter = THREE.LinearFilter;
      tex.generateMipmaps = false;
      this.cache.set('ortho75', { tex, box });
      this.sync();
    } finally {
      this.loading.delete('ortho75');
    }
  }
}
