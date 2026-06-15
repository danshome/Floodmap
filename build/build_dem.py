#!/usr/bin/env python3
"""
build_dem.py  --  One-time build step for the in-browser dam/reservoir app.

Produces the *static* assets shipped with the page:

    data/dem.json      sidecar  {width,height,xmin,ymax,cellsize_m,crs,nodata,
                                  offset,scale, bounds_wgs84, ...}
    data/dem.bin       elevations, Int16 row-major:  raw = round((elev-offset)/scale)
                       (offset is REQUIRED: these elevations are ~400-600 m, so plain
                        cm-Int16 would overflow; offset brings them near 0)
    data/dem_lo.json   decimated (~3 m) sidecar
    data/dem_lo.bin    decimated elevations (for fast dragging)

Two modes
---------
  --real        Download the 1 m bare-earth USGS 3DEP DEM for the bbox, reproject to
                UTM 14N (EPSG:32614), crop, decimate and bake.  Requires network
                access plus `rasterio`, `pyproj`, `requests` (see requirements.txt).

  --synthetic   Generate a geologically-plausible synthetic creek valley in the SAME
                baked format using only the Python standard library.  Use this to
                demo / develop the app without LiDAR access.  (Clearly flagged in the
                sidecar as `"synthetic": true` so the UI can warn.)

Default bbox (lat/lon, WGS84):  lat 31.542..31.556,  lon -98.341..-98.329
Default placemarks are the four documented points near the dam site.

Run:
    python3 build/build_dem.py --synthetic
    python3 build/build_dem.py --real
"""

import argparse
import json
import math
import os
import struct
import sys

# --------------------------------------------------------------------------------------
# Geodesy: WGS84 <-> UTM (Snyder transverse-Mercator series; sub-meter, matches proj4js)
# --------------------------------------------------------------------------------------

_A = 6378137.0                      # WGS84 semi-major axis (m)
_F = 1.0 / 298.257223563            # flattening
_E2 = 2 * _F - _F * _F              # eccentricity^2
_EP2 = _E2 / (1.0 - _E2)            # second eccentricity^2
_K0 = 0.9996                        # UTM scale factor
_FALSE_EASTING = 500000.0


def utm_zone(lon_deg):
    return int(math.floor((lon_deg + 180.0) / 6.0)) + 1


def utm_central_meridian(zone):
    return math.radians(-180.0 + (zone - 1) * 6.0 + 3.0)


def geodetic_to_utm(lat_deg, lon_deg, zone):
    """Forward WGS84 (deg) -> UTM easting/northing (m). Northern hemisphere."""
    lat = math.radians(lat_deg)
    lon = math.radians(lon_deg)
    lon0 = utm_central_meridian(zone)

    sin_lat = math.sin(lat)
    cos_lat = math.cos(lat)
    tan_lat = math.tan(lat)

    N = _A / math.sqrt(1.0 - _E2 * sin_lat * sin_lat)
    T = tan_lat * tan_lat
    C = _EP2 * cos_lat * cos_lat
    Adj = (lon - lon0) * cos_lat

    M = _A * (
        (1 - _E2 / 4 - 3 * _E2**2 / 64 - 5 * _E2**3 / 256) * lat
        - (3 * _E2 / 8 + 3 * _E2**2 / 32 + 45 * _E2**3 / 1024) * math.sin(2 * lat)
        + (15 * _E2**2 / 256 + 45 * _E2**3 / 1024) * math.sin(4 * lat)
        - (35 * _E2**3 / 3072) * math.sin(6 * lat)
    )

    easting = _K0 * N * (
        Adj
        + (1 - T + C) * Adj**3 / 6
        + (5 - 18 * T + T**2 + 72 * C - 58 * _EP2) * Adj**5 / 120
    ) + _FALSE_EASTING

    northing = _K0 * (
        M
        + N * tan_lat * (
            Adj**2 / 2
            + (5 - T + 9 * C + 4 * C**2) * Adj**4 / 24
            + (61 - 58 * T + T**2 + 600 * C - 330 * _EP2) * Adj**6 / 720
        )
    )
    return easting, northing


def utm_to_geodetic(easting, northing, zone):
    """Inverse UTM (m) -> WGS84 (deg). Northern hemisphere."""
    lon0 = utm_central_meridian(zone)
    x = easting - _FALSE_EASTING
    y = northing

    M = y / _K0
    mu = M / (_A * (1 - _E2 / 4 - 3 * _E2**2 / 64 - 5 * _E2**3 / 256))

    e1 = (1 - math.sqrt(1 - _E2)) / (1 + math.sqrt(1 - _E2))
    phi1 = (
        mu
        + (3 * e1 / 2 - 27 * e1**3 / 32) * math.sin(2 * mu)
        + (21 * e1**2 / 16 - 55 * e1**4 / 32) * math.sin(4 * mu)
        + (151 * e1**3 / 96) * math.sin(6 * mu)
        + (1097 * e1**4 / 512) * math.sin(8 * mu)
    )

    sin_p1 = math.sin(phi1)
    cos_p1 = math.cos(phi1)
    tan_p1 = math.tan(phi1)

    N1 = _A / math.sqrt(1 - _E2 * sin_p1 * sin_p1)
    T1 = tan_p1 * tan_p1
    C1 = _EP2 * cos_p1 * cos_p1
    R1 = _A * (1 - _E2) / (1 - _E2 * sin_p1 * sin_p1) ** 1.5
    D = x / (N1 * _K0)

    lat = phi1 - (N1 * tan_p1 / R1) * (
        D**2 / 2
        - (5 + 3 * T1 + 10 * C1 - 4 * C1**2 - 9 * _EP2) * D**4 / 24
        + (61 + 90 * T1 + 298 * C1 + 45 * T1**2 - 252 * _EP2 - 3 * C1**2) * D**6 / 720
    )
    lon = lon0 + (
        D
        - (1 + 2 * T1 + C1) * D**3 / 6
        + (5 - 2 * C1 + 28 * T1 - 3 * C1**2 + 8 * _EP2 + 24 * T1**2) * D**5 / 120
    ) / cos_p1
    return math.degrees(lat), math.degrees(lon)


# --------------------------------------------------------------------------------------
# Shared baking helpers
# --------------------------------------------------------------------------------------

PLACEMARKS = [
    {"name": "County Road", "lat": 31.550758, "lon": -98.335942},
    {"name": "Spring",       "lat": 31.549592, "lon": -98.335161},
    {"name": "Current Pond", "lat": 31.548194, "lon": -98.334461},
    {"name": "Dam",          "lat": 31.547622, "lon": -98.334259},
]

BBOX = {"lat_min": 31.542, "lat_max": 31.556, "lon_min": -98.341, "lon_max": -98.329}


def write_assets(out_dir, base, width, height, xmin, ymax, cellsize, zone,
                 elev_rows, nodata=-9999.0, synthetic=False, decimate=3,
                 vacc_m=0.10, source_note=""):
    """elev_rows: list of lists (height x width) of float meters (or `nodata`)."""
    # --- choose offset/scale so cm-Int16 fits (~400-600 m elevations overflow plain cm)
    valid = [v for row in elev_rows for v in row if v != nodata]
    emin = min(valid)
    emax = max(valid)
    offset = math.floor(emin)            # bring values near zero
    scale = 0.01                         # centimetre quantisation
    span_raw = (emax - offset) / scale
    if span_raw > 32760:
        # widen the quantisation step so it still fits Int16 (rare for a 1.5 km AOI)
        scale = (emax - offset) / 32760.0
    NODATA_I16 = -32768

    def quantise(v):
        if v == nodata:
            return NODATA_I16
        return int(round((v - offset) / scale))

    # --- hi-res bin
    bin_path = os.path.join(out_dir, base + ".bin")
    with open(bin_path, "wb") as f:
        packer = struct.Struct("<%dh" % width)  # little-endian Int16 row
        for row in elev_rows:
            f.write(packer.pack(*[quantise(v) for v in row]))

    # bounds in WGS84 (inverse-project the UTM corners; used to place the canvas overlay)
    corners = [
        utm_to_geodetic(xmin, ymax, zone),                       # NW
        utm_to_geodetic(xmin + width * cellsize, ymax, zone),    # NE
        utm_to_geodetic(xmin, ymax - height * cellsize, zone),   # SW
        utm_to_geodetic(xmin + width * cellsize, ymax - height * cellsize, zone),  # SE
    ]
    lats = [c[0] for c in corners]
    lons = [c[1] for c in corners]
    bounds_wgs84 = [[min(lats), min(lons)], [max(lats), max(lons)]]

    sidecar = {
        "width": width,
        "height": height,
        "xmin": xmin,
        "ymax": ymax,
        "cellsize_m": cellsize,
        "crs": "EPSG:%d" % (32600 + zone),
        "utm_zone": zone,
        "nodata": NODATA_I16,
        "offset": offset,
        "scale": scale,
        "dtype": "int16",
        "byte_order": "little",
        "elev_min_m": emin,
        "elev_max_m": emax,
        "bounds_wgs84": bounds_wgs84,
        "vertical_accuracy_m": vacc_m,
        "synthetic": synthetic,
        "source": source_note,
        "bin": base + ".bin",
    }
    json_path = os.path.join(out_dir, base + ".json")
    with open(json_path, "w") as f:
        json.dump(sidecar, f, indent=2)

    print("  wrote %s  (%d x %d, %.1f MB)" % (
        bin_path, width, height, os.path.getsize(bin_path) / 1e6))
    return sidecar


def decimate_rows(elev_rows, width, height, factor, nodata):
    """Block-average decimation, skipping nodata cells."""
    w2 = width // factor
    h2 = height // factor
    out = []
    for r in range(h2):
        row = []
        r0 = r * factor
        for c in range(w2):
            c0 = c * factor
            acc = 0.0
            n = 0
            for dr in range(factor):
                src = elev_rows[r0 + dr]
                for dc in range(factor):
                    v = src[c0 + dc]
                    if v != nodata:
                        acc += v
                        n += 1
            row.append(acc / n if n else nodata)
        out.append(row)
    return out, w2, h2


# --------------------------------------------------------------------------------------
# Synthetic terrain generator (pure stdlib)
# --------------------------------------------------------------------------------------

def _seg_distance(px, py, ax, ay, bx, by):
    """Distance from point P to segment AB, plus the projection parameter t in [0,1]."""
    dx = bx - ax
    dy = by - ay
    L2 = dx * dx + dy * dy
    if L2 == 0:
        t = 0.0
    else:
        t = ((px - ax) * dx + (py - ay) * dy) / L2
        if t < 0:
            t = 0.0
        elif t > 1:
            t = 1.0
    cx = ax + t * dx
    cy = ay + t * dy
    return math.hypot(px - cx, py - cy), t


def build_synthetic(out_dir):
    print("Building SYNTHETIC DEM (stdlib only) ...")
    zone = utm_zone((BBOX["lon_min"] + BBOX["lon_max"]) / 2.0)

    # UTM bbox = bounding rectangle of the four lat/lon corners.
    corners = [
        geodetic_to_utm(BBOX["lat_max"], BBOX["lon_min"], zone),
        geodetic_to_utm(BBOX["lat_max"], BBOX["lon_max"], zone),
        geodetic_to_utm(BBOX["lat_min"], BBOX["lon_min"], zone),
        geodetic_to_utm(BBOX["lat_min"], BBOX["lon_max"], zone),
    ]
    xs = [c[0] for c in corners]
    ys = [c[1] for c in corners]
    xmin = min(xs)
    xmax = max(xs)
    ymin = min(ys)
    ymax = max(ys)

    cellsize = 1.0
    width = int(round((xmax - xmin) / cellsize))
    height = int(round((ymax - ymin) / cellsize))
    print("  grid: %d x %d cells  (%.0f x %.0f m)  UTM zone %d"
          % (width, height, width * cellsize, height * cellsize, zone))

    # placemarks -> UTM -> pixel centres
    pm_px = []
    for p in PLACEMARKS:
        e, n = geodetic_to_utm(p["lat"], p["lon"], zone)
        col = (e - xmin) / cellsize
        row = (ymax - n) / cellsize
        pm_px.append((col, row, e, n))

    # Valley centreline (UTM metres), upstream -> downstream, extended past both ends so
    # the pool/spillway behave at the AOI margins.
    cl = [(p[2], p[3]) for p in pm_px]  # CountyRoad, Spring, Pond, Dam (UTM e,n)
    # extend upstream beyond county road and downstream beyond dam along end tangents
    def extend(a, b, dist):
        vx, vy = b[0] - a[0], b[1] - a[1]
        L = math.hypot(vx, vy) or 1.0
        return (b[0] + vx / L * dist, b[1] + vy / L * dist)
    up_ext = extend(cl[1], cl[0], 250.0)        # beyond county road
    dn_ext = extend(cl[-2], cl[-1], 350.0)      # beyond dam
    centre = [up_ext] + cl + [dn_ext]

    # cumulative along-valley distance, and downstream distance measured from the dam
    seg = []
    cum = [0.0]
    for i in range(1, len(centre)):
        d = math.hypot(centre[i][0] - centre[i - 1][0], centre[i][1] - centre[i - 1][1])
        seg.append(d)
        cum.append(cum[-1] + d)
    dam_e, dam_n = cl[-1]
    # find along-distance of the dam vertex (== cum at index len-2 of `centre`)
    dam_cum = cum[len(centre) - 2]

    # terrain parameters (NAVD88-ish metres)
    THALWEG_AT_DAM = 430.0
    VALLEY_SLOPE = 0.006        # m/m, thalweg rises going upstream
    WALL_GRAD = 0.13           # m per m of horizontal distance from centreline
    WALL_CAP = 22.0            # max metres the walls rise above thalweg
    UPLAND_TILT = 0.004        # gentle regional tilt across the AOI

    def noise(x, y):
        # cheap smooth pseudo-noise (sum of sines), amplitude ~0.4 m
        return (
            0.25 * math.sin(x * 0.013 + 1.7) * math.cos(y * 0.011 - 0.4)
            + 0.12 * math.sin(x * 0.041 - 2.1) * math.sin(y * 0.037 + 0.9)
            + 0.05 * math.sin(x * 0.11 + 0.3) * math.cos(y * 0.09)
        )

    elev_rows = []
    report_every = max(1, height // 20)
    for r in range(height):
        if r % report_every == 0:
            sys.stdout.write("\r  generating row %d/%d" % (r, height))
            sys.stdout.flush()
        ny = ymax - (r + 0.5) * cellsize
        row = []
        for c in range(width):
            nx = xmin + (c + 0.5) * cellsize
            # nearest point on centreline + along-valley position
            best_d = 1e18
            best_cum = 0.0
            for i in range(len(centre) - 1):
                ax, ay = centre[i]
                bx, by = centre[i + 1]
                d, t = _seg_distance(nx, ny, ax, ay, bx, by)
                if d < best_d:
                    best_d = d
                    best_cum = cum[i] + t * seg[i]
            # dist_upstream > 0 upstream of dam (north), < 0 downstream (south).
            # Valley floor is lowest at/below the dam and rises going upstream, so the
            # reservoir backs up north over the Current Pond toward Spring/County Road.
            dist_upstream = dam_cum - best_cum
            thalweg = THALWEG_AT_DAM + VALLEY_SLOPE * dist_upstream
            wall = min(WALL_CAP, WALL_GRAD * best_d)
            # gentle regional tilt (down toward SE) + smooth noise
            tilt = UPLAND_TILT * ((xmax - nx) + (ny - ymin)) * 0.0
            elev = thalweg + wall + tilt + noise(nx, ny)
            row.append(elev)
        elev_rows.append(row)
    sys.stdout.write("\r  generating row %d/%d\n" % (height, height))

    note = "SYNTHETIC creek-valley terrain (build_dem.py --synthetic); NOT real LiDAR."
    write_assets(out_dir, "dem", width, height, xmin, ymax, cellsize, zone,
                 elev_rows, synthetic=True, vacc_m=0.0, source_note=note)

    lo_rows, w2, h2 = decimate_rows(elev_rows, width, height, 3, -9999.0)
    write_assets(out_dir, "dem_lo", w2, h2, xmin, ymax, 3.0 * cellsize, zone,
                 lo_rows, synthetic=True, vacc_m=0.0, source_note=note + " (decimated 3 m)")

    print("Synthetic build complete.")


# --------------------------------------------------------------------------------------
# Real USGS 3DEP build (network + rasterio + pyproj)
# --------------------------------------------------------------------------------------

def build_real(out_dir):
    try:
        import requests
        import numpy as np
        import rasterio
        from rasterio.warp import calculate_default_transform, reproject, Resampling
        from rasterio.merge import merge as rio_merge
        from rasterio.io import MemoryFile
    except ImportError as e:
        sys.exit("--real needs requests, numpy, rasterio, pyproj: %s\n"
                 "Install with: pip install -r build/requirements.txt" % e)

    import tempfile

    zone = utm_zone((BBOX["lon_min"] + BBOX["lon_max"]) / 2.0)
    dst_crs = "EPSG:%d" % (32600 + zone)

    # 1) Query The National Map for 1 m DEM products intersecting the bbox.
    api = "https://tnmaccess.nationalmap.gov/api/v1/products"
    params = {
        "datasets": "Digital Elevation Model (DEM) 1 meter",
        "bbox": "%f,%f,%f,%f" % (BBOX["lon_min"], BBOX["lat_min"],
                                 BBOX["lon_max"], BBOX["lat_max"]),
        "prodFormats": "GeoTIFF",
        "outputFormat": "JSON",
        "max": 50,
    }
    print("Querying TNM for 1 m DEM tiles ...")
    items = requests.get(api, params=params, timeout=60).json().get("items", [])
    if not items:
        sys.exit("No 1 m DEM products found for bbox; widen search or check coverage.")
    urls = [it["downloadURL"] for it in items if it.get("downloadURL")]
    print("  %d tile(s)" % len(urls))

    # 2) Download + open each tile.
    srcs = []
    tmp = tempfile.mkdtemp(prefix="dem3dep_")
    for i, u in enumerate(urls):
        dst = os.path.join(tmp, "tile_%d.tif" % i)
        print("  downloading %s" % u)
        with requests.get(u, stream=True, timeout=600) as resp:
            resp.raise_for_status()
            with open(dst, "wb") as f:
                for chunk in resp.iter_content(1 << 20):
                    f.write(chunk)
        srcs.append(rasterio.open(dst))

    # 3) Mosaic, then reproject to UTM 14N.
    mosaic, mosaic_transform = rio_merge(srcs)
    src0 = srcs[0]
    src_crs = src0.crs
    nodata = src0.nodata if src0.nodata is not None else -999999.0

    # crop bbox in source CRS isn't needed: we reproject then crop to the UTM bbox.
    # build a destination transform on the UTM bbox at 1 m.
    nw = geodetic_to_utm(BBOX["lat_max"], BBOX["lon_min"], zone)
    ne = geodetic_to_utm(BBOX["lat_max"], BBOX["lon_max"], zone)
    sw = geodetic_to_utm(BBOX["lat_min"], BBOX["lon_min"], zone)
    se = geodetic_to_utm(BBOX["lat_min"], BBOX["lon_max"], zone)
    xmin = min(nw[0], sw[0])
    xmax = max(ne[0], se[0])
    ymin = min(sw[1], se[1])
    ymax = max(nw[1], ne[1])
    cellsize = 1.0
    width = int(round((xmax - xmin) / cellsize))
    height = int(round((ymax - ymin) / cellsize))
    from rasterio.transform import from_origin
    dst_transform = from_origin(xmin, ymax, cellsize, cellsize)

    dst = np.full((height, width), nodata, dtype="float32")
    reproject(
        source=mosaic,
        destination=dst,
        src_transform=mosaic_transform,
        src_crs=src_crs,
        dst_transform=dst_transform,
        dst_crs=dst_crs,
        dst_nodata=nodata,
        resampling=Resampling.bilinear,
    )

    elev_rows = [[float(v) for v in dst[r]] for r in range(height)]
    note = "USGS 3DEP 1 m bare-earth LiDAR DEM, reprojected to %s." % dst_crs
    write_assets(out_dir, "dem", width, height, xmin, ymax, cellsize, zone,
                 elev_rows, nodata=nodata, synthetic=False, vacc_m=0.10,
                 source_note=note)

    lo_rows, w2, h2 = decimate_rows(elev_rows, width, height, 3, nodata)
    write_assets(out_dir, "dem_lo", w2, h2, xmin, ymax, 3.0 * cellsize, zone,
                 lo_rows, nodata=nodata, synthetic=False, vacc_m=0.10,
                 source_note=note + " (decimated 3 m)")
    print("Real build complete.")


def main():
    ap = argparse.ArgumentParser(description=__doc__,
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    g = ap.add_mutually_exclusive_group()
    g.add_argument("--real", action="store_true", help="download + bake real 3DEP DEM")
    g.add_argument("--synthetic", action="store_true",
                   help="generate plausible synthetic DEM (stdlib only)")
    ap.add_argument("--out", default=os.path.join(os.path.dirname(__file__), "..", "data"),
                    help="output directory (default: ../data)")
    args = ap.parse_args()

    out_dir = os.path.abspath(args.out)
    os.makedirs(out_dir, exist_ok=True)

    if args.real:
        build_real(out_dir)
    else:
        if not args.synthetic:
            print("No mode given; defaulting to --synthetic.\n")
        build_synthetic(out_dir)


if __name__ == "__main__":
    main()
