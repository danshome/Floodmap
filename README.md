# Dam &amp; Reservoir Browser

A **fully in-browser, static** web app for interactive dam / reservoir modeling.
Drag the dam's two endpoint handles on a satellite map to set its position, length
and orientation, move the height slider (1–20&nbsp;ft), and the flooded pool and
its statistics (storage in acre-ft, area in acres, max/mean depth, crest elevation)
update in near-real-time. **Every elevation computation runs in your browser** —
there is no application backend and no runtime API calls. The only network traffic
after load is the Esri basemap raster tiles.

It builds on the reservoir engine from the prior prompts: same DEM, same
flood-fill — just running client-side in a Web Worker.

![screenshot](docs/screenshot.png)

*(The dark map area is just the slate fallback — this screenshot was captured in a
sandbox without network access to the basemap CDN; in a real browser the Esri
satellite imagery fills it.)*

---

## Quick start

Browsers block `fetch`/Web Workers over `file://`, so you must **serve** the folder:

```bash
cd Floodmap
python3 -m http.server 8000
# open http://localhost:8000/
```

A synthetic demo DEM is already baked into `data/`, so it runs immediately. Drag the
yellow handles, move the height slider, and use the export buttons. To model the
**real** terrain instead, re-run the one-time build step below.

Deploying is just copying the static files to **GitHub Pages / Netlify / S3 / any
static host** and opening the URL. Moving the dam *within* the baked area is fully
client-side; a *different* property means re-running the build step for that bbox.

---

## The one-time build step (bakes the static DEM assets)

`build/build_dem.py` produces the static elevation assets shipped with the page.

### Real LiDAR (USGS 3DEP)

```bash
pip install -r build/requirements.txt          # requests, numpy, rasterio, pyproj
python3 build/build_dem.py --real
```

This downloads the 1&nbsp;m bare-earth LiDAR DEM for the AOI
(lat&nbsp;31.542–31.556, lon&nbsp;-98.341 to&nbsp;-98.329) from The National Map,
mosaics it, reprojects to **UTM 14N (EPSG:32614)**, crops, decimates, and bakes the
assets below. Requires network access and the GDAL stack (via `rasterio`).

### Synthetic (no network / no GDAL — used for the committed demo)

```bash
python3 build/build_dem.py --synthetic
```

Generates a geologically-plausible synthetic creek valley in the **same baked
format**, using only the Python standard library. It is clearly flagged
(`"synthetic": true` in the sidecar) and the UI shows a warning banner.

### Baked outputs (`data/`)

| file | contents |
|------|----------|
| `dem.bin` | elevations, **Int16 row-major**, little-endian. `raw = round((elev_m − offset) / scale)`. The `offset` is **required**: these elevations are ~400–600&nbsp;m, so plain cm-Int16 would overflow ±327&nbsp;m — `offset` (≈ DEM min) brings them near zero. |
| `dem.json` | sidecar: `{width, height, xmin, ymax, cellsize_m, crs, nodata, offset, scale, bounds_wgs84, …}` — the affine + metadata the worker needs. |
| `dem_lo.bin` / `dem_lo.json` | a ~3&nbsp;m decimated copy for fast dragging. |

---

## How it works at runtime

- **Map** — Leaflet + Esri World Imagery basemap (tiles from Esri's CDN, normal).
- Loads `dem.bin`/`dem.json` (and the `_lo` pair) once and hands the typed arrays to
  a **Web Worker** (transferable, zero-copy).
- **Dam** — a line with two draggable endpoint handles (position + length +
  orientation) plus a height slider and a live length readout (ft).
- On change (debounced ~120&nbsp;ms) the two endpoints are converted
  lat/lon → UTM (**proj4js**) → pixel coords via the sidecar affine, and posted to
  the worker.
- **Worker** (`js/engine.js`) reuses the reservoir algorithm:
  1. `WSE = min DEM elevation under the dam line + height`
  2. burn the dam line as a **continuous (supercover) barrier** so an 8-connected
     fill can't leak through diagonally
  3. flood-fill 8-connected cells `≤ WSE` from a seed on the **upstream** side
     (upstream = up-gradient; flow direction at the dam midpoint is read from the DEM)
  4. build the flooded mask + per-cell depth; compute stats; post back.
- **Render** — the flooded mask is painted to a canvas overlaid at the DEM bbox
  bounds (UTM-vs-lat/lon skew over ~1.5&nbsp;km is sub-meter, negligible). During an
  active drag the **3&nbsp;m** DEM is used for sub-frame updates; on release the full
  **1&nbsp;m** DEM is recomputed and the shoreline is polygonized and reprojected
  per-vertex to WGS84 for a crisp outline + exports.
- **Performance** — all flood-fill is in the worker so the UI never blocks; typed
  arrays stay resident; no network after load.

### Units / correctness
- 10&nbsp;ft = 3.048&nbsp;m; height math is in meters (elevations are NAVD88 m).
- 1&nbsp;acre = 4046.8564&nbsp;m²; 1&nbsp;acre-foot = 1233.4818&nbsp;m³;
  cell area = `cellsize_m²`.

### Exports (also 100% client-side)
- **GeoJSON** — the shoreline polygon (lon/lat) with stats in properties.
- **KMZ** — KML zipped with JSZip; semi-transparent fill so it toggles over imagery
  in Google Earth.
- **Depth GeoTIFF** — a dependency-free 32-bit-float writer (`writeFloat32GeoTIFF`),
  georeferenced to the UTM grid with a `GDAL_NODATA` tag.
- **Shapefile** — optional, via `@mapbox/shp-write`.

### Warnings &amp; caveats (kept visible in the UI)
- Warns if the pool reaches the **DEM bbox edge** (AOI too small) or **overtops the
  dam's abutment ends** (water flows around).
- Pool assumed **full to crest**; LiDAR is bare-earth and can't see under existing
  water (the current pond's depth is missing); ignores seepage / evaporation /
  sediment / freeboard; **not** a structural or permitting analysis. DEM resolution
  and vertical accuracy are shown.

---

## Repository layout

```
index.html              the app
css/style.css
js/engine.js            flood-fill engine (shared by the worker + node tests)
js/worker.js            runs the engine off the UI thread
js/app.js               map, draggable dam, slider, rendering, exports
js/exporters.js         GeoJSON / KMZ / GeoTIFF / Shapefile builders
js/vendor/              Leaflet, proj4, JSZip, shp-write (vendored; no runtime CDN)
data/                   baked DEM assets (dem.bin/json + dem_lo.bin/json)
build/build_dem.py      one-time DEM build (--real | --synthetic)
build/test_engine.js    node smoke-test of the engine
build/test_browser.mjs  Playwright headless integration + export test
```

Libraries are **vendored** in `js/vendor/` so the app is self-contained for static
hosting and works offline after load (apart from the basemap tiles).

---

## Tests

```bash
node build/test_engine.js     # engine: monotonic storage, correct upstream side, polygonize
node build/test_browser.mjs   # headless Chromium: boot, stats, drag, all four exports
```

`test_browser.mjs` uses Playwright; it stubs the (network-blocked) basemap tiles and
validates the four export formats end-to-end.
