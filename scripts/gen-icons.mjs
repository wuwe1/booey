// extension/icons/icon.svg → icon-<size>.png for every size the manifest names,
// and icon-off-<size>.png (greyed) for each toolbar size: background.js shows it
// while the daemon link is down. Chrome takes no SVG icons, so the PNGs are
// committed; the SVG is the one source.
// Renders with the pinned playwright-core Chromium (devDependency), so no image
// tool is needed. version:check fails when a PNG the manifest names is missing
// or the wrong size.
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const EXT = resolve(ROOT, "extension");
const manifest = JSON.parse(readFileSync(resolve(EXT, "manifest.json"), "utf8"));
const svg = readFileSync(resolve(EXT, "icons/icon.svg"));
const src = `data:image/svg+xml;base64,${svg.toString("base64")}`;

/** The greyed toolbar icon beside an icon path (background.js names it the same way). */
const offIcon = (path) => path.replace(/icon-(\d+)\.png$/, "icon-off-$1.png");
/** Grey, and faded so it reads as "not working" on a light and a dark toolbar. */
const OFF_FILTER = "grayscale(1) opacity(0.5)";

const jobs = [
  ...Object.entries(manifest.icons).map(([size, path]) => [size, path, "none"]),
  ...Object.entries(manifest.action.default_icon).map(([size, path]) => [
    size,
    offIcon(path),
    OFF_FILTER,
  ]),
];

const { chromium } = await import("playwright-core");
const browser = await chromium.launch({
  executablePath: process.env.BOOEY_CHROME || chromium.executablePath(),
});
try {
  const page = await browser.newPage({ deviceScaleFactor: 1 });
  for (const [size, path, filter] of jobs) {
    const n = Number(size);
    await page.setViewportSize({ width: n, height: n });
    await page.setContent(
      `<body style="margin:0"><img src="${src}" width="${n}" height="${n}" style="display:block;filter:${filter}"></body>`,
    );
    await page.locator("img").evaluate((img) => img.decode());
    await page.screenshot({ path: resolve(EXT, path), omitBackground: true });
    console.log(`wrote extension/${path} (${n}x${n})`);
  }
} finally {
  await browser.close();
}
