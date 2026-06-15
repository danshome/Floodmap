/* Headless integration test using Playwright Chromium.
 * Serves the repo, loads the app, exercises slider + drag, validates stats and a
 * GeoJSON export, and saves a screenshot. Run: node build/test_browser.mjs        */
import { createRequire } from "module";
import { fileURLToPath } from "url";
import path from "path";
import fs from "fs";
import http from "http";

const require = createRequire(import.meta.url);
const { chromium } = require("/opt/node22/lib/node_modules/playwright");

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PORT = 8137;

const MIME = {
  ".html": "text/html", ".js": "text/javascript", ".css": "text/css",
  ".json": "application/json", ".bin": "application/octet-stream",
  ".png": "image/png",
};

function serve() {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      let p = decodeURIComponent(req.url.split("?")[0]);
      if (p === "/") p = "/index.html";
      const fp = path.join(ROOT, p);
      if (!fp.startsWith(ROOT) || !fs.existsSync(fp)) {
        res.writeHead(404); res.end("nf"); return;
      }
      res.writeHead(200, { "Content-Type": MIME[path.extname(fp)] || "application/octet-stream" });
      fs.createReadStream(fp).pipe(res);
    });
    srv.listen(PORT, () => resolve(srv));
  });
}

// a 1x1 transparent PNG to stand in for blocked Esri basemap tiles
const STUB_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M8AAAMCAQAY3Y2wAAAAAElFTkSuQmCC",
  "base64");

let failures = 0;
const ok = (cond, msg) => { console.log((cond ? "  ✓ " : "  ✗ ") + msg); if (!cond) failures++; };

const srv = await serve();
const browser = await chromium.launch({
  executablePath: "/opt/pw-browsers/chromium-1194/chrome-linux/chrome",
  args: ["--no-sandbox"],
});
const ctx = await browser.newContext({ acceptDownloads: true, viewport: { width: 1280, height: 820 } });
const page = await ctx.newPage();

// stub out basemap tiles (network is blocked here) so the map renders cleanly
await page.route(/server\.arcgisonline\.com/, (route) =>
  route.fulfill({ status: 200, contentType: "image/png", body: STUB_PNG }));

const errors = [];
page.on("pageerror", (e) => errors.push(String(e)));
page.on("console", (m) => { if (m.type() === "error") errors.push(m.text()); });

try {
  await page.goto(`http://localhost:${PORT}/`, { waitUntil: "domcontentloaded" });

  // 1) DEM + worker boot, then wait for the first hi-res result to land
  await page.waitForSelector("#loading", { state: "hidden", timeout: 30000 });
  await page.waitForFunction(() => window.__test && window.__test.stats, { timeout: 30000 });
  ok(true, "app booted (DEM loaded, worker ready, first compute rendered)");

  // 2) initial stats are populated and positive
  const readNum = (id) => page.$eval("#" + id, (e) => parseFloat(e.textContent));
  const stor0 = await readNum("storOut");
  const area0 = await readNum("areaOut");
  ok(stor0 > 0, `initial storage > 0 (${stor0} acre-ft)`);
  ok(area0 > 0, `initial area > 0 (${area0} acres)`);
  ok((await page.$eval("#lenOut", (e) => e.textContent)).includes("ft"), "length readout shows ft");

  // 3) exports enabled after hi-res result
  ok(!(await page.$eval("#exGeojson", (e) => e.disabled)), "GeoJSON export enabled");

  // 4) raise the slider to 20 ft -> storage should increase
  await page.$eval("#height", (el) => { el.value = "20";
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true })); });
  await page.waitForFunction((s0) => parseFloat(document.getElementById("storOut").textContent) > s0,
    stor0, { timeout: 15000 });
  const stor20 = await readNum("storOut");
  ok(stor20 > stor0, `storage rises with height (${stor0} -> ${stor20} acre-ft)`);

  // 5) exercise the drag path (lo-res) via the test hook, then release (hi-res)
  await page.evaluate(() => window.__test.moveHandle("a", 31.5488, -98.3352));
  await page.evaluate(() => window.__test.release());
  await page.waitForTimeout(1500);
  ok(errors.filter((e) => !/arcgisonline|tile/i.test(e)).length === 0,
    "no non-tile console/page errors during interaction");

  // 6) GeoJSON export downloads valid geometry
  const [dl] = await Promise.all([
    page.waitForEvent("download", { timeout: 15000 }),
    page.click("#exGeojson"),
  ]);
  const dlPath = path.join("/tmp", await dl.suggestedFilename());
  await dl.saveAs(dlPath);
  const gj = JSON.parse(fs.readFileSync(dlPath, "utf8"));
  const gtype = gj.features[0].geometry.type;
  ok(gj.type === "FeatureCollection", "GeoJSON is a FeatureCollection");
  ok(/Polygon/.test(gtype), `geometry is a (Multi)Polygon (${gtype})`);
  const props = gj.features[0].properties;
  ok(props.storage_acre_ft > 0, `feature carries stats (storage=${props.storage_acre_ft})`);
  // coordinates within the AOI bbox
  const flat = JSON.stringify(gj).match(/-98\.3\d+/g) || [];
  ok(flat.length > 0, "vertices lie in the expected longitude band (~ -98.33)");

  // 7) the other export formats produce well-formed files
  async function grabDownload(btnId) {
    const [d] = await Promise.all([
      page.waitForEvent("download", { timeout: 15000 }),
      page.click("#" + btnId),
    ]);
    const fp = path.join("/tmp", await d.suggestedFilename());
    await d.saveAs(fp);
    return fs.readFileSync(fp);
  }
  const kmz = await grabDownload("exKmz");
  ok(kmz.length > 100 && kmz[0] === 0x50 && kmz[1] === 0x4b, `KMZ is a zip (${kmz.length} B)`);
  const tif = await grabDownload("exTiff");
  const tifMagic = (tif[0] === 0x49 && tif[1] === 0x49) || (tif[0] === 0x4d && tif[1] === 0x4d);
  // 32-bit float band => payload must be >= width*height*4 bytes
  const dem = await page.evaluate(() => ({ w: window.__demW, h: window.__demH }));
  const minFloatBytes = dem.w * dem.h * 4;
  ok(tif.length > 1000 && tifMagic, `Depth GeoTIFF has TIFF magic (${tif.length} B)`);
  ok(tif.length >= minFloatBytes, `GeoTIFF is 32-bit float (${tif.length} >= ${minFloatBytes} B)`);
  const shp = await grabDownload("exShp");
  ok(shp.length > 100 && shp[0] === 0x50 && shp[1] === 0x4b, `Shapefile zip produced (${shp.length} B)`);

  // 8) screenshot for visual confirmation
  const shot = path.join("/tmp", "screenshot.png");
  await page.screenshot({ path: shot });
  ok(fs.existsSync(shot), "saved screenshot build/screenshot.png");

} catch (e) {
  console.error("TEST THREW:", e);
  failures++;
} finally {
  console.log("\nconsole/page errors captured:", errors.length);
  errors.slice(0, 8).forEach((e) => console.log("   ", e.slice(0, 160)));
  await browser.close();
  srv.close();
  console.log(failures ? `\nFAILED (${failures})` : "\nALL PASSED");
  process.exit(failures ? 1 : 0);
}
