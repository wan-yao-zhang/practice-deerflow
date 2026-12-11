#!/usr/bin/env node
/**
 * Local AITDK monthly traffic enricher for Githubbox Backlink Workbench.
 *
 * Why local?
 *   Runs on your Mac (avoids CF Worker datacenter IP blocks & subrequest limits, $0 CF cost).
 *   Caches results in .aitdk-cache.json so domains are never re-fetched unnecessarily.
 *
 * Usage:
 *   node scripts/enrich-aitdk-traffic.mjs
 *   node scripts/enrich-aitdk-traffic.mjs --base https://githubbox.info --limit 100 --delay 1500
 *   node scripts/enrich-aitdk-traffic.mjs --dry-run
 */

import fs from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
function getArg(name, fallback) {
  const idx = args.indexOf(name);
  if (idx !== -1 && args[idx + 1] && !args[idx + 1].startsWith("--")) {
    return args[idx + 1];
  }
  return fallback;
}
const BASE = (getArg("--base", "https://githubbox.info") || "https://githubbox.info").replace(/\/+$/, "");
const LIMIT = Number(getArg("--limit", "100"));
const DELAY_MS = Number(getArg("--delay", "1500"));
const DRY_RUN = args.includes("--dry-run");
const CACHE_PATH = path.resolve(process.cwd(), ".aitdk-cache.json");

function loadCache() {
  try {
    return JSON.parse(fs.readFileSync(CACHE_PATH, "utf8"));
  } catch {
    return {};
  }
}

function saveCache(cache) {
  fs.writeFileSync(CACHE_PATH, JSON.stringify(cache, null, 2), "utf8");
}

function parseNumberWithSuffix(raw) {
  if (!raw) return null;
  const cleaned = String(raw).trim().toLowerCase().replace(/,/g, "");
  const m = cleaned.match(/^([\d.]+)\s*([kmb])?$/);
  if (!m) return null;
  let val = Number(m[1]);
  if (!Number.isFinite(val)) return null;
  if (m[2] === "k") val *= 1_000;
  else if (m[2] === "m") val *= 1_000_000;
  else if (m[2] === "b") val *= 1_000_000_000;
  return Math.round(val);
}

/**
 * Extract Total Visits from aitdk.com/traffic/<domain> HTML.
 * Supports multiple HTML/JSON patterns used by AITDK public pages.
 */
function extractTotalVisits(html) {
  // Pattern 1: embedded JSON "visits":123456 or "totalVisits":123456
  const jsonMatch = html.match(/"(?:total_?visits|totalVisits|monthlyVisits|visits)"\s*:\s*"?([\d.,]+\s*[KMBkmb]?)"?/i);
  if (jsonMatch) {
    const n = parseNumberWithSuffix(jsonMatch[1]);
    if (n != null) return n;
  }

  // Pattern 2: "Total Visits" label followed closely by a metric number
  const text = html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ");
  const labelMatch = text.match(/Total\s+Visits[^0-9<]{0,40}([\d.,]+\s*[KMBkmb]?)/i);
  if (labelMatch) {
    const n = parseNumberWithSuffix(labelMatch[1]);
    if (n != null) return n;
  }

  // Pattern 3: "< 5K" or "No data" -> 0
  if (/no\s+data|not\s+enough\s+data/i.test(text)) {
    return 0;
  }
  return null;
}

async function fetchAitdkTraffic(domain) {
  const url = `https://aitdk.com/traffic/${encodeURIComponent(domain)}`;
  const res = await fetch(url, {
    headers: {
      "user-agent":
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
      accept: "text/html,application/xhtml+xml",
    },
  });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}`);
  }
  const html = await res.text();
  return extractTotalVisits(html);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  console.log(`[AITDK] Fetching resources missing monthly_traffic from ${BASE} (limit=${LIMIT})...`);
  const listRes = await fetch(`${BASE}/backlinks/api/resources?missing_traffic=1&limit=${LIMIT}`);
  if (!listRes.ok) {
    throw new Error(`Failed to fetch resources: HTTP ${listRes.status}`);
  }
  const listJson = await listRes.json();
  const items = listJson.items || [];
  console.log(`[AITDK] Found ${items.length} domains missing traffic.`);
  if (items.length === 0) return;

  const cache = loadCache();
  const updates = [];

  for (let i = 0; i < items.length; i++) {
    const domain = items[i].root_domain;
    if (cache[domain] && typeof cache[domain].monthly_traffic === "number") {
      console.log(`  [${i + 1}/${items.length}] ${domain} -> ${cache[domain].monthly_traffic} (cache)`);
      updates.push({ root_domain: domain, monthly_traffic: cache[domain].monthly_traffic });
      continue;
    }

    try {
      const visits = await fetchAitdkTraffic(domain);
      const val = visits == null ? 0 : visits;
      cache[domain] = { monthly_traffic: val, checked_at: new Date().toISOString() };
      saveCache(cache);
      updates.push({ root_domain: domain, monthly_traffic: val });
      console.log(`  [${i + 1}/${items.length}] ${domain} -> ${val}`);
    } catch (err) {
      console.warn(`  [${i + 1}/${items.length}] ${domain} -> ERROR: ${err.message}`);
    }

    if (i < items.length - 1) {
      await sleep(DELAY_MS);
    }
  }

  console.log(`[AITDK] Prepared ${updates.length} traffic updates.`);
  if (DRY_RUN || updates.length === 0) {
    console.log(DRY_RUN ? "[AITDK] --dry-run enabled, skipping upload." : "[AITDK] Nothing to upload.");
    return;
  }

  // Push back in chunks of 50
  for (let i = 0; i < updates.length; i += 50) {
    const chunk = updates.slice(i, i + 50);
    const pushRes = await fetch(`${BASE}/backlinks/api/import`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ source_batch: "aitdk-enrich", items: chunk }),
    });
    const pushJson = await pushRes.json();
    console.log(`[AITDK] Uploaded chunk ${i + 1}-${i + chunk.length}:`, JSON.stringify(pushJson));
  }
}

main().catch((err) => {
  console.error("[AITDK] Fatal:", err);
  process.exit(1);
});
