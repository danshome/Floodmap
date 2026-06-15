/* app.js -- main thread: map, draggable dam, slider, worker orchestration,
 * live rendering, stats, and exports. Vanilla JS. */
(function () {
  "use strict";

  const M_PER_FT = 0.3048;
  const NODATA_EXPORT = -9999;

  const PLACEMARKS = [
    { name: "Dam",          lat: 31.547622, lon: -98.334259 },
    { name: "Current Pond", lat: 31.548194, lon: -98.334461 },
    { name: "Spring",       lat: 31.549592, lon: -98.335161 },
    { name: "County Road",  lat: 31.550758, lon: -98.335942 },
  ];

  const $ = (id) => document.getElementById(id);

  // ----- state ---------------------------------------------------------------
  let hiMeta, loMeta, hiBounds;
  let map, overlay, outlineLayer, handleA, handleB, damLine;
  let worker, busy = false, pending = null, reqId = 0;
  let renderCanvas = document.createElement("canvas");
  let lastHi = null;          // {maskBuf, depthBuf, width, height, rings, stats, wse}
  let lastGeoJSON = null;
  let loTimer = null;

  // ----- DEM loading ---------------------------------------------------------
  async function loadDem(base) {
    const meta = await fetch("data/" + base + ".json").then((r) => {
      if (!r.ok) throw new Error("cannot fetch " + base + ".json (are you serving over http?)");
      return r.json();
    });
    const buffer = await fetch("data/" + meta.bin).then((r) => r.arrayBuffer());
    return { meta, buffer };
  }

  // ----- coordinate transforms (proj4) ---------------------------------------
  let fwd, inv; // EPSG:4326 <-> UTM
  function setupProj(zone) {
    const def = "+proj=utm +zone=" + zone + " +datum=WGS84 +units=m +no_defs";
    proj4.defs("DEM_UTM", def);
    fwd = (lat, lon) => proj4("EPSG:4326", "DEM_UTM", [lon, lat]); // -> [e,n]
    inv = (e, n) => proj4("DEM_UTM", "EPSG:4326", [e, n]);          // -> [lon,lat]
  }
  function latlonToPixel(lat, lon, meta) {
    const en = fwd(lat, lon);
    return {
      col: (en[0] - meta.xmin) / meta.cellsize_m,
      row: (meta.ymax - en[1]) / meta.cellsize_m,
    };
  }
  function cornerToLatLon(col, row, meta) {
    const e = meta.xmin + col * meta.cellsize_m;
    const n = meta.ymax - row * meta.cellsize_m;
    const lonlat = inv(e, n);
    return [lonlat[0], lonlat[1]]; // [lon,lat]
  }
  function pixelToLatLng(col, row, meta) {
    const ll = cornerToLatLon(col, row, meta); // [lon,lat]
    return L.latLng(ll[1], ll[0]);
  }

  // ----- map setup -----------------------------------------------------------
  function initMap() {
    hiBounds = L.latLngBounds(
      [hiMeta.bounds_wgs84[0][0], hiMeta.bounds_wgs84[0][1]],
      [hiMeta.bounds_wgs84[1][0], hiMeta.bounds_wgs84[1][1]]
    );
    map = L.map("map", { zoomControl: true }).fitBounds(hiBounds);
    L.tileLayer(
      "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}",
      { maxZoom: 19, attribution: "Imagery © Esri, Maxar, Earthstar Geographics" }
    ).addTo(map);

    overlay = L.imageOverlay("", hiBounds, { opacity: 0.78, interactive: false }).addTo(map);
    outlineLayer = L.layerGroup().addTo(map);

    // placemarks
    for (const p of PLACEMARKS) {
      L.marker([p.lat, p.lon], {
        icon: L.divIcon({
          className: "",
          html: '<div style="width:10px;height:10px;border-radius:50%;background:#fff;'
              + 'border:2px solid #06121f;box-shadow:0 0 0 2px #ffffff88"></div>',
          iconSize: [10, 10], iconAnchor: [5, 5],
        }),
        interactive: false,
        keyboard: false,
      }).bindTooltip(p.name, { permanent: true, direction: "right",
        className: "pin-label", offset: [8, 0] }).addTo(map);
    }
  }

  // ----- dam handles ---------------------------------------------------------
  function makeHandle(latlng) {
    return L.marker(latlng, {
      draggable: true,
      icon: L.divIcon({ className: "dam-handle", iconSize: [16, 16], iconAnchor: [8, 8] }),
    });
  }

  function initDam() {
    // default dam: across the valley at the Dam placemark, perpendicular to the
    // dam->spring axis, ~140 m long.
    const dam = latlonToPixel(31.547622, -98.334259, hiMeta);
    const spr = latlonToPixel(31.549592, -98.335161, hiMeta);
    let vx = spr.col - dam.col, vy = spr.row - dam.row;
    const L0 = Math.hypot(vx, vy) || 1; vx /= L0; vy /= L0;
    const nx = -vy, ny = vx, half = 70;
    const aLL = pixelToLatLng(dam.col + nx * half, dam.row + ny * half, hiMeta);
    const bLL = pixelToLatLng(dam.col - nx * half, dam.row - ny * half, hiMeta);

    handleA = makeHandle(aLL).addTo(map);
    handleB = makeHandle(bLL).addTo(map);
    damLine = L.polyline([aLL, bLL], { color: "#ffd54a", weight: 3, opacity: .9 }).addTo(map);

    for (const h of [handleA, handleB]) {
      h.on("drag", onDamDrag);
      h.on("dragend", onDamRelease);
    }
  }

  function damEndpoints() { return [handleA.getLatLng(), handleB.getLatLng()]; }

  function onDamDrag() {
    const [a, b] = damEndpoints();
    damLine.setLatLngs([a, b]);
    updateLengthReadout(a, b);
    clearFinal();
    scheduleLo();
  }
  function onDamRelease() {
    const [a, b] = damEndpoints();
    damLine.setLatLngs([a, b]);
    requestCompute(buildParams("hi", true));
  }

  // ----- compute orchestration ----------------------------------------------
  function buildParams(res, wantPolygon) {
    const meta = res === "hi" ? hiMeta : loMeta;
    const [a, b] = damEndpoints();
    return {
      type: "compute",
      res,
      p1: latlonToPixel(a.lat, a.lng, meta),
      p2: latlonToPixel(b.lat, b.lng, meta),
      height_m: parseFloat($("height").value) * M_PER_FT,
      want_polygon: wantPolygon,
    };
  }
  function requestCompute(params) { pending = params; pump(); }
  function pump() {
    if (busy || !pending) return;
    busy = true;
    const m = pending; pending = null;
    m.reqId = ++reqId;
    worker.postMessage(m);
  }
  function scheduleLo() {
    clearTimeout(loTimer);
    loTimer = setTimeout(() => requestCompute(buildParams("lo", false)), 120);
  }

  function onWorkerMessage(ev) {
    const msg = ev.data;
    if (msg.type === "ready") { firstCompute(); return; }
    if (msg.type !== "result") return;
    busy = false;
    handleResult(msg);
    pump();
  }

  function handleResult(msg) {
    updateStats(msg.stats);
    updateWarnings(msg.warnings, msg.stats);
    renderMask(msg.mask, msg.depth, msg.width, msg.height, msg.stats.max_depth_m);

    if (msg.res === "hi") {
      lastHi = {
        maskBuf: msg.mask, depthBuf: msg.depth,
        width: msg.width, height: msg.height,
        rings: msg.rings || [], stats: msg.stats, wse: msg.wse,
      };
      buildOutlineAndGeoJSON();
      setExportsEnabled(lastHi.rings.length > 0);
    }
  }

  // ----- rendering -----------------------------------------------------------
  function colorForDepth(t) {
    // t in [0,1]: shallow cyan -> deep navy
    const r = Math.round(120 + (10 - 120) * t);
    const g = Math.round(200 + (40 - 200) * t);
    const b = Math.round(255 + (140 - 255) * t);
    return [r, g, b];
  }
  function renderMask(maskBuf, depthBuf, width, height, maxDepth) {
    const mask = new Uint8Array(maskBuf);
    const depth = new Float32Array(depthBuf);
    if (renderCanvas.width !== width || renderCanvas.height !== height) {
      renderCanvas.width = width; renderCanvas.height = height;
    }
    const ctx = renderCanvas.getContext("2d");
    const img = ctx.createImageData(width, height);
    const data = img.data;
    const invMax = maxDepth > 0 ? 1 / maxDepth : 0;
    for (let i = 0; i < mask.length; i++) {
      if (!mask[i]) continue;
      const t = Math.min(1, depth[i] * invMax);
      const c = colorForDepth(t);
      const o = i * 4;
      data[o] = c[0]; data[o + 1] = c[1]; data[o + 2] = c[2]; data[o + 3] = 200;
    }
    ctx.putImageData(img, 0, 0);
    overlay.setUrl(renderCanvas.toDataURL("image/png"));
    overlay.setBounds(hiBounds);
  }

  // ----- shoreline outline + GeoJSON -----------------------------------------
  function signedAreaLL(ring) {
    let a = 0;
    for (let i = 0; i < ring.length - 1; i++)
      a += ring[i][0] * ring[i + 1][1] - ring[i + 1][0] * ring[i][1];
    return a / 2;
  }

  function buildOutlineAndGeoJSON() {
    outlineLayer.clearLayers();
    lastGeoJSON = null;
    const rings = lastHi.rings;
    if (!rings.length) return;

    // reproject each ring (corner coords) -> [lon,lat]; keep pixel ring for nesting
    const llRings = rings.map((r) => r.map((p) => cornerToLatLon(p[0], p[1], hiMeta)));

    // classify outer vs hole by even/odd containment depth (pixel space)
    const depthOf = rings.map((ri, i) => {
      let d = 0;
      const pt = ri[0];
      for (let j = 0; j < rings.length; j++) {
        if (j === i) continue;
        if (FloodEngine.pointInRing(pt, rings[j])) d++;
      }
      return d;
    });

    const outers = []; // {ll, area, idx}
    rings.forEach((ri, i) => {
      if (depthOf[i] % 2 === 0)
        outers.push({ idx: i, ll: llRings[i], area: Math.abs(FloodEngine.ringArea(ri)) });
    });

    // each polygon = one outer + holes contained in it (smallest containing outer)
    const polygons = outers.map((o) => [fixWinding(o.ll, true)]);
    rings.forEach((ri, i) => {
      if (depthOf[i] % 2 === 0) return; // not a hole
      // find smallest outer containing this hole
      let best = -1, bestArea = Infinity;
      outers.forEach((o, k) => {
        if (FloodEngine.pointInRing(ri[0], rings[o.idx]) && o.area < bestArea) {
          bestArea = o.area; best = k;
        }
      });
      if (best >= 0) polygons[best].push(fixWinding(llRings[i], false));
    });

    const geom = polygons.length === 1
      ? { type: "Polygon", coordinates: polygons[0] }
      : { type: "MultiPolygon", coordinates: polygons.map((p) => p) };

    lastGeoJSON = {
      type: "FeatureCollection",
      features: [{
        type: "Feature",
        properties: statProps(lastHi.stats),
        geometry: geom,
      }],
    };

    // draw crisp outline (outers solid, holes dashed)
    for (const poly of polygons) {
      poly.forEach((ring, k) => {
        const latlngs = ring.map((c) => [c[1], c[0]]);
        L.polyline(latlngs, {
          color: "#ffffff", weight: 2, opacity: .95,
          dashArray: k === 0 ? null : "4 4",
        }).addTo(outlineLayer);
      });
    }
  }

  function fixWinding(ring, wantCCW) {
    const ccw = signedAreaLL(ring) > 0;
    return ccw === wantCCW ? ring : ring.slice().reverse();
  }

  function statProps(s) {
    return {
      storage_acre_ft: round(s.storage_acre_ft, 2),
      area_acres: round(s.area_acres, 3),
      max_depth_ft: round(s.max_depth_ft, 2),
      mean_depth_ft: round(s.mean_depth_ft, 2),
      crest_elev_m: round(s.crest_elev_m, 3),
      dam_length_ft: round(s.dam_length_ft, 1),
      dam_height_ft: round(s.height_m / M_PER_FT, 2),
    };
  }
  const round = (v, n) => { const f = Math.pow(10, n); return Math.round(v * f) / f; };

  // ----- UI updates ----------------------------------------------------------
  function updateStats(s) {
    $("storOut").textContent = s.storage_acre_ft.toFixed(1);
    $("areaOut").textContent = s.area_acres.toFixed(2);
    $("maxdOut").textContent = s.max_depth_ft.toFixed(1);
    $("meandOut").textContent = s.mean_depth_ft.toFixed(1);
    $("crestOut").textContent = s.crest_elev_m
      ? s.crest_elev_m.toFixed(2) + " m" : "—";
  }
  function updateLengthReadout(a, b) {
    const m = map.distance(a, b);
    $("lenOut").textContent = (m / M_PER_FT).toFixed(0) + " ft";
  }
  function updateWarnings(w, s) {
    const el = $("warnings");
    el.innerHTML = "";
    const add = (cls, html) => {
      const d = document.createElement("div");
      d.className = "warn " + cls; d.innerHTML = html; el.appendChild(d);
    };
    if (w && w.note) add("", "ℹ " + w.note);
    if (w && w.edge_reached)
      add("danger", "⚠ Pool reaches the DEM edge — the analysis area is too small "
        + "for this height. Re-bake a larger bbox.");
    if (w && w.flowed_around_abutment)
      add("danger", "⚠ Water reaches the downstream side past a dam end — the pool is "
        + "overtopping the abutment. Lengthen the dam or lower the height.");
    if (s && s.cells === 0 && !(w && w.note))
      add("", "ℹ No pool: the water surface is at or below the terrain here.");
  }

  function clearFinal() {
    outlineLayer.clearLayers();
    setExportsEnabled(false);
    lastHi = null;
    lastGeoJSON = null;
  }
  function setExportsEnabled(on) {
    for (const id of ["exGeojson", "exKmz", "exTiff", "exShp"]) $(id).disabled = !on;
    $("exHint").style.display = on ? "none" : "";
  }

  // ----- exports -------------------------------------------------------------
  function depthRaster() {
    const mask = new Uint8Array(lastHi.maskBuf);
    const depth = new Float32Array(lastHi.depthBuf);
    const vals = new Float32Array(mask.length);
    for (let i = 0; i < mask.length; i++) vals[i] = mask[i] ? depth[i] : NODATA_EXPORT;
    return {
      values: vals, width: lastHi.width, height: lastHi.height,
      originX: hiMeta.xmin, originY: hiMeta.ymax, scale: hiMeta.cellsize_m,
      epsg: 32600 + hiMeta.utm_zone, nodata: NODATA_EXPORT,
    };
  }

  function wireExports() {
    $("exGeojson").onclick = () => lastGeoJSON &&
      Exporters.downloadGeoJSON(lastGeoJSON, "reservoir.geojson");
    $("exKmz").onclick = () => lastGeoJSON &&
      Exporters.downloadKMZ(lastGeoJSON, lastHi.stats, "reservoir.kmz");
    $("exTiff").onclick = () => lastHi &&
      Exporters.downloadGeoTIFF(depthRaster(), "depth.tif");
    $("exShp").onclick = () => lastGeoJSON &&
      Exporters.downloadShapefile(lastGeoJSON, "reservoir_shp.zip");
  }

  // ----- slider --------------------------------------------------------------
  function wireSlider() {
    const slider = $("height"), out = $("heightOut");
    const show = () => { out.textContent = parseFloat(slider.value).toFixed(1) + " ft"; };
    slider.addEventListener("input", () => { show(); clearFinal(); scheduleLo(); });
    slider.addEventListener("change", () => { show(); requestCompute(buildParams("hi", true)); });
    show();
  }

  // ----- first compute + boot ------------------------------------------------
  function firstCompute() {
    const [a, b] = damEndpoints();
    updateLengthReadout(a, b);
    requestCompute(buildParams("hi", true));
  }

  function showDemInfo() {
    const m = hiMeta;
    const acc = m.vertical_accuracy_m
      ? "±" + m.vertical_accuracy_m.toFixed(2) + " m vertical (NAVD88)"
      : "synthetic (no accuracy)";
    $("demInfo").textContent =
      "DEM: " + (m.source || "—") + "  •  " + m.cellsize_m + " m grid  •  " + acc
      + "  •  " + m.crs;
    if (m.synthetic) $("synthwarn").classList.remove("hidden");
  }

  async function boot() {
    try {
      const [hi, lo] = await Promise.all([loadDem("dem"), loadDem("dem_lo")]);
      hiMeta = hi.meta; loMeta = lo.meta;
      setupProj(hiMeta.utm_zone);

      worker = new Worker("js/worker.js");
      worker.onmessage = onWorkerMessage;
      worker.postMessage(
        { type: "init",
          hi: { meta: hiMeta, buffer: hi.buffer },
          lo: { meta: loMeta, buffer: lo.buffer } },
        [hi.buffer, lo.buffer]
      );

      initMap();
      initDam();
      wireSlider();
      wireExports();
      showDemInfo();

      $("loading").style.display = "none";

      // minimal hook for automated tests (no effect on normal use)
      window.__demW = hiMeta.width; window.__demH = hiMeta.height;
      window.__test = {
        moveHandle(which, lat, lng) {
          (which === "a" ? handleA : handleB).setLatLng([lat, lng]);
          onDamDrag();
        },
        release: onDamRelease,
        get lastGeoJSON() { return lastGeoJSON; },
        get stats() { return lastHi ? lastHi.stats : null; },
        get statsText() { return $("storOut").textContent; },
      };
    } catch (e) {
      $("loading").innerHTML = '<div style="max-width:420px;text-align:center">'
        + '<b>Failed to load.</b><br>' + e.message
        + '<br><br>Serve the folder over HTTP (e.g. <code>python -m http.server</code>) '
        + 'and open the printed URL — browsers block fetch/Workers over file://.</div>';
      console.error(e);
    }
  }

  boot();
})();
