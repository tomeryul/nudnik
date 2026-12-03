// Renders the app icons from one SVG. Run: node tools/make-icons.mjs
import { createRequire } from "node:module";
const { chromium } = createRequire(import.meta.url)("playwright");
import { fileURLToPath } from "node:url";
import path from "node:path";

const out = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "web", "icons");

const bell = (fill = "#fff") => `
  <g transform="rotate(-14 50 50)">
    <circle cx="50" cy="22.5" r="4.2" fill="${fill}"/>
    <path fill="${fill}" d="M50 25c-12.6 0-19.6 9.6-19.6 22.4v13.2l-5.7 7.6c-1.3 1.8-.1 4.3 2.1 4.3h46.4c2.2 0 3.4-2.5 2.1-4.3l-5.7-7.6V47.4C69.6 34.6 62.6 25 50 25z"/>
    <path fill="${fill}" d="M42.2 76.2h15.6a7.8 7.8 0 0 1-15.6 0z"/>
  </g>
  <g fill="none" stroke="${fill}" stroke-width="3.6" stroke-linecap="round" opacity=".92">
    <path d="M20.5 40.5c-2.6 4.6-3.2 10.4-1.2 15.6"/>
    <path d="M13.3 36.6c-4.2 7.4-5 16.4-1.9 24.4"/>
    <path d="M80.3 29.4c3.6 3.8 5.4 9.2 4.8 14.6"/>
    <path d="M86.6 24.4c5.7 6.1 8.4 14.5 7.4 22.9"/>
  </g>`;

const defs = `
  <defs>
    <linearGradient id="y" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#FFEB91"/>
      <stop offset="1" stop-color="#FFDB5C"/>
    </linearGradient>
    <filter id="s" x="-20%" y="-20%" width="140%" height="150%">
      <feDropShadow dx="0" dy="2.4" stdDeviation="2.4" flood-color="#3C2814" flood-opacity=".32"/>
    </filter>
  </defs>`;

// A yellow sticky note taped to a cream desk, with a blue-ink bell on it.
// scale: how big the note sits inside the tile (maskable needs the 80% safe zone).
const tile = ({ rounded, scale }) => `
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">
  ${defs}
  <rect width="100" height="100" rx="${rounded ? 22.5 : 0}" fill="#F4EDE0"/>
  <g transform="translate(50 52) scale(${scale}) translate(-50 -50)">
    <g transform="rotate(-5 50 50)">
      <rect x="9" y="11" width="82" height="80" rx="2.5" fill="url(#y)" filter="url(#s)"/>
      <rect x="37" y="4.5" width="26" height="11" fill="#E4D6B2" opacity=".92" transform="rotate(4 50 10)"/>
    </g>
    <g transform="translate(50 53) scale(.74) translate(-50 -50)">${bell("#2648A8")}</g>
  </g>
</svg>`;

const badge = `
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">
  <g transform="translate(50 50) scale(.92) translate(-50 -50)">${bell("#fff")}</g>
</svg>`;

const jobs = [
  { file: "icon-192.png", size: 192, svg: tile({ rounded: true, scale: 0.86 }) },
  { file: "icon-512.png", size: 512, svg: tile({ rounded: true, scale: 0.86 }) },
  { file: "icon-maskable-512.png", size: 512, svg: tile({ rounded: false, scale: 0.7 }) },
  { file: "apple-touch-icon.png", size: 180, svg: tile({ rounded: false, scale: 0.84 }) },
  { file: "badge-96.png", size: 96, svg: badge },
  { file: "favicon-32.png", size: 32, svg: tile({ rounded: true, scale: 0.98 }) },
];

const browser = await chromium.launch();
const page = await browser.newPage({ deviceScaleFactor: 1 });
for (const j of jobs) {
  await page.setViewportSize({ width: j.size, height: j.size });
  await page.setContent(`<html><body style="margin:0;background:transparent">
    <div style="width:${j.size}px;height:${j.size}px">${j.svg.replace("<svg ", `<svg width="${j.size}" height="${j.size}" `)}</div>
  </body></html>`);
  await page.screenshot({ path: path.join(out, j.file), omitBackground: true, clip: { x: 0, y: 0, width: j.size, height: j.size } });
  console.log("wrote", j.file);
}
await browser.close();
