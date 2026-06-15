/* engine.js -- reservoir flood-fill engine (shared by worker.js and node tests)
 *
 * Algorithm (same as the prior reservoir prompts, run client-side):
 *   WSE = min DEM elevation under the dam line + height
 *   burn the dam line as a continuous barrier (supercover, so an 8-connected
 *     fill cannot squeeze through diagonally)
 *   flood-fill 8-connected cells <= WSE from a seed on the UPSTREAM side
 *     (upstream = up-gradient; flow direction at the dam midpoint from the DEM)
 *   build flooded mask + per-cell depth; compute stats
 *
 * A "dem" is { data: Int16Array, width, height, offset, scale, nodata,
 *              cellsize_m }.  Elevation(m) = offset + raw*scale; raw===nodata -> void.
 */
(function (global) {
  "use strict";

  // ----- unit constants -------------------------------------------------------
  const M_PER_FT = 0.3048;
  const M2_PER_ACRE = 4046.8564;
  const M3_PER_ACRE_FT = 1233.4818;

  function elevAt(dem, idx) {
    const raw = dem.data[idx];
    if (raw === dem.nodata) return NaN;
    return dem.offset + raw * dem.scale;
  }

  // Bilinear-ish sample of elevation at fractional (col,row); nearest fallback.
  function sampleElev(dem, col, row) {
    const { width, height } = dem;
    let c = Math.max(0, Math.min(width - 1, Math.round(col)));
    let r = Math.max(0, Math.min(height - 1, Math.round(row)));
    return elevAt(dem, r * width + c);
  }

  // Supercover rasterization: mark every cell a segment passes through, so the
  // barrier is 4-connected-continuous (no diagonal leaks for an 8-conn fill).
  function rasterizeSupercover(c0, r0, c1, r1, width, height, visit) {
    let x = Math.floor(c0), y = Math.floor(r0);
    const xEnd = Math.floor(c1), yEnd = Math.floor(r1);
    const dx = c1 - c0, dy = r1 - r0;
    const stepX = dx > 0 ? 1 : -1, stepY = dy > 0 ? 1 : -1;
    const tDeltaX = dx !== 0 ? Math.abs(1 / dx) : Infinity;
    const tDeltaY = dy !== 0 ? Math.abs(1 / dy) : Infinity;
    // distance to first cell boundary
    let tMaxX = dx !== 0
      ? (dx > 0 ? (x + 1 - c0) : (c0 - x)) * tDeltaX : Infinity;
    let tMaxY = dy !== 0
      ? (dy > 0 ? (y + 1 - r0) : (r0 - y)) * tDeltaY : Infinity;

    let guard = 4 * (width + height) + 10;
    while (guard-- > 0) {
      if (x >= 0 && y >= 0 && x < width && y < height) visit(x, y);
      if (x === xEnd && y === yEnd) break;
      if (tMaxX < tMaxY) { tMaxX += tDeltaX; x += stepX; }
      else { tMaxY += tDeltaY; y += stepY; }
    }
  }

  function damLineCells(dem, p1, p2) {
    const cells = [];
    rasterizeSupercover(p1.col, p1.row, p2.col, p2.row, dem.width, dem.height,
      (x, y) => cells.push(y * dem.width + x));
    return cells;
  }

  /* Decide which side of the dam line is upstream (up-gradient).
   * Returns a unit normal pointing toward the upstream (higher) side. */
  function upstreamNormal(dem, p1, p2) {
    const mc = (p1.col + p2.col) / 2, mr = (p1.row + p2.row) / 2;
    let dcx = p2.col - p1.col, dcy = p2.row - p1.row;
    const len = Math.hypot(dcx, dcy) || 1;
    dcx /= len; dcy /= len;
    let nx = -dcy, ny = dcx; // unit normal to the dam line

    // sample mean elevation a short distance to each side
    const S = 12;
    let hiPos = 0, nPos = 0, hiNeg = 0, nNeg = 0;
    for (let s = 4; s <= S; s += 2) {
      let e1 = sampleElev(dem, mc + nx * s, mr + ny * s);
      let e2 = sampleElev(dem, mc - nx * s, mr - ny * s);
      if (!isNaN(e1)) { hiPos += e1; nPos++; }
      if (!isNaN(e2)) { hiNeg += e2; nNeg++; }
    }
    const meanPos = nPos ? hiPos / nPos : -Infinity;
    const meanNeg = nNeg ? hiNeg / nNeg : -Infinity;
    if (meanNeg > meanPos) { nx = -nx; ny = -ny; } // higher side = upstream
    return { nx, ny, mc, mr };
  }

  /* Find a flooded-eligible seed cell on the upstream side of the dam. */
  function findSeed(dem, mc, mr, nx, ny, wse, blocked) {
    const { width, height } = dem;
    // start a few cells upstream of the midpoint, then spiral-search outward
    for (let base = 4; base <= 60; base += 3) {
      const bc = mc + nx * base, br = mr + ny * base;
      for (let rad = 0; rad <= 8; rad++) {
        for (let dr = -rad; dr <= rad; dr++) {
          for (let dc = -rad; dc <= rad; dc++) {
            if (Math.max(Math.abs(dr), Math.abs(dc)) !== rad) continue;
            const c = Math.round(bc + dc), r = Math.round(br + dr);
            if (c < 0 || r < 0 || c >= width || r >= height) continue;
            const idx = r * width + c;
            if (blocked[idx]) continue;
            const e = elevAt(dem, idx);
            if (!isNaN(e) && e <= wse) return idx;
          }
        }
      }
    }
    return -1;
  }

  /* Main entry. p1/p2 are {col,row} pixel coords; height_m is dam height above
   * the lowest point of the dam footprint. */
  function computeFlood(dem, p1, p2, height_m) {
    const { width, height, cellsize_m } = dem;
    const n = width * height;

    // 1) WSE = min elevation under the dam line + height
    const damCells = damLineCells(dem, p1, p2);
    let minUnderDam = Infinity;
    for (const idx of damCells) {
      const e = elevAt(dem, idx);
      if (!isNaN(e) && e < minUnderDam) minUnderDam = e;
    }
    if (!isFinite(minUnderDam)) {
      return emptyResult(dem, { error: "dam line lies entirely over void/nodata" });
    }
    const wse = minUnderDam + height_m;

    // 2) burn the dam as a barrier
    const blocked = new Uint8Array(n);
    for (const idx of damCells) blocked[idx] = 1;

    // 3) upstream side + seed
    const { nx, ny, mc, mr } = upstreamNormal(dem, p1, p2);
    const seed = findSeed(dem, mc, mr, nx, ny, wse, blocked);
    if (seed < 0) {
      return emptyResult(dem, {
        wse, minUnderDam,
        note: "No upstream cell lies at or below the water-surface elevation "
            + "(dam height too small for this placement)."
      });
    }

    // 4) 8-connected flood fill <= WSE from the upstream seed
    const mask = new Uint8Array(n);
    const depth = new Float32Array(n);
    const stack = new Int32Array(n);
    let sp = 0;
    stack[sp++] = seed;
    mask[seed] = 1;

    let count = 0, sumDepth = 0, maxDepth = 0;
    let edgeReached = false;

    while (sp > 0) {
      const idx = stack[--sp];
      const r = (idx / width) | 0;
      const c = idx - r * width;
      const e = elevAt(dem, idx);
      const d = wse - e;
      depth[idx] = d;
      count++;
      sumDepth += d;
      if (d > maxDepth) maxDepth = d;
      if (c === 0 || r === 0 || c === width - 1 || r === height - 1) edgeReached = true;

      for (let dr = -1; dr <= 1; dr++) {
        const nr = r + dr;
        if (nr < 0 || nr >= height) continue;
        for (let dc = -1; dc <= 1; dc++) {
          if (dr === 0 && dc === 0) continue;
          const ncx = c + dc;
          if (ncx < 0 || ncx >= width) continue;
          const nidx = nr * width + ncx;
          if (mask[nidx] || blocked[nidx]) continue;
          const ne = elevAt(dem, nidx);
          if (isNaN(ne) || ne > wse) continue;
          mask[nidx] = 1;
          stack[sp++] = nidx;
        }
      }
    }

    // 5) abutment-overtop check: did the pool reach the downstream side of either
    //    dam endpoint (i.e. water flowed around the end of the dam)?
    let flowedAroundAbutment = false;
    for (const p of [p1, p2]) {
      for (let s = 1; s <= 3; s++) {
        const c = Math.round(p.col - nx * s); // downstream = -upstream normal
        const r = Math.round(p.row - ny * s);
        if (c < 0 || r < 0 || c >= width || r >= height) continue;
        if (mask[r * width + c]) flowedAroundAbutment = true;
      }
    }

    // 6) stats
    const cellArea = cellsize_m * cellsize_m;
    const areaM2 = count * cellArea;
    const volumeM3 = sumDepth * cellArea;
    const meanDepth = count ? sumDepth / count : 0;
    const damLen_m = Math.hypot(p2.col - p1.col, p2.row - p1.row) * cellsize_m;

    const stats = {
      cells: count,
      wse_m: wse,
      crest_elev_m: wse,
      min_under_dam_m: minUnderDam,
      height_m,
      area_m2: areaM2,
      area_acres: areaM2 / M2_PER_ACRE,
      volume_m3: volumeM3,
      storage_acre_ft: volumeM3 / M3_PER_ACRE_FT,
      max_depth_m: maxDepth,
      mean_depth_m: meanDepth,
      max_depth_ft: maxDepth / M_PER_FT,
      mean_depth_ft: meanDepth / M_PER_FT,
      dam_length_m: damLen_m,
      dam_length_ft: damLen_m / M_PER_FT,
      crest_elev_ft: wse / M_PER_FT,
    };
    const warnings = {
      edge_reached: edgeReached,
      flowed_around_abutment: flowedAroundAbutment,
    };

    return { mask, depth, stats, warnings, width, height, wse };
  }

  function emptyResult(dem, extra) {
    const n = dem.width * dem.height;
    return {
      mask: new Uint8Array(n),
      depth: new Float32Array(n),
      stats: {
        cells: 0, area_m2: 0, area_acres: 0, volume_m3: 0, storage_acre_ft: 0,
        max_depth_m: 0, mean_depth_m: 0, max_depth_ft: 0, mean_depth_ft: 0,
        dam_length_m: 0, dam_length_ft: 0,
        wse_m: extra && extra.wse, crest_elev_m: extra && extra.wse,
        crest_elev_ft: extra && extra.wse ? extra.wse / M_PER_FT : 0,
      },
      warnings: { edge_reached: false, flowed_around_abutment: false,
                  note: extra && (extra.note || extra.error) },
      width: dem.width, height: dem.height, wse: extra && extra.wse,
    };
  }

  /* ---------------------------------------------------------------------------
   * Polygonize the flooded mask into rings of GRID-CORNER coordinates (col,row,
   * 0..width / 0..height).  Edge-chaining with interior-on-the-left, so each
   * connected component (and any island hole) yields a closed loop.  Collinear
   * vertices are removed.  Caller reprojects corners -> UTM -> WGS84.
   * ------------------------------------------------------------------------- */
  function polygonize(mask, width, height) {
    const filled = (c, r) =>
      c >= 0 && r >= 0 && c < width && r < height && mask[r * width + c] === 1;

    // directed boundary edges; key by start "col,row"
    const edges = new Map(); // startKey -> [ {from:[c,r], to:[c,r]} ... ]
    const addEdge = (fc, fr, tc, tr) => {
      const k = fc + "," + fr;
      let arr = edges.get(k);
      if (!arr) edges.set(k, (arr = []));
      arr.push([tc, tr]);
    };

    for (let r = 0; r < height; r++) {
      for (let c = 0; c < width; c++) {
        if (mask[r * width + c] !== 1) continue;
        if (!filled(c, r - 1)) addEdge(c + 1, r, c, r);       // top
        if (!filled(c - 1, r)) addEdge(c, r, c, r + 1);       // left
        if (!filled(c, r + 1)) addEdge(c, r + 1, c + 1, r + 1); // bottom
        if (!filled(c + 1, r)) addEdge(c + 1, r + 1, c + 1, r); // right
      }
    }

    const rings = [];
    for (const [startKey, arr] of edges) {
      while (arr.length) {
        // walk a loop starting from this vertex
        const ring = [];
        let curKey = startKey;
        let parts = startKey.split(",");
        let cur = [parseInt(parts[0], 10), parseInt(parts[1], 10)];
        let safety = width * height * 4 + 10;
        while (safety-- > 0) {
          const outs = edges.get(curKey);
          if (!outs || !outs.length) break;
          const nxt = outs.pop();
          ring.push(cur);
          cur = nxt;
          curKey = nxt[0] + "," + nxt[1];
          if (curKey === startKey) { ring.push(cur); break; }
        }
        if (ring.length >= 4) rings.push(simplifyCollinear(ring));
      }
    }
    return rings;
  }

  function simplifyCollinear(ring) {
    // ring is closed (last == first). Remove middle of three collinear points.
    const pts = ring.slice(0, ring.length - 1);
    if (pts.length < 3) return ring;
    const out = [];
    const m = pts.length;
    for (let i = 0; i < m; i++) {
      const a = pts[(i - 1 + m) % m], b = pts[i], c = pts[(i + 1) % m];
      const cross = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
      if (cross !== 0) out.push(b);
    }
    if (out.length < 3) return ring;
    out.push(out[0].slice());
    return out;
  }

  // signed area of a closed ring in grid coords (shoelace)
  function ringArea(ring) {
    let a = 0;
    for (let i = 0; i < ring.length - 1; i++) {
      a += ring[i][0] * ring[i + 1][1] - ring[i + 1][0] * ring[i][1];
    }
    return a / 2;
  }

  function pointInRing(pt, ring) {
    let inside = false;
    const x = pt[0], y = pt[1];
    for (let i = 0, j = ring.length - 2; i < ring.length - 1; j = i++) {
      const xi = ring[i][0], yi = ring[i][1];
      const xj = ring[j][0], yj = ring[j][1];
      const hit = ((yi > y) !== (yj > y)) &&
        (x < (xj - xi) * (y - yi) / (yj - yi) + xi);
      if (hit) inside = !inside;
    }
    return inside;
  }

  const api = {
    M_PER_FT, M2_PER_ACRE, M3_PER_ACRE_FT,
    elevAt, computeFlood, polygonize, ringArea, pointInRing,
    damLineCells, upstreamNormal,
  };

  if (typeof module !== "undefined" && module.exports) module.exports = api;
  global.FloodEngine = api;
})(typeof self !== "undefined" ? self : globalThis);
