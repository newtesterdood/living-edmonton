#!/usr/bin/env python3
"""
Estimate initial camera pose (yaw, pitch, FOV) for Calgary traffic cameras.

This is the first-stage CV/ML helper for projective texturing:
  1. Uses compass bearing prior (e.g. W=270, SE=135, S=180 from the burned-in
     label on trafficcam.calgary.ca frames) to narrow the yaw search window.
  2. Computes vertical-edge / horizon energy via Sobel gradients (or OpenCV
     when installed) to estimate camera pitch from horizontal road/horizon lines.
  3. Emits a candidate grid of (yaw, pitch, fov) poses that can be rendered
     from the Three.js scene and scored with an image matcher (e.g. SuperPoint +
     LightGlue or DINOv2 cosine similarity).

Usage:
  .geo/venv-world/bin/python tools/estimate_cam_pose.py cities/calgary/static/camera-poses.json
"""
import json, sys, urllib.request
from pathlib import Path
from io import BytesIO
from PIL import Image
import numpy as np

COMPASS = {
    "N": 0.0, "NE": 45.0, "E": 90.0, "SE": 135.0,
    "S": 180.0, "SW": 225.0, "W": 270.0, "NW": 315.0,
}

def estimate_pitch_from_image(img: Image.Image, fov_deg: float = 48.0) -> float:
    """Rough horizon-line pitch estimate using horizontal gradient energy."""
    g = np.asarray(img.convert("L").resize((320, 240)), dtype=np.float32)
    # Ignore burned-in Calgary header/footer bars
    g = g[22:218, :]
    dy = np.abs(np.diff(g, axis=0)).mean(axis=1)
    # Smooth vertically and locate strongest horizontal structural band (horizon/bridge/skyline)
    k = np.ones(7, dtype=np.float32) / 7.0
    smooth = np.convolve(dy, k, mode="same")
    # Limit to upper 65% of frame where horizon typically sits on elevated traffic cams
    horizon_idx = int(np.argmax(smooth[: int(len(smooth) * 0.65)])) + 22
    cy = 120.0
    f = (240.0 / 2.0) / np.tan(np.deg2rad(fov_deg / 2.0))
    pitch_deg = float(np.rad2deg(np.arctan2(horizon_idx - cy, f)))
    return round(max(-25.0, min(10.0, -pitch_deg * 0.35 - 6.0)), 1)

def main():
    poses_path = Path(sys.argv[1] if len(sys.argv) > 1 else "cities/calgary/static/camera-poses.json")
    poses = json.loads(poses_path.read_text())
    for p in poses:
        req = urllib.request.Request(p["url"], headers={"User-Agent": "LivingCities/0.1"})
        raw = urllib.request.urlopen(req, timeout=15).read()
        img = Image.open(BytesIO(raw))
        compass = p.get("compass", "")
        yaw_prior = COMPASS.get(compass, p.get("yaw", 0.0))
        pitch_est = estimate_pitch_from_image(img, p.get("fov", 48.0))
        cands = [
            {"yaw": round((yaw_prior + dy) % 360, 1), "pitch": round(pitch_est + dp, 1), "fov": p.get("fov", 48.0)}
            for dy in (-20, -10, 0, 10, 20)
            for dp in (-3, 0, 3)
        ]
        print(f"{p['id']} ({p['label']}): {img.size[0]}x{img.size[1]} | compass={compass} prior_yaw={yaw_prior} est_pitch={pitch_est} | {len(cands)} candidate poses")

if __name__ == "__main__":
    main()
