import crypto from 'node:crypto';
import express from 'express';
import path from 'node:path';
import sharp from 'sharp';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const publicDir = path.join(__dirname, 'public');

const app = express();
const port = Number(process.env.PORT) || 3000;
const host = '0.0.0.0';

// Public Firestore project ID (same identifier as .firebaserc and public/index.html).
const FIREBASE_PROJECT_ID = process.env.FIREBASE_PROJECT_ID || 'saray-cc979';
const CONFIG_DOC_URL = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(FIREBASE_PROJECT_ID)}/databases/(default)/documents/config/public`;

// Cache public branding fetched from Firestore and rendered icons for quick responses.
const CACHE_TTL_MS = 60_000;
const SYNC_COOLDOWN_MS = 3_000;
const SHARP_OPTS = { limitInputPixels: 16_000_000 };
const WHITE_BG = { r: 255, g: 255, b: 255, alpha: 1 };
const CLEAR_BG = { r: 0, g: 0, b: 0, alpha: 0 };

let brandCache = null;
let brandCacheAt = 0;
let lastForceSyncAt = 0;
let inflightBrand = null;
let renderedCacheVer = '';
const renderedIcons = new Map();

function readFsValue(v) {
  if (!v || typeof v !== 'object') return undefined;
  if ('stringValue' in v) return v.stringValue;
  if ('integerValue' in v) return Number(v.integerValue);
  if ('doubleValue' in v) return Number(v.doubleValue);
  if ('booleanValue' in v) return Boolean(v.booleanValue);
  if ('mapValue' in v) {
    const out = {};
    const fields = v.mapValue?.fields || {};
    for (const [k, val] of Object.entries(fields)) out[k] = readFsValue(val);
    return out;
  }
  return undefined;
}

// Allow only safe raster image data URLs (explicitly reject SVG to avoid script execution).
function parseRasterDataUrl(dataUrl) {
  if (typeof dataUrl !== 'string' || !dataUrl.startsWith('data:')) return null;
  const match = /^data:(image\/(?:png|jpeg|jpg|webp));base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl.trim());
  if (!match) return null;
  const mime = match[1] === 'image/jpg' ? 'image/jpeg' : match[1];
  const buf = Buffer.from(match[2], 'base64');
  if (!buf.length || buf.length > 900_000) return null;
  return { mime, buf };
}

function getSafeHexColor(val, fallback) {
  return typeof val === 'string' && /^#[0-9a-f]{6}$/i.test(val) ? val : fallback;
}

function computeIconVer(rawVer, mark, iconMask) {
  if (Number(rawVer) > 0) return String(Math.floor(Number(rawVer)));
  if (!mark && !iconMask) return '';
  const hash = crypto.createHash('sha1');
  if (mark) hash.update(mark.buf);
  if (iconMask) hash.update(iconMask.buf);
  return hash.digest('hex').slice(0, 12);
}

function buildBrandSnapshot(rawBrand) {
  const b = rawBrand && typeof rawBrand === 'object' ? rawBrand : {};
  const name = typeof b.name === 'string' && b.name.trim() ? b.name.trim().slice(0, 60) : 'Master Digital';
  const shortName =
    name.length <= 12
      ? name
      : name.toLowerCase() === 'master digital'
        ? 'Master Digital'
        : (name.slice(0, 12).replace(/\s+\S*$/, '').trim() || name.slice(0, 12).trim());
  const themeColor = getSafeHexColor(b.pri, '#2563eb');
  const mark = parseRasterDataUrl(b.mark);
  const iconMask = parseRasterDataUrl(b.iconMask);
  const iconVer = computeIconVer(b.iconVer, mark, iconMask);
  return { name, shortName, themeColor, mark, iconMask, iconVer };
}

async function getBrand(force = false) {
  const now = Date.now();
  if (!force && brandCache && now - brandCacheAt < CACHE_TTL_MS) return brandCache;
  if (inflightBrand) return inflightBrand;

  inflightBrand = (async () => {
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 5000);
      const res = await fetch(CONFIG_DOC_URL, {
        headers: { accept: 'application/json' },
        signal: controller.signal,
      }).finally(() => clearTimeout(timeout));
      if (!res.ok) throw new Error(`Firestore HTTP ${res.status}`);
      const json = await res.json();
      const rawBrand = readFsValue(json?.fields?.brand);
      const next = buildBrandSnapshot(rawBrand);
      if (next.iconVer !== renderedCacheVer) {
        renderedIcons.clear();
        renderedCacheVer = next.iconVer;
      }
      brandCache = next;
      brandCacheAt = Date.now();
      return brandCache;
    } catch {
      if (!brandCache) {
        brandCache = buildBrandSnapshot({});
        brandCacheAt = Date.now() - CACHE_TTL_MS + 5_000;
      }
      return brandCache;
    } finally {
      inflightBrand = null;
    }
  })();

  return inflightBrand;
}

// Render exact square PNG dimensions with safe padding so Chromium/iOS manifest checks always pass.
async function renderSquarePng(sourceBuf, size, padRatio, background) {
  const inner = Math.max(1, Math.round(size * (1 - padRatio * 2)));
  const fg = await sharp(sourceBuf, SHARP_OPTS)
    .resize(inner, inner, { fit: 'contain', background: CLEAR_BG })
    .png()
    .toBuffer();
  return sharp({
    create: { width: size, height: size, channels: 4, background: background || CLEAR_BG },
  })
    .composite([{ input: fg, gravity: 'centre' }])
    .png({ compressionLevel: 9 })
    .toBuffer();
}

function buildIco(entries) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(entries.length, 4);
  const dir = Buffer.alloc(16 * entries.length);
  let offset = 6 + dir.length;
  entries.forEach((e, i) => {
    const p = i * 16;
    dir.writeUInt8(e.size >= 256 ? 0 : e.size, p);
    dir.writeUInt8(e.size >= 256 ? 0 : e.size, p + 1);
    dir.writeUInt8(0, p + 2);
    dir.writeUInt8(0, p + 3);
    dir.writeUInt16LE(1, p + 4);
    dir.writeUInt16LE(32, p + 6);
    dir.writeUInt32LE(e.png.length, p + 8);
    dir.writeUInt32LE(offset, p + 12);
    offset += e.png.length;
  });
  return Buffer.concat([header, dir, ...entries.map((e) => e.png)]);
}

async function getRenderedIcon(brand, variant) {
  if (!brand.mark && !brand.iconMask) return null;
  const cacheKey = `${brand.iconVer}:${variant}`;
  if (renderedIcons.has(cacheKey)) return renderedIcons.get(cacheKey);

  try {
    let result = null;
    const anySrc = brand.mark?.buf;
    const maskSrc = brand.iconMask?.buf;

    if (variant === 'ico' && anySrc) {
      const ico32 = await renderSquarePng(anySrc, 32, 0.04, null);
      const ico48 = await renderSquarePng(anySrc, 48, 0.04, null);
      result = { mime: 'image/x-icon', buf: buildIco([{ size: 32, png: ico32 }, { size: 48, png: ico48 }]) };
    } else if (variant === '192' && anySrc) {
      result = { mime: 'image/png', buf: await renderSquarePng(anySrc, 192, 0, null) };
    } else if (variant === '512' && anySrc) {
      result = { mime: 'image/png', buf: await renderSquarePng(anySrc, 512, 0, null) };
    } else if (variant === 'mark' && anySrc) {
      result = { mime: 'image/png', buf: await renderSquarePng(anySrc, 256, 0, null) };
    } else if (variant === 'favicon' && anySrc) {
      result = { mime: 'image/png', buf: await renderSquarePng(anySrc, 96, 0.04, null) };
    } else if (variant === 'apple' && (maskSrc || anySrc)) {
      const buf = maskSrc
        ? await renderSquarePng(maskSrc, 180, 0, WHITE_BG)
        : await renderSquarePng(anySrc, 180, 0.08, WHITE_BG);
      result = { mime: 'image/png', buf };
    } else if ((variant === 'maskable-192' || variant === 'maskable-512') && (maskSrc || anySrc)) {
      const sz = variant === 'maskable-192' ? 192 : 512;
      const buf = maskSrc
        ? await renderSquarePng(maskSrc, sz, 0, WHITE_BG)
        : await renderSquarePng(anySrc, sz, 0.14, WHITE_BG);
      result = { mime: 'image/png', buf };
    }

    if (result) renderedIcons.set(cacheKey, result);
    return result;
  } catch {
    return null;
  }
}

function sendRenderedIcon(res, icon, maxAge = 300) {
  res.setHeader('Content-Type', icon.mime);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', `public, max-age=${maxAge}`);
  return res.send(icon.buf);
}

// Endpoint triggered by Admin after saving branding to refresh the cached public config immediately.
// Accepts no user-supplied payload or URL; always re-reads public config/public from Firestore.
app.post('/api/brand-sync', async (_req, res) => {
  const now = Date.now();
  const force = now - lastForceSyncAt >= SYNC_COOLDOWN_MS;
  if (force) lastForceSyncAt = now;
  const brand = await getBrand(force);
  res.setHeader('Cache-Control', 'no-store');
  res.json({ ok: true, hasCustomIcon: !!brand.mark, iconVer: brand.iconVer, name: brand.name });
});

// Service worker must never be HTTP-cached.
app.get('/sw.js', (_req, res) => {
  res.setHeader('Cache-Control', 'no-cache');
  res.sendFile(path.join(publicDir, 'sw.js'));
});

// Dynamic PWA manifest synced with config/public.brand with guaranteed exact icon dimensions.
app.get('/manifest.webmanifest', async (_req, res) => {
  const brand = await getBrand(false);
  const vq = brand.iconVer ? `?v=${encodeURIComponent(brand.iconVer)}` : '?v=3';
  const icons = brand.mark
    ? [
        { src: `/app-icon/192.png${vq}`, sizes: '192x192', type: 'image/png', purpose: 'any' },
        { src: `/app-icon/512.png${vq}`, sizes: '512x512', type: 'image/png', purpose: 'any' },
        { src: `/app-icon/maskable-192.png${vq}`, sizes: '192x192', type: 'image/png', purpose: 'maskable' },
        { src: `/app-icon/maskable-512.png${vq}`, sizes: '512x512', type: 'image/png', purpose: 'maskable' },
      ]
    : [
        { src: '/icon-192.png?v=3', sizes: '192x192', type: 'image/png', purpose: 'any' },
        { src: '/icon-512.png?v=3', sizes: '512x512', type: 'image/png', purpose: 'any' },
        { src: '/maskable-192.png?v=3', sizes: '192x192', type: 'image/png', purpose: 'maskable' },
        { src: '/maskable-512.png?v=3', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
      ];

  const manifest = {
    id: '/',
    name: brand.name,
    short_name: brand.shortName,
    description: 'រៀនវគ្គសិក្សាអនឡាញ ជាមួយវិញ្ញាបនបត្រ',
    lang: 'km',
    start_url: '/?source=pwa',
    scope: '/',
    display: 'standalone',
    orientation: 'any',
    background_color: '#f8fafc',
    theme_color: brand.themeColor,
    icons,
  };

  res.setHeader('Content-Type', 'application/manifest+json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache');
  res.send(JSON.stringify(manifest));
});

// Dynamic icon routes synced with config/public.brand.mark (exact resized dimensions, fallback to static files in public/).
const ICON_ROUTES = {
  '/app-icon/192.png': { variant: '192', file: 'icon-192.png', maxAge: 300 },
  '/app-icon/512.png': { variant: '512', file: 'icon-512.png', maxAge: 300 },
  '/app-icon/maskable.png': { variant: 'maskable-512', file: 'maskable-512.png', maxAge: 300 },
  '/app-icon/maskable-192.png': { variant: 'maskable-192', file: 'maskable-192.png', maxAge: 300 },
  '/app-icon/maskable-512.png': { variant: 'maskable-512', file: 'maskable-512.png', maxAge: 300 },
  '/app-icon/mark.png': { variant: 'mark', file: 'mark.png', maxAge: 300 },
  '/app-icon/apple.png': { variant: 'apple', file: 'apple-touch-icon.png', maxAge: 300 },
  '/icon-192.png': { variant: '192', file: 'icon-192.png', maxAge: 60 },
  '/icon-512.png': { variant: '512', file: 'icon-512.png', maxAge: 60 },
  '/maskable-192.png': { variant: 'maskable-192', file: 'maskable-192.png', maxAge: 60 },
  '/maskable-512.png': { variant: 'maskable-512', file: 'maskable-512.png', maxAge: 60 },
  '/apple-touch-icon.png': { variant: 'apple', file: 'apple-touch-icon.png', maxAge: 60 },
  '/favicon.png': { variant: 'favicon', file: 'favicon.png', maxAge: 60 },
  '/favicon.ico': { variant: 'ico', file: 'favicon.ico', maxAge: 60 },
  '/mark.png': { variant: 'mark', file: 'mark.png', maxAge: 60 },
};

app.get(Object.keys(ICON_ROUTES), async (req, res) => {
  const meta = ICON_ROUTES[req.path];
  const brand = await getBrand(false);
  const rendered = await getRenderedIcon(brand, meta.variant);
  if (rendered) return sendRenderedIcon(res, rendered, meta.maxAge);
  return res.sendFile(path.join(publicDir, meta.file));
});

// Match firebase.json rewrite: /admin -> /admin.html.
app.get(['/admin', '/admin/'], (_req, res) => {
  res.sendFile(path.join(publicDir, 'admin.html'));
});

// Serve static assets from public/.
app.use(express.static(publicDir, { dotfiles: 'ignore', index: 'index.html' }));

// Match firebase.json catch-all SPA rewrite: ** -> /index.html.
app.use((req, res, next) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') return next();
  res.sendFile(path.join(publicDir, 'index.html'));
});

app.listen(port, host, () => {
  console.log(`Master Digital server running at http://${host}:${port}`);
});
