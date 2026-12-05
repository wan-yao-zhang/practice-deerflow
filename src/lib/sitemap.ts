import { fetchRobots } from "./robots";

const MAX_SITEMAP_BYTES = 8 * 1024 * 1024;
const MAX_DECOMPRESSED_BYTES = 16 * 1024 * 1024;
const MAX_URLS_PER_SITE = 5000;
const MAX_DEPTH = 3;
const MAX_SUB_SITEMAPS = 40;
const FETCH_TIMEOUT_MS = 15_000;
const DETECT_TIMEOUT_MS = 10_000;

const COMMON_PATHS = [
  "/sitemap.xml",
  "/sitemap_index.xml",
  "/sitemap-index.xml",
  "/wp-sitemap.xml",
  "/sitemap.xml.gz",
  "/sitemap_0.xml",
  "/sitemap-0.xml",
  "/sitemaps/sitemap.xml",
];

export interface SitemapParseResult {
  urls: string[];
  nestedSitemaps: string[];
  isIndex: boolean;
}

function isGzipBytes(buf: ArrayBuffer): boolean {
  if (buf.byteLength < 2) return false;
  const head = new Uint8Array(buf, 0, 2);
  return head[0] === 0x1f && head[1] === 0x8b;
}

async function decodeSitemapBuffer(buf: ArrayBuffer): Promise<string> {
  if (!isGzipBytes(buf)) {
    return new TextDecoder("utf-8", { fatal: false, ignoreBOM: false }).decode(buf);
  }
  const stream = new Response(buf).body!.pipeThrough(new DecompressionStream("gzip"));
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      total += value.byteLength;
      if (total > MAX_DECOMPRESSED_BYTES) {
        try {
          await reader.cancel();
        } catch {
          /* ignore */
        }
        throw new Error("decompressed sitemap too large");
      }
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    merged.set(c, offset);
    offset += c.byteLength;
  }
  return new TextDecoder("utf-8", { fatal: false, ignoreBOM: false }).decode(merged);
}

async function probeCandidates(
  candidates: string[],
  userAgent: string,
  seen: Set<string>,
): Promise<string | null> {
  for (const candidate of candidates) {
    if (seen.has(candidate)) continue;
    seen.add(candidate);
    try {
      const res = await fetch(candidate, {
        method: "GET",
        headers: {
          "User-Agent": userAgent,
          Accept: "application/xml,text/xml,application/gzip,*/*",
        },
        redirect: "follow",
        signal: AbortSignal.timeout(DETECT_TIMEOUT_MS),
      });
      if (!res.ok) continue;
      const ct = (res.headers.get("content-type") || "").toLowerCase();
      const buf = await res.arrayBuffer();
      if (buf.byteLength === 0 || buf.byteLength > MAX_SITEMAP_BYTES) continue;
      const text = await decodeSitemapBuffer(buf);
      if (
        text.includes("<urlset") ||
        text.includes("<sitemapindex") ||
        text.includes("<url>") ||
        (ct.includes("xml") && text.includes("<loc"))
      ) {
        return res.url || candidate;
      }
    } catch {
      /* try next */
    }
  }
  return null;
}

export async function detectSitemapUrl(
  domain: string,
  manualUrl: string | null | undefined,
  userAgent: string,
  robotsSitemaps: string[] = [],
): Promise<string | null> {
  if (manualUrl) {
    try {
      const u = new URL(manualUrl);
      if (u.protocol === "http:" || u.protocol === "https:") return u.toString();
    } catch {
      /* fall through */
    }
  }

  const origin = `https://${domain}`;
  const seen = new Set<string>();
  const primaryCandidates = [
    ...robotsSitemaps,
    ...COMMON_PATHS.map((p) => new URL(p, origin).toString()),
  ];

  const found = await probeCandidates(primaryCandidates, userAgent, seen);
  if (found) return found;

  // Fallback to www.<domain> when apex domain has no sitemap or blocks root requests
  if (!domain.startsWith("www.")) {
    const wwwOrigin = `https://www.${domain}`;
    const wwwRobots = await fetchRobots(wwwOrigin, userAgent);
    const wwwCandidates = [
      ...wwwRobots.sitemaps,
      ...COMMON_PATHS.slice(0, 5).map((p) => new URL(p, wwwOrigin).toString()),
    ];
    const wwwFound = await probeCandidates(wwwCandidates, userAgent, seen);
    if (wwwFound) return wwwFound;
  }

  return null;
}

export function parseSitemapXml(xml: string, baseUrl: string): SitemapParseResult {
  const urls: string[] = [];
  const nestedSitemaps: string[] = [];
  const isIndex = /<sitemapindex[\s>]/i.test(xml);

  const locRe = /<loc[^>]*>\s*(?:<!\[CDATA\[)?\s*([^<\s\]]+)\s*(?:\]\]>)?\s*<\/loc>/gi;
  let m: RegExpExecArray | null;
  const locs: string[] = [];
  while ((m = locRe.exec(xml))) {
    locs.push(decodeXml(m[1].trim()));
  }

  for (const loc of locs) {
    let absolute: string;
    try {
      absolute = new URL(loc, baseUrl).toString();
    } catch {
      continue;
    }
    if (isIndex) nestedSitemaps.push(absolute);
    else urls.push(absolute);
  }

  // Heuristic: if not clearly an index but locs look like sitemap xml files
  if (!isIndex && urls.length === 0 && nestedSitemaps.length === 0) {
    for (const loc of locs) {
      try {
        const absolute = new URL(loc, baseUrl).toString();
        if (/\.xml(\.gz)?(\?|$)/i.test(absolute) || /sitemap/i.test(absolute)) {
          nestedSitemaps.push(absolute);
        } else {
          urls.push(absolute);
        }
      } catch {
        /* skip */
      }
    }
  }

  return {
    urls: [...new Set(urls)],
    nestedSitemaps: [...new Set(nestedSitemaps)],
    isIndex: isIndex || nestedSitemaps.length > 0,
  };
}

function decodeXml(s: string): string {
  return s
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");
}

export async function collectSitemapUrls(
  rootSitemap: string,
  userAgent: string,
  opts?: { maxUrls?: number; maxDepth?: number; maxSubSitemaps?: number },
): Promise<{ urls: Array<{ url: string; source: string }>; error?: string }> {
  const maxUrls = opts?.maxUrls ?? MAX_URLS_PER_SITE;
  const maxDepth = opts?.maxDepth ?? MAX_DEPTH;
  const maxSubSitemaps = opts?.maxSubSitemaps ?? MAX_SUB_SITEMAPS;
  const collected: Array<{ url: string; source: string }> = [];
  const seenSitemap = new Set<string>();
  const seenUrl = new Set<string>();
  const queue: Array<{ url: string; depth: number }> = [{ url: rootSitemap, depth: 0 }];

  while (queue.length > 0 && collected.length < maxUrls && seenSitemap.size < maxSubSitemaps) {
    const item = queue.shift()!;
    if (seenSitemap.has(item.url) || item.depth > maxDepth) continue;
    seenSitemap.add(item.url);

    let xml: string;
    try {
      const res = await fetch(item.url, {
        headers: {
          "User-Agent": userAgent,
          Accept: "application/xml,text/xml,application/gzip,*/*",
        },
        redirect: "follow",
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      if (!res.ok) {
        if (item.depth === 0) return { urls: [], error: `sitemap HTTP ${res.status}` };
        continue;
      }
      const buf = await res.arrayBuffer();
      if (buf.byteLength > MAX_SITEMAP_BYTES) {
        if (item.depth === 0) return { urls: [], error: "sitemap too large" };
        continue;
      }
      xml = await decodeSitemapBuffer(buf);
    } catch (e) {
      if (item.depth === 0) {
        return { urls: [], error: e instanceof Error ? e.message : String(e) };
      }
      continue;
    }

    const parsed = parseSitemapXml(xml, item.url);
    for (const nested of parsed.nestedSitemaps) {
      if (!seenSitemap.has(nested)) queue.push({ url: nested, depth: item.depth + 1 });
    }
    for (const u of parsed.urls) {
      if (seenUrl.has(u)) continue;
      seenUrl.add(u);
      collected.push({ url: u, source: item.url });
      if (collected.length >= maxUrls) break;
    }
  }

  return { urls: collected };
}

export { MAX_URLS_PER_SITE, COMMON_PATHS };
