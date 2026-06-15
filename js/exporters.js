/* exporters.js -- client-side download builders.
 *
 * All take a GeoJSON FeatureCollection (the shoreline polygon in lon/lat) and/or a
 * depth raster, and trigger a browser download. No server involved.
 */
(function (global) {
  "use strict";

  function triggerDownload(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
  }

  function downloadGeoJSON(fc, filename) {
    const blob = new Blob([JSON.stringify(fc)], { type: "application/geo+json" });
    triggerDownload(blob, filename || "reservoir.geojson");
  }

  // ---- KML / KMZ -------------------------------------------------------------
  function ringToCoordString(ring) {
    // ring: array of [lon,lat]; KML wants "lon,lat,alt" space-separated
    return ring.map((p) => p[0].toFixed(8) + "," + p[1].toFixed(8) + ",0").join(" ");
  }

  function polygonKml(coords) {
    // coords: [outer, hole1, ...] each an array of [lon,lat]
    let s = "<Polygon><tessellate>1</tessellate>";
    s += "<outerBoundaryIs><LinearRing><coordinates>"
       + ringToCoordString(coords[0])
       + "</coordinates></LinearRing></outerBoundaryIs>";
    for (let i = 1; i < coords.length; i++) {
      s += "<innerBoundaryIs><LinearRing><coordinates>"
         + ringToCoordString(coords[i])
         + "</coordinates></LinearRing></innerBoundaryIs>";
    }
    s += "</Polygon>";
    return s;
  }

  function buildKml(fc, stats) {
    const desc = stats
      ? `<![CDATA[
Storage: ${stats.storage_acre_ft.toFixed(1)} acre-ft
Area: ${stats.area_acres.toFixed(2)} acres
Max depth: ${stats.max_depth_ft.toFixed(1)} ft
Mean depth: ${stats.mean_depth_ft.toFixed(1)} ft
Crest elevation: ${stats.crest_elev_m.toFixed(2)} m (NAVD88)
Dam length: ${stats.dam_length_ft.toFixed(0)} ft]]>`
      : "";

    let geoms = "";
    for (const f of fc.features) {
      const g = f.geometry;
      const polys = g.type === "MultiPolygon" ? g.coordinates : [g.coordinates];
      for (const poly of polys) geoms += polygonKml(poly);
    }
    // MultiGeometry if more than one polygon
    const placemarkGeom = geoms.indexOf("</Polygon><Polygon") >= 0 || (geoms.match(/<Polygon>/g) || []).length > 1
      ? "<MultiGeometry>" + geoms + "</MultiGeometry>"
      : geoms;

    return `<?xml version="1.0" encoding="UTF-8"?>
<kml xmlns="http://www.opengis.net/kml/2.2">
<Document>
  <name>Reservoir pool</name>
  <Style id="pool">
    <LineStyle><color>ffff8a4a</color><width>2</width></LineStyle>
    <PolyStyle><color>7fff8a4a</color></PolyStyle>
  </Style>
  <Placemark>
    <name>Pool at crest</name>
    <description>${desc}</description>
    <styleUrl>#pool</styleUrl>
    ${placemarkGeom}
  </Placemark>
</Document>
</kml>`;
  }

  async function downloadKMZ(fc, stats, filename) {
    if (typeof JSZip === "undefined") {
      alert("JSZip not loaded; cannot build KMZ.");
      return;
    }
    const kml = buildKml(fc, stats);
    const zip = new JSZip();
    zip.file("doc.kml", kml);
    const blob = await zip.generateAsync({
      type: "blob",
      mimeType: "application/vnd.google-earth.kmz",
    });
    triggerDownload(blob, filename || "reservoir.kmz");
  }

  // ---- Depth GeoTIFF ---------------------------------------------------------
  // Minimal, dependency-free writer for an uncompressed single-band Float32
  // GeoTIFF (geotiff.js's bundled writer only emits 8-bit, which mangles depths
  // and nodata). Classic little-endian TIFF + the GeoTIFF GeoKey tags.
  function writeFloat32GeoTIFF(r) {
    const W = r.width, H = r.height;
    const imgBytes = W * H * 4;
    const dataStart = 8;
    const pixelScaleOff = dataStart + imgBytes;   // 3 doubles = 24 B
    const tiepointOff = pixelScaleOff + 24;       // 6 doubles = 48 B
    const geoKeyOff = tiepointOff + 48;           // 16 shorts = 32 B
    const nodataStr = String(r.nodata) + "\0";
    const nodataLen = nodataStr.length;
    const nodataBytes = nodataLen + (nodataLen % 2); // pad to even
    const nodataOff = geoKeyOff + 32;
    let ifdOff = nodataOff + nodataBytes;
    if (ifdOff % 2) ifdOff++;
    const numEntries = 15;
    const total = ifdOff + 2 + numEntries * 12 + 4;

    const buf = new ArrayBuffer(total);
    const dv = new DataView(buf);

    dv.setUint8(0, 0x49); dv.setUint8(1, 0x49);   // "II" little-endian
    dv.setUint16(2, 42, true);
    dv.setUint32(4, ifdOff, true);

    let p = dataStart;
    const v = r.values;
    for (let i = 0; i < v.length; i++) { dv.setFloat32(p, v[i], true); p += 4; }

    dv.setFloat64(pixelScaleOff, r.scale, true);
    dv.setFloat64(pixelScaleOff + 8, r.scale, true);
    dv.setFloat64(pixelScaleOff + 16, 0, true);

    const tp = [0, 0, 0, r.originX, r.originY, 0];
    for (let i = 0; i < 6; i++) dv.setFloat64(tiepointOff + i * 8, tp[i], true);

    // GeoKeyDirectory: Projected CS, pixel-is-area, EPSG code
    const gk = [1, 1, 0, 3, 1024, 0, 1, 1, 1025, 0, 1, 1, 3072, 0, 1, r.epsg];
    for (let i = 0; i < 16; i++) dv.setUint16(geoKeyOff + i * 2, gk[i], true);

    for (let i = 0; i < nodataLen; i++) dv.setUint8(nodataOff + i, nodataStr.charCodeAt(i));

    dv.setUint16(ifdOff, numEntries, true);
    let e = ifdOff + 2;
    const SHORT = 3, LONG = 4, ASCII = 2, DOUBLE = 12;
    const entry = (tag, type, count, value, isOffset) => {
      dv.setUint16(e, tag, true);
      dv.setUint16(e + 2, type, true);
      dv.setUint32(e + 4, count, true);
      if (type === SHORT && !isOffset) dv.setUint16(e + 8, value, true);
      else dv.setUint32(e + 8, value, true);
      e += 12;
    };
    entry(256, LONG, 1, W);            // ImageWidth
    entry(257, LONG, 1, H);            // ImageLength
    entry(258, SHORT, 1, 32);          // BitsPerSample
    entry(259, SHORT, 1, 1);           // Compression = none
    entry(262, SHORT, 1, 1);           // Photometric = BlackIsZero
    entry(273, LONG, 1, dataStart);    // StripOffsets
    entry(277, SHORT, 1, 1);           // SamplesPerPixel
    entry(278, LONG, 1, H);            // RowsPerStrip
    entry(279, LONG, 1, imgBytes);     // StripByteCounts
    entry(284, SHORT, 1, 1);           // PlanarConfiguration
    entry(339, SHORT, 1, 3);           // SampleFormat = IEEE float
    entry(33550, DOUBLE, 3, pixelScaleOff, true);  // ModelPixelScale
    entry(33922, DOUBLE, 6, tiepointOff, true);    // ModelTiepoint
    entry(34735, SHORT, 16, geoKeyOff, true);      // GeoKeyDirectory
    entry(42113, ASCII, nodataLen, nodataOff, true); // GDAL_NODATA
    dv.setUint32(e, 0, true);          // next IFD = none
    return buf;
  }

  function downloadGeoTIFF(raster, filename) {
    try {
      const ab = writeFloat32GeoTIFF(raster);
      triggerDownload(new Blob([ab], { type: "image/tiff" }), filename || "depth.tif");
    } catch (e) {
      console.error(e);
      alert("GeoTIFF write failed: " + e.message);
    }
  }

  // ---- Shapefile (optional) --------------------------------------------------
  function downloadShapefile(fc, filename) {
    const shp = global.shpwrite || global.shapefile;
    if (!shp || !shp.zip) {
      alert("shp-write not loaded; Shapefile export unavailable.");
      return;
    }
    try {
      const content = shp.zip(fc, {
        outputType: "blob",
        types: { polygon: "reservoir" },
      });
      Promise.resolve(content).then((blob) => {
        if (blob instanceof Blob) triggerDownload(blob, filename || "reservoir_shp.zip");
        else {
          // older versions return base64 string
          const bin = atob(blob);
          const arr = new Uint8Array(bin.length);
          for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
          triggerDownload(new Blob([arr], { type: "application/zip" }),
            filename || "reservoir_shp.zip");
        }
      });
    } catch (e) {
      console.error(e);
      alert("Shapefile export failed: " + e.message);
    }
  }

  global.Exporters = {
    triggerDownload, downloadGeoJSON, downloadKMZ, downloadGeoTIFF,
    downloadShapefile, buildKml, writeFloat32GeoTIFF,
  };
})(typeof window !== "undefined" ? window : globalThis);
