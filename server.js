const express = require('express');
const compression = require('compression');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const https = require('https');
const zlib = require('zlib');
const { resolveHindiStream } = require('./lib/castletv');

const app = express();
app.use(compression());
const PORT = process.env.PORT || 3000;
const SITE_URL = process.env.SITE_URL || process.env.RENDER_EXTERNAL_URL || 'https://movie-redx-1.onrender.com';

// ─── In-memory TMDB response cache ────────────────────────────────────────────
const tmdbCache = new Map(); // key -> { data, expiry }
const CACHE_TTL = 6 * 60 * 60 * 1000; // 6 hours
function getCache(key) {
  const entry = tmdbCache.get(key);
  if (entry && Date.now() < entry.expiry) return entry.data;
  if (entry) tmdbCache.delete(key);
  return null;
}
function setCache(key, data) {
  tmdbCache.set(key, { data, expiry: Date.now() + CACHE_TTL });
}

// ─── Slug generator ───────────────────────────────────────────────────────────
function slugify(str) {
  return (str || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'watch';
}

// ─── Genre name → id and id → slug lookup ─────────────────────────────────────
const GENRE_MAP = [
  { id: 28, name: 'Action', slug: 'action' },
  { id: 12, name: 'Adventure', slug: 'adventure' },
  { id: 16, name: 'Animation', slug: 'animation' },
  { id: 35, name: 'Comedy', slug: 'comedy' },
  { id: 80, name: 'Crime', slug: 'crime' },
  { id: 99, name: 'Documentary', slug: 'documentary' },
  { id: 18, name: 'Drama', slug: 'drama' },
  { id: 10751, name: 'Family', slug: 'family' },
  { id: 14, name: 'Fantasy', slug: 'fantasy' },
  { id: 36, name: 'History', slug: 'history' },
  { id: 27, name: 'Horror', slug: 'horror' },
  { id: 10402, name: 'Music', slug: 'music' },
  { id: 9648, name: 'Mystery', slug: 'mystery' },
  { id: 10749, name: 'Romance', slug: 'romance' },
  { id: 878, name: 'Science Fiction', slug: 'science-fiction' },
  { id: 53, name: 'Thriller', slug: 'thriller' },
  { id: 10752, name: 'War', slug: 'war' },
  { id: 37, name: 'Western', slug: 'western' },
];
function genreSlugToId(slug) {
  return GENRE_MAP.find(g => g.slug === slug)?.id || null;
}
function genreNameBySlug(slug) {
  return GENRE_MAP.find(g => g.slug === slug)?.name || slug;
}

// Security and Isolation Headers Middleware
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'geolocation=(), camera=(), microphone=()');
  next();
});


// 301 Redirects: /index.html -> / and *.html -> clean URLs
app.get('/index.html', (req, res) => res.redirect(301, '/'));
app.get(['/about.html', '/contact.html', '/privacy.html', '/terms.html', '/dmca.html'], (req, res) => {
  res.redirect(301, req.path.replace(/\.html$/, ''));
});

// Universal Google Search Console HTML File Verification Handler
app.get('/google:code.html', (req, res) => {
  const code = req.params.code;
  res.type('text/html').send(`google-site-verification: google${code}.html`);
});

// Dynamic Sitemap — generates real /movie/:id-:slug and /tv/:id-:slug URLs for Google
app.get('/sitemap.xml', async (req, res) => {
  res.setHeader('Content-Type', 'application/xml; charset=utf-8');
  res.setHeader('Cache-Control', 'public, max-age=3600, s-maxage=86400');
  const today = new Date().toISOString().split('T')[0];

  const staticPages = [
    { url: '/', priority: '1.0', changefreq: 'daily' },
    { url: '/movies', priority: '0.9', changefreq: 'daily' },
    { url: '/tv', priority: '0.9', changefreq: 'daily' },
    { url: '/hindi-dubbed', priority: '0.95', changefreq: 'daily' },
    { url: '/top-rated', priority: '0.85', changefreq: 'weekly' },
    { url: '/upcoming', priority: '0.85', changefreq: 'daily' },
    { url: '/genre/action', priority: '0.8', changefreq: 'weekly' },
    { url: '/genre/adventure', priority: '0.8', changefreq: 'weekly' },
    { url: '/genre/animation', priority: '0.8', changefreq: 'weekly' },
    { url: '/genre/comedy', priority: '0.8', changefreq: 'weekly' },
    { url: '/genre/crime', priority: '0.8', changefreq: 'weekly' },
    { url: '/genre/documentary', priority: '0.8', changefreq: 'weekly' },
    { url: '/genre/drama', priority: '0.8', changefreq: 'weekly' },
    { url: '/genre/family', priority: '0.8', changefreq: 'weekly' },
    { url: '/genre/fantasy', priority: '0.8', changefreq: 'weekly' },
    { url: '/genre/history', priority: '0.8', changefreq: 'weekly' },
    { url: '/genre/horror', priority: '0.8', changefreq: 'weekly' },
    { url: '/genre/music', priority: '0.75', changefreq: 'weekly' },
    { url: '/genre/mystery', priority: '0.75', changefreq: 'weekly' },
    { url: '/genre/romance', priority: '0.8', changefreq: 'weekly' },
    { url: '/genre/science-fiction', priority: '0.8', changefreq: 'weekly' },
    { url: '/genre/thriller', priority: '0.8', changefreq: 'weekly' },
    { url: '/genre/war', priority: '0.75', changefreq: 'weekly' },
    { url: '/genre/western', priority: '0.75', changefreq: 'weekly' },
    { url: '/about', priority: '0.5', changefreq: 'monthly' },
    { url: '/contact', priority: '0.4', changefreq: 'monthly' },
    { url: '/privacy', priority: '0.4', changefreq: 'monthly' },
    { url: '/terms', priority: '0.4', changefreq: 'monthly' },
    { url: '/dmca', priority: '0.4', changefreq: 'monthly' },
    // SEO Landing Pages
    { url: '/hindi-dubbed-movies', priority: '0.95', changefreq: 'daily' },
    { url: '/hindi-dubbed-south-movies', priority: '0.9', changefreq: 'daily' },
    { url: '/hindi-dubbed-hollywood-movies', priority: '0.9', changefreq: 'daily' },
    { url: '/new-ott-releases-this-week', priority: '0.95', changefreq: 'daily' },
    { url: '/upcoming-movies-india', priority: '0.9', changefreq: 'daily' },
    { url: '/top-rated-movies', priority: '0.9', changefreq: 'weekly' },
    { url: '/best-hindi-dubbed-action-movies', priority: '0.85', changefreq: 'weekly' },
    { url: '/best-hindi-dubbed-thriller-movies', priority: '0.85', changefreq: 'weekly' },
    { url: '/best-hindi-dubbed-horror-movies', priority: '0.85', changefreq: 'weekly' },
    { url: '/best-hindi-dubbed-comedy-movies', priority: '0.85', changefreq: 'weekly' },
    { url: '/best-hindi-dubbed-sci-fi-movies', priority: '0.85', changefreq: 'weekly' },
    { url: '/netflix-hindi-dubbed', priority: '0.9', changefreq: 'daily' },
    { url: '/prime-video-hindi-dubbed', priority: '0.9', changefreq: 'daily' },
    { url: '/jiohotstar-hindi-dubbed', priority: '0.9', changefreq: 'daily' },
    // Year pages
    { url: '/movies/2026', priority: '0.85', changefreq: 'daily' },
    { url: '/movies/2025', priority: '0.8', changefreq: 'weekly' },
    { url: '/movies/2024', priority: '0.75', changefreq: 'monthly' },
    { url: '/movies/2023', priority: '0.7', changefreq: 'monthly' },
    // Language pages
    { url: '/language/hi', priority: '0.85', changefreq: 'weekly' },
    { url: '/language/en', priority: '0.85', changefreq: 'weekly' },
    { url: '/language/ta', priority: '0.8', changefreq: 'weekly' },
    { url: '/language/te', priority: '0.8', changefreq: 'weekly' },
    { url: '/language/ml', priority: '0.75', changefreq: 'weekly' },
    { url: '/language/kn', priority: '0.75', changefreq: 'weekly' },
  ];

  let mediaUrls = [];
  try {
    // Fetch 10 lists in parallel — each returns up to 20 items → ~200 unique media URLs
    const lists = await Promise.allSettled([
      fetchTmdb('/movie/popular', { page: 1 }),
      fetchTmdb('/movie/popular', { page: 2 }),
      fetchTmdb('/movie/popular', { page: 3 }),
      fetchTmdb('/movie/top_rated', { page: 1 }),
      fetchTmdb('/movie/top_rated', { page: 2 }),
      fetchTmdb('/movie/upcoming', { page: 1 }),
      fetchTmdb('/movie/now_playing', { page: 1 }),
      fetchTmdb('/tv/popular', { page: 1 }),
      fetchTmdb('/tv/popular', { page: 2 }),
      fetchTmdb('/tv/top_rated', { page: 1 }),
      fetchTmdb('/tv/top_rated', { page: 2 }),
      fetchTmdb('/discover/movie', { with_original_language: 'hi', sort_by: 'popularity.desc', page: 1 }),
      fetchTmdb('/discover/movie', { with_original_language: 'hi', sort_by: 'popularity.desc', page: 2 }),
      fetchTmdb('/discover/movie', { with_original_language: 'hi', sort_by: 'popularity.desc', page: 3 }),
    ]);

    const seen = new Set();
    lists.forEach(({ status, value }, i) => {
      if (status !== 'fulfilled' || !value || !value.results) return;
      const isTv = i >= 7 && i <= 10; // indices for TV lists
      const type = isTv ? 'tv' : 'movie';
      value.results.forEach(it => {
        if (!it || !it.id) return;
        const key = `${type}:${it.id}`;
        if (seen.has(key)) return;
        seen.add(key);
        const title = it.title || it.name || 'watch';
        const slug = slugify(title);
        const mod = (it.release_date || it.first_air_date || today).split('T')[0] || today;
        mediaUrls.push({ url: `/${type}/${it.id}-${slug}`, priority: '0.7', changefreq: 'monthly', lastmod: mod });
      });
    });
  } catch (e) {
    console.error('[Sitemap] TMDB fetch error:', e.message);
  }

  const urlEntry = (u) =>
    `  <url>\n    <loc>${SITE_URL}${u.url}</loc>\n    <lastmod>${u.lastmod || today}</lastmod>\n    <changefreq>${u.changefreq}</changefreq>\n    <priority>${u.priority}</priority>\n  </url>`;

  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"
        xmlns:image="http://www.google.com/schemas/sitemap-image/1.1">
${staticPages.map(u => urlEntry({ ...u, lastmod: today })).join('\n')}
${mediaUrls.map(u => urlEntry(u)).join('\n')}
</urlset>`;

  res.send(xml);
});


app.get('/robots.txt', (req, res) => {
  res.setHeader('Content-Type', 'text/plain');
  res.setHeader('Cache-Control', 'public, max-age=3600');
  res.sendFile(path.join(__dirname, 'public', 'robots.txt'));
});

app.use(cors());
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// ─── Homepage SSR: / ──────────────────────────────────────────────────────────
// Must come BEFORE express.static so we can inject SSR content before index.html
// The response is index.html enriched with SSR content (featured movie + rows of poster links)
// so Google can crawl real URLs from view-source. Client JS app loads on top.
app.get('/', async (req, res) => {
  // If any filter/search/sort query params are present → serve with noindex,follow and canonical to base
  const hasQuery = Object.keys(req.query).length > 0;
  if (hasQuery) {
    const indexHtml = fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8');
    let noindexHtml = indexHtml.replace(
      /<meta\s+name=["']robots["'][^>]*>/i,
      '<meta name="robots" content="noindex,follow">'
    );
    noindexHtml = noindexHtml.replace(
      /<link\s+rel=["']canonical["'][^>]*>/i,
      `<link rel="canonical" href="${SITE_URL}/">`
    );
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'public, max-age=300, s-maxage=1800');
    return res.send(noindexHtml);
  }

  try {
    // Fetch 3 rows of content in parallel
    const [trending, popular, hindi] = await Promise.all([
      fetchTmdb('/trending/all/day', { page: 1 }),
      fetchTmdb('/movie/popular', { page: 1 }),
      fetchTmdb('/discover/movie', { with_original_language: 'hi', sort_by: 'popularity.desc', page: 1 })
    ]);

    const featured = (trending.results || [])[0];
    const featuredTitle = featured ? (featured.title || featured.name || '') : '';
    const featuredSlug = slugify(featuredTitle);
    const featuredType = featured && featured.media_type === 'tv' ? 'tv' : 'movie';
    const featuredUrl = featured ? `/${featuredType}/${featured.id}-${featuredSlug}` : '/movies';
    const featuredPoster = featured && featured.backdrop_path ? `https://image.tmdb.org/t/p/w1280${featured.backdrop_path}` : '';
    const featuredDesc = truncate(featured ? (featured.overview || '') : '', 155);
    const featuredYear = ((featured && (featured.release_date || featured.first_air_date)) || '').split('-')[0] || '';

    const websiteJsonLd = {
      '@context': 'https://schema.org',
      '@type': 'WebSite',
      name: 'MOVIE REDX',
      url: SITE_URL,
      description: 'A cinema and television guide. Discover movies and TV shows with cast details, trailers, ratings, and streaming information.',
      potentialAction: {
        '@type': 'SearchAction',
        target: { '@type': 'EntryPoint', urlTemplate: `${SITE_URL}/?q={search_term_string}` },
        'query-input': 'required name=search_term_string'
      }
    };

    // Read index.html and inject SSR content into it
    const indexHtml = fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8');

    // Build the SSR content block that goes into the page
    const ssrBlock = `
<!-- SSR content for search engines — JS app renders on top -->
<div id="ssr-hero" style="display:none;" aria-hidden="true">
  ${featured ? `
  <h2 style="font-size:2.2rem;font-weight:900;color:#fff;margin-bottom:8px;">
    <a href="${featuredUrl}" style="color:inherit;text-decoration:none;">${escHtml(featuredTitle)}${featuredYear ? ` (${escHtml(featuredYear)})` : ''}</a>
  </h1>
  ${featuredPoster ? `<img src="${escHtml(featuredPoster)}" alt="${escHtml(featuredTitle)} featured image" loading="lazy" style="max-width:100%;border-radius:16px;" width="1280" height="720">` : ''}
  ${featuredDesc ? `<p style="color:#94a3b8;margin:12px 0 20px;">${escHtml(featuredDesc)}</p>` : ''}
  <a href="${featuredUrl}" style="background:linear-gradient(135deg,#e50914,#ff1e27);color:#fff;padding:10px 24px;border-radius:40px;text-decoration:none;font-weight:800;">▶ View Details</a>
  ` : ''}
</div>

<nav aria-label="Trending" style="display:none;" aria-hidden="true">
  <h2>Trending Movies &amp; Shows</h2>
  <div class="ssr-grid">
    ${(trending.results || []).slice(0, 10).map(it => {
      const t = it.title || it.name || 'Movie';
      const s = slugify(t);
      const ty = it.media_type === 'tv' ? 'tv' : 'movie';
      const yr = ((it.release_date || it.first_air_date) || '').split('-')[0] || '';
      return `<a href="/${ty}/${it.id}-${s}">${escHtml(t)}${yr ? ` (${escHtml(yr)})` : ''}</a>`;
    }).join('\n    ')}
  </div>
</nav>

<nav aria-label="Popular Movies" style="display:none;" aria-hidden="true">
  <h2>Popular Movies</h2>
  <div class="ssr-grid">
    ${(popular.results || []).slice(0, 10).map(it => {
      const t = it.title || 'Movie';
      const s = slugify(t);
      const yr = (it.release_date || '').split('-')[0] || '';
      return `<a href="/movie/${it.id}-${s}">${escHtml(t)}${yr ? ` (${escHtml(yr)})` : ''}</a>`;
    }).join('\n    ')}
  </div>
</nav>

<nav aria-label="Hindi Cinema" style="display:none;" aria-hidden="true">
  <h2>Hindi Cinema &amp; Bollywood</h2>
  <div class="ssr-grid">
    ${(hindi.results || []).slice(0, 10).map(it => {
      const t = it.title || 'Movie';
      const s = slugify(t);
      const yr = (it.release_date || '').split('-')[0] || '';
      return `<a href="/movie/${it.id}-${s}">${escHtml(t)}${yr ? ` (${escHtml(yr)})` : ''}</a>`;
    }).join('\n    ')}
  </div>
</nav>
<!-- End SSR content -->`;

    // Inject JSON-LD into head
    const htmlWithJsonLd = indexHtml.replace(
      '</head>',
      `<script type="application/ld+json">${JSON.stringify(websiteJsonLd)}</script>\n  </head>`
    );

    // Inject SSR block after opening body tag
    const finalHtml = htmlWithJsonLd.replace(
      /<body[^>]*>/,
      (match) => match + '\n' + ssrBlock
    );

    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'public, max-age=300, s-maxage=1800');
    res.send(finalHtml);
  } catch (err) {
    console.error('[SSR /] Error:', err.message);
    // Fallback to plain index.html
    res.sendFile(path.join(__dirname, 'public', 'index.html'));
  }
});

app.use(express.static(path.join(__dirname, 'public'), { maxAge: '30d' }));
app.use('/data', express.static(path.join(__dirname, 'data')));


const DATA_DIR = path.join(__dirname, 'data');
const MOVIES_FILE = path.join(DATA_DIR, 'movies.json');
const SETTINGS_FILE = path.join(DATA_DIR, 'settings.json');

// Ensure data directory exists
if (!fs.existsSync(DATA_DIR)) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

// Helper to read JSON
function readJson(filePath, defaultValue) {
  try {
    if (!fs.existsSync(filePath)) {
      fs.writeFileSync(filePath, JSON.stringify(defaultValue, null, 2));
      return defaultValue;
    }
    const data = fs.readFileSync(filePath, 'utf-8');
    return JSON.parse(data);
  } catch (err) {
    console.error(`Error reading ${filePath}:`, err);
    return defaultValue;
  }
}

// Helper to write JSON
function writeJson(filePath, data) {
  try {
    fs.writeFileSync(filePath, JSON.stringify(data, null, 2));
    return true;
  } catch (err) {
    console.error(`Error writing ${filePath}:`, err);
    return false;
  }
}

// Get TMDB API Key from settings or environment
function getTmdbApiKey() {
  const settings = readJson(SETTINGS_FILE, {});
  return process.env.TMDB_API_KEY || settings.tmdbApiKey || '8265bd1679663a7ea12ac168da84d2e8';
}

// TMDB Fetch Helper — uses https.get with family:4 (avoids IPv6 ECONNRESET on Windows)
// Retries up to 5 times with exponential backoff; caches results for 6 hours.
async function _singleTmdbFetch(url) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, {
      family: 4,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
        'Accept': 'application/json'
      }
    }, (res) => {
      let stream = res;
      if (res.headers['content-encoding'] === 'gzip') stream = res.pipe(zlib.createGunzip());
      else if (res.headers['content-encoding'] === 'deflate') stream = res.pipe(zlib.createInflate());
      let raw = '';
      stream.on('data', chunk => { raw += chunk; });
      stream.on('end', () => {
        try {
          const data = JSON.parse(raw);
          resolve({ status: res.statusCode, data });
        } catch (e) { reject(e); }
      });
      stream.on('error', reject);
    });
    req.on('error', reject);
    req.setTimeout(10000, () => req.destroy(new Error('TMDB request timeout')));
  });
}

async function fetchTmdb(endpoint, params = {}) {
  const apiKey = getTmdbApiKey();
  const queryParams = new URLSearchParams({
    api_key: apiKey,
    include_adult: 'false',
    language: 'en-US',
    ...params
  });
  const url = `https://api.themoviedb.org/3${endpoint}?${queryParams.toString()}`;
  const cacheKey = url;

  // Return cached data if fresh
  const cached = getCache(cacheKey);
  if (cached) return cached;

  // Retry up to 5 times
  let lastErr;
  for (let attempt = 1; attempt <= 5; attempt++) {
    try {
      const { status, data } = await _singleTmdbFetch(url);
      if (status === 404) {
        const notFound = { _notFound: true, status: 404 };
        setCache(cacheKey, notFound);
        return notFound;
      }
      if (status >= 400) throw new Error(`TMDB HTTP ${status}`);
      setCache(cacheKey, data);
      return data;
    } catch (e) {
      lastErr = e;
      await new Promise(r => setTimeout(r, 150 * attempt));
    }
  }
  console.error(`TMDB API Error [${endpoint}]:`, lastErr.message);
  throw lastErr;
}

// Auth middleware for admin actions
function checkAdminAuth(req, res, next) {
  const pin = req.headers['x-admin-pin'] || req.body.pin || req.query.pin;
  const settings = readJson(SETTINGS_FILE, { adminPin: '8084' });
  if (!pin || String(pin).trim() !== String(settings.adminPin).trim()) {
    return res.status(401).json({ success: false, message: 'Unauthorized: Invalid Admin PIN' });
  }
  next();
}

// --- TMDB PROXY API ROUTES ---

// 1. TMDB Trending (Movies, TV Shows, All)
app.get('/api/tmdb/trending', async (req, res) => {
  try {
    const type = req.query.type || 'all'; // movie, tv, all
    const timeWindow = req.query.time || 'day'; // day, week
    const page = req.query.page || 1;
    const region = req.query.region || '';
    const extraParams = { page };
    if (region) extraParams.region = region;
    const data = await fetchTmdb(`/trending/${type}/${timeWindow}`, extraParams);
    res.json({ success: true, ...data });
  } catch (err) {
    res.status(500).json({ success: false, message: 'Failed to fetch trending from TMDB', error: err.message });
  }
});

// 2. TMDB Popular Movies / TV
app.get('/api/tmdb/popular', async (req, res) => {
  try {
    const type = req.query.type === 'tv' ? 'tv' : 'movie';
    const page = req.query.page || 1;
    const data = await fetchTmdb(`/${type}/popular`, { page });
    res.json({ success: true, ...data });
  } catch (err) {
    res.status(500).json({ success: false, message: 'Failed to fetch popular from TMDB', error: err.message });
  }
});

// 3. TMDB Top Rated
app.get('/api/tmdb/top-rated', async (req, res) => {
  try {
    const type = req.query.type === 'tv' ? 'tv' : 'movie';
    const page = req.query.page || 1;
    const data = await fetchTmdb(`/${type}/top_rated`, { page });
    res.json({ success: true, ...data });
  } catch (err) {
    res.status(500).json({ success: false, message: 'Failed to fetch top rated from TMDB', error: err.message });
  }
});

// 4. TMDB Upcoming Movies
app.get('/api/tmdb/upcoming', async (req, res) => {
  try {
    const page = req.query.page || 1;
    const data = await fetchTmdb('/movie/upcoming', { page });
    res.json({ success: true, ...data });
  } catch (err) {
    res.status(500).json({ success: false, message: 'Failed to fetch upcoming from TMDB', error: err.message });
  }
});

// 5. TMDB Genres List
app.get('/api/tmdb/genres', async (req, res) => {
  try {
    const movieGenres = await fetchTmdb('/genre/movie/list');
    const tvGenres = await fetchTmdb('/genre/tv/list');
    res.json({
      success: true,
      movieGenres: movieGenres.genres || [],
      tvGenres: tvGenres.genres || []
    });
  } catch (err) {
    res.status(500).json({ success: false, message: 'Failed to fetch genres from TMDB', error: err.message });
  }
});

// 6. TMDB Discover / Filter (by genre, year, sort, language)
app.get('/api/tmdb/discover', async (req, res) => {
  try {
    const type = req.query.type === 'tv' ? 'tv' : 'movie';
    const params = {
      page: req.query.page || 1,
      sort_by: req.query.sort_by || 'popularity.desc'
    };

    if (req.query.genre) {
      params.with_genres = req.query.genre;
    }
    if (req.query.year) {
      if (type === 'movie') params.primary_release_year = req.query.year;
      else params.first_air_date_year = req.query.year;
    }
    if (req.query.min_rating) {
      params['vote_average.gte'] = req.query.min_rating;
    }
    if (req.query.language || req.query.with_original_language) {
      params.with_original_language = req.query.language || req.query.with_original_language;
    }
    if (req.query.region) {
      params.region = req.query.region;
    }

    const data = await fetchTmdb(`/discover/${type}`, params);
    res.json({ success: true, ...data });
  } catch (err) {
    res.status(500).json({ success: false, message: 'Failed to discover media from TMDB', error: err.message });
  }
});

// 7. TMDB Live Multi Search (Movies, TV Shows)
app.get('/api/tmdb/search', async (req, res) => {
  try {
    const query = req.query.q;
    if (!query || !query.trim()) {
      return res.json({ success: true, results: [] });
    }
    const page = req.query.page || 1;
    const type = req.query.type; // 'movie', 'tv', or 'multi'
    const endpoint = type === 'movie' ? '/search/movie' : (type === 'tv' ? '/search/tv' : '/search/multi');
    const data = await fetchTmdb(endpoint, { query: query.trim(), page });
    
    // Filter out people from multi search results
    let results = data.results || [];
    if (!type || type === 'multi') {
      results = results.filter(item => item.media_type === 'movie' || item.media_type === 'tv');
    }

    res.json({ success: true, page: data.page, total_pages: data.total_pages, total_results: data.total_results, results });
  } catch (err) {
    res.status(500).json({ success: false, message: 'Failed to search TMDB', error: err.message });
  }
});

// 8. TMDB Movie Full Details (Credits, Videos/Trailers, Similar)
app.get('/api/tmdb/movie/:id', async (req, res) => {
  try {
    const id = req.params.id;
    const [details, credits, videos, similar] = await Promise.all([
      fetchTmdb(`/movie/${id}`),
      fetchTmdb(`/movie/${id}/credits`).catch(() => ({ cast: [], crew: [] })),
      fetchTmdb(`/movie/${id}/videos`).catch(() => ({ results: [] })),
      fetchTmdb(`/movie/${id}/similar`).catch(() => ({ results: [] }))
    ]);

    res.json({
      success: true,
      movie: {
        ...details,
        cast: credits.cast ? credits.cast.slice(0, 12) : [],
        videos: videos.results || [],
        similar: similar.results ? similar.results.slice(0, 10) : []
      }
    });
  } catch (err) {
    res.status(500).json({ success: false, message: 'Failed to fetch movie details from TMDB', error: err.message });
  }
});

// 9. TMDB TV Show Details (Seasons, Credits, Videos, Similar)
app.get('/api/tmdb/tv/:id', async (req, res) => {
  try {
    const id = req.params.id;
    const [details, credits, videos, similar] = await Promise.all([
      fetchTmdb(`/tv/${id}`),
      fetchTmdb(`/tv/${id}/credits`).catch(() => ({ cast: [], crew: [] })),
      fetchTmdb(`/tv/${id}/videos`).catch(() => ({ results: [] })),
      fetchTmdb(`/tv/${id}/similar`).catch(() => ({ results: [] }))
    ]);

    res.json({
      success: true,
      tv: {
        ...details,
        cast: credits.cast ? credits.cast.slice(0, 12) : [],
        videos: videos.results || [],
        similar: similar.results ? similar.results.slice(0, 10) : []
      }
    });
  } catch (err) {
    res.status(500).json({ success: false, message: 'Failed to fetch TV details from TMDB', error: err.message });
  }
});

// 10. TMDB TV Show Season Details (Episodes)
app.get('/api/tmdb/tv/:id/season/:season_number', async (req, res) => {
  try {
    const { id, season_number } = req.params;
    const data = await fetchTmdb(`/tv/${id}/season/${season_number}`);
    res.json({ success: true, ...data });
  } catch (err) {
    res.status(500).json({ success: false, message: 'Failed to fetch TV season details from TMDB', error: err.message });
  }
});



// Stream Route for Hindi Dubbed (Direct High-Speed CastleTV Hindi Stream + VidLink Fallback)
app.get('/api/stream/hindi', async (req, res) => {
  const { tmdb, id, type = 'movie', s = 1, e = 1, res: reqRes } = req.query;
  const tmdbId = String(tmdb || id || '').trim() || '550';
  const seasonNum = parseInt(s, 10) || 1;
  const episodeNum = parseInt(e, 10) || 1;
  
  const fallbackEmbedUrl = type === 'tv'
    ? `https://nxsha.space/embed/tv/${tmdbId}/${seasonNum}/${episodeNum}`
    : `https://nxsha.space/embed/movie/${tmdbId}`;

  try {
    let title = '';
    let year = '';

    if (type === 'tv') {
      const tvData = await fetchTmdb(`/tv/${tmdbId}`);
      if (tvData && !tvData._notFound) {
        title = tvData.name || tvData.original_name || '';
        year = (tvData.first_air_date || '').slice(0, 4);
      }
    } else {
      const movieData = await fetchTmdb(`/movie/${tmdbId}`);
      if (movieData && !movieData._notFound) {
        title = movieData.title || movieData.original_title || '';
        year = (movieData.release_date || '').slice(0, 4);
      }
    }

    if (!title) {
      return res.json({ success: true, url: fallbackEmbedUrl, type: 'embed', title: 'Movie', isHindi: false });
    }

    const hindiResult = await resolveHindiStream({
      title,
      year,
      type,
      season: seasonNum,
      episode: episodeNum,
      resolution: reqRes || 2
    });

    if (hindiResult && hindiResult.streamUrl) {
      const proxyUrl = `/api/stream/hls-proxy?url=${encodeURIComponent(hindiResult.streamUrl)}`;
      return res.json({
        success: true,
        type: 'hls',
        url: proxyUrl,
        rawUrl: hindiResult.streamUrl,
        title: hindiResult.title || title,
        language: hindiResult.language || 'Hindi',
        resolution: hindiResult.resolution || 2,
        isHindi: Boolean(hindiResult.isHindi)
      });
    }

    return res.json({
      success: true,
      type: 'embed',
      url: fallbackEmbedUrl,
      title,
      isHindi: false
    });
  } catch (err) {
    console.error('[API /stream/hindi]', err.message);
    return res.json({
      success: true,
      type: 'embed',
      url: fallbackEmbedUrl,
      isHindi: false
    });
  }
});

// Proxy for M3U8 Playlists to bypass CORS and header restrictions
app.get('/api/stream/hls-proxy', async (req, res) => {
  const { url } = req.query;
  if (!url) return res.status(400).send('Missing url parameter');

  try {
    const parsed = new URL(url);
    const allowedHosts = ['hscow.com', 'fcxmb.com', 'hlowb.com'];
    const isAllowed = allowedHosts.some(h => parsed.hostname.endsWith(h));
    if (!isAllowed) {
      return res.status(403).send('Forbidden stream domain');
    }

    const upstreamRes = await fetch(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/137.0.0.0 Safari/537.36',
        'Referer': 'https://api.hlowb.com'
      },
      signal: AbortSignal.timeout(10000)
    });

    if (!upstreamRes.ok) {
      return res.status(upstreamRes.status).send('Upstream stream error');
    }

    const bodyText = await upstreamRes.text();

    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
    res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
    res.setHeader('Cache-Control', 'public, max-age=3600');
    return res.send(bodyText);
  } catch (err) {
    console.error('[HLS Proxy]', err.message);
    return res.status(500).send('Stream proxy failure');
  }
});

// Dedicated Hindi Player Embed Route (Server 1)
app.get('/player/hindi', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'player-hindi.html'));
});

// Dedicated 8Stream / IndStream Hindi Dubbed Player Embed Route (Server 2 - from himanshu8443/8StreamApi)
let cachedIndStreamDomain = null;
let indStreamDomainExpiry = 0;

async function getIndStreamDomain() {
  const now = Date.now();
  if (cachedIndStreamDomain && now < indStreamDomainExpiry) return cachedIndStreamDomain;
  try {
    const r = await fetch('https://allmovieland.link/player.js', { signal: AbortSignal.timeout(5000) });
    const text = await r.text();
    const match = text.match(/const AwsIndStreamDomain\s*=\s*'([^']+)'/);
    if (match && match[1]) {
      cachedIndStreamDomain = match[1].replace(/\/+$/, '');
      indStreamDomainExpiry = now + 2 * 60 * 60 * 1000;
      return cachedIndStreamDomain;
    }
  } catch (err) {
    console.warn('[IndStream] Domain lookup fallback:', err.message);
  }
  return 'https://geffe448mik.com';
}

app.get('/player/indstream', async (req, res) => {
  const { id, tmdb, imdb, type = 'movie' } = req.query;
  const tmdbId = String(id || tmdb || '550').trim();
  let imdbId = String(imdb || '').trim();

  // If no valid IMDb ID provided, fetch it from TMDB
  if (!imdbId || !imdbId.startsWith('tt')) {
    try {
      if (type === 'tv') {
        const ext = await fetchTmdb(`/tv/${tmdbId}/external_ids`);
        if (ext && ext.imdb_id) imdbId = ext.imdb_id;
      } else {
        const m = await fetchTmdb(`/movie/${tmdbId}`);
        if (m && m.imdb_id) imdbId = m.imdb_id;
      }
    } catch (e) {
      console.warn('[IndStream] Failed to resolve IMDb ID:', e.message);
    }
  }

  const domain = await getIndStreamDomain();
  const playerTarget = (imdbId && imdbId.startsWith('tt'))
    ? `${domain}/play/${imdbId}`
    : `https://vidlink.pro/${type === 'tv' ? 'tv' : 'movie'}/${tmdbId}?primaryLang=hi&autoplay=true&title=true`;

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>MOVIE REDX - Hindi Player 2 (8Stream CDN)</title>
  <style>
    * { margin:0; padding:0; box-sizing:border-box; }
    html, body { width:100%; height:100%; background:#000; color:#fff; overflow:hidden; }
    iframe { width:100%; height:100%; border:0; background:#000; display:block; }
    .badge-bar {
      position: absolute;
      top: 14px;
      left: 14px;
      display: flex;
      gap: 8px;
      z-index: 10;
      pointer-events: none;
      opacity: 0.85;
      transition: opacity 0.3s ease;
    }
    body:hover .badge-bar { opacity: 1; }
    .badge {
      background: linear-gradient(135deg, rgba(255, 153, 51, 0.4), rgba(19, 136, 8, 0.4));
      backdrop-filter: blur(8px);
      border: 1px solid rgba(255, 153, 51, 0.6);
      color: #ffca80;
      padding: 6px 12px;
      border-radius: 6px;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      font-size: 0.78rem;
      font-weight: 700;
      display: inline-flex;
      align-items: center;
      gap: 6px;
    }
  </style>
</head>
<body>
  <div class="badge-bar">
    <span class="badge">🇮🇳 Hindi Dubbed (Server 2)</span>
  </div>
  <iframe src="${playerTarget}" allowfullscreen allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture"></iframe>
</body>
</html>`;

  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  return res.send(html);
});

// Dedicated Nxsha / Multimovies Hindi Dubbed Player Embed Route (Server 3 - from dipender98/Indflix)
app.get('/player/nxsha', (req, res) => {
  const { id, tmdb, type = 'movie', s = 1, e = 1 } = req.query;
  const tmdbId = String(id || tmdb || '550').trim();
  const seasonNum = parseInt(s, 10) || 1;
  const episodeNum = parseInt(e, 10) || 1;

  const embedUrl = type === 'tv'
    ? `https://nxsha.space/embed/tv/${tmdbId}/${seasonNum}/${episodeNum}`
    : `https://nxsha.space/embed/movie/${tmdbId}`;

  const fallbackUrl = type === 'tv'
    ? `https://vsembed.ru/embed/${tmdbId}/${seasonNum}-${episodeNum}`
    : `https://vsembed.ru/embed/${tmdbId}`;

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>MOVIE REDX - Hindi Player 3 (Nxsha Stream)</title>
  <style>
    * { margin:0; padding:0; box-sizing:border-box; }
    html, body { width:100%; height:100%; background:#000; color:#fff; overflow:hidden; }
    iframe { width:100%; height:100%; border:0; background:#000; display:block; }
    .badge-bar {
      position: absolute;
      top: 14px;
      left: 14px;
      display: flex;
      gap: 8px;
      z-index: 10;
      pointer-events: none;
      opacity: 0.85;
      transition: opacity 0.3s ease;
    }
    body:hover .badge-bar { opacity: 1; }
    .badge {
      background: linear-gradient(135deg, rgba(255, 153, 51, 0.4), rgba(19, 136, 8, 0.4));
      backdrop-filter: blur(8px);
      border: 1px solid rgba(255, 153, 51, 0.6);
      color: #ffca80;
      padding: 6px 12px;
      border-radius: 6px;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      font-size: 0.78rem;
      font-weight: 700;
      display: inline-flex;
      align-items: center;
      gap: 6px;
    }
  </style>
</head>
<body>
  <div class="badge-bar">
    <span class="badge">🇮🇳 Hindi Dubbed (Server 3)</span>
  </div>
  <iframe id="nxsha-frame" src="${embedUrl}" allowfullscreen allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture"></iframe>
  <script>
    const frame = document.getElementById('nxsha-frame');
    frame.onerror = function() {
      frame.src = '${fallbackUrl}';
    };
  </script>
</body>
</html>`;

  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  return res.send(html);
});

// --- ADMIN & LOCAL MOVIES API ROUTES ---

// 11. Verify Admin PIN
app.post('/api/verify-admin', (req, res) => {
  const { pin } = req.body;
  const settings = readJson(SETTINGS_FILE, { adminPin: '1234' });
  if (pin && String(pin).trim() === String(settings.adminPin).trim()) {
    return res.json({ success: true, message: 'Admin verified successfully' });
  }
  return res.status(401).json({ success: false, message: 'Invalid Admin PIN' });
});

// 12. Get All Curated Movies
app.get('/api/movies', (req, res) => {
  let movies = readJson(MOVIES_FILE, []);
  const { search, genre, sort, featured, trending } = req.query;

  if (search) {
    const q = search.toLowerCase();
    movies = movies.filter(m => 
      m.title.toLowerCase().includes(q) || 
      (m.description && m.description.toLowerCase().includes(q)) ||
      (m.genres && m.genres.some(g => g.toLowerCase().includes(q)))
    );
  }

  if (genre && genre !== 'all') {
    movies = movies.filter(m => 
      m.genres && m.genres.map(g => g.toLowerCase()).includes(genre.toLowerCase())
    );
  }

  if (featured === 'true') {
    movies = movies.filter(m => m.featured);
  }

  if (trending === 'true') {
    movies = movies.filter(m => m.trending);
  }

  if (sort === 'rating') {
    movies.sort((a, b) => (b.rating || 0) - (a.rating || 0));
  } else if (sort === 'year') {
    movies.sort((a, b) => (b.year || 0) - (a.year || 0));
  } else if (sort === 'title') {
    movies.sort((a, b) => a.title.localeCompare(b.title));
  }

  res.json({ success: true, count: movies.length, movies });
});

// 13. Get Single Curated Movie
app.get('/api/movies/:id', (req, res) => {
  const movies = readJson(MOVIES_FILE, []);
  const movie = movies.find(m => m.id === req.params.id);
  if (!movie) {
    return res.status(404).json({ success: false, message: 'Movie not found' });
  }
  const related = movies
    .filter(m => m.id !== movie.id && m.genres && movie.genres && m.genres.some(g => movie.genres.includes(g)))
    .slice(0, 6);

  res.json({ success: true, movie, related });
});

// 14. Create / Import Movie (Admin)
app.post('/api/movies', checkAdminAuth, (req, res) => {
  const movies = readJson(MOVIES_FILE, []);
  const { 
    tmdbId, 
    mediaType, 
    title, 
    year, 
    rating, 
    duration, 
    quality, 
    genres, 
    description, 
    poster, 
    backdrop, 
    videoUrl, 
    embedUrl, 
    featured, 
    trending,
    servers 
  } = req.body;

  if (!title) {
    return res.status(400).json({ success: false, message: 'Title is required' });
  }

  const id = tmdbId ? `tmdb-${tmdbId}` : (title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '') + '-' + Date.now().toString().slice(-4));
  
  // Prepare stream servers
  let movieServers = Array.isArray(servers) ? servers : [];
  if (movieServers.length === 0) {
    if (videoUrl) {
      movieServers.push({ name: 'Server 1 (Primary HD)', type: 'video', url: videoUrl });
    }
    if (embedUrl) {
      movieServers.push({ name: 'Server 2 (Embed Stream)', type: 'embed', url: embedUrl });
    }
  }

  const newMovie = {
    id,
    tmdbId: tmdbId || null,
    mediaType: mediaType || 'movie',
    title,
    year: Number(year) || new Date().getFullYear(),
    rating: Number(rating) || 8.0,
    duration: duration || '1h 45m',
    quality: quality || '1080p FULL HD',
    genres: Array.isArray(genres) ? genres : (genres ? genres.split(',').map(g => g.trim()) : ['Action']),
    description: description || 'No synopsis provided.',
    poster: poster || 'https://images.unsplash.com/photo-1489599849927-2ee91cede3ba?w=800&auto=format&fit=crop&q=80',
    backdrop: backdrop || 'https://images.unsplash.com/photo-1517604931442-7e0c8ed2963c?w=1600&auto=format&fit=crop&q=80',
    featured: Boolean(featured),
    trending: Boolean(trending),
    servers: movieServers
  };

  // Prevent duplicate by id
  const existingIdx = movies.findIndex(m => m.id === id);
  if (existingIdx !== -1) {
    movies[existingIdx] = newMovie;
  } else {
    movies.unshift(newMovie);
  }

  writeJson(MOVIES_FILE, movies);
  res.status(201).json({ success: true, message: 'Movie saved successfully', movie: newMovie });
});

// 15. Update Movie (Admin)
app.put('/api/movies/:id', checkAdminAuth, (req, res) => {
  const movies = readJson(MOVIES_FILE, []);
  const index = movies.findIndex(m => m.id === req.params.id);
  if (index === -1) {
    return res.status(404).json({ success: false, message: 'Movie not found' });
  }

  const current = movies[index];
  const { title, year, rating, duration, quality, genres, description, poster, backdrop, videoUrl, embedUrl, featured, trending, servers } = req.body;

  let updatedServers = Array.isArray(servers) ? servers : [...(current.servers || [])];
  if (videoUrl) {
    const s1 = updatedServers.find(s => s.type === 'video');
    if (s1) s1.url = videoUrl;
    else updatedServers.unshift({ name: 'Server 1 (Primary HD)', type: 'video', url: videoUrl });
  }
  if (embedUrl) {
    const s2 = updatedServers.find(s => s.type === 'embed');
    if (s2) s2.url = embedUrl;
    else updatedServers.push({ name: 'Server 2 (Embed Stream)', type: 'embed', url: embedUrl });
  }

  const updatedMovie = {
    ...current,
    title: title || current.title,
    year: year ? Number(year) : current.year,
    rating: rating ? Number(rating) : current.rating,
    duration: duration || current.duration,
    quality: quality || current.quality,
    genres: genres ? (Array.isArray(genres) ? genres : genres.split(',').map(g => g.trim())) : current.genres,
    description: description || current.description,
    poster: poster || current.poster,
    backdrop: backdrop || current.backdrop,
    featured: featured !== undefined ? Boolean(featured) : current.featured,
    trending: trending !== undefined ? Boolean(trending) : current.trending,
    servers: updatedServers
  };

  movies[index] = updatedMovie;
  writeJson(MOVIES_FILE, movies);
  res.json({ success: true, message: 'Movie updated successfully', movie: updatedMovie });
});

// 16. Delete Movie (Admin)
app.delete('/api/movies/:id', checkAdminAuth, (req, res) => {
  let movies = readJson(MOVIES_FILE, []);
  const initialLength = movies.length;
  movies = movies.filter(m => m.id !== req.params.id);
  if (movies.length === initialLength) {
    return res.status(404).json({ success: false, message: 'Movie not found' });
  }

  writeJson(MOVIES_FILE, movies);
  res.json({ success: true, message: 'Movie deleted successfully' });
});

// 17. Get Settings (Public config + Stream Servers)
app.get('/api/settings', (req, res) => {
  const settings = readJson(SETTINGS_FILE, {});
  // Hide actual Master PIN from public GET
  const publicSettings = {
    ...settings,
    adminPinSet: Boolean(settings.adminPin)
  };
  delete publicSettings.adminPin;
  res.json({ success: true, settings: publicSettings });
});

// 18. Update Settings (Admin)
app.post('/api/settings', checkAdminAuth, (req, res) => {
  const settings = readJson(SETTINGS_FILE, {});
  const { siteName, adminPin, tmdbApiKey, streamServers, monetization } = req.body;

  if (siteName) settings.siteName = siteName;
  if (tmdbApiKey) settings.tmdbApiKey = tmdbApiKey.trim();
  if (Array.isArray(streamServers)) settings.streamServers = streamServers;
  if (adminPin && String(adminPin).trim().length >= 4) {
    settings.adminPin = String(adminPin).trim();
  }
  if (monetization) {
    settings.monetization = {
      ...settings.monetization,
      ...monetization
    };
  }

  writeJson(SETTINGS_FILE, settings);
  res.json({ success: true, message: 'Settings updated successfully', settings });
});

// 19. Impression & Click Tracker (Monetization analytics)
app.post('/api/impressions', (req, res) => {
  const { type } = req.body;
  const settings = readJson(SETTINGS_FILE, {});
  if (!settings.analytics) {
    settings.analytics = { totalImpressions: 0, totalClicks: 0, estimatedRpm: 3.65, estimatedEarnings: 0 };
  }

  if (type === 'click') {
    settings.analytics.totalClicks = (settings.analytics.totalClicks || 0) + 1;
    settings.analytics.estimatedEarnings = parseFloat(((settings.analytics.estimatedEarnings || 0) + 0.15).toFixed(2));
  } else {
    settings.analytics.totalImpressions = (settings.analytics.totalImpressions || 0) + 1;
    const rpm = settings.analytics.estimatedRpm || 3.65;
    settings.analytics.estimatedEarnings = parseFloat(((settings.analytics.totalImpressions * (rpm / 1000)) + ((settings.analytics.totalClicks || 0) * 0.15)).toFixed(2));
  }

  writeJson(SETTINGS_FILE, settings);
  res.json({ success: true, analytics: settings.analytics });
});

// ─── SHARED HTML HELPERS ─────────────────────────────────────────────────────
function escHtml(str) {
  return String(str || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
function truncate(str, len) {
  str = String(str || '');
  return str.length > len ? str.slice(0, len - 1) + '…' : str;
}

function sharedHead({ title, desc, canonical, ogImage, noindex = false, jsonld = '', preloadImage = '' }) {
  const ogImg = ogImage || `${SITE_URL}/apple-touch-icon.png`;
  const cleanTitle = truncate(String(title || '').replace(/&amp;/g, '&').replace(/&/g, 'and'), 68);
  const cleanDesc = truncate(String(desc || '').replace(/&amp;/g, '&'), 160);
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=5.0">
  <title>${escHtml(cleanTitle)}</title>
  <meta name="description" content="${escHtml(cleanDesc)}">
  ${noindex ? '<meta name="robots" content="noindex,follow">' : '<meta name="robots" content="index,follow,max-image-preview:large">'}
  <link rel="canonical" href="${escHtml(canonical)}">
  <meta property="og:type" content="website">
  <meta property="og:site_name" content="MOVIE REDX">
  <meta property="og:url" content="${escHtml(canonical)}">
  <meta property="og:title" content="${escHtml(cleanTitle)}">
  <meta property="og:description" content="${escHtml(cleanDesc)}">
  <meta property="og:image" content="${escHtml(ogImg)}">
  <meta name="twitter:card" content="summary_large_image">
  <meta name="twitter:title" content="${escHtml(cleanTitle)}">
  <meta name="twitter:description" content="${escHtml(cleanDesc)}">
  <meta name="twitter:image" content="${escHtml(ogImg)}">
  <link rel="icon" type="image/png" sizes="32x32" href="/favicon-32x32.png">
  <link rel="apple-touch-icon" href="/apple-touch-icon.png">
  <link rel="manifest" href="/manifest.json">
  <meta name="theme-color" content="#e50914">
  <meta name="google-site-verification" content="7rIJDeswNENvkS2VnEYMtSBJF-YZ_qXwIhR5pyKkX4Y">
  ${preloadImage ? `<link rel="preload" as="image" href="${escHtml(preloadImage)}" fetchpriority="high">` : ''}
  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
  <link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700;800;900&display=swap" rel="stylesheet">
  <link rel="stylesheet" href="/css/style.css?v=2.2">
  <!-- Google Analytics 4 (GA4) -->
  <script async src="https://www.googletagmanager.com/gtag/js?id=G-MOVIE_REDX"></script>
  <script>
    window.dataLayer = window.dataLayer || [];
    function gtag(){dataLayer.push(arguments);}
    gtag('js', new Date());
    gtag('config', 'G-MOVIE_REDX');
    window.trackRedxEvent = function(eventName, eventParams) {
      if (typeof gtag === 'function') {
        gtag('event', eventName, eventParams);
      }
    };
  </script>
  ${jsonld}
</head>
<body>`;
}

function sharedNav() {
  return `<header>
  <nav class="navbar">
    <a href="/" class="nav-brand" title="MOVIE REDX">
      <span class="brand-icon-box">
        <svg width="22" height="22" viewBox="0 0 24 24" fill="currentColor">
          <path d="M18 3v2h-2V3H8v2H6V3H4v18h2v-2h2v2h8v-2h2v2h2V3h-2zM8 17H6v-2h2v2zm0-4H6v-2h2v2zm0-4H6V7h2v2zm10 8h-2v-2h2v2zm0-4h-2v-2h2v2zm0-4h-2V7h2v2z"/>
        </svg>
      </span>
      <div class="brand-title"><span>MOVIE</span><span class="redx-tag">REDX</span></div>
    </a>
    <div class="nav-links">
      <a href="/" class="nav-link-item">Home</a>
      <a href="/movies" class="nav-link-item">Movies</a>
      <a href="/hindi-dubbed-movies" class="nav-link-item">Hindi Dubbed</a>
      <a href="/new-ott-releases-this-week" class="nav-link-item">OTT Releases</a>
      <a href="/tv" class="nav-link-item">TV Series</a>
      <a href="/top-rated-movies" class="nav-link-item">Top Rated</a>
    </div>
  </nav>
</header>`;
}

function sharedFooter() {
  return `<footer class="site-footer">
  <div class="footer-inner">
    <div class="footer-brand">
      <h3>🎬 MOVIE <span style="color:#e50914;">REDX</span></h3>
      <p>A cinema and television entertainment guide. Explore cast credits, trailers, ratings, and where to watch movies in India.</p>
      <div style="margin-top:16px;display:flex;align-items:center;gap:10px;">
        <svg width="42" height="18" viewBox="0 0 185 70" fill="none" style="vertical-align:middle;">
          <rect width="185" height="70" rx="12" fill="#0d253f"/>
          <text x="18" y="46" fill="#01b4e4" font-family="Inter,sans-serif" font-weight="900" font-size="28">TMDB</text>
        </svg>
        <span style="font-size:11px;color:#94a3b8;line-height:1.4;">This product uses the TMDB API but is not endorsed or certified by TMDB.</span>
      </div>
    </div>
    <div class="footer-col">
      <h4>Hindi Collections</h4>
      <ul>
        <li><a href="/hindi-dubbed-movies">Hindi Dubbed Movies</a></li>
        <li><a href="/hindi-dubbed-south-movies">South Hindi Dubbed</a></li>
        <li><a href="/hindi-dubbed-hollywood-movies">Hollywood Hindi Dubbed</a></li>
        <li><a href="/netflix-hindi-dubbed">Netflix Hindi Dubbed</a></li>
        <li><a href="/prime-video-hindi-dubbed">Prime Video Hindi</a></li>
        <li><a href="/jiohotstar-hindi-dubbed">JioHotstar Hindi</a></li>
      </ul>
    </div>
    <div class="footer-col">
      <h4>Special Hubs</h4>
      <ul>
        <li><a href="/new-ott-releases-this-week">New OTT Releases</a></li>
        <li><a href="/upcoming-movies-india">Upcoming in India</a></li>
        <li><a href="/top-rated-movies">Top Rated Movies</a></li>
        <li><a href="/best-hindi-dubbed-action-movies">Action Hindi Dubbed</a></li>
        <li><a href="/best-hindi-dubbed-thriller-movies">Thriller Hindi Dubbed</a></li>
        <li><a href="/best-hindi-dubbed-horror-movies">Horror Hindi Dubbed</a></li>
      </ul>
    </div>
    <div class="footer-col">
      <h4>Browse & Legal</h4>
      <ul>
        <li><a href="/movies">All Movies</a></li>
        <li><a href="/tv">TV Shows</a></li>
        <li><a href="/about">About Us</a></li>
        <li><a href="/contact">Contact</a></li>
        <li><a href="/privacy">Privacy Policy</a></li>
        <li><a href="/terms">Terms of Service</a></li>
        <li><a href="/dmca">DMCA</a></li>
      </ul>
    </div>
  </div>
  <div class="footer-bottom">
    <p class="site-disclaimer" style="font-size:12px;color:#9aa0a6;text-align:center;margin:12px 0;">
      MOVIE REDX uses third-party resources for movie information, images and trailers; all content belongs to its respective owners.<br>
      Streaming availability data provided by JustWatch.<br>
      We do not host or store any video files on our servers. For any copyright concern, please contact us via our <a href="/dmca">DMCA page</a>.
    </p>
    <div>&copy; 2026 MOVIE REDX. Entertainment &amp; Cinema Discovery Guide.</div>
    <div><a href="/about" style="color:#64748b">About</a> &bull; <a href="/privacy" style="color:#64748b">Privacy</a> &bull; <a href="/terms" style="color:#64748b">Terms</a> &bull; <a href="/sitemap.xml" style="color:#64748b">Sitemap</a></div>
  </div>
</footer>
<script>
function handleOttAlertSubmit(e) {
  e.preventDefault();
  const input = document.getElementById('ott-email-input');
  const msg = document.getElementById('ott-alert-msg');
  if (!input || !msg) return;
  fetch('/api/newsletter/subscribe', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: input.value })
  }).then(r => r.json()).then(data => {
    msg.style.display = 'block';
    if (data.success) {
      msg.style.color = '#10b981';
      msg.textContent = '✓ Subscribed! You will get alerts when new Hindi dubbed movies arrive on OTT.';
      input.value = '';
    } else {
      msg.style.color = '#ef4444';
      msg.textContent = data.error || 'Subscription failed. Please check your email.';
    }
  }).catch(() => {
    msg.style.display = 'block';
    msg.style.color = '#ef4444';
    msg.textContent = 'Network error. Please try again later.';
  });
}
</script>
<script src="/js/app.js" defer></script>
</body></html>`;
}

function posterCard(item, mediaType) {
  const title = escHtml(item.title || item.name || 'Movie');
  const isTv = mediaType === 'tv' || (!mediaType && !item.title);
  const slug = slugify(item.title || item.name);
  const url = `/${isTv ? 'tv' : 'movie'}/${item.id}-${slug}`;
  const posterPath = item.poster_path;
  const posterSrc = posterPath ? `https://image.tmdb.org/t/p/w342${posterPath}` : '/icon-192.png';
  const srcSet = posterPath ? `srcset="https://image.tmdb.org/t/p/w185${posterPath} 185w, https://image.tmdb.org/t/p/w342${posterPath} 342w, https://image.tmdb.org/t/p/w500${posterPath} 500w" sizes="(max-width: 600px) 160px, 200px"` : '';
  const year = (item.release_date || item.first_air_date || '').split('-')[0] || '';
  const rating = (item.vote_average || 0).toFixed(1);
  return `<a href="${url}" class="movie-card" style="display:flex;flex-direction:column;text-decoration:none;" title="${title}">
    <div class="card-poster-wrap" style="position:relative;">
      <img src="${escHtml(posterSrc)}" ${srcSet} alt="${title} ${escHtml(year)} poster" class="card-poster-img" loading="lazy" decoding="async" width="200" height="300">
      <span class="card-rating-badge">★ ${rating}</span>
      <span class="card-type-badge">${isTv ? 'TV' : 'HD'}</span>
    </div>
    <div class="movie-card-info">
      <div class="movie-card-title">${title}</div>
      <div class="movie-card-meta"><span>${escHtml(year)}</span></div>
    </div>
  </a>`;
}

function breadcrumbJsonLd(items) {
  return `<script type="application/ld+json">${JSON.stringify({
    '@context': 'https://schema.org',
    '@type': 'BreadcrumbList',
    itemListElement: items.map((it, i) => ({
      '@type': 'ListItem',
      position: i + 1,
      name: it.name,
      item: it.url
    }))
  })}</script>`;
}

function paginationHtml(currentPage, totalPages, baseUrl) {
  const prevPage = currentPage - 1;
  const nextPage = currentPage + 1;
  let html = '<nav class="pagination-bar" aria-label="Pages">';
  if (prevPage >= 1) {
    html += `<a href="${baseUrl}?page=${prevPage}" class="page-btn" rel="prev">← Prev</a>`;
  }
  const pageNums = '<span class="page-numbers">';
  html += pageNums;
  const range = [];
  for (let p = Math.max(1, currentPage - 2); p <= Math.min(totalPages, currentPage + 2); p++) range.push(p);
  if (range[0] > 1) html += `<a href="${baseUrl}?page=1" class="page-num">1</a><span class="page-ellipsis">…</span>`;
  range.forEach(p => {
    html += p === currentPage
      ? `<span class="page-num active" aria-current="page">${p}</span>`
      : `<a href="${baseUrl}?page=${p}" class="page-num">${p}</a>`;
  });
  if (range[range.length - 1] < totalPages) html += `<span class="page-ellipsis">…</span><a href="${baseUrl}?page=${totalPages}" class="page-num">${totalPages}</a>`;
  html += '</span>';
  if (nextPage <= totalPages) {
    html += `<a href="${baseUrl}?page=${nextPage}" class="page-btn" rel="next">Next →</a>`;
  }
  html += '</nav>';
  return html;
}

// ─── SSR: /movie/:idSlug ──────────────────────────────────────────────────────
app.get('/movie/:idSlug', async (req, res) => {
  const match = req.params.idSlug.match(/^(\d+)/);
  if (!match) return res.redirect(301, '/movies');
  const tmdbId = match[1];
  const langHint = req.query.lang === 'hi' ? 'Hindi Dubbed' : '';

  try {
    const [details, credits, videos, similar, recommendations, providers] = await Promise.all([
      fetchTmdb(`/movie/${tmdbId}`),
      fetchTmdb(`/movie/${tmdbId}/credits`).catch(() => ({ cast: [], crew: [] })),
      fetchTmdb(`/movie/${tmdbId}/videos`).catch(() => ({ results: [] })),
      fetchTmdb(`/movie/${tmdbId}/similar`).catch(() => ({ results: [] })),
      fetchTmdb(`/movie/${tmdbId}/recommendations`).catch(() => ({ results: [] })),
      fetchTmdb(`/movie/${tmdbId}/watch/providers`).catch(() => ({ results: {} }))
    ]);

    if (!details || details._notFound || !details.id) {
      return res.status(404).send(render404());
    }

    const title = details.title || 'Unknown Movie';
    const year = (details.release_date || '').split('-')[0] || '';
    const slug = slugify(title);
    const canonical = `${SITE_URL}/movie/${tmdbId}-${slug}`;
    const posterUrl = details.poster_path ? `https://image.tmdb.org/t/p/w500${details.poster_path}` : null;
    const backdropUrl = details.backdrop_path ? `https://image.tmdb.org/t/p/w1280${details.backdrop_path}` : null;
    const overview = details.overview || '';
    const rating = (details.vote_average || 0).toFixed(1);
    const runtime = details.runtime ? `${Math.floor(details.runtime / 60)}h ${details.runtime % 60}m` : '';
    const genres = (details.genres || []);
    const genreNames = genres.map(g => g.name).join(', ');
    const director = (credits.crew || []).find(c => c.job === 'Director');
    const cast = (credits.cast || []).slice(0, 10);
    const starNames = cast.slice(0, 3).map(c => c.name).join(', ');
    const trailer = (videos.results || []).find(v => v.site === 'YouTube' && (v.type === 'Trailer' || v.type === 'Teaser'));
    const similarItems = (similar.results || []).slice(0, 6);
    const recItems = (recommendations.results || []).slice(0, 6);
    const providerIN = (providers.results || {}).IN || {};
    const watchProvidersIN = [...(providerIN.flatrate || []), ...(providerIN.rent || []), ...(providerIN.buy || [])];
    const uniqueProvidersIN = Array.from(new Map(watchProvidersIN.map(p => [p.provider_id, p])).values());
    const providerLink = providerIN.link || null;
    const isHindiOriginal = details.original_language === 'hi';
    const isHindiDubbedPossible = isHindiOriginal || ['en', 'te', 'ta', 'ml', 'kn', 'ko', 'ja'].includes(details.original_language);

    // Exact Title Pattern: "{Title} ({Year}) – Cast, Trailer, Where to Watch in India | MOVIE REDX"
    const pageTitle = `${title}${year ? ' (' + year + ')' : ''} – Cast, Trailer, Where to Watch in India | MOVIE REDX`;

    // Unique Meta Description (150-160 chars)
    let metaDesc = `${title}${year ? ' (' + year + ')' : ''}: ${genreNames || 'Cinema'} film`;
    if (director) metaDesc += `, directed by ${director.name}`;
    if (starNames) metaDesc += `, starring ${starNames}`;
    metaDesc += isHindiDubbedPossible ? '. Available with Hindi dubbed options in India.' : '. Find where to watch in India on MOVIE REDX.';
    metaDesc = truncate(metaDesc, 160);

    // FAQ Generation
    const providerNamesList = uniqueProvidersIN.map(p => p.provider_name).join(', ');
    const faqHindiAnswer = isHindiOriginal
      ? `Yes, ${title} is an original Hindi language movie.`
      : `Yes, ${title} is widely distributed with Hindi dubbed audio and Hindi subtitles across popular OTT platforms and digital stores in India.`;
    const faqWatchAnswer = providerNamesList
      ? `You can watch ${title} in India on ${providerNamesList} (subject to active subscriptions or digital rent/purchase).`
      : `Streaming availability for ${title} in India is regularly updated. Check leading services like Netflix, Amazon Prime Video, Disney+ Hotstar, or YouTube Movies.`;
    const faqCastAnswer = starNames
      ? `${title} stars ${starNames}${director ? ` and is directed by ${director.name}` : ''}.`
      : `The film features an ensemble cast directed by ${director ? director.name : 'acclaimed filmmakers'}.`;
    const faqReleaseAnswer = `${title} was officially released ${details.release_date || (year ? 'in ' + year : 'recently')}${runtime ? ` with an official runtime of ${runtime}` : ''}.`;

    const faqJsonLd = {
      '@context': 'https://schema.org',
      '@type': 'FAQPage',
      'mainEntity': [
        {
          '@type': 'Question',
          'name': `Is ${title} available in Hindi?`,
          'acceptedAnswer': { '@type': 'Answer', 'text': faqHindiAnswer }
        },
        {
          '@type': 'Question',
          'name': `Where can I watch ${title} in India?`,
          'acceptedAnswer': { '@type': 'Answer', 'text': faqWatchAnswer }
        },
        {
          '@type': 'Question',
          'name': `Who stars in ${title}?`,
          'acceptedAnswer': { '@type': 'Answer', 'text': faqCastAnswer }
        },
        {
          '@type': 'Question',
          'name': `What is the release date of ${title}?`,
          'acceptedAnswer': { '@type': 'Answer', 'text': faqReleaseAnswer }
        }
      ]
    };

    const movieJsonLd = {
      '@context': 'https://schema.org',
      '@type': 'Movie',
      name: title,
      url: canonical,
      datePublished: details.release_date || undefined,
      description: overview || undefined,
      image: posterUrl || undefined,
      genre: genres.map(g => g.name),
      director: director ? { '@type': 'Person', name: director.name } : undefined,
      actor: cast.slice(0, 5).map(c => ({ '@type': 'Person', name: c.name })),
      aggregateRating: details.vote_count > 10 ? {
        '@type': 'AggregateRating',
        ratingValue: rating,
        ratingCount: details.vote_count,
        bestRating: '10',
        worstRating: '0'
      } : undefined,
      trailer: trailer ? {
        '@type': 'VideoObject',
        name: `${title} — Official Trailer`,
        embedUrl: `https://www.youtube.com/embed/${trailer.key}`,
        thumbnailUrl: `https://img.youtube.com/vi/${trailer.key}/maxresdefault.jpg`
      } : undefined
    };

    const breadcrumb = breadcrumbJsonLd([
      { name: 'Home', url: SITE_URL + '/' },
      { name: 'Movies', url: SITE_URL + '/movies' },
      { name: title, url: canonical }
    ]);

    let html = sharedHead({
      title: pageTitle,
      desc: metaDesc,
      canonical,
      ogImage: backdropUrl || posterUrl,
      preloadImage: posterUrl,
      noindex: !overview,
      jsonld: `<script type="application/ld+json">${JSON.stringify(movieJsonLd)}</script>` +
              `<script type="application/ld+json">${JSON.stringify(faqJsonLd)}</script>` +
              breadcrumb
    });
    html += sharedNav();
    html += `
<main itemscope itemtype="https://schema.org/Movie">
  <div class="detail-hero-box">
    <div class="detail-poster-wrap">
      ${posterUrl ? `<img src="${escHtml(posterUrl)}" alt="${escHtml(title)} movie poster" width="240" height="360" class="detail-poster" itemprop="image" fetchpriority="high">` : '<div style="width:240px;height:360px;background:#1a2744;border-radius:16px;"></div>'}
    </div>
    <div class="detail-info-wrap">
      <h1 class="detail-title" itemprop="name">${escHtml(title)}${year ? ` <span class="detail-year">(${escHtml(year)})</span>` : ''}</h1>
      ${details.tagline ? `<p class="detail-tagline">"${escHtml(details.tagline)}"</p>` : ''}
      <div class="detail-badges">
        <span class="badge-item badge-rating">★ ${escHtml(rating)}</span>
        ${runtime ? `<span class="badge-item">${escHtml(runtime)}</span>` : ''}
        ${year ? `<span class="badge-item">${escHtml(year)}</span>` : ''}
        <span class="badge-item badge-lang">${isHindiOriginal ? 'Hindi' : 'Hindi Dubbed Available'}</span>
      </div>
      ${genres.length ? `<div class="detail-genres">${genres.map(g => `<a href="/genre/${slugify(g.name)}" class="genre-pill">${escHtml(g.name)}</a>`).join('')}</div>` : ''}
      <div class="detail-cta-wrap">
        <a href="/watch.html?tmdb=${tmdbId}${langHint ? '&lang=hi' : ''}" class="btn-play-hero btn-watch-now-cta" onclick="if(window.trackRedxEvent) window.trackRedxEvent('watch_now_click', { movie: '${escHtml(title)}' });">
          ▶ Watch Now
        </a>
      </div>
      ${director ? `<p class="detail-director"><strong>Director:</strong> <span itemprop="director" itemscope itemtype="https://schema.org/Person"><span itemprop="name">${escHtml(director.name)}</span></span></p>` : ''}
      ${overview ? `<p class="detail-synopsis" itemprop="description">${escHtml(overview)}</p>` : ''}

      <!-- SOCIAL SHARE BAR -->
      <div class="detail-share-bar" style="display:flex;align-items:center;flex-wrap:wrap;gap:8px;margin-top:14px;">
        <span style="color:#94a3b8;font-size:0.85rem;font-weight:600;">Share:</span>
        <a href="https://api.whatsapp.com/send?text=${encodeURIComponent(title + ' - Where to Watch & Trailer: ' + canonical)}" target="_blank" rel="noopener nofollow" class="share-pill share-wa" title="Share on WhatsApp">💬 WhatsApp</a>
        <a href="https://t.me/share/url?url=${encodeURIComponent(canonical)}&text=${encodeURIComponent(title + ' on MOVIE REDX')}" target="_blank" rel="noopener nofollow" class="share-pill share-tg" title="Share on Telegram">✈ Telegram</a>
        <a href="https://twitter.com/intent/tweet?url=${encodeURIComponent(canonical)}&text=${encodeURIComponent('Check out ' + title + ' on MOVIE REDX:')}" target="_blank" rel="noopener nofollow" class="share-pill share-x" title="Share on X">𝕏 Share</a>
        <button type="button" class="share-pill share-copy" onclick="navigator.clipboard.writeText('${canonical}').then(() => alert('Link copied to clipboard!'))" title="Copy Link">🔗 Copy Link</button>
      </div>
    </div>
  </div>

  <!-- WHERE TO WATCH IN INDIA -->
  <section style="margin:0 auto 36px;max-width:1200px;padding:0 20px;" aria-label="Where to Watch in India">
    <h2 style="font-size:1.35rem;font-weight:800;color:#fff;margin-bottom:12px;">Where to Watch in India</h2>
    ${uniqueProvidersIN.length ? `
    <div style="display:flex;flex-wrap:wrap;gap:12px;align-items:center;">
      ${uniqueProvidersIN.map(p => `
      <div style="display:flex;align-items:center;gap:8px;background:rgba(255,255,255,.06);border:1px solid rgba(255,255,255,.1);border-radius:12px;padding:8px 16px;">
        ${p.logo_path ? `<img src="https://image.tmdb.org/t/p/original${p.logo_path}" alt="${escHtml(p.provider_name)} logo" width="36" height="36" loading="lazy" style="border-radius:8px;">` : ''}
        <span style="color:#fff;font-weight:600;">${escHtml(p.provider_name)}</span>
      </div>`).join('')}
    </div>` : `<p style="color:#94a3b8;font-size:0.95rem;">Streaming availability for India is regularly refreshed. Check back shortly or explore digital rental options.</p>`}
    <p style="font-size:0.75rem;color:#64748b;margin-top:10px;">Streaming availability data by JustWatch</p>
    ${providerLink ? `<p style="margin-top:8px;"><a href="${escHtml(providerLink)}" target="_blank" rel="nofollow noopener" style="color:#00d2ff;font-size:0.85rem;">View official JustWatch listing →</a></p>` : ''}
  </section>

  ${cast.length ? `
  <section style="margin:0 auto 36px;max-width:1200px;padding:0 20px;" aria-label="Cast">
    <h2 style="font-size:1.35rem;font-weight:800;color:#fff;margin-bottom:16px;">Top Cast</h2>
    <div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(110px,1fr));gap:14px;">
      ${cast.map(person => `
      <div style="text-align:center;" itemprop="actor" itemscope itemtype="https://schema.org/Person">
        <img src="${person.profile_path ? `https://image.tmdb.org/t/p/w185${person.profile_path}` : 'https://images.unsplash.com/photo-1534528741775-53994a69daeb?w=150'}" alt="${escHtml(person.name)}" width="110" height="165" loading="lazy" style="border-radius:12px;width:100%;height:auto;object-fit:cover;">
        <p style="color:#fff;font-size:.8rem;font-weight:700;margin:6px 0 2px;" itemprop="name">${escHtml(person.name)}</p>
        <p style="color:#64748b;font-size:.72rem;">${escHtml(person.character || '')}</p>
      </div>`).join('')}
    </div>
  </section>` : ''}

  ${trailer ? `
  <section style="margin:0 auto 36px;max-width:1200px;padding:0 20px;" aria-label="Official Trailer">
    <h2 style="font-size:1.35rem;font-weight:800;color:#fff;margin-bottom:16px;">Official Trailer</h2>
    <div style="position:relative;aspect-ratio:16/9;background:#000;border-radius:16px;overflow:hidden;max-width:960px;">
      <iframe src="https://www.youtube-nocookie.com/embed/${escHtml(trailer.key)}?rel=0&modestbranding=1" title="${escHtml(title)} — Official Trailer" loading="lazy" allowfullscreen style="width:100%;height:100%;border:none;" allow="encrypted-media"></iframe>
    </div>
  </section>` : ''}

  <!-- FAQ SECTION -->
  <section style="margin:0 auto 36px;max-width:1200px;padding:0 20px;" aria-label="Frequently Asked Questions">
    <h2 style="font-size:1.35rem;font-weight:800;color:#fff;margin-bottom:16px;">Frequently Asked Questions</h2>
    <div style="display:flex;flex-direction:column;gap:12px;">
      <details style="background:rgba(255,255,255,0.04);border:1px solid rgba(255,255,255,0.08);border-radius:12px;padding:12px 18px;" open>
        <summary style="font-weight:700;color:#fff;cursor:pointer;font-size:0.95rem;">Is ${escHtml(title)} available in Hindi?</summary>
        <p style="color:#94a3b8;font-size:0.9rem;line-height:1.6;margin-top:8px;">${escHtml(faqHindiAnswer)}</p>
      </details>
      <details style="background:rgba(255,255,255,0.04);border:1px solid rgba(255,255,255,0.08);border-radius:12px;padding:12px 18px;">
        <summary style="font-weight:700;color:#fff;cursor:pointer;font-size:0.95rem;">Where can I watch ${escHtml(title)} in India?</summary>
        <p style="color:#94a3b8;font-size:0.9rem;line-height:1.6;margin-top:8px;">${escHtml(faqWatchAnswer)}</p>
      </details>
      <details style="background:rgba(255,255,255,0.04);border:1px solid rgba(255,255,255,0.08);border-radius:12px;padding:12px 18px;">
        <summary style="font-weight:700;color:#fff;cursor:pointer;font-size:0.95rem;">Who stars in ${escHtml(title)}?</summary>
        <p style="color:#94a3b8;font-size:0.9rem;line-height:1.6;margin-top:8px;">${escHtml(faqCastAnswer)}</p>
      </details>
      <details style="background:rgba(255,255,255,0.04);border:1px solid rgba(255,255,255,0.08);border-radius:12px;padding:12px 18px;">
        <summary style="font-weight:700;color:#fff;cursor:pointer;font-size:0.95rem;">What is the release date and runtime of ${escHtml(title)}?</summary>
        <p style="color:#94a3b8;font-size:0.9rem;line-height:1.6;margin-top:8px;">${escHtml(faqReleaseAnswer)}</p>
      </details>
    </div>
  </section>

  <!-- INTERNAL LINKING EXPLORE SECTION -->
  <section style="margin:0 auto 36px;max-width:1200px;padding:0 20px;" aria-label="Explore Related Categories">
    <h2 style="font-size:1.35rem;font-weight:800;color:#fff;margin-bottom:14px;">Explore Related Cinema</h2>
    <div style="display:flex;flex-wrap:wrap;gap:8px;">
      ${genres.map(g => `<a href="/genre/${slugify(g.name)}" class="genre-pill" style="padding:6px 16px;">Best ${escHtml(g.name)} Movies</a>`).join('')}
      ${year ? `<a href="/movies/${year}" class="genre-pill" style="padding:6px 16px;">Movies Released in ${year}</a>` : ''}
      <a href="/hindi-dubbed-movies" class="genre-pill" style="padding:6px 16px;">Hindi Dubbed Movies</a>
      <a href="/hindi-dubbed-south-movies" class="genre-pill" style="padding:6px 16px;">South Indian Hindi Dubbed</a>
      <a href="/hindi-dubbed-hollywood-movies" class="genre-pill" style="padding:6px 16px;">Hollywood Hindi Dubbed</a>
      <a href="/new-ott-releases-this-week" class="genre-pill" style="padding:6px 16px;">New OTT Releases</a>
    </div>
  </section>

  ${recItems.length ? `
  <section style="margin:0 auto 36px;max-width:1200px;padding:0 20px;" aria-label="Recommended For You">
    <h2 style="font-size:1.35rem;font-weight:800;color:#fff;margin-bottom:16px;">Recommended For You</h2>
    <div class="movies-grid">${recItems.map(m => posterCard(m, 'movie')).join('')}</div>
  </section>` : ''}

  ${similarItems.length ? `
  <section style="margin:0 auto 36px;max-width:1200px;padding:0 20px;" aria-label="More Like This">
    <h2 style="font-size:1.35rem;font-weight:800;color:#fff;margin-bottom:16px;">More Like This</h2>
    <div class="movies-grid">${similarItems.map(m => posterCard(m, 'movie')).join('')}</div>
  </section>` : ''}

  <!-- OTT ALERT NEWSLETTER CARD -->
  <section style="margin:0 auto 40px;max-width:1200px;padding:0 20px;">
    <div style="background:linear-gradient(135deg,rgba(229,9,20,0.12),rgba(0,210,255,0.08));border:1px solid rgba(229,9,20,0.25);border-radius:16px;padding:26px 20px;text-align:center;">
      <h3 style="color:#fff;font-size:1.2rem;font-weight:800;margin-bottom:6px;">🔔 Get OTT Release Alerts</h3>
      <p style="color:#94a3b8;font-size:0.9rem;margin-bottom:14px;max-width:540px;margin-left:auto;margin-right:auto;">
        Get notified by email when new Hindi dubbed and blockbuster movies release on OTT platforms in India.
      </p>
      <form id="ott-alert-form" style="display:flex;flex-wrap:wrap;gap:8px;justify-content:center;max-width:440px;margin:0 auto;" onsubmit="handleOttAlertSubmit(event)">
        <input type="email" id="ott-email-input" placeholder="Enter your email address" required style="flex:1;min-width:220px;padding:10px 16px;background:rgba(0,0,0,0.5);border:1px solid rgba(255,255,255,0.2);border-radius:50px;color:#fff;font-size:0.9rem;outline:none;">
        <button type="submit" style="padding:10px 22px;border-radius:50px;background:linear-gradient(135deg,#e50914,#ff1e27);color:#fff;border:none;font-weight:700;font-size:0.9rem;cursor:pointer;">Subscribe</button>
      </form>
      <p id="ott-alert-msg" style="display:none;font-size:0.85rem;margin-top:10px;"></p>
      <p style="font-size:0.72rem;color:#64748b;margin-top:8px;">No spam. Unsubscribe anytime. See our <a href="/privacy" style="color:#94a3b8;">Privacy Policy</a>.</p>
    </div>
  </section>
</main>`;
    html += sharedFooter();

    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'public, max-age=3600, s-maxage=86400');
    res.send(html);
  } catch (err) {
    console.error('[SSR /movie] Error:', err.message);
    res.status(500).send(render500());
  }
});

// ─── SSR: /tv/:idSlug ─────────────────────────────────────────────────────────
app.get('/tv/:idSlug', async (req, res) => {
  const match = req.params.idSlug.match(/^(\d+)/);
  if (!match) return res.redirect(301, '/tv');
  const tmdbId = match[1];

  try {
    const [details, credits, videos, similar, recommendations, providers] = await Promise.all([
      fetchTmdb(`/tv/${tmdbId}`),
      fetchTmdb(`/tv/${tmdbId}/credits`).catch(() => ({ cast: [], crew: [] })),
      fetchTmdb(`/tv/${tmdbId}/videos`).catch(() => ({ results: [] })),
      fetchTmdb(`/tv/${tmdbId}/similar`).catch(() => ({ results: [] })),
      fetchTmdb(`/tv/${tmdbId}/recommendations`).catch(() => ({ results: [] })),
      fetchTmdb(`/tv/${tmdbId}/watch/providers`).catch(() => ({ results: {} }))
    ]);

    if (!details || details._notFound || !details.id) {
      return res.status(404).send(render404());
    }

    const title = details.name || 'Unknown Series';
    const year = (details.first_air_date || '').split('-')[0] || '';
    const slug = slugify(title);
    const canonical = `${SITE_URL}/tv/${tmdbId}-${slug}`;
    const posterUrl = details.poster_path ? `https://image.tmdb.org/t/p/w500${details.poster_path}` : null;
    const backdropUrl = details.backdrop_path ? `https://image.tmdb.org/t/p/w1280${details.backdrop_path}` : null;
    const overview = details.overview || '';
    const rating = (details.vote_average || 0).toFixed(1);
    const seasonsCount = details.number_of_seasons || 1;
    const episodesCount = details.number_of_episodes || 0;
    const genres = (details.genres || []);
    const genreNames = genres.map(g => g.name).join(', ');
    const cast = (credits.cast || []).slice(0, 10);
    const starNames = cast.slice(0, 3).map(c => c.name).join(', ');
    const trailer = (videos.results || []).find(v => v.site === 'YouTube' && (v.type === 'Trailer' || v.type === 'Teaser'));
    const similarItems = (similar.results || []).slice(0, 6);
    const recItems = (recommendations.results || []).slice(0, 6);
    const providerIN = (providers.results || {}).IN || {};
    const watchProvidersIN = [...(providerIN.flatrate || []), ...(providerIN.rent || []), ...(providerIN.buy || [])];
    const uniqueProvidersIN = Array.from(new Map(watchProvidersIN.map(p => [p.provider_id, p])).values());
    const providerLink = providerIN.link || null;
    const isHindiOriginal = details.original_language === 'hi';

    // Exact Title Pattern: "{Title} ({Year}) – Cast, Trailer, Where to Watch in India | MOVIE REDX"
    const pageTitle = `${title}${year ? ' (' + year + ')' : ''} – Cast, Trailer, Where to Watch in India | MOVIE REDX`;

    // Unique Meta Description (150-160 chars)
    let metaDesc = `${title}${year ? ' (' + year + ')' : ''}: ${genreNames || 'TV Series'} with ${seasonsCount} season${seasonsCount > 1 ? 's' : ''}`;
    if (starNames) metaDesc += `, starring ${starNames}`;
    metaDesc += '. Check trailers, episodes, and where to stream in India on MOVIE REDX.';
    metaDesc = truncate(metaDesc, 160);

    // FAQ Generation
    const providerNamesList = uniqueProvidersIN.map(p => p.provider_name).join(', ');
    const faqHindiAnswer = isHindiOriginal
      ? `Yes, ${title} is an original Hindi web series.`
      : `Yes, ${title} is available with Hindi dubbed audio or Hindi subtitles on major Indian streaming services.`;
    const faqWatchAnswer = providerNamesList
      ? `You can stream ${title} in India on ${providerNamesList}.`
      : `Streaming rights in India are active across platforms like Netflix, Prime Video, JioCinema, and Disney+ Hotstar.`;
    const faqCastAnswer = starNames
      ? `${title} stars ${starNames}.`
      : `The series features a stellar ensemble cast.`;
    const faqReleaseAnswer = `${title} first aired ${details.first_air_date || (year ? 'in ' + year : 'recently')} with ${seasonsCount} season${seasonsCount > 1 ? 's' : ''} and ${episodesCount} episodes.`;

    const faqJsonLd = {
      '@context': 'https://schema.org',
      '@type': 'FAQPage',
      'mainEntity': [
        {
          '@type': 'Question',
          'name': `Is ${title} available in Hindi?`,
          'acceptedAnswer': { '@type': 'Answer', 'text': faqHindiAnswer }
        },
        {
          '@type': 'Question',
          'name': `Where can I watch ${title} in India?`,
          'acceptedAnswer': { '@type': 'Answer', 'text': faqWatchAnswer }
        },
        {
          '@type': 'Question',
          'name': `Who stars in ${title}?`,
          'acceptedAnswer': { '@type': 'Answer', 'text': faqCastAnswer }
        },
        {
          '@type': 'Question',
          'name': `What is the release date and seasons count of ${title}?`,
          'acceptedAnswer': { '@type': 'Answer', 'text': faqReleaseAnswer }
        }
      ]
    };

    const tvJsonLd = {
      '@context': 'https://schema.org',
      '@type': 'TVSeries',
      name: title,
      url: canonical,
      startDate: details.first_air_date || undefined,
      description: overview || undefined,
      image: posterUrl || undefined,
      genre: genres.map(g => g.name),
      actor: cast.slice(0, 5).map(c => ({ '@type': 'Person', name: c.name })),
      numberOfSeasons: seasonsCount,
      numberOfEpisodes: episodesCount,
      aggregateRating: details.vote_count > 10 ? {
        '@type': 'AggregateRating',
        ratingValue: rating,
        ratingCount: details.vote_count,
        bestRating: '10',
        worstRating: '0'
      } : undefined
    };

    const breadcrumb = breadcrumbJsonLd([
      { name: 'Home', url: SITE_URL + '/' },
      { name: 'TV Shows', url: SITE_URL + '/tv' },
      { name: title, url: canonical }
    ]);

    let html = sharedHead({
      title: pageTitle,
      desc: metaDesc,
      canonical,
      ogImage: backdropUrl || posterUrl,
      preloadImage: posterUrl,
      noindex: !overview,
      jsonld: `<script type="application/ld+json">${JSON.stringify(tvJsonLd)}</script>` +
              `<script type="application/ld+json">${JSON.stringify(faqJsonLd)}</script>` +
              breadcrumb
    });
    html += sharedNav();
    html += `
<main itemscope itemtype="https://schema.org/TVSeries">
  <div class="detail-hero-box">
    <div class="detail-poster-wrap">
      ${posterUrl ? `<img src="${escHtml(posterUrl)}" alt="${escHtml(title)} poster" width="240" height="360" class="detail-poster" itemprop="image" fetchpriority="high">` : '<div style="width:240px;height:360px;background:#1a2744;border-radius:16px;"></div>'}
    </div>
    <div class="detail-info-wrap">
      <h1 class="detail-title" itemprop="name">${escHtml(title)}${year ? ` <span class="detail-year">(${escHtml(year)})</span>` : ''}</h1>
      ${details.tagline ? `<p class="detail-tagline">"${escHtml(details.tagline)}"</p>` : ''}
      <div class="detail-badges">
        <span class="badge-item badge-rating">★ ${escHtml(rating)}</span>
        <span class="badge-item">${seasonsCount} Season${seasonsCount > 1 ? 's' : ''}</span>
        ${episodesCount ? `<span class="badge-item">${episodesCount} Episodes</span>` : ''}
        ${year ? `<span class="badge-item">${escHtml(year)}</span>` : ''}
        <span class="badge-item badge-lang">${isHindiOriginal ? 'Hindi' : 'Hindi Dubbed Available'}</span>
      </div>
      ${genres.length ? `<div class="detail-genres">${genres.map(g => `<a href="/genre/${slugify(g.name)}" class="genre-pill">${escHtml(g.name)}</a>`).join('')}</div>` : ''}
      <div class="detail-cta-wrap">
        <a href="/watch.html?tmdb=${tmdbId}&type=tv" class="btn-play-hero btn-watch-now-cta" onclick="if(window.trackRedxEvent) window.trackRedxEvent('watch_now_click', { series: '${escHtml(title)}' });">
          ▶ Watch Episodes
        </a>
      </div>
      ${overview ? `<p class="detail-synopsis" itemprop="description">${escHtml(overview)}</p>` : ''}

      <!-- SOCIAL SHARE BAR -->
      <div class="detail-share-bar" style="display:flex;align-items:center;flex-wrap:wrap;gap:8px;margin-top:14px;">
        <span style="color:#94a3b8;font-size:0.85rem;font-weight:600;">Share:</span>
        <a href="https://api.whatsapp.com/send?text=${encodeURIComponent(title + ' - Where to Watch Series: ' + canonical)}" target="_blank" rel="noopener nofollow" class="share-pill share-wa" title="Share on WhatsApp">💬 WhatsApp</a>
        <a href="https://t.me/share/url?url=${encodeURIComponent(canonical)}&text=${encodeURIComponent(title + ' on MOVIE REDX')}" target="_blank" rel="noopener nofollow" class="share-pill share-tg" title="Share on Telegram">✈ Telegram</a>
        <a href="https://twitter.com/intent/tweet?url=${encodeURIComponent(canonical)}&text=${encodeURIComponent('Check out ' + title + ' on MOVIE REDX:')}" target="_blank" rel="noopener nofollow" class="share-pill share-x" title="Share on X">𝕏 Share</a>
        <button type="button" class="share-pill share-copy" onclick="navigator.clipboard.writeText('${canonical}').then(() => alert('Link copied to clipboard!'))" title="Copy Link">🔗 Copy Link</button>
      </div>
    </div>
  </div>

  <!-- WHERE TO WATCH IN INDIA -->
  <section style="margin:0 auto 36px;max-width:1200px;padding:0 20px;" aria-label="Where to Watch in India">
    <h2 style="font-size:1.35rem;font-weight:800;color:#fff;margin-bottom:12px;">Where to Watch in India</h2>
    ${uniqueProvidersIN.length ? `
    <div style="display:flex;flex-wrap:wrap;gap:12px;align-items:center;">
      ${uniqueProvidersIN.map(p => `
      <div style="display:flex;align-items:center;gap:8px;background:rgba(255,255,255,.06);border:1px solid rgba(255,255,255,.1);border-radius:12px;padding:8px 16px;">
        ${p.logo_path ? `<img src="https://image.tmdb.org/t/p/original${p.logo_path}" alt="${escHtml(p.provider_name)} logo" width="36" height="36" loading="lazy" style="border-radius:8px;">` : ''}
        <span style="color:#fff;font-weight:600;">${escHtml(p.provider_name)}</span>
      </div>`).join('')}
    </div>` : `<p style="color:#94a3b8;font-size:0.95rem;">Streaming availability for India is regularly updated. Check popular platforms like JioHotstar, Prime Video, or Netflix.</p>`}
    <p style="font-size:0.75rem;color:#64748b;margin-top:10px;">Streaming availability data by JustWatch</p>
    ${providerLink ? `<p style="margin-top:8px;"><a href="${escHtml(providerLink)}" target="_blank" rel="nofollow noopener" style="color:#00d2ff;font-size:0.85rem;">View official JustWatch listing →</a></p>` : ''}
  </section>

  ${cast.length ? `
  <section style="margin:0 auto 36px;max-width:1200px;padding:0 20px;" aria-label="Cast">
    <h2 style="font-size:1.35rem;font-weight:800;color:#fff;margin-bottom:16px;">Top Cast</h2>
    <div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(110px,1fr));gap:14px;">
      ${cast.map(person => `
      <div style="text-align:center;">
        <img src="${person.profile_path ? `https://image.tmdb.org/t/p/w185${person.profile_path}` : 'https://images.unsplash.com/photo-1534528741775-53994a69daeb?w=150'}" alt="${escHtml(person.name)}" width="110" height="165" loading="lazy" style="border-radius:12px;width:100%;height:auto;object-fit:cover;">
        <p style="color:#fff;font-size:.8rem;font-weight:700;margin:6px 0 2px;">${escHtml(person.name)}</p>
        <p style="color:#64748b;font-size:.72rem;">${escHtml(person.character || '')}</p>
      </div>`).join('')}
    </div>
  </section>` : ''}

  ${trailer ? `
  <section style="margin:0 auto 36px;max-width:1200px;padding:0 20px;" aria-label="Official Trailer">
    <h2 style="font-size:1.35rem;font-weight:800;color:#fff;margin-bottom:16px;">Official Trailer</h2>
    <div style="position:relative;aspect-ratio:16/9;background:#000;border-radius:16px;overflow:hidden;max-width:960px;">
      <iframe src="https://www.youtube-nocookie.com/embed/${escHtml(trailer.key)}?rel=0&modestbranding=1" title="${escHtml(title)} — Official Trailer" loading="lazy" allowfullscreen style="width:100%;height:100%;border:none;" allow="encrypted-media"></iframe>
    </div>
  </section>` : ''}

  <!-- FAQ SECTION -->
  <section style="margin:0 auto 36px;max-width:1200px;padding:0 20px;" aria-label="Frequently Asked Questions">
    <h2 style="font-size:1.35rem;font-weight:800;color:#fff;margin-bottom:16px;">Frequently Asked Questions</h2>
    <div style="display:flex;flex-direction:column;gap:12px;">
      <details style="background:rgba(255,255,255,0.04);border:1px solid rgba(255,255,255,0.08);border-radius:12px;padding:12px 18px;" open>
        <summary style="font-weight:700;color:#fff;cursor:pointer;font-size:0.95rem;">Is ${escHtml(title)} available in Hindi?</summary>
        <p style="color:#94a3b8;font-size:0.9rem;line-height:1.6;margin-top:8px;">${escHtml(faqHindiAnswer)}</p>
      </details>
      <details style="background:rgba(255,255,255,0.04);border:1px solid rgba(255,255,255,0.08);border-radius:12px;padding:12px 18px;">
        <summary style="font-weight:700;color:#fff;cursor:pointer;font-size:0.95rem;">Where can I watch ${escHtml(title)} in India?</summary>
        <p style="color:#94a3b8;font-size:0.9rem;line-height:1.6;margin-top:8px;">${escHtml(faqWatchAnswer)}</p>
      </details>
      <details style="background:rgba(255,255,255,0.04);border:1px solid rgba(255,255,255,0.08);border-radius:12px;padding:12px 18px;">
        <summary style="font-weight:700;color:#fff;cursor:pointer;font-size:0.95rem;">Who stars in ${escHtml(title)}?</summary>
        <p style="color:#94a3b8;font-size:0.9rem;line-height:1.6;margin-top:8px;">${escHtml(faqCastAnswer)}</p>
      </details>
      <details style="background:rgba(255,255,255,0.04);border:1px solid rgba(255,255,255,0.08);border-radius:12px;padding:12px 18px;">
        <summary style="font-weight:700;color:#fff;cursor:pointer;font-size:0.95rem;">What is the release date and seasons count of ${escHtml(title)}?</summary>
        <p style="color:#94a3b8;font-size:0.9rem;line-height:1.6;margin-top:8px;">${escHtml(faqReleaseAnswer)}</p>
      </details>
    </div>
  </section>

  <!-- INTERNAL LINKING EXPLORE SECTION -->
  <section style="margin:0 auto 36px;max-width:1200px;padding:0 20px;" aria-label="Explore Related Categories">
    <h2 style="font-size:1.35rem;font-weight:800;color:#fff;margin-bottom:14px;">Explore Related TV Shows</h2>
    <div style="display:flex;flex-wrap:wrap;gap:8px;">
      ${genres.map(g => `<a href="/genre/${slugify(g.name)}" class="genre-pill" style="padding:6px 16px;">Best ${escHtml(g.name)} Shows</a>`).join('')}
      <a href="/tv" class="genre-pill" style="padding:6px 16px;">Top TV Series</a>
      <a href="/hindi-dubbed-movies" class="genre-pill" style="padding:6px 16px;">Hindi Dubbed Catalog</a>
      <a href="/new-ott-releases-this-week" class="genre-pill" style="padding:6px 16px;">New OTT Releases</a>
    </div>
  </section>

  ${recItems.length ? `
  <section style="margin:0 auto 36px;max-width:1200px;padding:0 20px;" aria-label="Recommended For You">
    <h2 style="font-size:1.35rem;font-weight:800;color:#fff;margin-bottom:16px;">Recommended For You</h2>
    <div class="movies-grid">${recItems.map(m => posterCard(m, 'tv')).join('')}</div>
  </section>` : ''}

  ${similarItems.length ? `
  <section style="margin:0 auto 36px;max-width:1200px;padding:0 20px;" aria-label="More Like This">
    <h2 style="font-size:1.35rem;font-weight:800;color:#fff;margin-bottom:16px;">More Like This</h2>
    <div class="movies-grid">${similarItems.map(m => posterCard(m, 'tv')).join('')}</div>
  </section>` : ''}
</main>`;
    html += sharedFooter();

    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'public, max-age=3600, s-maxage=86400');
    res.send(html);
  } catch (err) {
    console.error('[SSR /tv] Error:', err.message);
    res.status(500).send(render500());
  }
});

// ─── Helper: render category page ─────────────────────────────────────────────
async function renderCategoryPage(req, res, { pageTitle, metaDesc, canonical, heading, subheading, breadcrumbs, noindex = false, tmdbEndpoint, tmdbParams = {}, mediaType = 'movie', currentPage = 1 }) {
  const hasFilter = req && req.query && Object.keys(req.query).some(k => k !== 'page');
  const params = { page: currentPage, ...tmdbParams };
  const data = await fetchTmdb(tmdbEndpoint, params);
  const items = (data.results || []);
  const totalPages = Math.min(data.total_pages || 1, 500);

  const breadcrumb = breadcrumbJsonLd(breadcrumbs);
  const ogImage = items[0]?.backdrop_path ? `https://image.tmdb.org/t/p/w780${items[0].backdrop_path}` : null;

  let html = sharedHead({
    title: truncate(pageTitle, 60),
    desc: truncate(metaDesc, 155),
    canonical,
    ogImage,
    noindex: Boolean(noindex || currentPage > 1 || hasFilter),
    jsonld: breadcrumb
  });
  html += sharedNav();
  html += `
<main style="max-width:1200px;margin:30px auto;padding:0 20px;">
  <h1 style="font-size:1.8rem;font-weight:900;color:#fff;margin-bottom:6px;">${escHtml(heading)}</h1>
  ${subheading ? `<p style="color:#94a3b8;margin-bottom:20px;">${escHtml(subheading)}</p>` : ''}
  <div class="movies-grid">${items.map(m => posterCard(m, mediaType)).join('')}</div>
  ${paginationHtml(currentPage, totalPages, canonical)}
</main>`;
  html += sharedFooter();

  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Cache-Control', 'public, max-age=1800, s-maxage=3600');
  res.send(html);
}

// ─── SSR: /movies ─────────────────────────────────────────────────────────────
app.get('/movies', async (req, res) => {
  const page = Math.max(1, parseInt(req.query.page) || 1);
  const canonical = `${SITE_URL}/movies`;
  try {
    await renderCategoryPage(req, res, {
      pageTitle: 'Popular Movies 2026 — Stream & Discover | MOVIE REDX',
      metaDesc: 'Explore the most popular movies of 2026. Find cast details, trailers, ratings, and where to stream each film on MOVIE REDX.',
      canonical,
      heading: 'Popular Movies',
      subheading: 'Browse the most-watched movies and discover cast, trailers, and streaming providers.',
      breadcrumbs: [{ name: 'Home', url: SITE_URL + '/' }, { name: 'Movies', url: canonical }],
      tmdbEndpoint: '/movie/popular',
      mediaType: 'movie',
      currentPage: page
    });
  } catch (err) {
    console.error('[SSR /movies]', err.message);
    res.status(500).send(render500());
  }
});

// ─── SSR: /tv ─────────────────────────────────────────────────────────────────
app.get('/tv', async (req, res) => {
  const page = Math.max(1, parseInt(req.query.page) || 1);
  const canonical = `${SITE_URL}/tv`;
  try {
    await renderCategoryPage(req, res, {
      pageTitle: 'Popular TV Shows & Web Series 2026 | MOVIE REDX',
      metaDesc: 'Discover the most popular TV shows and web series of 2026. Find episodes, cast, trailers, and streaming providers on MOVIE REDX.',
      canonical,
      heading: 'Popular TV Shows & Series',
      subheading: 'Discover trending TV shows — episodes, cast credits, trailers, and where to stream.',
      breadcrumbs: [{ name: 'Home', url: SITE_URL + '/' }, { name: 'TV Shows', url: canonical }],
      tmdbEndpoint: '/tv/popular',
      mediaType: 'tv',
      currentPage: page
    });
  } catch (err) {
    console.error('[SSR /tv]', err.message);
    res.status(500).send(render500());
  }
});

// ─── SSR: /top-rated ──────────────────────────────────────────────────────────
app.get('/top-rated', async (req, res) => {
  const page = Math.max(1, parseInt(req.query.page) || 1);
  const canonical = `${SITE_URL}/top-rated`;
  try {
    await renderCategoryPage(req, res, {
      pageTitle: 'Top Rated Movies of All Time | MOVIE REDX',
      metaDesc: 'Browse the highest-rated movies of all time, ranked by audience votes. Find trailers, cast, and streaming info on MOVIE REDX.',
      canonical,
      heading: 'Top Rated Movies',
      subheading: 'The highest-rated films of all time, as voted by millions of audience members worldwide.',
      breadcrumbs: [{ name: 'Home', url: SITE_URL + '/' }, { name: 'Top Rated', url: canonical }],
      tmdbEndpoint: '/movie/top_rated',
      mediaType: 'movie',
      currentPage: page
    });
  } catch (err) {
    console.error('[SSR /top-rated]', err.message);
    res.status(500).send(render500());
  }
});

// ─── SSR: /upcoming ───────────────────────────────────────────────────────────
app.get('/upcoming', async (req, res) => {
  const page = Math.max(1, parseInt(req.query.page) || 1);
  const canonical = `${SITE_URL}/upcoming`;
  try {
    await renderCategoryPage(req, res, {
      pageTitle: 'Upcoming Movie Releases 2026 | MOVIE REDX',
      metaDesc: 'Preview upcoming movie releases for 2026. Get trailers, cast details, and release dates for the most anticipated films.',
      canonical,
      heading: 'Upcoming Movie Releases',
      subheading: 'Preview the most anticipated upcoming films with trailers, cast, and release dates.',
      breadcrumbs: [{ name: 'Home', url: SITE_URL + '/' }, { name: 'Upcoming', url: canonical }],
      tmdbEndpoint: '/movie/upcoming',
      mediaType: 'movie',
      currentPage: page
    });
  } catch (err) {
    console.error('[SSR /upcoming]', err.message);
    res.status(500).send(render500());
  }
});

// ─── SSR: /hindi-dubbed ───────────────────────────────────────────────────────
app.get('/hindi-dubbed', async (req, res) => {
  const page = Math.max(1, parseInt(req.query.page) || 1);
  const canonical = `${SITE_URL}/hindi-dubbed`;
  try {
    await renderCategoryPage(req, res, {
      pageTitle: 'Hindi Cinema — Bollywood Movies 2026 | MOVIE REDX',
      metaDesc: 'Explore popular Bollywood and Hindi language films. Find cast, trailers, ratings, and streaming providers for Hindi cinema on MOVIE REDX.',
      canonical,
      heading: 'Hindi Cinema & Bollywood',
      subheading: 'Discover popular Bollywood films and Hindi cinema — cast credits, trailers, ratings, and streaming info.',
      breadcrumbs: [{ name: 'Home', url: SITE_URL + '/' }, { name: 'Hindi Cinema', url: canonical }],
      tmdbEndpoint: '/discover/movie',
      tmdbParams: { with_original_language: 'hi', sort_by: 'popularity.desc' },
      mediaType: 'movie',
      currentPage: page
    });
  } catch (err) {
    console.error('[SSR /hindi-dubbed]', err.message);
    res.status(500).send(render500());
  }
});

// ─── SSR: /genre/:slug ────────────────────────────────────────────────────────
app.get('/genre/:slug', async (req, res) => {
  const slug = req.params.slug;
  const genreId = genreSlugToId(slug);
  const genreName = genreNameBySlug(slug);
  const page = Math.max(1, parseInt(req.query.page) || 1);
  const canonical = `${SITE_URL}/genre/${slug}`;

  if (!genreId) {
    return res.status(404).send(render404());
  }

  try {
    await renderCategoryPage(req, res, {
      pageTitle: `${genreName} Movies 2026 — Cast & Streaming Info | MOVIE REDX`,
      metaDesc: `Discover the best ${genreName} movies. Find cast credits, trailers, ratings, and where to stream each film on MOVIE REDX.`,
      canonical,
      heading: `${genreName} Movies`,
      subheading: `Browse popular ${genreName} films — cast, trailers, ratings, and streaming info.`,
      breadcrumbs: [
        { name: 'Home', url: SITE_URL + '/' },
        { name: 'Movies', url: SITE_URL + '/movies' },
        { name: genreName, url: canonical }
      ],
      tmdbEndpoint: '/discover/movie',
      tmdbParams: { with_genres: genreId, sort_by: 'popularity.desc' },
      mediaType: 'movie',
      currentPage: page
    });
  } catch (err) {
    console.error(`[SSR /genre/${slug}]`, err.message);
    res.status(500).send(render500());
  }
});


// ─── SEO Landing Pages ────────────────────────────────────────────────────────

// /hindi-dubbed-movies (all Hindi dubbed movies — broad discover)
app.get('/hindi-dubbed-movies', async (req, res) => {
  const page = Math.max(1, parseInt(req.query.page) || 1);
  const canonical = `${SITE_URL}/hindi-dubbed-movies`;
  try {
    await renderCategoryPage(req, res, {
      pageTitle: 'Hindi Dubbed Movies 2026 — Watch Hindi Dubbed Films Online | MOVIE REDX',
      metaDesc: 'Discover the best Hindi dubbed movies from Hollywood, South Indian, and international cinema. Find trailers, cast, and where to stream Hindi dubbed films in India.',
      canonical,
      heading: 'Hindi Dubbed Movies',
      subheading: 'Explore a massive library of Hindi dubbed movies from Hollywood, South Indian cinema, and international releases — all available to watch on leading Indian OTT platforms.',
      breadcrumbs: [{ name: 'Home', url: SITE_URL + '/' }, { name: 'Hindi Dubbed Movies', url: canonical }],
      tmdbEndpoint: '/discover/movie',
      tmdbParams: { with_original_language: 'hi', sort_by: 'popularity.desc', watch_region: 'IN' },
      mediaType: 'movie',
      currentPage: page
    });
  } catch (err) { console.error('[SSR /hindi-dubbed-movies]', err.message); res.status(500).send(render500()); }
});

// /hindi-dubbed-south-movies
app.get('/hindi-dubbed-south-movies', async (req, res) => {
  const page = Math.max(1, parseInt(req.query.page) || 1);
  const canonical = `${SITE_URL}/hindi-dubbed-south-movies`;
  try {
    await renderCategoryPage(req, res, {
      pageTitle: 'South Indian Hindi Dubbed Movies — Telugu, Tamil, Malayalam | MOVIE REDX',
      metaDesc: 'Watch the best South Indian movies in Hindi dubbed — Tamil, Telugu, Malayalam, and Kannada blockbusters. Find cast, trailers, and OTT streaming options in India.',
      canonical,
      heading: 'South Indian Hindi Dubbed Movies',
      subheading: 'The finest Telugu, Tamil, Malayalam, and Kannada blockbusters dubbed in Hindi — enjoy action-packed Southern cinema with Hindi audio on your favourite OTT platforms.',
      breadcrumbs: [{ name: 'Home', url: SITE_URL + '/' }, { name: 'Hindi Dubbed', url: SITE_URL + '/hindi-dubbed-movies' }, { name: 'South Indian', url: canonical }],
      tmdbEndpoint: '/discover/movie',
      tmdbParams: { with_original_language: 'te|ta|kn|ml', sort_by: 'popularity.desc', watch_region: 'IN' },
      mediaType: 'movie',
      currentPage: page
    });
  } catch (err) { console.error('[SSR /hindi-dubbed-south-movies]', err.message); res.status(500).send(render500()); }
});

// /hindi-dubbed-hollywood-movies
app.get('/hindi-dubbed-hollywood-movies', async (req, res) => {
  const page = Math.max(1, parseInt(req.query.page) || 1);
  const canonical = `${SITE_URL}/hindi-dubbed-hollywood-movies`;
  try {
    await renderCategoryPage(req, res, {
      pageTitle: 'Hollywood Hindi Dubbed Movies — English Films in Hindi | MOVIE REDX',
      metaDesc: 'Explore Hollywood movies dubbed in Hindi. Watch top English-language films with Hindi audio — Marvel, DC, action, sci-fi, and more. Stream on OTT in India.',
      canonical,
      heading: 'Hollywood Hindi Dubbed Movies',
      subheading: 'Top Hollywood blockbusters available with Hindi dubbed audio — from Marvel and DC to action thrillers and sci-fi epics, all streamable on Indian OTT platforms.',
      breadcrumbs: [{ name: 'Home', url: SITE_URL + '/' }, { name: 'Hindi Dubbed', url: SITE_URL + '/hindi-dubbed-movies' }, { name: 'Hollywood', url: canonical }],
      tmdbEndpoint: '/discover/movie',
      tmdbParams: { with_original_language: 'en', sort_by: 'popularity.desc', watch_region: 'IN' },
      mediaType: 'movie',
      currentPage: page
    });
  } catch (err) { console.error('[SSR /hindi-dubbed-hollywood-movies]', err.message); res.status(500).send(render500()); }
});

// /new-ott-releases-this-week
app.get('/new-ott-releases-this-week', async (req, res) => {
  const page = Math.max(1, parseInt(req.query.page) || 1);
  const canonical = `${SITE_URL}/new-ott-releases-this-week`;
  const today = new Date();
  const weekAgo = new Date(today.getTime() - 7 * 24 * 60 * 60 * 1000);
  const todayStr = today.toISOString().split('T')[0];
  const weekAgoStr = weekAgo.toISOString().split('T')[0];
  try {
    await renderCategoryPage(req, res, {
      pageTitle: 'New OTT Releases This Week in India — Latest Movies on Streaming | MOVIE REDX',
      metaDesc: 'Check out the latest movies and shows released on OTT platforms in India this week. Netflix, Prime Video, JioHotstar, and more — updated daily.',
      canonical,
      heading: 'New OTT Releases This Week',
      subheading: 'Fresh arrivals on Indian streaming platforms this week — discover newly added movies and shows on Netflix, Amazon Prime Video, Disney+ Hotstar, and JioCinema.',
      breadcrumbs: [{ name: 'Home', url: SITE_URL + '/' }, { name: 'New OTT Releases', url: canonical }],
      tmdbEndpoint: '/discover/movie',
      tmdbParams: { 'primary_release_date.gte': weekAgoStr, 'primary_release_date.lte': todayStr, watch_region: 'IN', with_watch_monetization_types: 'flatrate|rent|buy', sort_by: 'popularity.desc' },
      mediaType: 'movie',
      currentPage: page
    });
  } catch (err) { console.error('[SSR /new-ott-releases-this-week]', err.message); res.status(500).send(render500()); }
});

// /upcoming-movies-india
app.get('/upcoming-movies-india', async (req, res) => {
  const page = Math.max(1, parseInt(req.query.page) || 1);
  const canonical = `${SITE_URL}/upcoming-movies-india`;
  const today = new Date().toISOString().split('T')[0];
  try {
    await renderCategoryPage(req, res, {
      pageTitle: 'Upcoming Movies in India 2026 — Release Dates & Trailers | MOVIE REDX',
      metaDesc: 'Preview upcoming movie releases in India for 2026. Get release dates, trailers, and cast details for the most anticipated Bollywood, Hollywood, and South Indian films.',
      canonical,
      heading: 'Upcoming Movies in India',
      subheading: 'Stay ahead of the curve — browse upcoming theatrical and OTT movie releases in India with trailers, cast info, and confirmed release dates.',
      breadcrumbs: [{ name: 'Home', url: SITE_URL + '/' }, { name: 'Upcoming Movies India', url: canonical }],
      tmdbEndpoint: '/discover/movie',
      tmdbParams: { 'primary_release_date.gte': today, region: 'IN', sort_by: 'popularity.desc' },
      mediaType: 'movie',
      currentPage: page
    });
  } catch (err) { console.error('[SSR /upcoming-movies-india]', err.message); res.status(500).send(render500()); }
});

// /top-rated-movies
app.get('/top-rated-movies', async (req, res) => {
  const page = Math.max(1, parseInt(req.query.page) || 1);
  const canonical = `${SITE_URL}/top-rated-movies`;
  try {
    await renderCategoryPage(req, res, {
      pageTitle: 'Top Rated Movies of All Time — Highest Rated Films | MOVIE REDX',
      metaDesc: 'Browse the highest-rated movies of all time, ranked by audience votes. Find trailers, cast credits, and streaming info for the best films ever made.',
      canonical,
      heading: 'Top Rated Movies of All Time',
      subheading: 'The greatest films ever made, ranked by millions of audience votes worldwide — from timeless classics to modern masterpieces.',
      breadcrumbs: [{ name: 'Home', url: SITE_URL + '/' }, { name: 'Top Rated Movies', url: canonical }],
      tmdbEndpoint: '/movie/top_rated',
      mediaType: 'movie',
      currentPage: page
    });
  } catch (err) { console.error('[SSR /top-rated-movies]', err.message); res.status(500).send(render500()); }
});

// Genre-specific Hindi Dubbed pages
const hindiDubbedGenrePages = [
  { slug: 'best-hindi-dubbed-action-movies', genreId: 28, genreName: 'Action' },
  { slug: 'best-hindi-dubbed-thriller-movies', genreId: 53, genreName: 'Thriller' },
  { slug: 'best-hindi-dubbed-horror-movies', genreId: 27, genreName: 'Horror' },
  { slug: 'best-hindi-dubbed-comedy-movies', genreId: 35, genreName: 'Comedy' },
  { slug: 'best-hindi-dubbed-sci-fi-movies', genreId: 878, genreName: 'Sci-Fi' },
];
hindiDubbedGenrePages.forEach(({ slug, genreId, genreName }) => {
  app.get(`/${slug}`, async (req, res) => {
    const page = Math.max(1, parseInt(req.query.page) || 1);
    const canonical = `${SITE_URL}/${slug}`;
    try {
      await renderCategoryPage(req, res, {
        pageTitle: `Best Hindi Dubbed ${genreName} Movies 2026 — Watch ${genreName} Films in Hindi | MOVIE REDX`,
        metaDesc: `Watch the best ${genreName} movies dubbed in Hindi. Discover top ${genreName.toLowerCase()} films from Hollywood and South India with Hindi audio, trailers, and OTT streaming info.`,
        canonical,
        heading: `Best Hindi Dubbed ${genreName} Movies`,
        subheading: `Top-rated ${genreName.toLowerCase()} movies available with Hindi dubbed audio — from pulse-pounding Hollywood blockbusters to South Indian ${genreName.toLowerCase()} hits.`,
        breadcrumbs: [
          { name: 'Home', url: SITE_URL + '/' },
          { name: 'Hindi Dubbed', url: SITE_URL + '/hindi-dubbed-movies' },
          { name: genreName, url: canonical }
        ],
        tmdbEndpoint: '/discover/movie',
        tmdbParams: { with_genres: genreId, sort_by: 'popularity.desc', watch_region: 'IN' },
        mediaType: 'movie',
        currentPage: page
      });
    } catch (err) { console.error(`[SSR /${slug}]`, err.message); res.status(500).send(render500()); }
  });
});

// /movies/:year (year pages)
app.get('/movies/:year', async (req, res) => {
  const year = parseInt(req.params.year);
  if (isNaN(year) || year < 1900 || year > 2030) return res.status(404).send(render404());
  const page = Math.max(1, parseInt(req.query.page) || 1);
  const canonical = `${SITE_URL}/movies/${year}`;
  try {
    await renderCategoryPage(req, res, {
      pageTitle: `Best Movies of ${year} — Films Released in ${year} | MOVIE REDX`,
      metaDesc: `Discover the best movies released in ${year}. Browse trailers, cast credits, ratings, and where to stream ${year} films in India on MOVIE REDX.`,
      canonical,
      heading: `Movies Released in ${year}`,
      subheading: `Browse all popular films from ${year} — from blockbusters to hidden gems, find cast details, trailers, and streaming availability.`,
      breadcrumbs: [
        { name: 'Home', url: SITE_URL + '/' },
        { name: 'Movies', url: SITE_URL + '/movies' },
        { name: String(year), url: canonical }
      ],
      tmdbEndpoint: '/discover/movie',
      tmdbParams: { primary_release_year: year, sort_by: 'popularity.desc' },
      mediaType: 'movie',
      currentPage: page
    });
  } catch (err) { console.error(`[SSR /movies/${year}]`, err.message); res.status(500).send(render500()); }
});

// /language/:lang (language pages)
const LANG_MAP = {
  hi: 'Hindi',
  en: 'English',
  ta: 'Tamil',
  te: 'Telugu',
  ml: 'Malayalam',
  kn: 'Kannada',
  ko: 'Korean',
  ja: 'Japanese',
  fr: 'French',
  es: 'Spanish',
};
app.get('/language/:lang', async (req, res) => {
  const lang = req.params.lang;
  const langName = LANG_MAP[lang];
  if (!langName) return res.status(404).send(render404());
  const page = Math.max(1, parseInt(req.query.page) || 1);
  const canonical = `${SITE_URL}/language/${lang}`;
  try {
    await renderCategoryPage(req, res, {
      pageTitle: `${langName} Movies — Best ${langName} Language Films | MOVIE REDX`,
      metaDesc: `Discover the best ${langName} language movies. Browse trailers, cast credits, ratings, and streaming availability for ${langName} cinema on MOVIE REDX.`,
      canonical,
      heading: `${langName} Language Movies`,
      subheading: `Explore popular ${langName} movies — find cast, trailers, ratings, and where to stream the best ${langName} cinema.`,
      breadcrumbs: [
        { name: 'Home', url: SITE_URL + '/' },
        { name: 'Movies', url: SITE_URL + '/movies' },
        { name: langName, url: canonical }
      ],
      tmdbEndpoint: '/discover/movie',
      tmdbParams: { with_original_language: lang, sort_by: 'popularity.desc' },
      mediaType: 'movie',
      currentPage: page
    });
  } catch (err) { console.error(`[SSR /language/${lang}]`, err.message); res.status(500).send(render500()); }
});

// /netflix-hindi-dubbed
app.get('/netflix-hindi-dubbed', async (req, res) => {
  const page = Math.max(1, parseInt(req.query.page) || 1);
  const canonical = `${SITE_URL}/netflix-hindi-dubbed`;
  try {
    await renderCategoryPage(req, res, {
      pageTitle: 'Netflix Hindi Dubbed Movies 2026 — Hindi Films on Netflix India | MOVIE REDX',
      metaDesc: 'Browse Hindi dubbed movies on Netflix India. Find the best Hollywood and South Indian films available with Hindi audio on Netflix — trailers, cast, and ratings.',
      canonical,
      heading: 'Netflix Hindi Dubbed Movies',
      subheading: 'The best Hindi dubbed movies streaming right now on Netflix India — Hollywood blockbusters, South Indian hits, and international cinema with Hindi audio.',
      breadcrumbs: [
        { name: 'Home', url: SITE_URL + '/' },
        { name: 'Hindi Dubbed', url: SITE_URL + '/hindi-dubbed-movies' },
        { name: 'Netflix', url: canonical }
      ],
      tmdbEndpoint: '/discover/movie',
      tmdbParams: { with_watch_providers: '8', watch_region: 'IN', sort_by: 'popularity.desc' },
      mediaType: 'movie',
      currentPage: page
    });
  } catch (err) { console.error('[SSR /netflix-hindi-dubbed]', err.message); res.status(500).send(render500()); }
});

// /prime-video-hindi-dubbed
app.get('/prime-video-hindi-dubbed', async (req, res) => {
  const page = Math.max(1, parseInt(req.query.page) || 1);
  const canonical = `${SITE_URL}/prime-video-hindi-dubbed`;
  try {
    await renderCategoryPage(req, res, {
      pageTitle: 'Prime Video Hindi Dubbed Movies 2026 — Hindi Films on Amazon | MOVIE REDX',
      metaDesc: 'Discover Hindi dubbed movies on Amazon Prime Video India. Watch Hollywood, South Indian, and international films with Hindi audio — cast, trailers, and ratings.',
      canonical,
      heading: 'Prime Video Hindi Dubbed Movies',
      subheading: 'Popular Hindi dubbed movies streaming on Amazon Prime Video India — from action thrillers to family dramas, watch in Hindi on your favourite screen.',
      breadcrumbs: [
        { name: 'Home', url: SITE_URL + '/' },
        { name: 'Hindi Dubbed', url: SITE_URL + '/hindi-dubbed-movies' },
        { name: 'Prime Video', url: canonical }
      ],
      tmdbEndpoint: '/discover/movie',
      tmdbParams: { with_watch_providers: '119', watch_region: 'IN', sort_by: 'popularity.desc' },
      mediaType: 'movie',
      currentPage: page
    });
  } catch (err) { console.error('[SSR /prime-video-hindi-dubbed]', err.message); res.status(500).send(render500()); }
});

// /jiohotstar-hindi-dubbed
app.get('/jiohotstar-hindi-dubbed', async (req, res) => {
  const page = Math.max(1, parseInt(req.query.page) || 1);
  const canonical = `${SITE_URL}/jiohotstar-hindi-dubbed`;
  try {
    await renderCategoryPage(req, res, {
      pageTitle: 'JioHotstar Hindi Dubbed Movies 2026 — Hindi Films on Hotstar | MOVIE REDX',
      metaDesc: 'Browse Hindi dubbed movies on JioHotstar (Disney+ Hotstar). Watch top Hollywood and South Indian films with Hindi audio — cast, trailers, and streaming info.',
      canonical,
      heading: 'JioHotstar Hindi Dubbed Movies',
      subheading: 'Top Hindi dubbed movies streaming on JioHotstar — featuring Disney, Marvel, Star Wars, and South Indian blockbusters, all available in Hindi audio.',
      breadcrumbs: [
        { name: 'Home', url: SITE_URL + '/' },
        { name: 'Hindi Dubbed', url: SITE_URL + '/hindi-dubbed-movies' },
        { name: 'JioHotstar', url: canonical }
      ],
      tmdbEndpoint: '/discover/movie',
      tmdbParams: { with_watch_providers: '122|220', watch_region: 'IN', sort_by: 'popularity.desc' },
      mediaType: 'movie',
      currentPage: page
    });
  } catch (err) { console.error('[SSR /jiohotstar-hindi-dubbed]', err.message); res.status(500).send(render500()); }
});

// ─── API: Contact Form ────────────────────────────────────────────────────────
app.post('/api/contact', (req, res) => {
  try {
    const { name, email, subject, message } = req.body;
    if (!name || !email || !message) {
      return res.json({ success: false, error: 'Name, email, and message are required.' });
    }
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(email)) {
      return res.json({ success: false, error: 'Invalid email address.' });
    }
    const messagesFile = path.join(DATA_DIR, 'messages.json');
    let messages = [];
    try { messages = JSON.parse(fs.readFileSync(messagesFile, 'utf8')); } catch {}
    messages.push({ name, email, subject: subject || 'General', message, timestamp: new Date().toISOString() });
    fs.writeFileSync(messagesFile, JSON.stringify(messages, null, 2));
    res.json({ success: true, message: 'Thank you for your message! We will respond soon.' });
  } catch (err) {
    console.error('[API /api/contact] Error:', err.message);
    res.json({ success: false, error: 'Server error. Please try again later.' });
  }
});

// ─── API: Newsletter Subscribe/Unsubscribe ────────────────────────────────────
app.post('/api/newsletter/subscribe', (req, res) => {
  try {
    const { email } = req.body;
    if (!email) return res.json({ success: false, error: 'Email is required.' });
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(email)) return res.json({ success: false, error: 'Invalid email address.' });
    const subFile = path.join(DATA_DIR, 'subscribers.json');
    let subs = [];
    try { subs = JSON.parse(fs.readFileSync(subFile, 'utf8')); } catch {}
    if (subs.find(s => s.email === email)) return res.json({ success: true, message: 'You are already subscribed!' });
    subs.push({ email, subscribedAt: new Date().toISOString() });
    fs.writeFileSync(subFile, JSON.stringify(subs, null, 2));
    res.json({ success: true, message: 'Subscribed successfully! You will get OTT release alerts.' });
  } catch (err) {
    console.error('[API /api/newsletter/subscribe] Error:', err.message);
    res.json({ success: false, error: 'Server error.' });
  }
});

app.post('/api/newsletter/unsubscribe', (req, res) => {
  try {
    const { email } = req.body;
    if (!email) return res.json({ success: false, error: 'Email is required.' });
    const subFile = path.join(DATA_DIR, 'subscribers.json');
    let subs = [];
    try { subs = JSON.parse(fs.readFileSync(subFile, 'utf8')); } catch {}
    const before = subs.length;
    subs = subs.filter(s => s.email !== email);
    fs.writeFileSync(subFile, JSON.stringify(subs, null, 2));
    res.json({ success: true, message: before > subs.length ? 'Unsubscribed successfully.' : 'Email was not found in our list.' });
  } catch (err) {
    console.error('[API /api/newsletter/unsubscribe] Error:', err.message);
    res.json({ success: false, error: 'Server error.' });
  }
});

// ─── Legacy redirect: /watch?tmdb=X → /movie/X-slug ──────────────────────────
app.get('/watch', async (req, res) => {
  const tmdbId = req.query.tmdb;
  const type = req.query.type === 'tv' ? 'tv' : 'movie';
  if (!tmdbId) return res.sendFile(path.join(__dirname, 'public', 'watch.html'));

  try {
    const endpoint = type === 'tv' ? `/tv/${tmdbId}` : `/movie/${tmdbId}`;
    const details = await fetchTmdb(endpoint);
    if (details && details.id) {
      const title = details.title || details.name || 'watch';
      const slug = slugify(title);
      const langSuffix = req.query.lang ? `?lang=${req.query.lang}` : '';
      return res.redirect(301, `/${type}/${tmdbId}-${slug}${langSuffix}`);
    }
  } catch (e) {
    // fallback — serve the watch page
  }
  res.sendFile(path.join(__dirname, 'public', 'watch.html'));
});

// ─── Static page routes ───────────────────────────────────────────────────────
app.get('/about', (req, res) => res.sendFile(path.join(__dirname, 'public', 'about.html')));
app.get('/contact', (req, res) => res.sendFile(path.join(__dirname, 'public', 'contact.html')));
app.get('/privacy', (req, res) => res.sendFile(path.join(__dirname, 'public', 'privacy.html')));
app.get('/terms', (req, res) => res.sendFile(path.join(__dirname, 'public', 'terms.html')));
app.get('/admin', (req, res) => res.sendFile(path.join(__dirname, 'public', 'admin.html')));
app.get('/dmca', (req, res) => res.sendFile(path.join(__dirname, 'public', 'dmca.html')));




// ─── Error pages ─────────────────────────────────────────────────────────────
function render404() {
  const canonical = `${SITE_URL}/`;
  let html = sharedHead({ title: '404 – Page Not Found | MOVIE REDX', desc: 'This page was not found. Browse popular movies and TV shows on MOVIE REDX.', canonical, noindex: true, jsonld: '' });
  html += sharedNav();
  html += `<main style="max-width:600px;margin:80px auto;padding:0 20px;text-align:center;">
    <h1 style="font-size:3rem;font-weight:900;color:#e50914;">404</h1>
    <h2 style="color:#fff;margin-bottom:16px;">Page Not Found</h2>
    <p style="color:#94a3b8;margin-bottom:24px;">The page you're looking for doesn't exist or has been moved.</p>
    <a href="/" style="background:linear-gradient(135deg,#e50914,#ff1e27);color:#fff;padding:12px 28px;border-radius:50px;text-decoration:none;font-weight:800;">← Back to Home</a>
  </main>`;
  html += sharedFooter();
  return html;
}

function render500() {
  const canonical = `${SITE_URL}/`;
  let html = sharedHead({ title: 'Server Error | MOVIE REDX', desc: 'A temporary server error occurred. Please try again.', canonical, noindex: true, jsonld: '' });
  html += sharedNav();
  html += `<main style="max-width:600px;margin:80px auto;padding:0 20px;text-align:center;">
    <h1 style="font-size:3rem;font-weight:900;color:#e50914;">500</h1>
    <h2 style="color:#fff;margin-bottom:16px;">Something Went Wrong</h2>
    <p style="color:#94a3b8;margin-bottom:24px;">We couldn't load this page. Please try again in a moment.</p>
    <a href="/" style="background:linear-gradient(135deg,#e50914,#ff1e27);color:#fff;padding:12px 28px;border-radius:50px;text-decoration:none;font-weight:800;">← Back to Home</a>
  </main>`;
  html += sharedFooter();
  return html;
}


// Health check endpoint (used by keep-alive ping) — must be BEFORE 404 handler
app.get('/health', (req, res) => {
  res.json({ status: 'ok', uptime: process.uptime(), timestamp: new Date().toISOString(), cache: tmdbCache.size });
});

app.use((req, res) => {
  res.status(404).send(render404());
});


// Start Server
app.listen(PORT, () => {
  console.log(`====================================================`);
  console.log(`🎬 MOVIE REDX Platform is running!`);
  console.log(`🌐 Website URL:  http://localhost:${PORT}`);
  console.log(`📺 Movie Page:   http://localhost:${PORT}/movie/550-fight-club`);
  console.log(`📺 TV Page:      http://localhost:${PORT}/tv/1399-game-of-thrones`);
  console.log(`📄 Sitemap:      http://localhost:${PORT}/sitemap.xml`);
  console.log(`⚙️  Admin Panel:  http://localhost:${PORT}/admin.html (Master PIN: 8084)`);
  console.log(`====================================================`);

  // ── Keep-Alive Self-Ping ─────────────────────────────────────────
  const LIVE_URL = SITE_URL;
  const PING_INTERVAL_MS = 14 * 60 * 1000; // 14 minutes
  if (process.env.PORT && process.env.PORT !== '3000') {
    setInterval(async () => {
      try {
        await new Promise((resolve, reject) => {
          const u = new URL(`${LIVE_URL}/health`);
          const req2 = https.get({ hostname: u.hostname, path: u.pathname, family: 4, headers: { 'Accept': 'application/json' } }, (r) => { r.resume(); resolve(r.statusCode); });
          req2.on('error', reject);
          req2.setTimeout(10000, () => req2.destroy());
        }).then(code => console.log(`[KeepAlive] Pinged ${LIVE_URL}/health → ${code}`));
      } catch (err) {
        console.warn(`[KeepAlive] Ping failed: ${err.message}`);
      }
    }, PING_INTERVAL_MS);
    console.log(`🟢 Keep-Alive enabled — pinging ${LIVE_URL}/health every 14 min`);
  }
  // ─────────────────────────────────────────────────────────────────
});
