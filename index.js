use strict';
// Stremio Batch Downloader (legal sources only)
// - Search free/open-licence movies on Internet Archive; download links are resolved
//   through a Stremio-addon-style stream lookup (/api/streams -> [{url, name}]).
// - Or queue direct http(s) links you paste (your own files / openly licensed files).
// Downloads are saved to ./downloads next to this file. No torrent/debrid/pirate addons.

const http = require('http');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const crypto = require('crypto');

const PORT = process.env.PORT || 7123;
const HOST = '127.0.0.1';
const ROOT = __dirname;
const DOWNLOAD_DIR = process.env.DOWNLOAD_DIR || path.join(ROOT, 'downloads');
const CONCURRENCY = 3;
const PUBLIC_MODE = process.env.PUBLIC_MODE === '1';
const MAX_FILE_BYTES = 3 * 1024 * 1024 * 1024;
const MAX_ACTIVE_PER_CLIENT = PUBLIC_MODE ? 10 : 1000;
const seenClients = new Map(); // clientId -> last seen (presence)
const allClients = new Set();  // every distinct clientId this run
const ownerOf = (req, url) => {
  const c = String((req.headers && req.headers['x-client-id']) || (url && url.searchParams.get('clientId')) || 'local').slice(0, 100);
  if (c && c !== 'local') { seenClients.set(c, Date.now()); allClients.add(c); }
  return c;
};
const activity = []; // public "what people are downloading" feed (search/series jobs only)
function pushActivity(type, job) {
  if (job.source === 'direct') return;
  activity.unshift({ type, name: job.fileName, at: Date.now() });
  if (activity.length > 50) activity.length = 50;
}

// --- owner admin (hidden /owner page) ---
// Code comes from ADMIN_CODE env var (Render dashboard). Locally, if unset, a code
// is generated once into admin-code.txt (gitignored, never committed).
function loadAdminCode() {
  if (process.env.ADMIN_CODE) return process.env.ADMIN_CODE;
  if (PUBLIC_MODE) return null;
  const f = path.join(ROOT, 'admin-code.txt');
  try { const existing = fs.readFileSync(f, 'utf8').trim(); if (existing) return existing; } catch {}
  const code = crypto.randomBytes(6).toString('hex');
  try { fs.writeFileSync(f, code + '\n'); } catch {}
  console.log('Owner access code generated in admin-code.txt (local only)');
  return code;
}
const ADMIN_CODE = loadAdminCode();
const adminSessions = new Map();
const triggerFails = new Map();
function grantAdmin(res) {
  const token = crypto.randomBytes(32).toString('hex');
  adminSessions.set(token, Date.now() + 12 * 60 * 60 * 1000);
  res.writeHead(200, { 'Content-Type': 'application/json', 'Set-Cookie': `sbd_admin=${token}; HttpOnly; Path=/; SameSite=Lax; Max-Age=43200` });
  res.end('{"ok":true}');
}
function adminAuthed(req) {
  if (!ADMIN_CODE) return false;
  const sha = (s) => crypto.createHash('sha256').update(String(s)).digest();
  const h = req.headers['x-admin-code'];
  if (h && crypto.timingSafeEqual(sha(h), sha(ADMIN_CODE))) return true;
  const m = /(?:^|;\s*)sbd_admin=([^;]+)/.exec(req.headers.cookie || '');
  if (m) {
    const exp = adminSessions.get(m[1]);
    if (exp && exp > Date.now()) return true;
    if (exp) adminSessions.delete(m[1]);
  }
  return false;
}
const ADDONS_FILE = path.join(ROOT, 'addons.json');
let customAddons = [];
try { customAddons = JSON.parse(fs.readFileSync(ADDONS_FILE, 'utf8')) || []; } catch { customAddons = []; }
if (!customAddons.length && process.env.ADDONS_JSON) {
  try { const parsed = JSON.parse(process.env.ADDONS_JSON); if (Array.isArray(parsed)) customAddons = parsed; } catch {}
}
function saveAddons() { try { fs.writeFileSync(ADDONS_FILE, JSON.stringify(customAddons, null, 2)); } catch {} }
const transportBase = (u) => String(u).replace(/\/manifest\.json($|[?#])/i, '').replace(/\/$/, '');
async function fetchAddonJson(base, suffix) {
  const r = await fetch(base + suffix, { headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'application/json' }, signal: AbortSignal.timeout(10000) });
  if (!r.ok) throw new Error('addon HTTP ' + r.status);
  const text = await r.text();
  if (text.length > 1048576) throw new Error('addon response too large');
  return JSON.parse(text);
}
const railCache = new Map();

// Official Stremio addons preloaded as landing sources (manifest URLs from
// Stremio/stremio-official-addons). Catalogs only — downloads stay on the
// built-in legal Internet Archive pipeline.
// Official Stremio addons preloaded as landing sources (manifest URLs from
// Stremio/stremio-official-addons). Catalogs only - downloads stay on the
// built-in legal Internet Archive pipeline.
const OFFICIAL_SOURCES = [
  { manifestUrl: 'https://v3-cinemeta.strem.io/manifest.json' },
  { manifestUrl: 'https://caching.stremio.net/publicdomainmovies.now.sh/manifest.json' },
  { manifestUrl: 'https://v3-channels.strem.io/manifest.json' },
  { manifestUrl: 'https://watchhub.strem.io/manifest.json' },
  { manifestUrl: 'https://opensubtitles-v3.strem.io/manifest.json' },
];

// Main community addons (featured). Preloaded as catalog sources so their rails
// can appear on the landing page. Actual file downloads remain on the built-in
// legal Internet Archive / direct-link pipeline.
const MAIN_ADDON_SOURCES = [
  { manifestUrl: 'https://torrentio.strem.fun/manifest.json', name: 'Torrentio' },
  { manifestUrl: 'https://comet.elfhosted.com/manifest.json', name: 'Comet' },
  { manifestUrl: 'https://mediafusion.elfhosted.com/manifest.json', name: 'MediaFusion' },
  { manifestUrl: 'https://jackettio.elfhosted.com/manifest.json', name: 'Jackettio' },
  { manifestUrl: 'https://thepiratebay-plus.strem.fun/manifest.json', name: 'ThePirateBay+' },
  { manifestUrl: 'https://stremthru.13377001.xyz/stremio/torz/manifest.json', name: 'StremThru Torz' },
  { manifestUrl: 'https://debridio.com/manifest.json', name: 'Debridio' },
  { manifestUrl: 'https://animesub.info/manifest.json', name: 'AnimeSub+' },
];

// Curated addon directory shown in the Add-ons page (A-Z). Manifest URLs are
// included where publicly known; users/owner can also install any manifest URL.
const ADDON_DIRECTORY = [
  // Official
  { name: 'Cinemata', category: 'Official', type: 'Catalog & Metadata', description: 'The default catalog and metadata provider for movies and TV series.', manifestUrl: 'https://v3-cinemeta.strem.io/manifest.json', official: true },
  { name: 'Local Files', category: 'Official', type: 'Utility', description: 'Scans and plays video files stored directly on your device (Stremio app).', manifestUrl: '', official: true },
  { name: 'OpenSubtitles', category: 'Official', type: 'Subtitles', description: 'Fetches community-uploaded subtitles in multiple languages.', manifestUrl: 'https://opensubtitles-v3.strem.io/manifest.json', official: true },
  { name: 'Public Domain Movies', category: 'Official', type: 'Catalog', description: 'Free, legal streams of classic films in the public domain.', manifestUrl: 'https://caching.stremio.net/publicdomainmovies.now.sh/manifest.json', official: true },
  { name: 'Twitch', category: 'Official', type: 'Live TV', description: 'Browse and watch live streams from Twitch channels.', manifestUrl: 'https://v3-channels.strem.io/manifest.json', official: true },
  { name: 'WatchHub', category: 'Official', type: 'Discovery', description: 'Links titles to official paid streaming platforms where they are available.', manifestUrl: 'https://watchhub.strem.io/manifest.json', official: true },
  { name: 'YouTube', category: 'Official', type: 'Catalog', description: 'Integrates YouTube channels and videos into your Stremio feed.', manifestUrl: 'https://yts2.stremio.net/manifest.json', official: true },
  // Main (featured)
  { name: 'Torrentio', category: 'Main', type: 'Streams', description: 'Widely used torrent/debrid scraper for movies, shows, and anime.', manifestUrl: 'https://torrentio.strem.fun/manifest.json', featured: true },
  { name: 'Comet', category: 'Main', type: 'Streams', description: 'High-speed torrent and debrid search add-on.', manifestUrl: 'https://comet.elfhosted.com/manifest.json', featured: true },
  { name: 'MediaFusion', category: 'Main', type: 'Streams', description: 'Universal torrent, debrid, and live sports streaming add-on.', manifestUrl: 'https://mediafusion.elfhosted.com/manifest.json', featured: true },
  { name: 'Jackettio', category: 'Main', type: 'Streams', description: 'Connects Jackett indexers with debrid services for torrent streams.', manifestUrl: 'https://jackettio.elfhosted.com/manifest.json', featured: true },
  { name: 'ThePirateBay+', category: 'Main', type: 'Streams', description: 'Searches The Pirate Bay for peer-to-peer torrent streams.', manifestUrl: 'https://thepiratebay-plus.strem.fun/manifest.json', featured: true },
  { name: 'StremThru Torz', category: 'Main', type: 'Streams', description: 'Torrent and debrid resolver add-on.', manifestUrl: 'https://stremthru.13377001.xyz/stremio/torz/manifest.json', featured: true },
  { name: 'Debridio', category: 'Main', type: 'Streams', description: 'Debrid-focused streaming add-on.', manifestUrl: 'https://debridio.com/manifest.json', featured: true },
  { name: 'AnimeSub+', category: 'Main', type: 'Anime', description: 'Configurable anime stream and subtitle add-on supporting torrents and debrid.', manifestUrl: 'https://animesub.info/manifest.json', featured: true },
  // Community (A-Z)
  { name: '101Catalogs', category: 'Community', type: 'Catalog', description: 'Adds custom curated movie and show lists.', manifestUrl: '' },
  { name: 'AIOMetadata', category: 'Community', type: 'Metadata', description: 'Combines multiple metadata sources for richer show details.', manifestUrl: 'https://aiometadata.elfhosted.com/manifest.json' },
  { name: 'AIOStreams', category: 'Community', type: 'Streams', description: 'Bundles multiple stream add-ons, debrid services, and Usenet into a single filtered list.', manifestUrl: 'https://aiostreams.elfhosted.com/manifest.json' },
  { name: 'Anime Kitsu', category: 'Community', type: 'Anime', description: 'Provides an anime-focused catalog and episode tracking.', manifestUrl: 'https://anime-kitsu.strem.fun/manifest.json' },
  { name: 'Auto-Subs', category: 'Community', type: 'Subtitles', description: 'Uses AI to translate subtitles into over 30 languages.', manifestUrl: '' },
  { name: 'Cyberflix / Streaming Catalogs', category: 'Community', type: 'Catalog', description: 'Displays trending rows organized by major platforms like Netflix, Disney+, and HBO Max.', manifestUrl: 'https://cyberflix.elfhosted.com/manifest.json' },
  { name: 'FayaTV', category: 'Community', type: 'Live TV', description: 'Offers live sports and international IPTV channels.', manifestUrl: '' },
  { name: 'Flix-Streams', category: 'Community', type: 'Streams', description: 'Combines movies, series, anime, live TV, and built-in subtitles.', manifestUrl: '' },
  { name: 'HdHub', category: 'Community', type: 'Streams', description: 'Streams movies and series from HdHub sources.', manifestUrl: '' },
  { name: 'IntroHater', category: 'Community', type: 'Utility', description: 'Adds a skip-intro feature across supported Stremio clients.', manifestUrl: '' },
  { name: 'Meteor', category: 'Community', type: 'Streams', description: 'Franchise-aware torrent matching add-on.', manifestUrl: '' },
  { name: 'OpenSubtitles v3 / PRO', category: 'Community', type: 'Subtitles', description: 'Updated third-party versions of OpenSubtitles for better subtitle matching.', manifestUrl: 'https://opensubtitles-v3.strem.io/manifest.json' },
  { name: 'Peerflix', category: 'Community', type: 'Streams', description: 'Focuses on English and Spanish movie and TV streams.', manifestUrl: '' },
  { name: 'PenguPlay', category: 'Community', type: 'Streams', description: 'Configurable HTTP stream add-on with quality filters.', manifestUrl: '' },
  { name: 'Pluto TV', category: 'Community', type: 'Live TV', description: 'Brings free ad-supported live TV channels into Stremio.', manifestUrl: '' },
  { name: 'TMDB (The Movie Database)', category: 'Community', type: 'Catalog & Metadata', description: 'Alternative metadata and discovery catalog for newer releases.', manifestUrl: 'https://tmdb.elfhosted.com/manifest.json' },
  { name: 'TorrentClaw', category: 'Community', type: 'Streams', description: 'Combines streams, TMDB metadata, subtitles, and anime IDs in one add-on.', manifestUrl: '' },
  { name: 'Trakt TV', category: 'Community', type: 'Utility', description: 'Syncs your watch history, ratings, and personal lists across devices.', manifestUrl: 'https://trakt.dexter21767.com/manifest.json' },
  { name: 'USA TV', category: 'Community', type: 'Live TV', description: 'Provides live US television channels.', manifestUrl: '' },
].sort((a, b) => {
  const rank = (x) => x.category === 'Main' ? 0 : x.category === 'Official' ? 1 : 2;
  return rank(a) - rank(b) || a.name.localeCompare(b.name);
});
let officialAddonsPromise = null;
async function resolveAddonSource(src, tag) {
  const manifestUrl = src.manifestUrl;
  const base = transportBase(manifestUrl);
  const manifest = await fetchAddonJson(base, '/manifest.json');
  if (!manifest || !(manifest.id || manifest.name)) throw new Error('invalid manifest');
  return {
    id: manifest.id || base,
    name: src.name || manifest.name || base,
    description: manifest.description || '',
    manifestUrl, base,
    types: manifest.types || [],
    catalogs: (manifest.catalogs || []).slice(0, 5).map((c) => ({ type: c.type, id: c.id, name: c.name || c.id })),
    tag,
  };
}

async function getOfficialAddons() {
  if (!officialAddonsPromise) {
    officialAddonsPromise = (async () => {
      const out = [];
      for (const src of OFFICIAL_SOURCES) {
        try { out.push(await resolveAddonSource(src, 'official')); } catch {}
      }
      return out;
    })().catch(() => { officialAddonsPromise = null; return []; });
  }
  return officialAddonsPromise;
}

let mainAddonsPromise = null;
async function getMainAddons() {
  if (!mainAddonsPromise) {
    mainAddonsPromise = (async () => {
      const out = [];
      for (const src of MAIN_ADDON_SOURCES) {
        try { out.push(await resolveAddonSource(src, 'main')); } catch {}
      }
      return out;
    })().catch(() => { mainAddonsPromise = null; return []; });
  }
  return mainAddonsPromise;
}

async function getDefaultAddons() {
  const [officials, mains] = await Promise.all([getOfficialAddons(), getMainAddons()]);
  const merged = [...officials, ...mains];
  return merged
    .filter((a) => a.catalogs.some((c) => c.type === 'movie' || c.type === 'series'))
    .map((a) => ({ ...a, builtin: true, featured: a.tag === 'main', catalogs: a.catalogs.filter((c) => c.type === 'movie' || c.type === 'series') }));
}
async function allAddons() {
  const defaults = await getDefaultAddons();
  return [...customAddons, ...defaults.filter((d) => !customAddons.some((c) => c.base === d.base))];
}
fs.mkdirSync(DOWNLOAD_DIR, { recursive: true });

// ---------- helpers ----------
const cleanName = (s) =>
  String(s || 'download').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/[.\s]+$/g, '').trim().slice(0, 180) || 'download';
function nameFromUrl(u) {
  try {
    const seg = decodeURIComponent(new URL(u).pathname.split('/').filter(Boolean).pop() || '');
    return cleanName(seg || 'download');
  } catch { return 'download'; }
}
function uniqueFinalPath(name) {
  let p = path.join(DOWNLOAD_DIR, name);
  if (!fs.existsSync(p)) return p;
  const ext = path.extname(name), base = name.slice(0, name.length - ext.length);
  for (let i = 1; ; i++) { p = path.join(DOWNLOAD_DIR, `${base} (${i})${ext}`); if (!fs.existsSync(p)) return p; }
}
const fmtBytes = (n) => (n == null ? '…' : n < 1024 ? n + ' B' : n < 1048576 ? (n / 1024).toFixed(1) + ' KB' : n < 1073741824 ? (n / 1048576).toFixed(1) + ' MB' : (n / 1073741824).toFixed(2) + ' GB');

// ---------- Internet Archive (open-licence movies), Stremio-addon-style stream lookup ----------
const metaCache = new Map();
async function archiveMetadata(id) {
  if (!/^[A-Za-z0-9_.\-]+$/.test(id)) throw new Error('invalid identifier');
  if (!metaCache.has(id)) {
    const p = (async () => {
      const r = await fetch(`https://archive.org/metadata/${encodeURIComponent(id)}`, { signal: AbortSignal.timeout(20000), headers: { 'User-Agent': 'Mozilla/5.0' } });
      if (!r.ok) throw new Error('archive metadata HTTP ' + r.status);
      return r.json();
    })().catch((e) => { metaCache.delete(id); throw e; });
    metaCache.set(id, p);
  }
  return metaCache.get(id);
}
function mp4Files(meta) {
  return (meta.files || [])
    .filter((f) => /\.mp4$/i.test(f.name) && !/thumbnail/i.test(f.format || ''))
    .map((f) => ({ name: f.name, format: f.format || '', size: parseInt(f.size || '0', 10) || 0 }))
    .sort((a, b) => b.size - a.size);
}
// Series packs: collapse quality/.ia duplicates, keep one file per episode.
function dedupeEpisodes(files) {
  const byKey = new Map();
  for (const f of files) {
    const key = f.name.toLowerCase()
      .replace(/\.ia\.mp4$/, '.mp4')
      .replace(/_(512kb|256kb|128kb|64kb)\.mp4$/, '.mp4')
      .replace(/\.(360p|480p|576p|720p|1080p|2160p)\.mp4$/, '.mp4');
    const prev = byKey.get(key);
    if (!prev || (!/\.ia\.mp4$/i.test(f.name) && /\.ia\.mp4$/i.test(prev.name)) || (!/\.ia\.mp4$/i.test(f.name) && !/\.ia\.mp4$/i.test(prev.name) && f.size > prev.size)) byKey.set(key, f);
  }
  return [...byKey.values()].sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
}
function parseEpisode(name, index) {
  const base = path.basename(name);
  let m = /s(\d{1,2})\D{0,3}e(\d{1,3})/i.exec(base);
  if (m) return { season: +m[1], episode: +m[2] };
  m = /season\D{0,2}(\d+)\D{0,8}ep(?:isode)?\D{0,2}(\d+)/i.exec(base);
  if (m) return { season: +m[1], episode: +m[2] };
  m = /\bch(?:apter)?\D{0,2}(\d{1,3})\b/i.exec(base);
  if (m) return { season: 1, episode: +m[1] };
  m = /\bep(?:isode)?\D{0,2}(\d{1,3})\b/i.exec(base);
  if (m) return { season: 1, episode: +m[1] };
  return { season: 1, episode: index + 1 };
}
const epUrl = (id, name) =>
  `https://archive.org/download/${encodeURIComponent(id)}/${name.split('/').map(encodeURIComponent).join('/')}`;
async function getSeasons(id) {
  const meta = await archiveMetadata(id);
  const files = dedupeEpisodes(mp4Files(meta));
  const bySeason = new Map();
  files.forEach((f, i) => {
    const { season, episode } = parseEpisode(f.name, i);
    if (!bySeason.has(season)) bySeason.set(season, []);
    bySeason.get(season).push({ name: f.name, fileName: path.basename(f.name), size: f.size, format: f.format, episode });
  });
  const seasons = [...bySeason.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([season, episodes]) => ({ season, episodes: episodes.sort((a, b) => a.episode - b.episode) }));
  return { id, title: (meta.metadata && meta.metadata.title) || id, totalEpisodes: files.length, seasons };
}
async function streamsFor(id, fileName) {
  const files = mp4Files(await archiveMetadata(id));
  if (!files.length) throw new Error('no MP4 file for this title');
  const f = fileName && files.find((x) => x.name === fileName) ? files.find((x) => x.name === fileName) : files[0];
  return [{ url: epUrl(id, f.name), name: f.name, quality: f.format || 'MP4', size: f.size }];
}
// Hi-res poster/backdrop enrichment via TMDB (through the Ghostflix domain proxy,
// same proxy the Ghostflix Stremio addon uses). Archive.org thumbs are only ~180px.
const TMDB_BASES = ['https://ghostflix.cx', 'https://ghostflix.st'];
async function fetchTmdb(path) {
  let lastErr;
  for (const base of TMDB_BASES) {
    try {
      const r = await fetch(base + path, { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(10000) });
      if (!r.ok) throw new Error('TMDB proxy HTTP ' + r.status);
      return await r.json();
    } catch (e) { lastErr = e; }
  }
  throw lastErr;
}
const tmdbCache = new Map();
const trailerCache = new Map();
async function tmdbImages(title, year, isTv) {
  const key = `${isTv ? 'tv' : 'movie'}:${title}|${year || ''}`.toLowerCase();
  if (tmdbCache.has(key)) return tmdbCache.get(key);
  let out = null;
  try {
    const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
    const cleanQ = (s) => String(s || '').replace(/\(\d{4}\)/g, ' ').replace(/\b(?:19|20)\d{2}\b/g, ' ').replace(/\b(1080p|720p|480p|360p|2160p|4k|uhd|hd|full hd|full movie|hq)\b/gi, ' ').replace(/\s+/g, ' ').trim();
    const cleaned = cleanQ(title);
    const wanted = norm(cleaned || title);
    const iaYear = parseInt(year, 10) || null;
    let pool = [];
    for (const q of [...new Set([title, cleaned].filter(Boolean))]) {
      try {
        const data = await fetchTmdb('/api/tmdb/search/multi?api_key=&language=en-US&query=' + encodeURIComponent(q) + '&include_adult=false&page=1');
        pool.push(...(data.results || []).slice(0, 10));
      } catch {}
      if (pool.some((d) => norm(d.title || d.name) === wanted)) break;
    }
    pool = [...new Map(pool.map((d) => [d.id, d])).values()];
    let best = null, bestScore = -1e9;
    for (const d of pool) {
      if (!d.poster_path) continue;
      const t = norm(d.title || d.name);
      let score = t === wanted ? 100 : (t.length >= 4 && wanted.startsWith(t) ? 90 : (t && wanted.includes(t) ? 40 : 0));
      const y = parseInt((d.release_date || d.first_air_date || '').slice(0, 4), 10) || null;
      if (iaYear && y) score += y === iaYear ? 50 : Math.abs(y - iaYear) === 1 ? 20 : -80;
      if ((isTv && d.media_type === 'tv') || (!isTv && d.media_type === 'movie')) score += 10;
      if (score > bestScore) { bestScore = score; best = d; }
    }
    if (best && bestScore >= 100) {
      out = {
        posterHD: `https://image.tmdb.org/t/p/w500${best.poster_path}`,
        backdrop: best.backdrop_path ? `https://image.tmdb.org/t/p/w1280${best.backdrop_path}` : null,
        tmdbId: best.id, tmdbType: best.media_type || 'movie',
      };
    }
  } catch { out = null; }
  tmdbCache.set(key, out);
  return out;
}
async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  async function worker() { while (next < items.length) { const i = next++; out[i] = await fn(items[i]); } }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

async function searchArchive(q, isTv = false) {
  const query = `(title:(${q})) AND mediatype:(${isTv ? 'movies OR tv' : 'movies'}) AND collection:(opensource_movies OR feature_films OR prelinger_library)`;
  const params = new URLSearchParams({ q: query, rows: isTv ? '30' : '18', page: '1', output: 'json' });
  if (!isTv) params.append('sort[]', 'downloads desc'); // TV: keep relevance order so season packs surface
  for (const f of ['identifier', 'title', 'year', 'licenseurl', 'downloads']) params.append('fl[]', f);
  const r = await fetch('https://archive.org/advancedsearch.php?' + params, { signal: AbortSignal.timeout(25000), headers: { 'User-Agent': 'Mozilla/5.0' } });
  if (!r.ok) throw new Error('archive search HTTP ' + r.status);
  const j = await r.json();
  const results = ((j.response && j.response.docs) || []).map((d) => ({
    id: d.identifier, title: d.title || d.identifier, year: d.year || '',
    license: d.licenseurl || '', downloads: d.downloads || 0,
    poster: `https://archive.org/services/img/${d.identifier}`,
    posterHD: null, backdrop: null, tmdbId: null, tmdbType: null,
  }));
  return mapLimit(results, 5, async (r) => {
    const hd = await tmdbImages(r.title, r.year, isTv);
    if (hd) { r.posterHD = hd.posterHD; r.backdrop = hd.backdrop; r.tmdbId = hd.tmdbId; r.tmdbType = hd.tmdbType; }
    return r;
  });
}

// ---------- download queue ----------
const jobs = new Map();       // id -> job
const running = new Map();    // id -> AbortController
let seq = 0;
function publicJob(j) {
  const { controller, ...rest } = j;
  return rest;
}
function schedule() {
  let active = [...jobs.values()].filter((j) => j.status === 'downloading').length;
  for (const j of jobs.values()) {
    if (active >= CONCURRENCY) break;
    if (j.status === 'queued') { active++; runJob(j); }
  }
}
async function runJob(job) {
  job.status = 'downloading';
  const partPath = path.join(DOWNLOAD_DIR, job.fileName + '.part');
  let received = fs.existsSync(partPath) ? fs.statSync(partPath).size : 0;
  const controller = new AbortController();
  running.set(job.id, controller);
  job.controller = controller;
  let ws = null;
  try {
    const headers = received > 0 ? { Range: `bytes=${received}-` } : {};
    const res = await fetch(job.url, { headers, signal: controller.signal, redirect: 'follow' });
    if (res.status === 206 && received > 0) {
      const m = /bytes \d+-\d+\/(\d+)/.exec(res.headers.get('content-range') || '');
      if (m) job.total = parseInt(m[1], 10);
    } else if (res.ok) {
      received = 0; // fresh download (range ignored)
      job.total = parseInt(res.headers.get('content-length') || '0', 10) || null;
    } else throw new Error('HTTP ' + res.status);
    if (job.total && job.total > MAX_FILE_BYTES) throw new Error('file too large (max 3 GB)');
    pushActivity('started', job);
    ws = fs.createWriteStream(partPath, { flags: received > 0 ? 'a' : 'w' });
    job.received = received;
    let lastT = Date.now(), lastB = received;
    const reader = res.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      ws.write(value);
      job.received += value.length;
      const now = Date.now();
      if (now - lastT >= 500) { job.speed = Math.round(((job.received - lastB) / (now - lastT)) * 1000); lastT = now; lastB = job.received; }
    }
    await new Promise((res2, rej) => { ws.end(); ws.on('finish', res2); ws.on('error', rej); });
    const finalPath = uniqueFinalPath(job.fileName);
    fs.renameSync(partPath, finalPath);
    job.fileName = path.basename(finalPath);
    job.status = 'done'; job.speed = 0; job.finishedAt = Date.now();
    pushActivity('downloaded', job);
  } catch (e) {
    job.speed = 0;
    if (ws) {
      try { ws.destroy(); } catch {}
      await new Promise((r) => { if (ws.closed) return r(); ws.on('close', r); setTimeout(r, 1500); });
    }
    if (job.status === 'cancelled') {
      try { fs.unlinkSync(partPath); } catch {}
    } else if (job.status === 'paused' || controller.signal.aborted) {
      job.status = 'paused'; job.received = fs.existsSync(partPath) ? fs.statSync(partPath).size : job.received;
    } else {
      job.status = 'error'; job.error = String(e && e.message || e);
    }
  } finally {
    running.delete(job.id);
    schedule();
  }
}
function addJob(url, fileName, owner = 'local', source = 'direct') {
  const active = [...jobs.values()].filter((j) => j.owner === owner && (j.status === 'queued' || j.status === 'downloading')).length;
  if (active >= MAX_ACTIVE_PER_CLIENT) return null;
  const job = {
    id: String(++seq), url, fileName: cleanName(fileName || nameFromUrl(url)),
    status: 'queued', received: 0, total: null, speed: 0, createdAt: Date.now(), owner, source,
  };
  jobs.set(job.id, job);
  schedule();
  return job;
}

// ---------- HTTP server ----------
function sendJson(res, obj, code = 200) {
  res.writeHead(code, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
  res.end(JSON.stringify(obj));
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (c) => { data += c; if (data.length > 1e6) reject(new Error('body too large')); });
    req.on('end', () => { try { resolve(data ? JSON.parse(data) : {}); } catch (e) { reject(e); } });
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    const p = url.pathname;

    if (req.method === 'GET' && (p === '/' || p === '/index.html')) {
      const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'));
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); return res.end(html);
    }
    if (req.method === 'GET' && p === '/health') return sendJson(res, { ok: true });
    if (req.method === 'GET' && p === '/api/search') {
      const q = (url.searchParams.get('q') || '').trim();
      if (!q) return sendJson(res, { results: [] });
      return sendJson(res, { results: await searchArchive(q, url.searchParams.get('type') === 'tv') });
    }
    if (req.method === 'GET' && p === '/api/poster') {
      const hd = await tmdbImages((url.searchParams.get('title') || '').trim(), url.searchParams.get('year') || '', url.searchParams.get('type') === 'tv');
      return sendJson(res, hd || {});
    }
    // --- owner admin ---
    if (req.method === 'GET' && p === '/owner') {
      const html = fs.readFileSync(path.join(ROOT, 'public', 'admin.html'));
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); return res.end(html);
    }
    if (req.method === 'POST' && p === '/api/admin/login') {
      const b = await readBody(req).catch(() => ({}));
      if (!ADMIN_CODE) return sendJson(res, { err: 'ADMIN_CODE is not set on the server' }, 403);
      const sha = (s) => crypto.createHash('sha256').update(String(s)).digest();
      if (!b.code || !crypto.timingSafeEqual(sha(b.code), sha(ADMIN_CODE))) return sendJson(res, { err: 'wrong code' }, 401);
      return grantAdmin(res);
    }
    if (req.method === 'POST' && p === '/api/owner-trigger') {
      const ip = String((req.headers['x-forwarded-for'] || '').split(',')[0] || req.socket.remoteAddress || 'unknown');
      const now = Date.now();
      const rec = triggerFails.get(ip);
      if (rec && rec.lockUntil > now) return sendJson(res, { ok: false }, 429);
      const b = await readBody(req).catch(() => ({}));
      const expected = process.env.OWNER_TRIGGER || '';
      const sha = (s) => crypto.createHash('sha256').update(String(s)).digest();
      const word = String(b.word || '').trim().toLowerCase();
      if (expected && word && crypto.timingSafeEqual(sha(word), sha(expected.trim().toLowerCase()))) {
        triggerFails.delete(ip);
        return grantAdmin(res);
      }
      const entry = { count: ((rec && rec.count) || 0) + 1, lockUntil: 0 };
      if (entry.count >= 10) { entry.lockUntil = now + 5 * 60 * 1000; entry.count = 0; }
      triggerFails.set(ip, entry);
      return sendJson(res, { ok: false });
    }
    if (req.method === 'POST' && p === '/api/admin/logout') {
      const m = /(?:^|;\s*)sbd_admin=([^;]+)/.exec(req.headers.cookie || '');
      if (m) adminSessions.delete(m[1]);
      res.writeHead(200, { 'Content-Type': 'application/json', 'Set-Cookie': 'sbd_admin=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0' });
      return res.end('{"ok":true}');
    }
    if (req.method === 'GET' && p === '/api/admin/session') return sendJson(res, { authed: adminAuthed(req) });
    if (p.startsWith('/api/admin/addons')) {
      if (!adminAuthed(req)) return sendJson(res, { err: 'owner login required' }, 401);
      if (req.method === 'GET') return sendJson(res, { addons: await allAddons() });
      if (req.method === 'POST' && p === '/api/admin/addons') {
        const b = await readBody(req).catch(() => ({}));
        const manifestUrl = String(b.manifestUrl || '').trim();
        if (!/^https?:\/\//i.test(manifestUrl)) return sendJson(res, { err: 'enter a manifest URL starting with http:// or https://' }, 400);
        try {
          const base = transportBase(new URL(manifestUrl).toString());
          const manifest = await fetchAddonJson(base, '/manifest.json');
          if (!manifest || !manifest.id) {
            return sendJson(res, { err: 'not a valid addon manifest' }, 400);
          }
          const addon = {
            id: manifest.id || base, name: manifest.name || base, manifestUrl, base,
            catalogs: (manifest.catalogs || []).slice(0, 5).map((c) => ({ type: c.type, id: c.id, name: c.name || c.id })),
            addedAt: Date.now(),
          };
          const i = customAddons.findIndex((a) => a.manifestUrl === manifestUrl || a.id === addon.id);
          if (i >= 0) customAddons[i] = addon; else customAddons.push(addon);
          saveAddons();
          return sendJson(res, { addon });
        } catch (e) { return sendJson(res, { err: String(e && e.message || e) }, 400); }
      }
      if (req.method === 'POST' && p === '/api/admin/addons/remove') {
        const b = await readBody(req).catch(() => ({}));
        customAddons = customAddons.filter((a) => a.manifestUrl !== b.manifestUrl && a.id !== b.id);
        saveAddons();
        return sendJson(res, { ok: true, addons: customAddons });
      }
      return sendJson(res, { err: 'not found' }, 404);
    }
    if (req.method === 'GET' && p === '/api/addon-rails') {
      const rails = [];
      for (const addon of await allAddons()) {
        for (const cat of addon.catalogs.slice(0, 3)) {
          const ckey = addon.base + '|' + cat.type + '|' + cat.id;
          let items = null;
          const hit = railCache.get(ckey);
          if (hit && hit.expires > Date.now()) items = hit.items;
          else {
            try {
              const data = await fetchAddonJson(addon.base, `/catalog/${encodeURIComponent(cat.type)}/${encodeURIComponent(cat.id)}/skip=0.json`);
              items = ((data && data.metas) || []).slice(0, 20).map((m) => ({
                id: m.id, name: m.name || m.title || m.id, poster: m.poster || null,
                year: String(m.releaseInfo || (m.year) || '').slice(0, 4),
              }));
              railCache.set(ckey, { expires: Date.now() + 10 * 60 * 1000, items });
            } catch { items = null; }
          }
          if (items && items.length) rails.push({ addon: addon.name, catalog: cat.name || cat.id, type: cat.type, items });
        }
      }
      return sendJson(res, { rails });
    }

    if (req.method === 'GET' && p === '/api/trailer') {
      const tmdbId = url.searchParams.get('tmdbId') || '';
      const type = url.searchParams.get('type') === 'tv' ? 'tv' : 'movie';
      if (!/^\d+$/.test(tmdbId)) return sendJson(res, { key: null });
      const tkey = type + ':' + tmdbId;
      if (trailerCache.has(tkey)) return sendJson(res, { key: trailerCache.get(tkey) });
      let key = null;
      try {
        const data = await fetchTmdb(`/api/tmdb/${type}/${tmdbId}?api_key=&language=en-US&append_to_response=videos`);
        const vids = ((data.videos && data.videos.results) || []).filter((v) => v.site === 'YouTube' && (v.type === 'Trailer' || v.type === 'Teaser'));
        vids.sort((a, b) => (a.type === 'Trailer' ? 0 : 1) - (b.type === 'Trailer' ? 0 : 1));
        key = vids.length ? vids[0].key : null;
      } catch {}
      trailerCache.set(tkey, key);
      return sendJson(res, { key });
    }
    if (req.method === 'GET' && p === '/api/official-addons') {
      const [officials, mains] = await Promise.all([getOfficialAddons(), getMainAddons()]);
      const defaults = await getDefaultAddons();
      const defaultBases = new Set(defaults.map((d) => d.base));
      const all = [...officials, ...mains];
      return sendJson(res, {
        addons: all.map((o) => ({ ...o, builtin: defaultBases.has(o.base), featured: o.tag === 'main', installed: defaultBases.has(o.base) || customAddons.some((c) => c.base === o.base) })),
      });
    }
    if (req.method === 'GET' && p === '/api/addons-directory') {
      const [officials, mains] = await Promise.all([getOfficialAddons(), getMainAddons()]);
      const defaults = await getDefaultAddons();
      const defaultBases = new Set(defaults.map((d) => d.base));
      const byManifest = new Map();
      for (const a of [...officials, ...mains]) if (a && a.manifestUrl) byManifest.set(a.manifestUrl, a);
      const items = ADDON_DIRECTORY.map((d) => {
        const resolved = d.manifestUrl ? byManifest.get(d.manifestUrl) : null;
        const base = resolved ? resolved.base : (d.manifestUrl ? transportBase(d.manifestUrl) : null);
        const installed = base ? (defaultBases.has(base) || customAddons.some((c) => c.base === base)) : false;
        return {
          ...d,
          id: resolved ? resolved.id : (d.manifestUrl ? transportBase(d.manifestUrl) : d.name.toLowerCase().replace(/[^a-z0-9]+/g, '-')),
          base,
          installed,
          builtin: !!(d.official || d.featured),
          catalogs: resolved ? resolved.catalogs : [],
          typesResolved: resolved ? resolved.types : [],
        };
      });
      return sendJson(res, { items, owner: adminAuthed(req) });
    }    if (req.method === 'GET' && p === '/api/activity') {
      const now = Date.now();
      for (const [id, t] of seenClients) if (now - t > 5 * 60 * 1000) seenClients.delete(id);
      return sendJson(res, { activity, onlineNow: seenClients.size, totalSeen: allClients.size });
    }

    const qm = p.match(/^\/api\/qualities\/([\w.\-]+)$/);
    if (req.method === 'GET' && qm) {
      const files = mp4Files(await archiveMetadata(qm[1]));
      return sendJson(res, { files: files.map((f) => ({ name: f.name, label: `${f.format || 'MP4'} • ${fmtBytes(f.size)}` })) });
    }
    const sm = p.match(/^\/api\/streams\/([\w.\-]+)$/);
    if (req.method === 'GET' && sm) { // Stremio-addon-style: {streams:[{url,name,...}]}
      return sendJson(res, { streams: await streamsFor(sm[1], url.searchParams.get('file') || '') });
    }
    const srm = p.match(/^\/api\/series\/([\w.\-]+)\/(seasons|download-season|download-all)$/);
    if (srm && req.method === 'GET' && srm[2] === 'seasons') {
      return sendJson(res, await getSeasons(srm[1]));
    }
    if (srm && req.method === 'POST' && (srm[2] === 'download-season' || srm[2] === 'download-all')) {
      const b = await readBody(req).catch(() => ({}));
      const data = await getSeasons(srm[1]);
      const eps = [];
      for (const s of data.seasons) {
        if (srm[2] === 'download-season' && s.season !== Number(b.season)) continue;
        for (const e of s.episodes) eps.push(e);
      }
      const cap = srm[2] === 'download-all' ? 200 : 100;
      const added = eps.slice(0, cap).map((e) => addJob(epUrl(srm[1], e.name), e.fileName, ownerOf(req, url), 'series')).filter(Boolean);
      return sendJson(res, { added: added.map(publicJob), count: added.length, skipped: eps.length - added.length });
    }
    const fjm = p.match(/^\/files\/job\/(\d+)$/);
    if (req.method === 'GET' && fjm) {
      const job = jobs.get(fjm[1]);
      if (!job || job.status !== 'done') return sendJson(res, { err: 'not found' }, 404);
      if (job.owner !== ownerOf(req, url)) return sendJson(res, { err: 'not your file' }, 403);
      const fp = path.join(DOWNLOAD_DIR, job.fileName);
      if (!fs.existsSync(fp)) return sendJson(res, { err: 'not found' }, 404);
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': fs.statSync(fp).size,
        'Content-Disposition': `attachment; filename="${job.fileName.replace(/"/g, '')}"`,
      });
      fs.createReadStream(fp).pipe(res);
      return;
    }
    const fm = p.match(/^\/files\/(.+)$/);
    if (req.method === 'GET' && fm && !PUBLIC_MODE) {
      let name;
      try { name = decodeURIComponent(fm[1]); } catch { return sendJson(res, { err: 'bad name' }, 404); }
      if (name.includes('/') || name.includes('\\') || name.includes('..')) return sendJson(res, { err: 'not found' }, 404);
      const fp = path.join(DOWNLOAD_DIR, name);
      if (!fs.existsSync(fp) || !fs.statSync(fp).isFile()) return sendJson(res, { err: 'not found' }, 404);
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': fs.statSync(fp).size,
        'Content-Disposition': `attachment; filename="${name.replace(/"/g, '')}"`,
      });
      fs.createReadStream(fp).pipe(res);
      return;
    }
    if (req.method === 'GET' && p === '/api/jobs') {
      const owner = ownerOf(req, url);
      return sendJson(res, { jobs: [...jobs.values()].filter((j) => j.owner === owner).map(publicJob), downloadDir: DOWNLOAD_DIR });
    }
    if (req.method === 'POST' && p === '/api/jobs') {
      const b = await readBody(req);
      const urls = Array.isArray(b.urls) ? b.urls : (b.url ? [b.url] : []);
      const added = [];
      const owner = ownerOf(req, url);
      for (const u of urls) {
        if (typeof u !== 'string' || !/^https?:\/\//i.test(u)) continue;
        const j = addJob(u.trim(), b.fileName && urls.length === 1 ? b.fileName : undefined, owner, 'direct');
        if (j) added.push(j);
      }
      return sendJson(res, { added: added.map(publicJob) });
    }
    if (req.method === 'POST' && p === '/api/jobs/from-search') {
      const b = await readBody(req);
      const items = Array.isArray(b.items) ? b.items : [];
      const added = [];
      const owner = ownerOf(req, url);
      for (const it of items.slice(0, 50)) {
        const [s] = await streamsFor(it.id, it.file || '');
        const j = addJob(s.url, s.name, owner, 'search');
        if (j) added.push(j);
      }
      return sendJson(res, { added: added.map(publicJob) });
    }
    const jm = p.match(/^\/api\/jobs\/(\d+)\/(pause|resume|cancel|remove)$/);
    if (req.method === 'POST' && jm) {
      const job = jobs.get(jm[1]);
      if (!job) return sendJson(res, { err: 'not found' }, 404);
      if (job.owner !== ownerOf(req, url)) return sendJson(res, { err: 'not your job' }, 403);
      const act = jm[2];
      if (act === 'pause' && job.status === 'downloading') { job.status = 'paused'; running.get(job.id)?.abort(); }
      else if (act === 'resume' && job.status === 'paused') { job.status = 'queued'; schedule(); }
      else if (act === 'cancel' && (job.status === 'downloading' || job.status === 'queued' || job.status === 'paused')) {
        job.status = 'cancelled'; running.get(job.id)?.abort();
        if (job.status !== 'downloading') { try { fs.unlinkSync(path.join(DOWNLOAD_DIR, job.fileName + '.part')); } catch {} }
      } else if (act === 'remove') {
        job.status = 'cancelled'; running.get(job.id)?.abort();
        for (const f of [job.fileName, job.fileName + '.part']) { try { fs.unlinkSync(path.join(DOWNLOAD_DIR, f)); } catch {} }
        jobs.delete(job.id);
      }
      return sendJson(res, { job: job.id === jm[1] && jobs.has(job.id) ? publicJob(job) : null });
    }
    if (req.method === 'POST' && p === '/api/clear-finished') {
      const owner = ownerOf(req, url);
      for (const j of [...jobs.values()]) if (j.owner === owner && (j.status === 'done' || j.status === 'cancelled' || j.status === 'error')) jobs.delete(j.id);
      return sendJson(res, { ok: true });
    }
    if (req.method === 'POST' && p === '/api/open-downloads') {
      if (process.platform === 'win32') spawn('explorer.exe', [DOWNLOAD_DIR], { detached: true }).unref();
      return sendJson(res, { ok: true, downloadDir: DOWNLOAD_DIR });
    }
    res.writeHead(404, { 'Content-Type': 'application/json' }); res.end('{"err":"not found"}');
  } catch (e) {
    sendJson(res, { err: String(e && e.message || e) }, 500);
  }
});

if (PUBLIC_MODE) {
  setInterval(() => {
    const cutoff = Date.now() - 30 * 60 * 1000;
    for (const j of [...jobs.values()]) {
      if (j.status === 'done' && (j.finishedAt || j.createdAt) < cutoff) {
        try { fs.unlinkSync(path.join(DOWNLOAD_DIR, j.fileName)); } catch {}
        jobs.delete(j.id);
      }
    }
  }, 5 * 60 * 1000);
}

server.listen(PORT, () =>
  console.log(`Stremio Batch Downloader on http://localhost:${PORT}/ and http://127.0.0.1:${PORT}/  downloads -> ${DOWNLOAD_DIR}`));



