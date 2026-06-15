/* worker.js -- runs the flood-fill engine off the UI thread.
 *
 * Messages in:
 *   {type:'init', hi:{meta, buffer}, lo:{meta, buffer}}
 *   {type:'compute', res:'hi'|'lo', p1, p2, height_m, want_polygon, reqId}
 * Messages out:
 *   {type:'ready'}
 *   {type:'result', reqId, res, stats, warnings, width, height, wse,
 *    mask(buffer), depth(buffer), rings?}
 */
importScripts("engine.js");

const DEMS = {}; // res -> {data, width, height, offset, scale, nodata, cellsize_m}

function makeDem(meta, buffer) {
  return {
    data: new Int16Array(buffer),
    width: meta.width,
    height: meta.height,
    offset: meta.offset,
    scale: meta.scale,
    nodata: meta.nodata,
    cellsize_m: meta.cellsize_m,
  };
}

self.onmessage = function (ev) {
  const msg = ev.data;

  if (msg.type === "init") {
    DEMS.hi = makeDem(msg.hi.meta, msg.hi.buffer);
    DEMS.lo = makeDem(msg.lo.meta, msg.lo.buffer);
    self.postMessage({ type: "ready" });
    return;
  }

  if (msg.type === "compute") {
    const dem = DEMS[msg.res] || DEMS.hi;
    const res = FloodEngine.computeFlood(dem, msg.p1, msg.p2, msg.height_m);

    let rings = null;
    if (msg.want_polygon && res.stats.cells > 0) {
      rings = FloodEngine.polygonize(res.mask, res.width, res.height);
    }

    const out = {
      type: "result",
      reqId: msg.reqId,
      res: msg.res,
      stats: res.stats,
      warnings: res.warnings,
      width: res.width,
      height: res.height,
      wse: res.wse,
      mask: res.mask.buffer,
      depth: res.depth.buffer,
      rings: rings,
    };
    // transfer the big buffers (zero-copy); they were freshly allocated this call
    self.postMessage(out, [out.mask, out.depth]);
  }
};
