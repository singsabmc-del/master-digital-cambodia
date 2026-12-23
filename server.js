import express from 'express';
import path from 'node:path';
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

// Cache public branding fetched from Firestore for quick manifest/icon responses.
const CACHE_TTL_MS = 60_000;
const SYNC_COOLDOWN_MS = 3_000;
let brandCache = null;
let brandCacheAt = 0;
let lastForceSyncAt = 0;
let inflightBrand = null;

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

// Extract PNG width/height from IHDR when available so manifest sizes are accurate.
function getPngSize(buf) {
  if (!buf || buf.length < 24) return null;
  const sig = buf.subarray(0, 8);
  const pngSig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (!sig.equals(pngSig)) return null;
  const w = buf.readUInt32BE(16);
  const h = buf.readUInt32BE(20);
  if (!w || !h || w > 4096 || h > 4096) return null;
  return { w, h };
}

function getSafeHexColor(val, fallback) {
  return typeof val === 'string' && /^#[0-9a-f]{6}$/i.test(val) ? val : fallback;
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
  const iconVer = Number(b.iconVer) > 0 ? String(Math.floor(Number(b.iconVer))) : mark ? String(mark.buf.length) : '';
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
      brandCache = buildBrandSnapshot(rawBrand);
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

function sendDynamicIcon(res, parsed, maxAge = 300) {
  res.setHeader('Content-Type', parsed.mime);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', `public, max-age=${maxAge}`);
  return res.send(parsed.buf);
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

// Dynamic PWA manifest synced with config/public.brand.
app.get('/manifest.webmanifest', async (_req, res) => {
  const brand = await getBrand(false);
  const vq = brand.iconVer ? `?v=${encodeURIComponent(brand.iconVer)}` : '';
  let icons;

  if (brand.mark) {
    const pngSz = brand.mark.mime === 'image/png' ? getPngSize(brand.mark.buf) : null;
    const szLabel = pngSz && pngSz.w === pngSz.h ? `${pngSz.w}x${pngSz.h}` : '512x512';
    const maskSrc = brand.iconMask ? `/app-icon/maskable.png${vq}` : `/app-icon/mark.png${vq}`;
    const maskMime = brand.iconMask ? brand.iconMask.mime : brand.mark.mime;
    icons = [
      { src: `/app-icon/192.png${vq}`, sizes: '192x192', type: brand.mark.mime, purpose: 'any' },
      { src: `/app-icon/512.png${vq}`, sizes: szLabel === '192x192' ? '192x192' : '512x512', type: brand.mark.mime, purpose: 'any' },
    ];
    if (brand.iconMask) {
      icons.push(
        { src: maskSrc, sizes: '192x192', type: maskMime, purpose: 'maskable' },
        { src: maskSrc, sizes: '512x512', type: maskMime, purpose: 'maskable' },
      );
    }
  } else {
    icons = [
      { src: '/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
      { src: '/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
      { src: '/maskable-192.png', sizes: '192x192', type: 'image/png', purpose: 'maskable' },
      { src: '/maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
    ];
  }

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

// Dynamic icon routes synced with config/public.brand.mark (with fallback to static files in public/).
app.get('/app-icon/maskable.png', async (_req, res) => {
  const brand = await getBrand(false);
  if (brand.iconMask) return sendDynamicIcon(res, brand.iconMask, 300);
  if (brand.mark) return sendDynamicIcon(res, brand.mark, 300);
  return res.sendFile(path.join(publicDir, 'maskable-512.png'));
});

app.get(['/app-icon/192.png', '/app-icon/512.png', '/app-icon/mark.png', '/app-icon/apple.png'], async (req, res) => {
  const brand = await getBrand(false);
  if (brand.mark) return sendDynamicIcon(res, brand.mark, 300);
  const fallback = req.path.includes('192')
    ? 'icon-192.png'
    : req.path.includes('apple')
      ? 'apple-touch-icon.png'
      : req.path.includes('mark')
        ? 'mark.png'
        : 'icon-512.png';
  return res.sendFile(path.join(publicDir, fallback));
});

// Also mirror synced brand icon onto standard icon filenames so cached/direct links stay in sync.
const ICON_FILE_MAP = {
  '/icon-192.png': { file: 'icon-192.png', mask: false },
  '/icon-512.png': { file: 'icon-512.png', mask: false },
  '/maskable-192.png': { file: 'maskable-192.png', mask: true },
  '/maskable-512.png': { file: 'maskable-512.png', mask: true },
  '/apple-touch-icon.png': { file: 'apple-touch-icon.png', mask: true },
  '/favicon.png': { file: 'favicon.png', mask: false },
  '/mark.png': { file: 'mark.png', mask: false },
};

app.get(Object.keys(ICON_FILE_MAP), async (req, res) => {
  const meta = ICON_FILE_MAP[req.path];
  const brand = await getBrand(false);
  const chosen = meta.mask ? brand.iconMask || brand.mark : brand.mark;
  if (chosen) return sendDynamicIcon(res, chosen, 60);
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
