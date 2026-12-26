#!/usr/bin/env python3
"""
Fetch public remote-sensing / LiDAR / Orthophoto / InSAR metadata layers
and merge them into tiles/<city>/city/o/ under the "Imagery & terrain" group.

Does NOT bulk-download multi-GB LiDAR/NetCDF archives — instead publishes
georeferenced footprint/bounds overlays with live NASA CMR frame metadata
and direct Open Data portal links so they appear cleanly in the Layers drawer.
"""
import json, math, sys, time, urllib.parse, urllib.request
from pathlib import Path


def proj(city):
    lat0 = city["center"]["lat"]
    lon0 = city["center"]["lon"]
    p = lat0 * math.pi / 180.0
    m_lat = 111132.954 - 559.822 * math.cos(2 * p) + 1.175 * math.cos(4 * p)
    m_lon = 111412.84 * math.cos(p) - 93.5 * math.cos(3 * p) + 0.118 * math.cos(5 * p)

    def xy(lon, lat):
        return round((lon - lon0) * m_lon, 1), round((lat - lat0) * m_lat, 1)

    return xy


def bounds_ring(b, xy):
    pts = [
        xy(b["west"], b["south"]),
        xy(b["east"], b["south"]),
        xy(b["east"], b["north"]),
        xy(b["west"], b["north"]),
        xy(b["west"], b["south"]),
    ]
    flat = []
    for x, n in pts:
        flat.extend([x, n])
    return flat


def fetch_json(url, timeout=30):
    req = urllib.request.Request(url, headers={"User-Agent": "LivingCities/0.2"})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read().decode("utf-8"))


def write_overlay(out: Path, oid: str, lines, line_m):
    p = out / f"{oid}.json"
    p.write_text(json.dumps({"lines": lines, "lineM": line_m}, separators=(",", ":")))
    print(f"wrote {p.name}: {len(lines)} footprints ({round(p.stat().st_size / 1024, 1)} KB)")


def merge_meta(out: Path, additions):
    mp = out / "meta.json"
    if mp.exists():
        meta = json.loads(mp.read_text())
    else:
        meta = {"v": str(int(time.time())), "overlays": []}
    ids = {a["id"] for a in additions}
    meta["overlays"] = [o for o in meta.get("overlays", []) if o.get("id") not in ids] + additions
    meta["v"] = str(int(time.time()))
    mp.write_text(json.dumps(meta, indent=2) + "\n")
    print(f"updated {mp} ({len(meta['overlays'])} total overlays)")


def fetch_opera_frames(city_name, lon, lat, xy):
    url = (
        "https://cmr.earthdata.nasa.gov/search/granules.json?"
        + urllib.parse.urlencode({
            "short_name": "OPERA_L3_DISP-S1_V1",
            "point": f"{lon},{lat}",
            "sort_key": "-end_date",
            "page_size": 12,
        })
    )
    d = fetch_json(url)
    seen = {}
    for e in d.get("feed", {}).get("entry", []):
        title = e.get("title", "")
        parts = title.split("_")
        frame = next((p for p in parts if p.startswith("F") and p[1:].isdigit()), title[:16])
        if frame in seen:
            continue
        polys = e.get("polygons") or []
        if not polys or not polys[0]:
            continue
        toks = [float(x) for x in polys[0][0].split()]
        flat = []
        for i in range(0, len(toks) - 1, 2):
            x, n = xy(toks[i + 1], toks[i])
            flat.extend([x, n])
        if len(flat) < 6:
            continue
        sz = e.get("granule_size")
        seen[frame] = (
            flat,
            {
                "n": f"OPERA DISP-S1 {frame}",
                "t": "InSAR Surface Displacement",
                "y": f"{(e.get('time_start') or '')[:10]} → {(e.get('time_end') or '')[:10]}",
                "l": f"{float(sz):.1f} MB" if sz else "",
                "s": "NASA ASF / OPERA",
            },
        )
    print(f"  {city_name} OPERA DISP-S1 unique frames: {list(seen.keys())}")
    return [v[0] for v in seen.values()], [v[1] for v in seen.values()]


def build_calgary():
    city = json.loads(Path("cities/calgary/city.json").read_text())
    out = Path("tiles/calgary/city/o")
    out.mkdir(parents=True, exist_ok=True)
    xy = proj(city)
    ring = bounds_ring(city["bounds"], xy)
    adds = []

    try:
        lines, lm = fetch_opera_frames("Calgary", city["center"]["lon"], city["center"]["lat"], xy)
        if lines:
            write_overlay(out, "insar-opera-frames", lines, lm)
            adds.append({
                "id": "insar-opera-frames", "name": "OPERA DISP-S1 InSAR frames",
                "color": "#c96f8f", "group": "Imagery & terrain",
                "note": "Sentinel-1 displacement frames · NASA ASF",
                "depthM": 0, "width": 2.4, "source": "NASA CMR (OPERA_L3_DISP-S1_V1)",
            })
    except Exception as e:
        print(f"WARNING Calgary OPERA skipped: {e}", file=sys.stderr)

    write_overlay(out, "lidar-dem-2m", [ring], [{
        "n": "Calgary 2 m LiDAR DEM", "t": "Bare-earth GeoTIFF / ASCII",
        "l": "1.31 GB archive", "s": "Open Calgary (eink-tu9p)",
        "a": "https://data.calgary.ca/d/eink-tu9p",
    }])
    adds.append({
        "id": "lidar-dem-2m", "name": "2 m LiDAR DEM (eink-tu9p)",
        "color": "#7aa88f", "group": "Imagery & terrain",
        "note": "Open Calgary bare-earth 2022–2024 · 1.31 GB",
        "depthM": 0, "width": 2.4, "source": "Open Calgary (eink-tu9p)",
    })

    write_overlay(out, "orthophoto-calgary", [ring], [{
        "n": "Calgary Orthophoto & Canopy 2024", "t": "Aerial Orthophoto / LiDAR Canopy",
        "s": "Open Calgary (798f-7jh6 / 536h-ahuc)",
        "a": "https://data.calgary.ca/d/536h-ahuc",
    }])
    adds.append({
        "id": "orthophoto-calgary", "name": "Orthophoto & Canopy 2024",
        "color": "#6a9ec4", "group": "Imagery & terrain",
        "note": "Open Calgary orthophoto / canopy bounds",
        "depthM": 0, "width": 2.0, "source": "Open Calgary (798f-7jh6 / 536h-ahuc)",
    })

    merge_meta(out, adds)


def build_edmonton():
    city = json.loads(Path("cities/edmonton/city.json").read_text())
    out = Path("tiles/edmonton/city/o")
    out.mkdir(parents=True, exist_ok=True)
    xy = proj(city)
    ring = bounds_ring(city["bounds"], xy)
    adds = []

    write_overlay(out, "lidar-2025-bare-earth", [ring], [{
        "n": "Edmonton 2025 LiDAR Bare Earth", "t": "DTM GeoTIFF tiles (~25 pts/m²)",
        "l": "26.7 GB archive", "s": "Open Edmonton (i85g-8mg6)",
        "a": "https://data.edmonton.ca/d/i85g-8mg6",
    }])
    adds.append({
        "id": "lidar-2025-bare-earth", "name": "2025 LiDAR Bare Earth (i85g-8mg6)",
        "color": "#7aa88f", "group": "Imagery & terrain",
        "note": "Open Edmonton · ~25 pts/m² · 26.7 GB",
        "depthM": 0, "width": 2.4, "source": "Open Edmonton (i85g-8mg6)",
    })

    write_overlay(out, "lidar-2025-full-feature", [ring], [{
        "n": "Edmonton 2025 LiDAR Full Feature", "t": "DSM GeoTIFF tiles",
        "s": "Open Edmonton (sz3i-y5ze)",
        "a": "https://data.edmonton.ca/d/sz3i-y5ze",
    }])
    adds.append({
        "id": "lidar-2025-full-feature", "name": "2025 LiDAR Full Feature (sz3i-y5ze)",
        "color": "#5c8c78", "group": "Imagery & terrain",
        "note": "Open Edmonton · full-feature DSM",
        "depthM": 0, "width": 2.0, "source": "Open Edmonton (sz3i-y5ze)",
    })

    write_overlay(out, "orthophoto-edmonton-2023", [ring], [{
        "n": "Edmonton Orthophoto 2023", "t": "7.5 cm Aerial Orthophoto",
        "s": "Open Edmonton (n2wu-yipf)",
        "a": "https://data.edmonton.ca/d/n2wu-yipf",
    }])
    adds.append({
        "id": "orthophoto-edmonton-2023", "name": "Orthophoto 2023 (n2wu-yipf)",
        "color": "#6a9ec4", "group": "Imagery & terrain",
        "note": "Open Edmonton · 7.5 cm orthophoto repo",
        "depthM": 0, "width": 2.0, "source": "Open Edmonton (n2wu-yipf)",
    })

    write_overlay(out, "orthophoto-edmonton-2022", [ring], [{
        "n": "Edmonton Orthophoto 2022", "t": "Aerial Orthophoto",
        "s": "Open Edmonton (kxm6-2bqc)",
        "a": "https://data.edmonton.ca/d/kxm6-2bqc",
    }])
    adds.append({
        "id": "orthophoto-edmonton-2022", "name": "Orthophoto 2022 (kxm6-2bqc)",
        "color": "#5b89ab", "group": "Imagery & terrain",
        "note": "Open Edmonton · 2022 orthophoto repo",
        "depthM": 0, "width": 2.0, "source": "Open Edmonton (kxm6-2bqc)",
    })

    merge_meta(out, adds)


if __name__ == "__main__":
    targets = sys.argv[1:] or ["calgary", "edmonton"]
    for t in targets:
        if t == "calgary":
            build_calgary()
        elif t == "edmonton":
            build_edmonton()
        else:
            raise SystemExit(f"unknown city: {t}")
