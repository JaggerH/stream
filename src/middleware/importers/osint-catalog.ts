import {
  HACKERNEWS_SOURCE_KIND,
  importResultSchema,
  type ImportedSourceSpec,
  type ImportResult,
} from '../raw-signal.ts'

/**
 * Clean-room catalogue of verified public, read-only OSINT / macro / scientific endpoints.
 *
 * Every entry was authored from public API documentation only; no third-party source code
 * is copied. All endpoints are unauthenticated GET requests (SEC EDGAR expects a descriptive
 * User-Agent, noted in `meta`).
 */

const CATALOG: ImportedSourceSpec[] = [
  {
    sourceId: 'osint:gdelt-doc',
    name: 'GDELT DOC 2.0 API',
    adapter: 'osint',
    url: 'https://api.gdeltproject.org/api/v2/doc/doc?query=AI&mode=artlist&format=json&maxrecords=50&sort=datedesc',
    kind: 'osint',
    credibilityTier: 2,
    tags: ['geopolitics', 'news', 'conflict', 'media', 'gdelt'],
    pollIntervalMinutes: 30,
    meta: {
      origin: 'osint-catalog',
      categories: ['geopolitics', 'news'],
      description: 'Global news article index (GDELT DOC 2.0), JSON article list for a query.',
      format: 'json',
      readOnly: true,
      authRequired: false,
      documentation: 'https://api.gdeltproject.org/api/v2/doc/doc',
    },
  },
  {
    sourceId: 'osint:usgs-earthquakes',
    name: 'USGS Earthquake Hazards — All Day GeoJSON',
    adapter: 'osint',
    url: 'https://earthquake.usgs.gov/earthquakes/feed/v1.0/summary/all_day.geojson',
    kind: 'osint',
    credibilityTier: 1,
    tags: ['disaster', 'hazards', 'geoscience', 'earthquakes', 'usgs'],
    pollIntervalMinutes: 10,
    meta: {
      origin: 'osint-catalog',
      categories: ['disaster', 'geoscience'],
      description: 'Official USGS earthquake event feed (past day), GeoJSON.',
      format: 'geojson',
      readOnly: true,
      authRequired: false,
      documentation: 'https://earthquake.usgs.gov/earthquakes/feed/v1.0/geojson.php',
    },
  },
  {
    sourceId: 'osint:fred-gdp',
    name: 'FRED — Real GDP (GDPC1)',
    adapter: 'osint',
    url: 'https://fred.stlouisfed.org/graph/fredgraph.csv?id=GDPC1',
    kind: 'osint',
    credibilityTier: 1,
    tags: ['macro', 'economy', 'gdp', 'fred'],
    pollIntervalMinutes: 720,
    meta: {
      origin: 'osint-catalog',
      categories: ['macro', 'economy'],
      description: 'Federal Reserve Bank of St. Louis public CSV series for Real GDP.',
      format: 'csv',
      seriesId: 'GDPC1',
      readOnly: true,
      authRequired: false,
      documentation: 'https://fred.stlouisfed.org/',
    },
  },
  {
    sourceId: 'osint:fred-cpi',
    name: 'FRED — Consumer Price Index (CPIAUCSL)',
    adapter: 'osint',
    url: 'https://fred.stlouisfed.org/graph/fredgraph.csv?id=CPIAUCSL',
    kind: 'osint',
    credibilityTier: 1,
    tags: ['macro', 'economy', 'inflation', 'cpi', 'fred'],
    pollIntervalMinutes: 720,
    meta: {
      origin: 'osint-catalog',
      categories: ['macro', 'economy', 'inflation'],
      description: 'Federal Reserve Bank of St. Louis public CSV series for CPI-U.',
      format: 'csv',
      seriesId: 'CPIAUCSL',
      readOnly: true,
      authRequired: false,
      documentation: 'https://fred.stlouisfed.org/',
    },
  },
  {
    sourceId: 'osint:sec-edgar-submissions',
    name: 'SEC EDGAR Submissions (Apple Inc., CIK 0000320193)',
    adapter: 'osint',
    url: 'https://data.sec.gov/submissions/CIK0000320193.json',
    kind: 'osint',
    credibilityTier: 1,
    tags: ['regulatory', 'filings', 'equities', 'sec', 'edgar'],
    pollIntervalMinutes: 60,
    meta: {
      origin: 'osint-catalog',
      categories: ['regulatory', 'filings', 'equities'],
      description: 'Official SEC EDGAR submissions JSON for a filer (10-K, 10-Q, 8-K, 13F, Form 4, ...).',
      format: 'json',
      cik: '0000320193',
      ticker: 'AAPL',
      requiresUserAgent: true,
      suggestedHeaders: { 'User-Agent': 'Stream-Middleware/0.1 (public-data client)' },
      readOnly: true,
      authRequired: false,
      documentation: 'https://www.sec.gov/search-filings/edgar-application-programming-interfaces',
    },
  },
  {
    sourceId: 'osint:coingecko-ping',
    name: 'CoinGecko API Ping',
    adapter: 'osint',
    url: 'https://api.coingecko.com/api/v3/ping',
    kind: 'osint',
    credibilityTier: 3,
    tags: ['crypto', 'market-data', 'status', 'coingecko'],
    pollIntervalMinutes: 15,
    meta: {
      origin: 'osint-catalog',
      categories: ['crypto', 'market-data'],
      description: 'CoinGecko public API health/liveness ping.',
      format: 'json',
      readOnly: true,
      authRequired: false,
      documentation: 'https://docs.coingecko.com/reference/ping-server',
    },
  },
  {
    sourceId: 'osint:coingecko-markets',
    name: 'CoinGecko Top Markets (USD)',
    adapter: 'osint',
    url: 'https://api.coingecko.com/api/v3/coins/markets?vs_currency=usd&order=market_cap_desc&per_page=50&page=1&sparkline=false',
    kind: 'osint',
    credibilityTier: 3,
    tags: ['crypto', 'market-data', 'prices', 'markets', 'finance', 'coingecko'],
    pollIntervalMinutes: 15,
    meta: {
      origin: 'osint-catalog',
      categories: ['crypto', 'market-data', 'finance'],
      description: 'CoinGecko public market snapshots for top 50 coins by market cap in USD.',
      format: 'json',
      readOnly: true,
      authRequired: false,
      documentation: 'https://docs.coingecko.com/reference/coins-markets',
    },
  },
  {
    sourceId: 'osint:celestrak-gp',
    name: 'CelesTrak GP Catalog — Active Satellites',
    adapter: 'osint',
    url: 'https://celestrak.org/NORAD/elements/gp.php?GROUP=active&FORMAT=json',
    kind: 'osint',
    credibilityTier: 1,
    tags: ['space', 'satellites', 'orbital-data', 'celestrak'],
    pollIntervalMinutes: 360,
    meta: {
      origin: 'osint-catalog',
      categories: ['space', 'orbital-data'],
      description: 'CelesTrak general perturbations orbital element catalog for active satellites.',
      format: 'json',
      group: 'active',
      readOnly: true,
      authRequired: false,
      documentation: 'https://celestrak.org/NORAD/documentation/gp-data-formats.php',
    },
  },
  {
    sourceId: 'osint:arxiv-ai',
    name: 'arXiv cs.AI Latest Submissions',
    adapter: 'osint',
    url: 'https://export.arxiv.org/api/query?search_query=cat:cs.AI&sortBy=submittedDate&sortOrder=descending&max_results=50',
    kind: 'osint',
    credibilityTier: 2,
    tags: ['research', 'ai', 'papers', 'arxiv'],
    pollIntervalMinutes: 360,
    meta: {
      origin: 'osint-catalog',
      categories: ['research', 'ai'],
      description: 'arXiv API Atom feed for the 50 most recent cs.AI submissions.',
      format: 'atom',
      readOnly: true,
      authRequired: false,
      documentation: 'https://info.arxiv.org/help/api/index.html',
    },
  },
  {
    sourceId: 'osint:reliefweb-updates',
    name: 'ReliefWeb Humanitarian Updates',
    adapter: 'osint',
    url: 'https://api.reliefweb.int/v1/reports?appname=stream-middleware&limit=50&sort[]=date:desc',
    kind: 'osint',
    credibilityTier: 1,
    tags: ['humanitarian', 'disaster', 'conflict', 'news', 'reliefweb'],
    pollIntervalMinutes: 30,
    meta: {
      origin: 'osint-catalog',
      categories: ['humanitarian', 'disaster', 'conflict'],
      description: 'UN OCHA ReliefWeb public API for recent humanitarian reports and updates.',
      format: 'json',
      readOnly: true,
      authRequired: false,
      documentation: 'https://apidoc.reliefweb.int/',
    },
  },
  {
    sourceId: 'osint:hackernews-top',
    name: 'Hacker News Top Stories',
    adapter: 'osint',
    url: 'https://hacker-news.firebaseio.com/v0/topstories.json',
    kind: 'osint',
    credibilityTier: 4,
    tags: ['community', 'tech', 'news', HACKERNEWS_SOURCE_KIND],
    pollIntervalMinutes: 15,
    meta: {
      origin: 'osint-catalog',
      categories: ['community', 'tech'],
      description: 'Community-ranked Hacker News top story ids from the public Firebase API.',
      format: 'json',
      readOnly: true,
      authRequired: false,
      documentation: 'https://github.com/HackerNews/API',
    },
  },
]

function clonePreset(preset: ImportedSourceSpec): ImportedSourceSpec {
  return structuredClone(preset)
}

function presetCategories(preset: ImportedSourceSpec): string[] {
  const meta = preset.meta
  if (meta && typeof meta === 'object' && !Array.isArray(meta)) {
    const categories = (meta as Record<string, unknown>).categories
    if (Array.isArray(categories)) {
      return categories.filter((c): c is string => typeof c === 'string')
    }
  }
  return preset.tags ?? []
}

function matchesCategory(preset: ImportedSourceSpec, category: string): boolean {
  const needle = category.trim().toLowerCase()
  if (!needle) return false
  if (preset.tags?.some((tag) => tag.toLowerCase() === needle)) return true
  if (presetCategories(preset).some((tag) => tag.toLowerCase() === needle)) return true
  if (needle === 'finance') {
    return preset.tags?.some((tag) =>
      ['macro', 'economy', 'equities', 'market-data', 'crypto'].includes(tag.toLowerCase()),
    ) ?? false
  }
  return false
}

/** Returns fresh copies so callers cannot mutate the catalog. */
export function listPublicOsintPresets(): ImportedSourceSpec[] {
  return CATALOG.map(clonePreset)
}

/** Import all (or category-filtered) public OSINT endpoint presets as L1 sources. */
export function importOsintPresets(categories?: string[]): ImportResult {
  const requestedRaw =
    typeof categories === 'string' ? [categories] : Array.isArray(categories) ? categories : []
  const requested = [
    ...new Set(
      requestedRaw
        .filter((c): c is string => typeof c === 'string')
        .map((c) => c.trim().toLowerCase())
        .filter(Boolean),
    ),
  ]

  const warnings: string[] = []
  const selected =
    requested.length === 0
      ? CATALOG
      : CATALOG.filter((preset) => requested.some((category) => matchesCategory(preset, category)))

  if (requested.length > 0) {
    const unmatched = requested.filter((category) => !CATALOG.some((preset) => matchesCategory(preset, category)))
    if (unmatched.length > 0) {
      warnings.push(`No public OSINT presets matched categories: ${unmatched.join(', ')}`)
    }
    if (selected.length === 0) {
      warnings.push('No public OSINT presets selected')
    }
  }

  return importResultSchema.parse({
    format: 'osint',
    sources: selected.map(clonePreset),
    warnings,
    skipped: [],
  })
}
