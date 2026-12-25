#!/usr/bin/env python3
"""
Fetch public underground / utility datasets from Open Edmonton and Open Calgary
and write Living Boston-compatible overlay files under tiles/<city>/city/o/.

Format required by web/src/live/overlays.ts:
  meta.json:  { "v": "<version>", "overlays": [{ "id", "name", "color", "group", "note" }] }
  <id>.json:  { "lines": [[x, n, x, n, ...], ...], "points": [x, n, ...] }
              where x = metres east, n = metres north of city.json center.
"""
import json, math, sys, time, urllib.parse, urllib.request
from pathlib import Path

def proj(city):
    lat0 = city["center"]["lat"]
    lon0 = city["center"]["lon"]
    p = lat0 * math.pi / 180.0
    m_lat = 111132.954 - 559.822 * math.cos(2 * p) + 1.175 * math.cos(4 * p)
    m_lon = 111412.84 * math.cos(p) - 93.5 * math.cos(3 * p) + 0.118 * math.cos(5 * p)
    b = city["bounds"]
    def in_bounds(lon, lat):
        return b["south"] <= lat <= b["north"] and b["west"] <= lon <= b["east"]
    def xy(lon, lat):
        return round((lon - lon0) * m_lon, 1), round((lat - lat0) * m_lat, 1)
    return xy, in_bounds

def fetch_json(url, timeout=45):
    req = urllib.request.Request(url, headers={"User-Agent": "LivingCities/0.1"})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read().decode("utf-8"))

def socrata_url(domain, rid, params):
    return f"https://{domain}/resource/{rid}.json?" + urllib.parse.urlencode(params)

def extract_lines(rows, geom_key, xy, in_bounds, max_segs=18000):
    lines = []
    for row in rows:
        g = row.get(geom_key)
        if not isinstance(g, dict):
            continue
        gt = g.get("type")
        coords = g.get("coordinates") or []
        parts = [coords] if gt == "LineString" else (coords if gt == "MultiLineString" else [])
        for part in parts:
            flat = []
            for pt in part:
                if len(pt) < 2:
                    continue
                lon, lat = float(pt[0]), float(pt[1])
                if not in_bounds(lon, lat):
                    continue
                x, n = xy(lon, lat)
                flat.extend([x, n])
            if len(flat) >= 4:
                lines.append(flat)
                if len(lines) >= max_segs:
                    return lines
    return lines

def extract_points(rows, geom_key, xy, in_bounds, max_pts=6000):
    pts = []
    for row in rows:
        g = row.get(geom_key)
        if not isinstance(g, dict) or g.get("type") != "Point":
            continue
        c = g.get("coordinates") or []
        if len(c) < 2:
            continue
        lon, lat = float(c[0]), float(c[1])
        if not in_bounds(lon, lat):
            continue
        x, n = xy(lon, lat)
        pts.extend([x, n])
        if len(pts) // 2 >= max_pts:
            break
    return pts

def write_overlay(out_dir: Path, oid: str, lines=None, points=None):
    data = {}
    if lines:
        data["lines"] = lines
    if points:
        data["points"] = points
    p = out_dir / f"{oid}.json"
    p.write_text(json.dumps(data, separators=(",", ":")))
    return len(lines or []), len(points or []) // 2, round(p.stat().st_size / 1024, 1)

def build_edmonton():
    city = json.loads(Path("cities/edmonton/city.json").read_text())
    out = Path("tiles/edmonton/city/o")
    out.mkdir(parents=True, exist_ok=True)
    xy, in_bounds = proj(city)
    meta_list = []

    # Central Edmonton bbox for dense EPCOR drainage pipes so rendering stays smooth
    core = "latitude > 53.505 and latitude < 53.575 and longitude > -113.56 and longitude < -113.43"
    for oid, name, color, ptype, note in [
        ("drainage-storm", "Storm sewer mains (core)", "#38a878", "STORM", "EPCOR / Open Edmonton · estimated depth"),
        ("drainage-sanitary", "Sanitary sewer mains (core)", "#c9884a", "SANITARY", "EPCOR / Open Edmonton · estimated depth"),
        ("drainage-combined", "Combined sewer mains (core)", "#d1605b", "COMBINED", "EPCOR / Open Edmonton · estimated depth"),
    ]:
        rows = fetch_json(socrata_url("data.edmonton.ca", "bh8y-pn5j", {
            "$select": "geometry_line",
            "$where": f"type='{ptype}' and {core}",
            "$limit": 12000,
        }))
        lines = extract_lines(rows, "geometry_line", xy, in_bounds, max_segs=12000)
        nl, np_, kb = write_overlay(out, oid, lines=lines)
        print(f"edmonton/{oid}: {nl} lines, {kb} KB")
        if nl:
            meta_list.append({"id": oid, "name": name, "color": color, "group": "Under the city", "note": note})

    rows = fetch_json(socrata_url("data.edmonton.ca", "8r95-rjy4", {"$select": "the_geom", "$limit": 5000}))
    lines = extract_lines(rows, "the_geom", xy, in_bounds)
    nl, np_, kb = write_overlay(out, "lrt-tracks", lines=lines)
    print(f"edmonton/lrt-tracks: {nl} lines, {kb} KB")
    if nl:
        meta_list.append({"id": "lrt-tracks", "name": "LRT tracks & tunnel alignment", "color": "#4ba3e3", "group": "Under the city", "note": "Open Edmonton"})

    rows = fetch_json(socrata_url("data.edmonton.ca", "qmrk-42wy", {"$select": "geometry_line", "$limit": 2000}))
    lines = extract_lines(rows, "geometry_line", xy, in_bounds)
    nl, np_, kb = write_overlay(out, "utility-corridors", lines=lines)
    print(f"edmonton/utility-corridors: {nl} lines, {kb} KB")
    if nl:
        meta_list.append({"id": "utility-corridors", "name": "Regional utility corridors", "color": "#c9a23f", "group": "Under the city", "note": "Pipeline & power corridors · Open Edmonton"})

    meta = {"v": str(int(time.time())), "overlays": meta_list}
    (out / "meta.json").write_text(json.dumps(meta, indent=2) + "\n")
    print(f"wrote {out}/meta.json ({len(meta_list)} overlays)")

def build_calgary():
    city = json.loads(Path("cities/calgary/city.json").read_text())
    out = Path("tiles/calgary/city/o")
    out.mkdir(parents=True, exist_ok=True)
    xy, in_bounds = proj(city)
    meta_list = []

    # Active trunk/transmission water mains (diam >= 300 mm) citywide
    rows = fetch_json(socrata_url("data.calgary.ca", "w6h9-w33i", {
        "$select": "multilinestring",
        "$where": "status_ind='ACTIVE' and diam >= 300",
        "$limit": 20000,
    }))
    lines = extract_lines(rows, "multilinestring", xy, in_bounds, max_segs=20000)
    nl, np_, kb = write_overlay(out, "water-mains", lines=lines)
    print(f"calgary/water-mains: {nl} lines, {kb} KB")
    if nl:
        meta_list.append({"id": "water-mains", "name": "Water trunk mains (≥300 mm)", "color": "#3fa2e0", "group": "Under the city", "note": "Open Calgary · estimated depth"})

    # Public sanitary service lines in inner-city core
    core = "within_box(multilinestring, 51.015, -114.125, 51.075, -114.015)"
    rows = fetch_json(socrata_url("data.calgary.ca", "xesp-3jc3", {
        "$select": "multilinestring",
        "$where": f"status_ind='ACTIVE' and {core}",
        "$limit": 12000,
    }))
    lines = extract_lines(rows, "multilinestring", xy, in_bounds, max_segs=12000)
    nl, np_, kb = write_overlay(out, "sanitary-services", lines=lines)
    print(f"calgary/sanitary-services: {nl} lines, {kb} KB")
    if nl:
        meta_list.append({"id": "sanitary-services", "name": "Sanitary service lines (core)", "color": "#c9884a", "group": "Under the city", "note": "Open Calgary · estimated depth"})

    # LRT tracks centreline
    rows = fetch_json(socrata_url("data.calgary.ca", "avbp-2r3h", {"$select": "multilinestring", "$limit": 5000}))
    lines = extract_lines(rows, "multilinestring", xy, in_bounds)
    nl, np_, kb = write_overlay(out, "lrt-tracks", lines=lines)
    print(f"calgary/lrt-tracks: {nl} lines, {kb} KB")
    if nl:
        meta_list.append({"id": "lrt-tracks", "name": "CTrain LRT alignment", "color": "#e05b5b", "group": "Under the city", "note": "Open Calgary"})

    # Water main breaks (points)
    rows = fetch_json(socrata_url("data.calgary.ca", "dpcu-jr23", {"$select": "point", "$limit": 5000}))
    pts = extract_points(rows, "point", xy, in_bounds)
    nl, np_, kb = write_overlay(out, "water-main-breaks", points=pts)
    print(f"calgary/water-main-breaks: {np_} points, {kb} KB")
    if np_:
        meta_list.append({"id": "water-main-breaks", "name": "Water main breaks (history)", "color": "#f2b632", "group": "Under the city", "note": "Open Calgary"})

    meta = {"v": str(int(time.time())), "overlays": meta_list}
    (out / "meta.json").write_text(json.dumps(meta, indent=2) + "\n")
    print(f"wrote {out}/meta.json ({len(meta_list)} overlays)")

if __name__ == "__main__":
    targets = sys.argv[1:] or ["edmonton", "calgary"]
    for t in targets:
        if t == "edmonton":
            build_edmonton()
        elif t == "calgary":
            build_calgary()
        else:
            raise SystemExit(f"unknown city: {t}")
