import type { ContentCarrier, PricingType, ResourceType } from "../lib/backlink-types";

const MULTI_PART_TLDS = new Set([
  "co.uk",
  "org.uk",
  "ac.uk",
  "com.cn",
  "net.cn",
  "org.cn",
  "gov.cn",
  "com.hk",
  "com.tw",
  "co.jp",
  "ne.jp",
  "or.jp",
  "com.au",
  "net.au",
  "org.au",
  "co.nz",
  "com.br",
  "com.mx",
  "co.in",
  "co.kr",
  "com.sg",
  "com.my",
]);

/** Normalize any URL or host string into a clean root domain (e.g. "https://sub.example.com/a" -> "example.com"). */
export function extractRootDomain(raw: string): string | null {
  let s = raw.trim().toLowerCase();
  if (!s) return null;
  // Strip surrounding quotes or markdown brackets
  s = s.replace(/^["'<(\[]+|["'>)\]]+$/g, "");
  if (!s) return null;

  let host = s;
  if (/^https?:\/\//.test(s)) {
    try {
      host = new URL(s).hostname.toLowerCase();
    } catch {
      host = s.replace(/^https?:\/\//, "").split(/[/?#]/)[0];
    }
  } else {
    host = s.split(/[/?#]/)[0];
  }
  host = host.replace(/:\d+$/, "").replace(/^\.+|\.+$/g, "");
  if (!host || !host.includes(".") || !/^[a-z0-9.-]+$/.test(host)) return null;

  const parts = host.split(".").filter(Boolean);
  if (parts.length < 2) return null;
  if (parts[0] === "www" && parts.length >= 3) {
    parts.shift();
  }
  if (parts.length === 2) return parts.join(".");

  const lastTwo = `${parts[parts.length - 2]}.${parts[parts.length - 1]}`;
  if (MULTI_PART_TLDS.has(lastTwo) && parts.length >= 3) {
    return `${parts[parts.length - 3]}.${lastTwo}`;
  }
  return lastTwo;
}

/** RFC-4180 compliant CSV parser (handles quotes, commas inside quotes, CRLF, UTF-8 BOM). */
export function parseCsv(input: string): string[][] {
  const text = input.replace(/^\uFEFF/, "");
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else {
      if (ch === '"') {
        inQuotes = true;
      } else if (ch === ",") {
        row.push(field.trim());
        field = "";
      } else if (ch === "\n") {
        row.push(field.trim());
        if (row.some((c) => c !== "")) rows.push(row);
        row = [];
        field = "";
      } else if (ch === "\r") {
        // skip CR
      } else {
        field += ch;
      }
    }
  }
  row.push(field.trim());
  if (row.some((c) => c !== "")) rows.push(row);
  return rows;
}

export function inferResourceType(urls: string[], fallback: ResourceType = "directory"): ResourceType {
  const joined = urls.join(" ").toLowerCase();
  if (/\/(profile|user|users|member|members|author|u\/|@)/.test(joined)) return "profile";
  if (/\/(forum|forums|community|thread|topic|discuss|discussions)/.test(joined)) return "forum";
  if (/\/(write-for-us|guest-post|contribute|blog|article|articles|post|posts|news)/.test(joined)) {
    return "guest_post";
  }
  if (/\/(submit|tool|tools|directory|ai|product|products|app|apps|list|listing)/.test(joined)) {
    return "directory";
  }
  return fallback;
}

export function inferContentCarrier(
  rootDomain: string,
  urls: string[],
  fallback: ContentCarrier = "general",
): ContentCarrier {
  const text = `${rootDomain} ${urls.join(" ")}`.toLowerCase();
  if (/(^|[./-])mcp([./-]|$)|modelcontextprotocol|smithery|glama\.ai|mcpmarket|mcp\.so/.test(text)) {
    return "mcp";
  }
  if (/(^|[./-])skills?([./-]|$)|clawhub|skillsmp/.test(text)) {
    return "skill";
  }
  if (/font|typeface|dafont|myfonts|fontsquirrel/.test(text)) {
    return "font";
  }
  if (/youtube|youtu\.be|vimeo|tiktok|bilibili|\/video|\/videos/.test(text)) {
    return "video";
  }
  if (/soundcloud|spotify|podcast|audio|music|suno|udio/.test(text)) {
    return "audio";
  }
  if (/pinterest|unsplash|behance|dribbble|flickr|imgur|deviantart|artstation|\/image|\/photo|\/gallery/.test(text)) {
    return "image";
  }
  if (/medium\.com|dev\.to|hashnode|substack|\/blog|\/article|\/write-for-us|\/guest-post/.test(text)) {
    return "copy";
  }
  return fallback;
}

function parseIntLoose(raw: string | undefined): number | null {
  if (!raw) return null;
  const cleaned = raw.trim().toLowerCase().replace(/,/g, "");
  if (!cleaned) return null;
  const m = cleaned.match(/^([\d.]+)\s*([kmb])?$/);
  if (m) {
    let val = Number(m[1]);
    if (!Number.isFinite(val)) return null;
    if (m[2] === "k") val *= 1_000;
    else if (m[2] === "m") val *= 1_000_000;
    else if (m[2] === "b") val *= 1_000_000_000;
    return Math.round(val);
  }
  const num = Number(cleaned);
  return Number.isFinite(num) ? Math.round(num) : null;
}

export interface ParsedCandidate {
  root_domain: string;
  name: string;
  submit_url: string | null;
  sample_urls: string[];
  resource_type: ResourceType;
  content_carrier: ContentCarrier;
  dr: number | null;
  monthly_traffic: number | null;
  measured_rel: string | null;
  pricing: PricingType;
  language: string;
}

export interface ParseImportResult {
  format: "semrush_csv" | "generic_csv" | "url_list";
  totalRows: number;
  items: ParsedCandidate[];
}

function findCol(headers: string[], candidates: string[]): number {
  for (const c of candidates) {
    const idx = headers.findIndex((h) => h === c || h.includes(c));
    if (idx !== -1) return idx;
  }
  return -1;
}

/**
 * Parse Semrush Backlinks / Referring Domains CSV, generic CSV, or plain newline-separated URLs.
 * Automatically aggregates by root_domain and preserves up to 3 sample source URLs.
 */
export function parseSemrushOrUrlInput(
  rawText: string,
  defaults: { language?: string; defaultType?: ResourceType; defaultCarrier?: ContentCarrier } = {},
): ParseImportResult {
  const defaultLang = defaults.language || "en";
  const defaultType = defaults.defaultType || "directory";
  const defaultCarrier = defaults.defaultCarrier || "general";
  const trimmed = rawText.trim();
  if (!trimmed) {
    return { format: "url_list", totalRows: 0, items: [] };
  }

  const lines = trimmed.split(/\r?\n/).filter((l) => l.trim().length > 0);
  const firstLine = lines[0] || "";
  const looksLikeCsv = firstLine.includes(",") && (
    /source url|domain|ascore|authority|traffic|backlink|url|site|dr/i.test(firstLine)
  );

  const map = new Map<string, ParsedCandidate>();
  let totalRows = 0;
  let format: ParseImportResult["format"] = "url_list";

  if (looksLikeCsv) {
    const rows = parseCsv(trimmed);
    if (rows.length >= 2) {
      const headers = rows[0].map((h) => h.toLowerCase().trim());
      const sourceUrlIdx = findCol(headers, ["source url", "page url", "submit_url", "submit url", "url"]);
      const domainIdx = findCol(headers, ["domain", "root_domain", "root domain", "host", "site"]);
      const drIdx = findCol(headers, ["domain ascore", "authority score", "ascore", "dr", "domain rating"]);
      const trafficIdx = findCol(headers, ["monthly_traffic", "monthly traffic", "traffic", "visits", "organic traffic"]);
      const nofollowIdx = findCol(headers, ["nofollow", "rel", "link type"]);
      const nameIdx = findCol(headers, ["source title", "name", "platform", "title"]);
      const pricingIdx = findCol(headers, ["pricing", "price", "收费", "费用"]);

      format = headers.some((h) => h.includes("ascore") || h.includes("source url") || h.includes("authority score"))
        ? "semrush_csv"
        : "generic_csv";

      for (let i = 1; i < rows.length; i++) {
        const r = rows[i];
        totalRows++;
        const rawUrl = sourceUrlIdx >= 0 ? r[sourceUrlIdx] : "";
        const rawDomain = domainIdx >= 0 ? r[domainIdx] : "";
        const root = extractRootDomain(rawUrl || rawDomain);
        if (!root) continue;

        const dr = drIdx >= 0 ? parseIntLoose(r[drIdx]) : null;
        const traffic = trafficIdx >= 0 ? parseIntLoose(r[trafficIdx]) : null;
        const nfRaw = nofollowIdx >= 0 ? (r[nofollowIdx] || "").toLowerCase() : "";
        let rel: string | null = null;
        if (nfRaw === "true" || nfRaw === "yes" || nfRaw === "1" || nfRaw.includes("nofollow")) {
          rel = "nofollow";
        } else if (nfRaw === "false" || nfRaw === "no" || nfRaw === "0" || nfRaw.includes("dofollow")) {
          rel = "dofollow";
        }

        const priceRaw = pricingIdx >= 0 ? (r[pricingIdx] || "").toLowerCase() : "";
        let pricing: PricingType = "free";
        if (/paid|付费|\$/.test(priceRaw)) pricing = "paid";
        else if (/freemium|插队/.test(priceRaw)) pricing = "freemium";

        const existing = map.get(root);
        const fullUrl = rawUrl && /^https?:\/\//i.test(rawUrl) ? rawUrl : null;
        if (existing) {
          if (fullUrl && existing.sample_urls.length < 3 && !existing.sample_urls.includes(fullUrl)) {
            existing.sample_urls.push(fullUrl);
          }
          if (dr != null && (existing.dr == null || dr > existing.dr)) existing.dr = dr;
          if (traffic != null && (existing.monthly_traffic == null || traffic > existing.monthly_traffic)) {
            existing.monthly_traffic = traffic;
          }
          if (rel === "dofollow" && existing.measured_rel !== "dofollow") {
            existing.measured_rel = "dofollow";
          }
        } else {
          const sampleUrls = fullUrl ? [fullUrl] : [];
          const name = (nameIdx >= 0 && r[nameIdx] ? r[nameIdx].slice(0, 60) : "") || root;
          map.set(root, {
            root_domain: root,
            name,
            submit_url: null,
            sample_urls: sampleUrls,
            resource_type: inferResourceType(sampleUrls, defaultType),
            content_carrier: inferContentCarrier(root, sampleUrls, defaultCarrier),
            dr,
            monthly_traffic: traffic,
            measured_rel: rel,
            pricing,
            language: defaultLang,
          });
        }
      }
    }
  } else {
    // Plain URL / domain list (one per line, optionally tab/comma separated)
    for (const line of lines) {
      totalRows++;
      const token = line.split(/[\t,\s]+/)[0] || "";
      const root = extractRootDomain(token);
      if (!root) continue;
      const fullUrl = /^https?:\/\//i.test(token) ? token : null;
      const existing = map.get(root);
      if (existing) {
        if (fullUrl && existing.sample_urls.length < 3 && !existing.sample_urls.includes(fullUrl)) {
          existing.sample_urls.push(fullUrl);
        }
      } else {
        const sampleUrls = fullUrl ? [fullUrl] : [];
        map.set(root, {
          root_domain: root,
          name: root,
          submit_url: fullUrl && /\/(submit|add|register|signup)/i.test(fullUrl) ? fullUrl : null,
          sample_urls: sampleUrls,
          resource_type: inferResourceType(sampleUrls, defaultType),
          content_carrier: inferContentCarrier(root, sampleUrls, defaultCarrier),
          dr: null,
          monthly_traffic: null,
          measured_rel: null,
          pricing: "free",
          language: defaultLang,
        });
      }
    }
  }

  return {
    format,
    totalRows,
    items: Array.from(map.values()),
  };
}
