import { afterEach, describe, expect, it, vi } from "vitest";
import { OgcFeaturesClient, type GeoJsonFeature } from "../../src/clients/ogcFeatures";
import { queryFeatures } from "../../src/tools/queryFeatures";
import { CRS } from "../../src/config";
import { fetchJson } from "../../src/http";
import { McpServer } from "@modelcontextprotocol/server";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { registerQueryFeatures } from "../../src/tools/queryFeatures";

const id = "ch.bs.synthetic_test.points";
const center = { x: 2600000, y: 1200000, epsg: 2056 };
const bbox = [2600000, 1200000, 2601000, 1201000];
function features(n: number, start = 0): GeoJsonFeature[] {
  return Array.from({ length: n }, (_, i) => ({ type: "Feature", id: start + i, properties: {},
    geometry: { type: "Point", coordinates: [center.x + 100 + start + i, center.y] } }));
}
type Page = (url: URL, index: number) => Response;
function fixture(page: Page) {
  let count = 0;
  const fetcher = vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    if (!url.pathname.endsWith("/items")) return Response.json({ id, crs: [CRS[2056]] });
    return page(url, count++);
  });
  return { client: new OgcFeaturesClient(fetcher), fetcher };
}
function response(url: URL, rows: GeoJsonFeature[], total: number | null, more: boolean, mutate?: (u: URL) => void) {
  const next = new URL(url); next.protocol = "http:"; next.searchParams.set("MAP", "Public_latest_published");
  next.searchParams.set("offset", String(Number(url.searchParams.get("offset") ?? 0) + rows.length));
  mutate?.(next);
  return Response.json({ features: rows, numberMatched: total, numberReturned: rows.length,
    links: more ? [{ rel: "next", href: next.href }] : [] }, { headers: { "content-crs": CRS[2056] } });
}
const input = { collectionId: id, bbox, maxPages: 5, limit: 25 };
afterEach(() => vi.restoreAllMocks());

describe("bounded feature pagination", () => {
  it("publishes the bounded page input and includes pagination in MCP text and structured JSON", async () => {
    const f = fixture((url, i) => response(url, features(i ? 1 : 25, i * 25), 26, !i));
    const server = new McpServer({ name: "pagination-test", version: "1" });
    registerQueryFeatures(server, f.client);
    const client = new Client({ name: "pagination-test", version: "1" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a); await client.connect(b);
    try {
      const tools = await client.listTools();
      expect(tools.tools[0]?.inputSchema.properties?.maxPages).toMatchObject({ maximum: 5, default: 1 });
      const result = await client.callTool({ name: "query_features_ogc", arguments: input });
      expect(result.isError).toBeFalsy();
      const text = result.content.filter(c => c.type === "text").map(c => c.text);
      expect(text[0]).toContain("Pages loaded: 2/5; stop: end");
      expect(JSON.parse(text[1]!)).toEqual(result.structuredContent);
      expect(result.structuredContent).toMatchObject({ pagination: { pagesFetched: 2 }, coverage: { candidatesComplete: true } });
    } finally { await client.close(); await server.close(); }
  });
  it("loads a complete chain over HTTPS, preserves scope, and separates candidate and output completeness", async () => {
    const f = fixture((url, i) => response(url, features(i === 2 ? 3 : 25, i * 25), 53, i < 2));
    const result = await queryFeatures(f.client, { ...input, filters: [{ property: "Typ", value: "Baum" }], properties: ["Typ"] });
    expect(result.pagination).toMatchObject({ pagesFetched: 3, candidatesReceived: 53, candidatesUnique: 53, terminalReached: true, stopReason: "end" });
    expect(result.coverage).toMatchObject({ candidatesComplete: true, complete: false, reasons: ["result_limit"] });
    expect(result.features).toHaveLength(25);
    const urls = f.fetcher.mock.calls.slice(1).map(([u]) => new URL(String(u)));
    expect(urls.map(u => u.searchParams.get("offset"))).toEqual([null, "25", "50"]);
    for (const u of urls) {
      expect(u.protocol).toBe("https:"); expect(u.searchParams.has("MAP")).toBe(false);
      expect(u.searchParams.get("Typ")).toBe("Baum"); expect(u.searchParams.get("bbox")).toBe(bbox.join(","));
      expect(u.searchParams.get("properties")).toBe("Typ");
    }
    expect(result.pagination?.sources).toHaveLength(3);
  });

  it("sorts points from all pages before the final limit, including a closest point on the last page", async () => {
    const f = fixture((url, i) => response(url, i ? [{ ...features(1)[0]!, id: 999,
      geometry: { type: "Point", coordinates: [center.x, center.y] } }] : features(25), 26, !i));
    const result = await queryFeatures(f.client, { collectionId: id, spatialMode: "circle", point: { ...center, radius: 300 }, maxPages: 5, limit: 1 });
    expect(result.features).toMatchObject([{ id: 999, distanceMeters: 0 }]);
    expect(result.coverage.candidatesComplete).toBe(true);
    expect(result.coverage.reasons).toContain("result_limit");
  });

  it("keeps default calls on one page and marks page-budget stops", async () => {
    const f = fixture(url => response(url, features(Number(url.searchParams.get("limit"))), 200, true));
    const result = await queryFeatures(f.client, { collectionId: id, bbox });
    expect(result.pagination).toMatchObject({ pagesFetched: 1, maxPages: 1, stopReason: "page_limit" });
    expect(result.features).toHaveLength(10); expect(f.fetcher).toHaveBeenCalledTimes(2);
    expect(result.coverage.complete).toBe(false);
  });

  it("never fetches a sixth page or returns more than 25 final objects", async () => {
    const f = fixture((url, i) => response(url, features(25, i * 25), 1000, true));
    const result = await queryFeatures(f.client, input);
    expect(result.pagination).toMatchObject({ pagesFetched: 5, candidatesReceived: 125, stopReason: "page_limit" });
    expect(result.features).toHaveLength(25); expect(f.fetcher).toHaveBeenCalledTimes(6);
  });

  it.each([
    (u: URL) => { u.hostname = "example.com"; },
    (u: URL) => { u.port = "444"; },
    (u: URL) => { u.username = "secret"; },
    (u: URL) => { u.hash = "fragment"; },
    (u: URL) => { u.pathname = "/other"; },
    (u: URL) => { u.searchParams.set("bbox", "0,0,1,1"); },
    (u: URL) => { u.searchParams.set("crs", CRS[4326]); },
    (u: URL) => { u.searchParams.set("MAP", "other"); },
    (u: URL) => { u.searchParams.append("offset", "25"); },
    (u: URL) => { u.searchParams.set("offset", "0"); },
    (u: URL) => { u.searchParams.set("offset", "26"); },
    (u: URL) => { u.searchParams.set("apikey", "injected"); },
    (u: URL) => { u.searchParams.set("filter", "injected"); },
    (u: URL) => { u.searchParams.append("crs", CRS[2056]); },
    (u: URL) => { u.searchParams.delete("bbox"); }
  ])("refuses modified targets/query context without a follow-up request (%#)", async mutate => {
    const f = fixture(url => response(url, features(25), 50, true, mutate));
    const result = await queryFeatures(f.client, input);
    expect(result.pagination?.stopReason).toBe("invalid_next_link");
    expect(result.coverage.complete).toBe(false); expect(f.fetcher).toHaveBeenCalledTimes(2);
  });

  it.each([429, 503, 302])("exposes a later page failure %i as incomplete and does not retry or follow redirects", async status => {
    const f = fixture((url, i) => i ? new Response("untrusted secret detail", { status, headers: { location: "https://example.com" } }) : response(url, features(25), 50, true));
    const result = await queryFeatures(f.client, input);
    expect(result.pagination).toMatchObject({ pagesFetched: 1, stopReason: "page_error" });
    expect(result.coverage.complete).toBe(false); expect(f.fetcher).toHaveBeenCalledTimes(3);
    expect(JSON.stringify(result)).not.toContain("secret detail");
  });

  it("still throws first-page failures", async () => {
    const f = fixture(() => new Response(null, { status: 503 }));
    await expect(queryFeatures(f.client, input)).rejects.toMatchObject({ code: "UPSTREAM_UNAVAILABLE" });
  });

  it("deduplicates typed IDs but marks duplicate/conflicting/missing identities incomplete", async () => {
    const f = fixture((url, i) => response(url, i ? [{ ...features(1)[0]!, properties: { changed: true } },
      { ...features(1)[0]!, id: "0" }, { type: "Feature", properties: {} }] : features(25), 28, !i));
    const result = await queryFeatures(f.client, input);
    expect(result.pagination?.candidatesUnique).toBe(27);
    expect(result.coverage.reasons).toEqual(expect.arrayContaining(["conflicting_features", "missing_feature_ids"]));
    expect(result.coverage.candidatesComplete).toBe(false);
  });

  it("retains unknown totals and catches changing/per-page inconsistent counts", async () => {
    const unknown = fixture(url => response(url, features(2), null, false));
    expect((await queryFeatures(unknown.client, input)).coverage.reasons).toContain("unknown_total");
    const changed = fixture((url, i) => response(url, features(i ? 1 : 25, i * 25), i ? 27 : 26, !i));
    expect((await queryFeatures(changed.client, input)).coverage.reasons).toContain("inconsistent_counts");
  });

  it("keeps a completed small chain complete, including an empty terminal page", async () => {
    const f = fixture((url, i) => response(url, i ? [] : features(3), 3, !i));
    const result = await queryFeatures(f.client, input);
    expect(result.coverage).toMatchObject({ complete: true, candidatesComplete: true, reasons: [] });
    expect(result.pagination).toMatchObject({ pagesFetched: 2, terminalReached: true, stopReason: "end" });
  });

  it("refuses ambiguous next links and flags raw overflow without loading more", async () => {
    const ambiguous = fixture(url => {
      const next = new URL(url); next.searchParams.set("offset", "25");
      return Response.json({ features: features(25), numberMatched: 50,
        links: [{ rel: "next", href: next.href }, { rel: "next", href: next.href }] });
    });
    expect((await queryFeatures(ambiguous.client, input)).pagination?.stopReason).toBe("invalid_next_link");
    expect(ambiguous.fetcher).toHaveBeenCalledTimes(2);
    const overflow = fixture(url => response(url, features(26), 26, false));
    const result = await queryFeatures(overflow.client, input);
    expect(result.pagination?.stopReason).toBe("candidate_limit");
    expect(result.coverage.complete).toBe(false);
    expect(overflow.fetcher).toHaveBeenCalledTimes(2);
  });

  it("does not start page requests after metadata used up the shared deadline", async () => {
    let clock = 0;
    vi.spyOn(performance, "now").mockImplementation(() => clock);
    const fetcher = vi.fn(async () => { clock = 15001; return Response.json({ id, crs: [CRS[2056]] }); });
    await expect(queryFeatures(new OgcFeaturesClient(fetcher), input)).rejects.toMatchObject({ code: "TIMEOUT" });
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it("fails on later contradictory CRS instead of claiming meter distances", async () => {
    const f = fixture((url, i) => i ? Response.json({ features: features(1) }, { headers: { "content-crs": CRS[4326] } }) : response(url, features(25), 26, true));
    await expect(queryFeatures(f.client, input)).rejects.toMatchObject({ code: "INVALID_UPSTREAM_RESPONSE" });
  });

  it("applies the shared deadline to metadata and all pages without accepting a late page", async () => {
    let clock = 0;
    vi.spyOn(performance, "now").mockImplementation(() => clock);
    const f = fixture((url, i) => { clock += i ? 15001 : 1000; return response(url, features(25, i * 25), 100, true); });
    const result = await queryFeatures(f.client, input);
    expect(result.pagination).toMatchObject({ pagesFetched: 1, stopReason: "time_budget", errorCode: "TIMEOUT" });
    expect(f.fetcher).toHaveBeenCalledTimes(3);
  });

  it("applies the cumulative byte budget even though both pages fit the per-page limit", async () => {
    const rows = [{ ...features(1)[0]!, properties: { large: "x".repeat(4_100_000) } }];
    const f = fixture((url, i) => response(url, [{ ...rows[0]!, id: i }], 2, !i));
    const result = await f.client.queryFeatures(id, { bbox: [2600000, 1200000, 2601000, 1201000], maxPages: 5 });
    expect(result.evidence?.pagination).toMatchObject({ pagesFetched: 1, stopReason: "byte_budget", errorCode: "RESPONSE_TOO_LARGE" });
    expect(result.featureCollection.features).toHaveLength(1);
  });

  it("cancels a stalled body when its request deadline expires", async () => {
    const cancel = vi.fn();
    const fetcher = vi.fn(async () => new Response(new ReadableStream({ cancel })));
    await expect(fetchJson("https://api.geo.bs.ch/ogc/v1/wfs3/collections", { fetcher, timeoutMs: 5 }))
      .rejects.toMatchObject({ code: "TIMEOUT" });
    expect(cancel).toHaveBeenCalledOnce();
  });

  it.each([0, 6, 1.5, -1])("rejects an invalid page budget %s before any request", async maxPages => {
    const f = fixture(() => Response.json({}));
    await expect(queryFeatures(f.client, { ...input, maxPages })).rejects.toThrow();
    expect(f.fetcher).not.toHaveBeenCalled();
  });
});
