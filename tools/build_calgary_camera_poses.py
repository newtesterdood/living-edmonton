#!/usr/bin/env python3
"""
Build cities/calgary/static/camera-poses.json for all Open Calgary traffic cameras.
Preserves existing manually calibrated entries (yaw/pitch/fov/height/landmarks/compass)
and adds any remaining cameras from Socrata k7p9-kppz with clean defaults.
"""
import json, re, urllib.request
from pathlib import Path

OUT = Path("cities/calgary/static/camera-poses.json")
SOCRATA = "https://data.calgary.ca/resource/k7p9-kppz.json?$limit=1000"
CITY = json.loads(Path("cities/calgary/city.json").read_text())
B = CITY["bounds"]

QUAD_YAW = {"NW": 315, "NE": 45, "SW": 225, "SE": 135}

def main():
    existing = {}
    if OUT.exists():
        for p in json.loads(OUT.read_text()):
            existing[p["id"]] = p

    req = urllib.request.Request(SOCRATA, headers={"User-Agent": "LivingCities/0.1"})
    rows = json.loads(urllib.request.urlopen(req, timeout=20).read().decode())

    poses = []
    seen = set()
    # Keep hero / pre-calibrated cameras first in original order
    hero_ids = list(existing.keys())
    by_id = {}

    for r in rows:
        coords = (r.get("point") or {}).get("coordinates")
        url_obj = r.get("camera_url") or {}
        raw_url = (url_obj.get("url") or "").strip()
        if not coords or not raw_url:
            continue
        lon, lat = float(coords[0]), float(coords[1])
        if not (B["south"] <= lat <= B["north"] and B["west"] <= lon <= B["east"]):
            continue
        url = re.sub(r"^http://", "https://", raw_url)
        if not url.startswith("https://trafficcam.calgary.ca/"):
            continue
        desc = (url_obj.get("description") or "").strip()
        m = re.search(r"(\d+)", desc) or re.search(r"loc(\d+)", url)
        num = m.group(1) if m else str(len(by_id) + 1)
        cid = f"cam{num}"
        if cid in seen:
            continue
        seen.add(cid)

        if cid in existing:
            e = dict(existing[cid])
            e["url"] = url
            e["lat"] = round(lat, 5)
            e["lon"] = round(lon, 5)
            by_id[cid] = e
        else:
            label = (r.get("camera_location") or desc or cid).strip()
            quad = (r.get("quadrant") or "").strip().upper()
            by_id[cid] = {
                "id": cid,
                "label": label,
                "url": url,
                "lat": round(lat, 5),
                "lon": round(lon, 5),
                "quadrant": quad,
                "yaw": QUAD_YAW.get(quad, 0),
                "pitch": -10,
                "fov": 48,
                "height": 11,
                "far": 700,
            }

    for cid in hero_ids:
        if cid in by_id:
            poses.append(by_id.pop(cid))
    def sort_key(p):
        m = re.search(r"(\d+)", p["id"])
        return (int(m.group(1)) if m else 99999, p["id"])
    poses.extend(sorted(by_id.values(), key=sort_key))

    OUT.write_text(json.dumps(poses, indent=2) + "\n")
    print(f"wrote {len(poses)} camera poses to {OUT} ({len(hero_ids)} hero preserved)")

if __name__ == "__main__":
    main()
