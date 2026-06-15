/* Node smoke-test for the flood engine against the baked DEM. */
const fs = require("fs");
const path = require("path");
global.self = global;
const { computeFlood, polygonize } = require("../js/engine.js");

const dataDir = path.join(__dirname, "..", "data");
function loadDem(base) {
  const meta = JSON.parse(fs.readFileSync(path.join(dataDir, base + ".json")));
  const buf = fs.readFileSync(path.join(dataDir, meta.bin));
  const data = new Int16Array(buf.buffer, buf.byteOffset, buf.byteLength / 2);
  return { ...meta, data };
}

function latlonToPixel(dem, lat, lon) {
  const [[s, w], [n, e]] = dem.bounds_wgs84;
  return {
    col: ((lon - w) / (e - w)) * dem.width,
    row: ((n - lat) / (n - s)) * dem.height,
  };
}

const dem = loadDem("dem");
console.log(`DEM ${dem.width}x${dem.height}, elev ${dem.elev_min_m.toFixed(1)}..${dem.elev_max_m.toFixed(1)} m`);

const dam = latlonToPixel(dem, 31.547622, -98.334259);
const spring = latlonToPixel(dem, 31.549592, -98.335161);
// valley axis (dam -> upstream); dam line is perpendicular to it
let vx = spring.col - dam.col, vy = spring.row - dam.row;
const L = Math.hypot(vx, vy); vx /= L; vy /= L;
const nx = -vy, ny = vx; // perpendicular (across valley)
const half = 70; // ~140 m dam
const p1 = { col: dam.col + nx * half, row: dam.row + ny * half };
const p2 = { col: dam.col - nx * half, row: dam.row - ny * half };
console.log("dam px:", dam, "p1:", p1, "p2:", p2);

let prevVol = -1;
for (const ft of [2, 5, 10, 15, 20]) {
  const h = ft * 0.3048;
  const res = computeFlood(dem, p1, p2, h);
  const s = res.stats;
  console.log(
    `h=${ft}ft  cells=${s.cells}  area=${s.area_acres.toFixed(2)}ac  ` +
    `stor=${s.storage_acre_ft.toFixed(1)}ac-ft  ` +
    `maxD=${s.max_depth_ft.toFixed(1)}ft  meanD=${s.mean_depth_ft.toFixed(1)}ft  ` +
    `crest=${s.crest_elev_m.toFixed(2)}m  len=${s.dam_length_ft.toFixed(0)}ft  ` +
    `warn=${JSON.stringify(res.warnings)}`
  );
  if (s.volume_m3 < prevVol) console.log("  !! volume not monotonic");
  prevVol = s.volume_m3;
  // pool centroid (north should be smaller row than the dam at row ~931)
  let sc = 0, sr = 0, nc = 0;
  for (let i = 0; i < res.mask.length; i++) {
    if (res.mask[i]) { sr += (i / dem.width) | 0; sc += i % dem.width; nc++; }
  }
  if (nc) console.log(`     centroid row=${(sr / nc).toFixed(0)} (dam row=${dam.row.toFixed(0)}; <dam => north/upstream)`);
  if (ft === 10) {
    const rings = polygonize(res.mask, res.width, res.height);
    console.log(`  polygonize -> ${rings.length} ring(s), ` +
      `vertices: ${rings.map(r => r.length).join(",")}`);
  }
}
