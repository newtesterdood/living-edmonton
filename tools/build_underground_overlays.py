#!/usr/bin/env python3
"""
Fetch public underground / utility datasets from Open Edmonton and Open Calgary
and write enriched Living Cities overlay files under tiles/<city>/city/o/.

Format consumed by web/src/live/overlays.ts (backwards-compatible):
  meta.json:  {
    "v": "<version>",
    "overlays": [{
      "id", "name", "color", "group", "note",
      "depthM": <estimated metres below ground>,
      "width": <base line width in px, optional>,
      "pointSize": <base point size in px, optional>,
      "risers": <bool: draw subtle vertical depth ticks, optional>,
      "source": "<provider & dataset id>"
    }]
  }
  <id>.json:  {
    "lines":  [[x, n, x, n, ...], ...],
    "lineD":  [<diameter_mm or 0>, ...],       // optional per-line diameter for width scaling
    "lineM":  [{ <compact attrs> }, ...],      // optional per-line metadata for inspection
    "points": [x, n, ...],
    "pointM": [{ <compact attrs> }, ...]       // optional per-point metadata for inspection
  }
  where x = metres east, n = metres north of city.json center.

Compact metadata keys (expanded in web/src/live/overlays.ts):
  d=diameter, m=material, y=year/installed, z=pressure zone, l=length,
  t=type, e=rim elevation, r=road/street, n=neighbourhood/name,
  s=status, b=building type, k=break type/class, a=address, o=owner,
  c=direction/route code, p=station/stop number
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


def fetch_json(url, timeout=60):
    req = urllib.request.Request(url, headers={"User-Agent": "LivingCities/0.2"})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read().decode("utf-8"))


def socrata_url(domain, rid, params):
    return f"https://{domain}/resource/{rid}.json?" + urllib.parse.urlencode(params)


def clean_str(val):
    if val is None:
        return ""
    s = str(val).strip()
    return "" if s.lower() in ("", "none", "null", "unknown", "n/a") else s


def clean_year(val):
    s = clean_str(val)
    if not s:
        return ""
    return s[:4] if len(s) >= 4 and s[:4].isdigit() else s


def clean_num(val, suffix=""):
    s = clean_str(val)
    if not s:
        return 0.0, ""
    try:
        v = float(s)
        if v <= 0:
            return 0.0, ""
        label = f"{int(round(v))}{suffix}" if abs(v - round(v)) < 0.05 else f"{v:.1f}{suffix}"
        return v, label
    except ValueError:
        return 0.0, ""


def compact(d):
    return {k: v for k, v in d.items() if v}


def extract_lines(rows, geom_key, xy, in_bounds, max_segs=18000, meta_fn=None, diam_fn=None):
    lines = []
    line_m = [] if meta_fn else None
    line_d = [] if diam_fn else None
    for row in rows:
        g = row.get(geom_key)
        if not isinstance(g, dict):
            continue
        gt = g.get("type")
        coords = g.get("coordinates") or []
        parts = [coords] if gt == "LineString" else (coords if gt == "MultiLineString" else [])
        m = compact(meta_fn(row)) if meta_fn else None
        d = diam_fn(row) if diam_fn else 0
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
                if line_m is not None:
                    line_m.append(m)
                if line_d is not None:
                    line_d.append(round(d, 1) if d else 0)
                if len(lines) >= max_segs:
                    return lines, line_m, line_d
    return lines, line_m, line_d


def extract_points(rows, geom_key, xy, in_bounds, max_pts=6000, meta_fn=None):
    pts = []
    pt_m = [] if meta_fn else None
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
        if pt_m is not None:
            pt_m.append(compact(meta_fn(row)))
        if len(pts) // 2 >= max_pts:
            break
    return pts, pt_m


def write_overlay(out_dir: Path, oid: str, lines=None, line_m=None, line_d=None, points=None, point_m=None):
    data = {}
    if lines:
        data["lines"] = lines
        if line_d and any(v > 0 for v in line_d):
            data["lineD"] = line_d
        if line_m and any(line_m):
            data["lineM"] = line_m
    if points:
        data["points"] = points
        if point_m and any(point_m):
            data["pointM"] = point_m
    p = out_dir / f"{oid}.json"
    p.write_text(json.dumps(data, separators=(",", ":")))
    return len(lines or []), len(points or []) // 2, round(p.stat().st_size / 1024, 1)


def safe_step(label, fn):
    try:
        return fn()
    except Exception as e:
        print(f"WARNING [{label}] skipped: {e}", file=sys.stderr)
        return None


def build_edmonton():
    city = json.loads(Path("cities/edmonton/city.json").read_text())
    out = Path("tiles/edmonton/city/o")
    out.mkdir(parents=True, exist_ok=True)
    xy, in_bounds = proj(city)
    meta_list = []

    # Central Edmonton bbox for dense EPCOR drainage networks so rendering stays smooth
    core = "latitude > 53.505 and latitude < 53.575 and longitude > -113.56 and longitude < -113.43"

    for oid, name, color, ptype, depth_m, note in [
        ("drainage-storm", "Storm sewer mains (core)", "#38a878", "STORM", 3.5, "EPCOR / Open Edmonton · est. depth 3.5 m"),
        ("drainage-combined", "Combined sewer mains (core)", "#d1605b", "COMBINED", 5.0, "EPCOR / Open Edmonton · est. depth 5.0 m"),
        ("drainage-sanitary", "Sanitary sewer mains (core)", "#c9884a", "SANITARY", 6.5, "EPCOR / Open Edmonton · est. depth 6.5 m"),
    ]:
        def run_pipe(oid=oid, name=name, color=color, ptype=ptype, depth_m=depth_m, note=note):
            rows = fetch_json(socrata_url("data.edmonton.ca", "bh8y-pn5j", {
                "$select": "geometry_line,year_const,road_name,neighbourhood_name,type",
                "$where": f"type='{ptype}' and {core}",
                "$limit": 12000,
            }))
            lines, lm, ld = extract_lines(
                rows, "geometry_line", xy, in_bounds, max_segs=12000,
                meta_fn=lambda r: {
                    "t": clean_str(r.get("type")),
                    "y": clean_year(r.get("year_const")),
                    "r": clean_str(r.get("road_name")),
                    "n": clean_str(r.get("neighbourhood_name")),
                },
            )
            nl, _, kb = write_overlay(out, oid, lines=lines, line_m=lm, line_d=ld)
            print(f"edmonton/{oid}: {nl} lines, {kb} KB")
            if nl:
                meta_list.append({
                    "id": oid, "name": name, "color": color, "group": "Under the city",
                    "note": note, "depthM": depth_m, "width": 2.4, "risers": False,
                    "source": "Open Edmonton (bh8y-pn5j)",
                })
        safe_step(f"edmonton/{oid}", run_pipe)

    def run_manholes():
        rows = fetch_json(socrata_url("data.edmonton.ca", "6waz-yxqq", {
            "$select": "geometry_point,type,year_const,rim_elev,road_name,neighbourhood_name",
            "$where": core,
            "$limit": 4500,
        }))
        pts, pm = extract_points(
            rows, "geometry_point", xy, in_bounds, max_pts=4500,
            meta_fn=lambda r: {
                "t": clean_str(r.get("type")),
                "y": clean_year(r.get("year_const")),
                "e": clean_num(r.get("rim_elev"), " m")[1],
                "r": clean_str(r.get("road_name")),
                "n": clean_str(r.get("neighbourhood_name")),
            },
        )
        _, np_, kb = write_overlay(out, "drainage-manholes", points=pts, point_m=pm)
        print(f"edmonton/drainage-manholes: {np_} points, {kb} KB")
        if np_:
            meta_list.append({
                "id": "drainage-manholes", "name": "Drainage manholes (core)", "color": "#8ac9b8",
                "group": "Under the city", "note": "EPCOR / Open Edmonton · rim to invert",
                "depthM": 3.5, "pointSize": 6, "risers": True,
                "source": "Open Edmonton (6waz-yxqq)",
            })
    safe_step("edmonton/drainage-manholes", run_manholes)

    def run_outfalls():
        rows = fetch_json(socrata_url("data.edmonton.ca", "gpxt-s37s", {
            "$select": "geometry_point,type,year_const,road_name,neighbourhood_name",
            "$limit": 2000,
        }))
        pts, pm = extract_points(
            rows, "geometry_point", xy, in_bounds, max_pts=2000,
            meta_fn=lambda r: {
                "t": clean_str(r.get("type")),
                "y": clean_year(r.get("year_const")),
                "r": clean_str(r.get("road_name")),
                "n": clean_str(r.get("neighbourhood_name")),
            },
        )
        _, np_, kb = write_overlay(out, "drainage-outfalls", points=pts, point_m=pm)
        print(f"edmonton/drainage-outfalls: {np_} points, {kb} KB")
        if np_:
            meta_list.append({
                "id": "drainage-outfalls", "name": "Drainage outfalls", "color": "#4dc4a8",
                "group": "Under the city", "note": "River & ravine discharge points · est. depth 4.5 m",
                "depthM": 4.5, "pointSize": 9, "risers": True,
                "source": "Open Edmonton (gpxt-s37s)",
            })
    safe_step("edmonton/drainage-outfalls", run_outfalls)

    def run_lrt():
        rows = fetch_json(socrata_url("data.edmonton.ca", "8r95-rjy4", {
            "$select": "the_geom,lrt_rout_2,lrt_route_",
            "$limit": 5000,
        }))
        lines, lm, ld = extract_lines(
            rows, "the_geom", xy, in_bounds,
            meta_fn=lambda r: {
                "n": clean_str(r.get("lrt_rout_2")),
                "c": clean_str(r.get("lrt_route_")),
            },
        )
        nl, _, kb = write_overlay(out, "lrt-tracks", lines=lines, line_m=lm, line_d=ld)
        print(f"edmonton/lrt-tracks: {nl} lines, {kb} KB")
        if nl:
            meta_list.append({
                "id": "lrt-tracks", "name": "LRT tracks & tunnel alignment", "color": "#4ba3e3",
                "group": "Under the city", "note": "Open Edmonton · est. tunnel depth 10 m",
                "depthM": 10.0, "width": 3.4, "risers": True,
                "source": "Open Edmonton (8r95-rjy4)",
            })
    safe_step("edmonton/lrt-tracks", run_lrt)

    def run_lrt_stations():
        rows = fetch_json(socrata_url("data.edmonton.ca", "fhxi-cnhe", {
            "$select": "geometry_point,lrt_stop_number,lrt_stop_description",
            "$limit": 500,
        }))
        pts, pm = extract_points(
            rows, "geometry_point", xy, in_bounds, max_pts=500,
            meta_fn=lambda r: {
                "n": clean_str(r.get("lrt_stop_description")),
                "p": clean_str(r.get("lrt_stop_number")),
            },
        )
        _, np_, kb = write_overlay(out, "lrt-stations", points=pts, point_m=pm)
        print(f"edmonton/lrt-stations: {np_} points, {kb} KB")
        if np_:
            meta_list.append({
                "id": "lrt-stations", "name": "LRT stations & stops", "color": "#7ec4f5",
                "group": "Under the city", "note": "Open Edmonton · est. depth 10 m",
                "depthM": 10.0, "pointSize": 10, "risers": True,
                "source": "Open Edmonton (fhxi-cnhe)",
            })
    safe_step("edmonton/lrt-stations", run_lrt_stations)

    def run_corridors():
        rows = fetch_json(socrata_url("data.edmonton.ca", "qmrk-42wy", {
            "$select": "geometry_line,name,type",
            "$limit": 2000,
        }))
        lines, lm, ld = extract_lines(
            rows, "geometry_line", xy, in_bounds,
            meta_fn=lambda r: {
                "n": clean_str(r.get("name")),
                "t": clean_str(r.get("type")),
            },
        )
        nl, _, kb = write_overlay(out, "utility-corridors", lines=lines, line_m=lm, line_d=ld)
        print(f"edmonton/utility-corridors: {nl} lines, {kb} KB")
        if nl:
            meta_list.append({
                "id": "utility-corridors", "name": "Regional utility corridors", "color": "#c9a23f",
                "group": "Under the city", "note": "Pipeline & power corridors · est. depth 1.8 m",
                "depthM": 1.8, "width": 3.0, "risers": True,
                "source": "Open Edmonton (qmrk-42wy)",
            })
    safe_step("edmonton/utility-corridors", run_corridors)

    meta = {"v": str(int(time.time())), "overlays": meta_list}
    (out / "meta.json").write_text(json.dumps(meta, indent=2) + "\n")
    print(f"wrote {out}/meta.json ({len(meta_list)} overlays)")


def build_calgary():
    city = json.loads(Path("cities/calgary/city.json").read_text())
    out = Path("tiles/calgary/city/o")
    out.mkdir(parents=True, exist_ok=True)
    xy, in_bounds = proj(city)
    meta_list = []

    core_box_san = "within_box(multilinestring, 51.015, -114.125, 51.075, -114.015)"
    core_box_ws = "within_box(line, 51.02, -114.11, 51.07, -114.02)"
    core_box_hyd = "within_box(point, 51.015, -114.125, 51.075, -114.015)"

    def run_water_mains():
        rows = fetch_json(socrata_url("data.calgary.ca", "w6h9-w33i", {
            "$select": "multilinestring,diam,material,year,p_zone,length,status_ind",
            "$where": "status_ind='ACTIVE' and diam >= 300",
            "$limit": 20000,
        }))
        lines, lm, ld = extract_lines(
            rows, "multilinestring", xy, in_bounds, max_segs=20000,
            diam_fn=lambda r: clean_num(r.get("diam"))[0],
            meta_fn=lambda r: {
                "d": clean_num(r.get("diam"), " mm")[1],
                "m": clean_str(r.get("material")),
                "y": clean_year(r.get("year")),
                "z": clean_str(r.get("p_zone")),
                "l": clean_num(r.get("length"), " m")[1],
                "s": clean_str(r.get("status_ind")),
            },
        )
        nl, _, kb = write_overlay(out, "water-mains", lines=lines, line_m=lm, line_d=ld)
        print(f"calgary/water-mains: {nl} lines, {kb} KB")
        if nl:
            meta_list.append({
                "id": "water-mains", "name": "Water trunk mains (≥300 mm)", "color": "#3fa2e0",
                "group": "Under the city", "note": "Scaled by diameter · est. depth 2.8 m",
                "depthM": 2.8, "width": 2.6, "risers": True,
                "source": "Open Calgary (w6h9-w33i)",
            })
    safe_step("calgary/water-mains", run_water_mains)

    def run_water_services():
        rows = fetch_json(socrata_url("data.calgary.ca", "ta76-7bfx", {
            "$select": "line,pipe_diameter_mm,material_type,installed_date,building_type,water_service_address",
            "$where": core_box_ws,
            "$limit": 10000,
        }))
        lines, lm, ld = extract_lines(
            rows, "line", xy, in_bounds, max_segs=10000,
            diam_fn=lambda r: clean_num(r.get("pipe_diameter_mm"))[0],
            meta_fn=lambda r: {
                "d": clean_num(r.get("pipe_diameter_mm"), " mm")[1],
                "m": clean_str(r.get("material_type")),
                "y": clean_year(r.get("installed_date")),
                "b": clean_str(r.get("building_type")),
                "a": clean_str(r.get("water_service_address")),
            },
        )
        nl, _, kb = write_overlay(out, "water-services", lines=lines, line_m=lm, line_d=ld)
        print(f"calgary/water-services: {nl} lines, {kb} KB")
        if nl:
            meta_list.append({
                "id": "water-services", "name": "Water service lines (core)", "color": "#6ac4f0",
                "group": "Under the city", "note": "Inner-city connections · est. depth 2.2 m",
                "depthM": 2.2, "width": 1.8, "risers": False,
                "source": "Open Calgary (ta76-7bfx)",
            })
    safe_step("calgary/water-services", run_water_services)

    def run_sanitary():
        rows = fetch_json(socrata_url("data.calgary.ca", "xesp-3jc3", {
            "$select": "multilinestring,pipe_diameter,material_type,installed_date,bldg_type,street_nm,pipe_length,status_ind",
            "$where": f"status_ind='ACTIVE' and {core_box_san}",
            "$limit": 12000,
        }))
        lines, lm, ld = extract_lines(
            rows, "multilinestring", xy, in_bounds, max_segs=12000,
            diam_fn=lambda r: clean_num(r.get("pipe_diameter"))[0],
            meta_fn=lambda r: {
                "d": clean_num(r.get("pipe_diameter"), " mm")[1],
                "m": clean_str(r.get("material_type")),
                "y": clean_year(r.get("installed_date")),
                "b": clean_str(r.get("bldg_type")),
                "r": clean_str(r.get("street_nm")),
                "l": clean_num(r.get("pipe_length"), " m")[1],
                "s": clean_str(r.get("status_ind")),
            },
        )
        nl, _, kb = write_overlay(out, "sanitary-services", lines=lines, line_m=lm, line_d=ld)
        print(f"calgary/sanitary-services: {nl} lines, {kb} KB")
        if nl:
            meta_list.append({
                "id": "sanitary-services", "name": "Sanitary service lines (core)", "color": "#c9884a",
                "group": "Under the city", "note": "Open Calgary · est. depth 4.5 m",
                "depthM": 4.5, "width": 2.0, "risers": False,
                "source": "Open Calgary (xesp-3jc3)",
            })
    safe_step("calgary/sanitary-services", run_sanitary)

    def run_hydrants():
        rows = fetch_json(socrata_url("data.calgary.ca", "5qgc-b482", {
            "$select": "point,status_ind,owner_cd",
            "$where": f"status_ind='ACTIVE' and {core_box_hyd}",
            "$limit": 4500,
        }))
        pts, pm = extract_points(
            rows, "point", xy, in_bounds, max_pts=4500,
            meta_fn=lambda r: {
                "s": clean_str(r.get("status_ind")),
                "o": clean_str(r.get("owner_cd")),
            },
        )
        _, np_, kb = write_overlay(out, "water-hydrants", points=pts, point_m=pm)
        print(f"calgary/water-hydrants: {np_} points, {kb} KB")
        if np_:
            meta_list.append({
                "id": "water-hydrants", "name": "Water hydrants (core)", "color": "#e07a5f",
                "group": "Under the city", "note": "Active city hydrants · connected to mains",
                "depthM": 1.2, "pointSize": 6, "risers": True,
                "source": "Open Calgary (5qgc-b482)",
            })
    safe_step("calgary/water-hydrants", run_hydrants)

    def run_breaks():
        rows = fetch_json(socrata_url("data.calgary.ca", "dpcu-jr23", {
            "$select": "point,break_date,break_type,status",
            "$limit": 5000,
        }))
        pts, pm = extract_points(
            rows, "point", xy, in_bounds, max_pts=5000,
            meta_fn=lambda r: {
                "y": clean_str(r.get("break_date"))[:10],
                "k": clean_str(r.get("break_type")),
                "s": clean_str(r.get("status")),
            },
        )
        _, np_, kb = write_overlay(out, "water-main-breaks", points=pts, point_m=pm)
        print(f"calgary/water-main-breaks: {np_} points, {kb} KB")
        if np_:
            meta_list.append({
                "id": "water-main-breaks", "name": "Water main breaks (history)", "color": "#f2b632",
                "group": "Under the city", "note": "Open Calgary · est. depth 2.8 m",
                "depthM": 2.8, "pointSize": 9, "risers": True,
                "source": "Open Calgary (dpcu-jr23)",
            })
    safe_step("calgary/water-main-breaks", run_breaks)

    def run_lrt():
        rows = fetch_json(socrata_url("data.calgary.ca", "avbp-2r3h", {
            "$select": "multilinestring,full_name,ctp_class,direction_code",
            "$limit": 5000,
        }))
        lines, lm, ld = extract_lines(
            rows, "multilinestring", xy, in_bounds,
            meta_fn=lambda r: {
                "n": clean_str(r.get("full_name")),
                "t": clean_str(r.get("ctp_class")),
                "c": clean_str(r.get("direction_code")),
            },
        )
        nl, _, kb = write_overlay(out, "lrt-tracks", lines=lines, line_m=lm, line_d=ld)
        print(f"calgary/lrt-tracks: {nl} lines, {kb} KB")
        if nl:
            meta_list.append({
                "id": "lrt-tracks", "name": "CTrain LRT alignment", "color": "#e05b5b",
                "group": "Under the city", "note": "Open Calgary · est. tunnel/corridor depth 9.5 m",
                "depthM": 9.5, "width": 3.4, "risers": True,
                "source": "Open Calgary (avbp-2r3h)",
            })
    safe_step("calgary/lrt-tracks", run_lrt)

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
