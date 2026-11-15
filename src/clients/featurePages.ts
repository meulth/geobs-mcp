import { LIMITS } from "../config";
import { GeoBsError } from "../errors";
import { fetchJson, type FetchLike } from "../http";
import type { FeatureCollection, GeoJsonFeature, OgcLink } from "./ogcFeatures";

export interface FeaturePagination {
  maxPages: number;
  pagesFetched: number;
  candidatesReceived: number;
  candidatesUnique: number;
  responseBytes: number;
  budget: { maxCandidates: number; maxBytes: number; timeoutMs: number };
  terminalReached: boolean;
  stopReason: string;
  reasons: string[];
  errorCode?: string;
  sources: Array<{ url: string; retrievedAt: string; numberReceived: number; bytes: number; responseCrs: string | null }>;
}

// Parse only an offset from a validated same-query link. Never fetch its URL.
function nextOffset(links: OgcLink[] | undefined, base: URL, expected: number): number | null {
  const next = (links ?? []).filter(link => link.rel === "next");
  if (!next.length) return null;
  if (next.length !== 1 || typeof next[0]?.href !== "string" || next[0].href.length > 20_000 || /[\\\s]/.test(next[0].href)) {
    throw new Error("Invalid next link");
  }
  const url = new URL(next[0].href, base);
  if (!["http:", "https:"].includes(url.protocol) || url.hostname !== base.hostname || url.port ||
      url.username || url.password || url.hash || url.pathname !== base.pathname) throw new Error("Invalid next target");
  for (const key of url.searchParams.keys()) {
    if (!base.searchParams.has(key) && key !== "offset" && key !== "MAP") throw new Error("Changed query");
  }
  for (const key of base.searchParams.keys()) {
    if (JSON.stringify(url.searchParams.getAll(key)) !== JSON.stringify(base.searchParams.getAll(key))) throw new Error("Changed query");
  }
  const map = url.searchParams.getAll("MAP");
  if (map.length && (map.length !== 1 || map[0] !== "Public_latest_published")) throw new Error("Changed map");
  const offset = url.searchParams.getAll("offset");
  if (offset.length !== 1 || !/^[1-9]\d*$/.test(offset[0]!) || !Number.isSafeInteger(Number(offset[0])) || Number(offset[0]) !== expected) {
    throw new Error("Invalid next offset");
  }
  return Number(offset[0]);
}

export async function loadFeaturePages(base: URL, maxPages: number, deadline: number, fetcher: FetchLike) {
  const pageSize = Number(base.searchParams.get("limit"));
  const features: GeoJsonFeature[] = [];
  const identities = new Map<string, string>();
  const reasons = new Set<string>();
  const pagination: FeaturePagination = {
    maxPages, pagesFetched: 0, candidatesReceived: 0, candidatesUnique: 0, responseBytes: 0,
    budget: { maxCandidates: maxPages * pageSize, maxBytes: LIMITS.maxFeatureBytes, timeoutMs: LIMITS.timeoutMs },
    terminalReached: false, stopReason: "page_limit", reasons: [], sources: []
  };
  let url = new URL(base), first: FeatureCollection | undefined, last: FeatureCollection | undefined;
  let rawCount = 0, locallyTruncated = false, responseCrs: string | null = null, allCrsConfirmed = true;
  const stop = (reason: string) => { pagination.stopReason = reason; reasons.add(reason); };
  for (let page = 0; page < maxPages; page++) {
    const remaining = deadline - performance.now();
    if (remaining <= 0) {
      if (!first) throw new GeoBsError("TIMEOUT", "The feature query exceeded its total time budget.", true);
      stop("time_budget"); break;
    }
    const bytesLeft = LIMITS.maxFeatureBytes - pagination.responseBytes;
    if (bytesLeft <= 0) { stop("byte_budget"); break; }
    let data: FeatureCollection;
    try {
      const response = await fetchJson<FeatureCollection>(url, {
        fetcher, headers: { accept: "application/geo+json" },
        maxBytes: Math.min(5_000_000, bytesLeft), timeoutMs: remaining
      });
      if (performance.now() > deadline) throw new GeoBsError("TIMEOUT", "The feature query exceeded its total time budget.", true);
      data = response.data;
      if (!Array.isArray(data?.features) || data.features.some(f => !f || typeof f !== "object" || Array.isArray(f)) ||
          (data.links !== undefined && (!Array.isArray(data.links) || data.links.some(l => !l || typeof l !== "object")))) {
        throw new GeoBsError("INVALID_UPSTREAM_RESPONSE", "The OGC feature page is invalid.");
      }
      const crs = response.headers.get("content-crs");
      if (crs && crs.trim().replace(/^<|>$/g, "") !== base.searchParams.get("crs")) {
        throw new GeoBsError("INVALID_UPSTREAM_RESPONSE", "The feature page CRS conflicts with the requested CRS.");
      }
      allCrsConfirmed &&= crs !== null;
      responseCrs = crs;
      pagination.sources.push({ url: url.href, retrievedAt: new Date().toISOString(),
        numberReceived: data.features.length, bytes: response.bytes, responseCrs: crs });
      pagination.pagesFetched++;
      pagination.responseBytes += response.bytes;
    } catch (error) {
      if (!first || !(error instanceof GeoBsError) || error.code === "INVALID_UPSTREAM_RESPONSE") throw error;
      pagination.errorCode = error.code;
      stop(error.code === "TIMEOUT" ? "time_budget" : error.code === "RESPONSE_TOO_LARGE" ? "byte_budget" : "page_error");
      break;
    }
    first ??= data;
    last = data;
    const rows = data.features!;
    if (data.numberMatched !== first.numberMatched) reasons.add("inconsistent_counts");
    if (data.numberReturned != null && (!Number.isSafeInteger(data.numberReturned) || data.numberReturned !== rows.length)) reasons.add("inconsistent_counts");
    rawCount += rows.length;
    locallyTruncated ||= rows.length > pageSize;
    for (const feature of rows.slice(0, pageSize)) {
      if (maxPages === 1) { features.push(feature); continue; }
      if (feature.id === undefined) { reasons.add("missing_feature_ids"); features.push(feature); continue; }
      if (typeof feature.id !== "string" && (typeof feature.id !== "number" || !Number.isFinite(feature.id))) {
        throw new GeoBsError("INVALID_UPSTREAM_RESPONSE", "The feature ID is invalid.");
      }
      const key = `${typeof feature.id}:${feature.id}`, value = JSON.stringify(feature);
      if (identities.has(key)) {
        reasons.add(identities.get(key) === value ? "duplicate_features" : "conflicting_features");
      } else { identities.set(key, value); features.push(feature); }
    }
    pagination.candidatesReceived = rawCount;
    pagination.candidatesUnique = features.length;
    if (locallyTruncated) { stop("candidate_limit"); break; }
    let offset: number | null;
    try { offset = nextOffset(data.links, base, rawCount); }
    catch { stop("invalid_next_link"); break; }
    if (offset === null) {
      pagination.terminalReached = true; pagination.stopReason = "end"; break;
    }
    if (!rows.length) { stop("empty_page_with_next"); break; }
    if (page + 1 === maxPages) { stop("page_limit"); break; }
    // Reconstruct from trusted initial query; keep scheme, scope and filters.
    url = new URL(base); url.searchParams.set("offset", String(offset));
  }
  pagination.reasons = [...reasons];
  const hasNext = (last?.links ?? []).some(l => l.rel === "next");
  return {
    featureCollection: { ...first!, features, numberReturned: rawCount, links: last?.links },
    evidence: {
      url: base.href, retrievedAt: pagination.sources[0]!.retrievedAt,
      responseCrs: allCrsConfirmed ? responseCrs : null,
      rawCount, locallyTruncated, hasNext, pagination
    }
  };
}
