/**
 * parser.service.ts
 *
 * Core HTTP fetcher + GSMArena list/search parsers.
 *
 * Fixes over original:
 *  - User-Agent pool (8 realistic UAs) rotated round-robin per request
 *  - Exponential-backoff retry on 429 / 5xx / network errors (up to 3 retries)
 *  - Shared keep-alive axios instance (reuses TCP connections)
 *  - Realistic browser headers (Accept, Accept-Language, Referer)
 */

import axios, { AxiosInstance, AxiosRequestConfig } from 'axios';
import https from 'https';
import * as cheerio from 'cheerio';
import { IPhoneListItem, ISearchResult } from '../types';
import { baseUrl } from '../config';
import { cacheGet, cacheSet } from '../cache';

// ── User-Agent pool ───────────────────────────────────────────────────────────
const USER_AGENTS: string[] = [
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/123.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_4_1) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4.1 Safari/605.1.15',
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/123.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:125.0) Gecko/20100101 Firefox/125.0',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:124.0) Gecko/20100101 Firefox/124.0',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36 Edg/122.0.0.0',
];

let _uaIndex = 0;
function pickUserAgent(): string {
  const ua = USER_AGENTS[_uaIndex % USER_AGENTS.length];
  _uaIndex = (_uaIndex + 1) % USER_AGENTS.length;
  return ua;
}

// ── Shared keep-alive axios instance ─────────────────────────────────────────
// Optional proxy (set SCRAPER_PROXY_URL, e.g. http://user:pass@host:port) —
// GSMArena often blocks datacenter IPs (Vercel/Render), a residential or
// rotating proxy is the usual fix.
function buildProxy(): AxiosRequestConfig['proxy'] {
  const raw = process.env.SCRAPER_PROXY_URL;
  if (!raw) return undefined;
  try {
    const u = new URL(raw);
    return {
      protocol: u.protocol.replace(':', ''),
      host: u.hostname,
      port: parseInt(u.port || (u.protocol === 'https:' ? '443' : '80'), 10),
      ...(u.username ? { auth: { username: decodeURIComponent(u.username), password: decodeURIComponent(u.password) } } : {}),
    };
  } catch {
    return undefined;
  }
}

const _http: AxiosInstance = axios.create({
  httpsAgent: new https.Agent({ keepAlive: true, maxSockets: 4 }),
  timeout: 15_000,
  proxy: buildProxy(),
});

// ── Retry helper ─────────────────────────────────────────────────────────────
const RETRYABLE_STATUS = new Set([403, 429, 500, 502, 503, 504]);
const MAX_RETRIES = 3;
const BASE_DELAY_MS = 1000;

function sleep(ms: number): Promise<void> {
  return new Promise(r => setTimeout(r, ms));
}

/** Detects Cloudflare / bot-challenge pages that come back with HTTP 200. */
function looksBlocked(html: string): boolean {
  const head = html.slice(0, 4000).toLowerCase();
  return (
    head.includes('just a moment...') ||
    head.includes('cf-browser-verification') ||
    head.includes('attention required! | cloudflare') ||
    head.includes('/cdn-cgi/challenge-platform') ||
    head.includes('access denied')
  );
}

/**
 * Fetch through FlareSolverr (solves Cloudflare challenges).
 * Set FLARESOLVERR_URL, e.g. https://your-app.onrender.com  (with or without /v1).
 * Render free instances sleep, so the first call can take ~30-50s to wake up.
 */
async function fetchViaFlareSolverr(url: string): Promise<string> {
  const base = (process.env.FLARESOLVERR_URL || '').trim().replace(/\/+$/, '').replace(/\/v1$/, '');
  if (!base) throw new Error('FLARESOLVERR_URL not set');

  const resp = await axios.post(
    `${base}/v1`,
    { cmd: 'request.get', url, maxTimeout: 45_000 },
    { headers: { 'Content-Type': 'application/json' }, timeout: 55_000, validateStatus: () => true },
  );
  const sol = resp.data?.solution;
  if (resp.data?.status !== 'ok' || !sol?.response) {
    throw new Error(`FlareSolverr failed: ${resp.data?.message || `HTTP ${resp.status}`}`);
  }
  if (sol.status && sol.status >= 400) {
    throw Object.assign(new Error(`HTTP ${sol.status} from ${url} (via FlareSolverr)`), { status: sol.status, viaFlare: true });
  }
  const body = String(sol.response);
  if (looksBlocked(body)) throw new Error(`Still blocked after FlareSolverr at ${url}`);
  return body;
}

/**
 * Fetch a URL with automatic retry on transient failures / blocks.
 * Throws a descriptive error (never returns a block page as if it were data).
 */
export async function getHtml(url: string): Promise<string> {
  let lastErr: any;
  let flareTried = false;

  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    let retryAfterMs = 0;
    try {
      const resp = await _http.get<string>(url, {
        headers: {
          'User-Agent': pickUserAgent(),
          'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
          'Accept-Language': 'en-US,en;q=0.9',
          'Cache-Control': 'no-cache',
          'Upgrade-Insecure-Requests': '1',
          'Sec-Fetch-Dest': 'document',
          'Sec-Fetch-Mode': 'navigate',
          'Sec-Fetch-Site': 'same-origin',
          'Referer': 'https://www.gsmarena.com/',
        },
        responseType: 'text',
        validateStatus: () => true,
      });
      const { data, status } = resp;

      if (status >= 400) {
        const ra = parseInt(String(resp.headers?.['retry-after'] ?? ''), 10);
        if (!isNaN(ra)) retryAfterMs = Math.min(ra, 10) * 1000;
        throw Object.assign(new Error(`HTTP ${status} from ${url}`), { status });
      }

      const body = typeof data === 'string' ? data : JSON.stringify(data);
      if (looksBlocked(body)) {
        throw Object.assign(new Error(`Blocked by bot protection (challenge page) at ${url}`), { status: 403 });
      }
      return body;
    } catch (err: any) {
      lastErr = err;

      // Blocked by Cloudflare / rate-limited → hand off to FlareSolverr (once).
      const blocked = err?.status === 403 || err?.status === 429 || /Blocked by bot protection/.test(err?.message || '');
      if (blocked && !flareTried && process.env.FLARESOLVERR_URL) {
        flareTried = true;
        try {
          return await fetchViaFlareSolverr(url);
        } catch (fe: any) {
          console.warn(`[getHtml] FlareSolverr fallback failed: ${fe?.message}`);
          lastErr = fe?.status ? fe : err;
          if (fe?.status === 404) break;
        }
      }

      const isRetryable =
        RETRYABLE_STATUS.has(err?.status) ||
        ['ECONNRESET', 'ETIMEDOUT', 'ECONNABORTED', 'EAI_AGAIN'].includes(err?.code);

      if (!isRetryable || attempt === MAX_RETRIES) break;

      const delay = Math.max(retryAfterMs, BASE_DELAY_MS * Math.pow(2, attempt)) + Math.floor(Math.random() * 400);
      console.warn(`[getHtml] attempt ${attempt + 1} failed (${err?.message}), retrying in ${delay}ms`);
      await sleep(delay);
    }
  }

  throw lastErr;
}

// ── Image URL helpers ─────────────────────────────────────────────────────────

/** Convert a GSMArena slug to the HD bigpic image URL. */
function slugToBigpic(slug: string): string {
  return `https://fdn2.gsmarena.com/vv/bigpic/${slug
    .replace(/\.php$/, '')
    .replace(/_/g, '-')
    .toLowerCase()}.jpg`;
}

/**
 * Given an actual GSMArena thumbnail src, return the HD bigpic URL.
 * Falls back to slugToBigpic if extraction fails.
 */
function toBigpicFromImgSrc(src: string, fallbackSlug: string): string {
  if (!src) return slugToBigpic(fallbackSlug);
  if (src.includes('/vv/bigpic/')) return src;
  if (src.includes('/vv/pics/')) {
    const match = src.match(/\/vv\/pics\/[^/]+\/(.+)-\d+\.jpg$/);
    if (match) return `https://fdn2.gsmarena.com/vv/bigpic/${match[1]}.jpg`;
  }
  return slugToBigpic(fallbackSlug);
}

// ── ParserService ─────────────────────────────────────────────────────────────

export class ParserService {

  private async _parseStatsTable(captionText: string): Promise<IPhoneListItem[]> {
    const ck = `gsm:stats:v1:${captionText}`;
    const cached = await cacheGet<IPhoneListItem[]>(ck);
    if (cached) return cached;

    const html = await getHtml(`${baseUrl}/stats.php3`);
    const $ = cheerio.load(html);
    const topPhones: IPhoneListItem[] = [];

    const table = $(`table:has(caption:contains("${captionText}"))`);
    table.find('tbody tr').each((index, el) => {
      const link = $(el).find('th a');
      const href = link.attr('href');
      const hitsText = $(el).find('td').last().prev().text().replace(/,/g, '');
      if (href) {
        const slug = href.replace('.php', '');
        topPhones.push({
          rank: index + 1,
          name: link.text().trim(),
          slug,
          hits: parseInt(hitsText, 10) || 0,
          detail_url: `/${slug}`,
        });
      }
    });

    cacheSet(ck, topPhones);
    return topPhones;
  }

  async getPhonesByBrand(brandSlug: string): Promise<IPhoneListItem[]> {
    const ck = `gsm:brand:v1:${brandSlug}`;
    const cached = await cacheGet<IPhoneListItem[]>(ck);
    if (cached) return cached;

    const html = await getHtml(`${baseUrl}/${brandSlug}.php`);
    const $ = cheerio.load(html);
    const phones: IPhoneListItem[] = [];

    $('.makers ul li').each((_, el) => {
      const href = $(el).find('a').attr('href');
      if (href) {
        const listSlug = href.replace('.php', '');
        const rawSrc = $(el).find('img').attr('src') || '';
        phones.push({
          name: $(el).find('span').text().trim(),
          slug: listSlug,
          imageUrl: rawSrc ? toBigpicFromImgSrc(rawSrc, listSlug) : slugToBigpic(listSlug),
          thumbUrl: rawSrc || undefined,
          detail_url: `/${listSlug}`,
        });
      }
    });

    cacheSet(ck, phones);
    return phones;
  }

  async getLatestPhones(): Promise<IPhoneListItem[]> {
    const ck = `gsm:latest:v1`;
    const cached = await cacheGet<IPhoneListItem[]>(ck);
    if (cached) return cached;

    const html = await getHtml(`${baseUrl}/new.php3`);
    const $ = cheerio.load(html);
    const phones: IPhoneListItem[] = [];

    $('.makers ul li').each((_, el) => {
      const href = $(el).find('a').attr('href');
      if (href) {
        const listSlug = href.replace('.php', '');
        const rawSrc = $(el).find('img').attr('src') || '';
        phones.push({
          name: $(el).find('span').text().trim(),
          slug: listSlug,
          imageUrl: rawSrc ? toBigpicFromImgSrc(rawSrc, listSlug) : slugToBigpic(listSlug),
          thumbUrl: rawSrc || undefined,
          detail_url: `/${listSlug}`,
        });
      }
    });

    cacheSet(ck, phones);
    return phones;
  }

  async getTopByInterest(): Promise<IPhoneListItem[]> {
    return this._parseStatsTable('By daily hits');
  }

  async getTopByFans(): Promise<IPhoneListItem[]> {
    return this._parseStatsTable('By total favorites');
  }

  // ── Search helpers ─────────────────────────────────────────────────────────

  private _parseSearchList($: cheerio.CheerioAPI): ISearchResult[] {
    const phones: ISearchResult[] = [];
    $('.makers ul li, div.makers li').each((_, el) => {
      const href = $(el).find('a').attr('href');
      if (!href) return;
      const name =
        $(el).find('span').html()?.split('<br>').join(' ').replace(/<[^>]+>/g, '').trim() ||
        $(el).find('span').text().trim();
      const searchSlug = href.replace('.php', '');
      const rawImgSrc = $(el).find('img').attr('src') || '';
      phones.push({
        name,
        slug: searchSlug,
        imageUrl: rawImgSrc ? toBigpicFromImgSrc(rawImgSrc, searchSlug) : slugToBigpic(searchSlug),
        thumbUrl: rawImgSrc || undefined,
        detail_url: `/${searchSlug}`,
      });
    });
    return phones;
  }

  /** GSMArena may redirect a single-match search straight to the device page. */
  private _singleDeviceFromPage($: cheerio.CheerioAPI): ISearchResult | null {
    const canonical = $('link[rel="canonical"]').attr('href') || $('meta[property="og:url"]').attr('content') || '';
    const m = canonical.match(/gsmarena\.com\/([a-z0-9_\-+().%]+-\d+)\.php/i);
    const title = $('h1.specs-phone-name-title').first().text().trim();
    if (!m || !title) return null;
    const slug = m[1];
    return { name: title, slug, imageUrl: slugToBigpic(slug), detail_url: `/${slug}` };
  }

  private _score(query: string, name: string): number {
    const normalizedQuery = query.toLowerCase().replace(/[^a-z0-9]/g, '');
    const queryWords = query.toLowerCase().trim().split(/\s+/).filter(w => w.length > 0);
    const VARIANTS = ['ultra', 'pro', 'plus', 'mini', 'lite', 'fe', 'max', 'standard', 'turbo', 'edge'];
    const nameLower = name.toLowerCase();
    const nameNorm = nameLower.replace(/[^a-z0-9]/g, '');

    if (nameNorm === normalizedQuery) return 10_000;
    // "Apple iPhone 18 Pro Max" vs query "iphone 18 pro max" — name ends with query
    if (nameNorm.endsWith(normalizedQuery)) return 9_000;

    const allMatch = queryWords.every(w => nameLower.includes(w));
    if (!allMatch) return -1;

    let penalty = 0;
    for (const v of VARIANTS) {
      const re = new RegExp(`\\b${v}\\b`);
      if (re.test(nameLower) && !re.test(query.toLowerCase())) penalty += 2000;
    }
    const lengthBonus = Math.max(0, 300 - name.length * 4);
    return 5000 - penalty + lengthBonus;
  }

  private _rank(query: string, phones: ISearchResult[]): ISearchResult[] {
    return phones
      .map(p => ({ p, score: this._score(query, p.name) }))
      .filter(x => x.score >= 0)
      .sort((a, b) => b.score - a.score)
      .map(x => x.p);
  }

  private static BRAND_ALIASES: Array<[RegExp, string]> = [
    [/^(iphone|ipad|apple)\b/, 'apple'],
    [/^(galaxy|samsung)\b/, 'samsung'],
    [/^(pixel|google)\b/, 'google'],
    [/^(redmi|poco|xiaomi|mi)\b/, 'xiaomi'],
    [/^(iqoo|vivo)\b/, 'vivo'],
    [/^(oneplus|nord)\b/, 'oneplus'],
    [/^(realme)\b/, 'realme'],
    [/^(oppo|find|reno)\b/, 'oppo'],
    [/^(moto|motorola)\b/, 'motorola'],
    [/^(nothing|cmf)\b/, 'nothing'],
    [/^(honor)\b/, 'honor'],
    [/^(huawei|mate|pura)\b/, 'huawei'],
    [/^(sony|xperia)\b/, 'sony'],
    [/^(asus|rog|zenfone)\b/, 'asus'],
    [/^(infinix)\b/, 'infinix'],
    [/^(tecno)\b/, 'tecno'],
  ];

  async search(query: string, trace?: any[]): Promise<ISearchResult[]> {
    const ck = `gsm:search:v2:${query.toLowerCase().trim()}`;
    const cached = await cacheGet<ISearchResult[]>(ck);
    if (cached && cached.length) return cached;

    const q = query.toLowerCase().trim().replace(/\s+/g, ' ');
    const log = (o: any) => { if (trace) trace.push(o); };

    // Query variants: as typed, then with the brand name prepended.
    const variants: string[] = [q];
    for (const [re, brand] of ParserService.BRAND_ALIASES) {
      if (re.test(q) && !q.startsWith(brand)) {
        variants.push(`${brand} ${q}`);
        break;
      }
    }

    let result: ISearchResult[] = [];

    // ── Stage 1: GSMArena search ─────────────────────────────────────────────
    for (const v of variants) {
      const url = `${baseUrl}/results.php3?sQuickSearch=yes&sName=${encodeURIComponent(v)}`;
      try {
        const html = await getHtml(url);
        const $ = cheerio.load(html);
        let phones = this._parseSearchList($);
        let note = '';
        if (phones.length === 0) {
          const single = this._singleDeviceFromPage($);
          if (single) { phones = [single]; note = 'redirected-to-device-page'; }
        }
        result = this._rank(q, phones);
        log({ stage: 'search', variant: v, url, htmlLength: html.length, parsed: phones.length, afterRank: result.length, note, title: $('title').text().trim().slice(0, 80) });
        if (result.length) break;
      } catch (e: any) {
        log({ stage: 'search', variant: v, url, error: e?.message });
        // network/block error on search: still try the brand fallback below
      }
    }

    // ── Stage 2: brand listing fallback ──────────────────────────────────────
    if (result.length === 0) {
      try {
        const { getBrands } = await import('./parser.brands');
        const brands = await getBrands();
        let wanted: string | null = null;
        for (const [re, brand] of ParserService.BRAND_ALIASES) {
          if (re.test(q)) { wanted = brand; break; }
        }
        if (!wanted) wanted = q.split(' ')[0];
        const brandKey = Object.keys(brands).find(b => b.toLowerCase() === wanted);
        log({ stage: 'brand-fallback', wanted, brandFound: brandKey || null, brandCount: Object.keys(brands).length });
        if (brandKey) {
          const slug = brands[brandKey].brand_slug;
          const pages: ISearchResult[] = [];
          const first = await this.getPhonesByBrand(slug);
          pages.push(...first);
          result = this._rank(q, pages);
          // brand pages are paginated; newest phones are on page 1, but try page 2 if nothing matched
          if (result.length === 0) {
            const m = slug.match(/^(.+)-(\d+)$/);
            if (m) {
              try {
                const html2 = await getHtml(`${baseUrl}/${m[1]}-f-${m[2]}-0-p2.php`);
                const $2 = cheerio.load(html2);
                result = this._rank(q, this._parseSearchList($2));
              } catch { /* ignore */ }
            }
          }
          log({ stage: 'brand-fallback', slug, phonesOnPage: first.length, afterRank: result.length });
        }
      } catch (e: any) {
        log({ stage: 'brand-fallback', error: e?.message });
      }
    }

    cacheSet(ck, result); // cacheSet ignores empty arrays
    return result;
  }
}
