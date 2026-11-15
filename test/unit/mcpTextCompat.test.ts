import { afterEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/client";
import type { CallToolResult } from "@modelcontextprotocol/client";
import { createGeoBsServer } from "../../src/mcp/server";
import { CRS, LIMITS } from "../../src/config";
import { jsonByteLength } from "../../src/mcp/results";
import { createCatalogSnapshot } from "../../src/catalog";

/**
 * Regression coverage for a real MCP-client incompatibility: some clients
 * (observed with Claude) only read a tool result's `content` text blocks and
 * never look at `structuredContent`, while others (observed with ChatGPT and
 * MCP Inspector) do read `structuredContent`. The bug was that this server's
 * `content` held only a short human summary ("Found 1 location result(s)…"),
 * so a text-only client had no coordinates, IDs or other values to carry
 * into the next tool call — even though the same data was present in
 * `structuredContent`.
 *
 * These tests connect a real MCP `Client` to the server over an in-memory
 * transport (so the exact wire-level `tools/call` result is exercised, not
 * just our own helper) and assert that every tool's `content` array also
 * carries the complete structured result as JSON text.
 */

function egridFor(url: URL): string | null {
  const match = url.pathname.match(/\/collections\/([^/]+)\/items$/);
  return match ? decodeURIComponent(match[1]!) : null;
}

const STNA_COLLECTION_ID = "ch.bs.strassennamen_stna";
const PARCEL_COLLECTION_ID = "ch.bs.liegenschaften_las";
const CRS_2056 = CRS[2056];

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" }
  });
}

function routeFetch(url: URL): Response | undefined {
  const { pathname, searchParams } = url;

  if (pathname === "/search/v2/search") {
    return jsonResponse([
      {
        label: "Schauenburgerstrasse 17, 4051 Basel ",
        layer_name: "Adresse",
        details: { street: "Schauenburgerstrasse", number: "17", plz: "4051" },
        geom: "POINT (2611234.567 1267890.123)"
      }
    ]);
  }

  if (pathname === "/stac/v1/collections/STNA") {
    return jsonResponse({
      id: "STNA",
      title: "Strassennamen",
      description: "Strassen und Plätze in Basel-Stadt",
      stac_version: "1.0.0",
      links: []
    });
  }
  if (pathname === "/stac/v1/collections/STNA/items") {
    return jsonResponse({
      features: [
        { id: "item-1", bbox: [0, 0, 1, 1], properties: { datetime: null }, assets: {}, links: [] }
      ]
    });
  }

  if (pathname === "/ogc/v1/wfs3/collections") {
    return jsonResponse({
      collections: [
        {
          id: STNA_COLLECTION_ID,
          title: "Strassennamen",
          crs: [CRS_2056]
        },
        {
          id: PARCEL_COLLECTION_ID,
          title: "Liegenschaft Basel-Stadt",
          crs: [CRS_2056]
        }
      ]
    });
  }
  if (pathname === `/ogc/v1/wfs3/collections/${STNA_COLLECTION_ID}`) {
    return jsonResponse({ id: STNA_COLLECTION_ID, title: "Strassennamen", crs: [CRS_2056] });
  }
  if (pathname === `/ogc/v1/wfs3/collections/${PARCEL_COLLECTION_ID}`) {
    return jsonResponse({ id: PARCEL_COLLECTION_ID, title: "Liegenschaft Basel-Stadt", crs: [CRS_2056] });
  }
  if (pathname === `/ogc/v1/wfs3/collections/${STNA_COLLECTION_ID}/items`) {
    return jsonResponse({
      features: [
        {
          type: "Feature",
          id: "feat-1",
          properties: { strasse: "Schauenburgerstrasse" }
        }
      ]
    });
  }
  if (pathname === `/ogc/v1/wfs3/collections/${PARCEL_COLLECTION_ID}/items`) {
    return jsonResponse({
      features: [
        {
          type: "Feature",
          id: "parcel-1",
          properties: { EGRID: "CH773573575017", Parzellennummer: "1017" }
        }
      ]
    });
  }

  if (pathname === "/getegrid/json/") {
    return jsonResponse({ GetEGRIDResponse: [{ egrid: "CH773573575017", number: "1017", identDN: "BSS100000000" }] });
  }

  if (pathname === "/grundstueckinfo/v1/realestatesinformation") {
    const ids = searchParams.get("ids");
    return jsonResponse({
      Date: "2026-08-28",
      RealEstates: [
        {
          EGRID: ids,
          Address: "Schauenburgerstrasse 17, 4051 Basel",
          LandCoverageInfo: [{ Type: "Gebäude", Area: 123 }]
        }
      ]
    });
  }

  return undefined;
}

async function connectClient() {
  const snapshot = await createCatalogSnapshot([
    { id: STNA_COLLECTION_ID, title: "Strassennamen", crs: [CRS_2056] },
    { id: PARCEL_COLLECTION_ID, title: "Liegenschaft Basel-Stadt", crs: [CRS_2056] }
  ]);
  const server = createGeoBsServer({ GEOBS_API_KEY: "test-key" }, { get: async () => snapshot });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test-client", version: "0.0.0" });
  await Promise.all([
    client.connect(clientTransport),
    server.connect(serverTransport)
  ]);
  return { client, server };
}

function textBlocks(result: CallToolResult): string[] {
  return result.content
    .filter((block): block is { type: "text"; text: string } => block.type === "text")
    .map((block) => block.text);
}

/**
 * A standards-conformant client that only reads `content` (never
 * `structuredContent`) must still be able to recover the full structured
 * result. This is exactly what a text-only client sees.
 */
function structuredContentFromText(result: CallToolResult): unknown {
  for (const text of textBlocks(result)) {
    try {
      return JSON.parse(text);
    } catch {
      // not every text block is JSON (e.g. the human-readable summary)
    }
  }
  return undefined;
}

// The schema is valid JSON Schema with prefixItems alone, but tool importers
// can require an explicit homogeneous items schema. Check what tools/list
// actually publishes, not just Zod's runtime validation.
function expectPortableArrays(value: unknown): void {
  if (value === null || typeof value !== "object") return;
  if (Array.isArray(value)) {
    value.forEach(expectPortableArrays);
    return;
  }
  const schema = value as Record<string, unknown>;
  expect(schema).not.toHaveProperty("prefixItems");
  if (typeof schema.pattern === "string") {
    expect(schema.pattern).not.toMatch(/\\[pP]\{/);
  }
  if (schema.type === "array") {
    expect(schema.items).toBeTypeOf("object");
    expect(schema.items).not.toBeNull();
    expect(Array.isArray(schema.items)).toBe(false);
  }
  Object.values(schema).forEach(expectPortableArrays);
}

describe("MCP tool results are readable from `content` alone (client-neutral fix)", () => {
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
    const response = routeFetch(url);
    if (!response) throw new Error(`Unmocked request: ${url.toString()}`);
    return response;
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    fetchMock.mockClear();
  });

  it("circle mode publishes the same distances and incomplete coverage to text-only and structured clients", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/items")) return jsonResponse({
        numberMatched: 63, numberReturned: 2,
        features: [
          { type: "Feature", id: "corner", geometry: { type: "Point", coordinates: [2600300, 1200300] } },
          { type: "Feature", id: "edge", geometry: { type: "Point", coordinates: [2600180, 1200240] } }
        ], links: [{ rel: "next", href: "https://example.invalid/never-follow" }]
      });
      return jsonResponse({ id: STNA_COLLECTION_ID, crs: [CRS_2056] });
    }));
    const { client, server } = await connectClient();
    try {
      const result = await client.callTool({ name: "query_features_ogc", arguments: {
        collectionId: STNA_COLLECTION_ID, spatialMode: "circle",
        point: { x: 2600000, y: 1200000, epsg: 2056, radius: 300 }
      } });
      expect(result.isError).toBeFalsy();
      expect(structuredContentFromText(result)).toEqual(result.structuredContent);
      expect(result.structuredContent).toMatchObject({
        numberReturned: 1, coverage: { complete: false },
        features: [{ id: "edge", distanceMeters: 300 }]
      });
      const listed = await client.listTools();
      expectPortableArrays(listed);
      expect(listed.tools).toHaveLength(7);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("search_api_v2: content text alone contains reusable coordinates, matching structuredContent", async () => {
    vi.stubGlobal("fetch", fetchMock);
    const { client, server } = await connectClient();
    try {
      const result = await client.callTool({
        name: "search_api_v2",
        arguments: { query: "Schauenburgerstrasse 17" }
      });

      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toBeDefined();

      const fromText = structuredContentFromText(result);
      expect(fromText).toEqual(result.structuredContent);

      const results = (fromText as { results: Array<{ coordinate?: [number, number] }> }).results;
      expect(results[0]?.coordinate).toEqual([2611234.567, 1267890.123]);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("get_property_info: a point copied from search_api_v2's text resolves real estate info", async () => {
    vi.stubGlobal("fetch", fetchMock);
    const { client, server } = await connectClient();
    try {
      const search = await client.callTool({
        name: "search_api_v2",
        arguments: { query: "Schauenburgerstrasse 17" }
      });
      const searchData = structuredContentFromText(search) as {
        results: Array<{ coordinate: [number, number] }>;
      };
      const [x, y] = searchData.results[0]!.coordinate;

      const property = await client.callTool({
        name: "get_property_info",
        arguments: { point: { x, y, epsg: 2056 } }
      });

      expect(property.isError).toBeFalsy();
      const propertyFromText = structuredContentFromText(property);
      expect(propertyFromText).toEqual(property.structuredContent);
      expect(JSON.stringify(propertyFromText)).toContain("Schauenburgerstrasse");
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("cached search -> get_dataset_stac -> query_features_ogc preserves usable IDs and full text results", async () => {
    vi.stubGlobal("fetch", fetchMock);
    const { client, server } = await connectClient();
    try {
      const datasets = await client.callTool({
        name: "search_datasets_ogc",
        arguments: { query: "Strassen" }
      });
      expect(structuredContentFromText(datasets)).toEqual(datasets.structuredContent);
      expect(fetchMock).not.toHaveBeenCalled();
      const searchData = structuredContentFromText(datasets) as {
        collections: Array<{ id: string; stacDatasetId?: string }>;
        stacDatasetIdSource: string;
      };
      expect(searchData.stacDatasetIdSource).toBe("ogc_id_naming_convention");
      expect(searchData.collections[0]?.stacDatasetId).toBe("STNA");

      const dataset = await client.callTool({
        name: "get_dataset_stac",
        arguments: { id: searchData.collections[0]!.stacDatasetId }
      });
      expect(structuredContentFromText(dataset)).toEqual(dataset.structuredContent);
      const datasetText = textBlocks(dataset)[0]!;
      expect(datasetText).toContain("https://api.geo.bs.ch/stac/v1/collections/STNA");
      expect(datasetText).toContain("Metadata retrieved at");
      expect(datasetText).toContain("Dataset update date: unknown");
      expect(datasetText).toContain("request limit 10, one page only");
      expect(datasetText).toContain("Item list complete: false (unknown_total)");
      expect(dataset.structuredContent).toMatchObject({ source: { dataUpdatedAt: null },
        itemsCoverage: { complete: false, numberReturned: 1 } });
      const collectionId = (
        dataset.structuredContent as {
          ogcFeaturesDiscovery: { collections: Array<{ id: string }> };
        }
      ).ogcFeaturesDiscovery.collections[0]?.id;
      expect(collectionId).toBe(STNA_COLLECTION_ID);

      const features = await client.callTool({
        name: "query_features_ogc",
        arguments: { collectionId, bbox: [0, 0, 1, 1], limit: 5, includeGeometry: false }
      });
      expect(features.isError).toBeFalsy();
      expect(structuredContentFromText(features)).toEqual(features.structuredContent);
      expect(fetchMock.mock.calls.every(([input]) =>
        !["/stac/v1/collections", "/ogc/v1/wfs3/collections"].includes(new URL(String(input)).pathname)
      )).toBe(true);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("includes STAC partial failures in text without losing independent collection provenance", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      return url.pathname === "/stac/v1/collections/STNA/items"
        ? new Response(null, { status: 400 }) : routeFetch(url)!;
    }));
    const { client, server } = await connectClient();
    try {
      const result = await client.callTool({ name: "get_dataset_stac", arguments: { id: "STNA" } });
      expect(result.isError).toBeFalsy();
      expect(structuredContentFromText(result)).toEqual(result.structuredContent);
      expect(textBlocks(result)[0]).toContain("Item list complete: false (upstream_error)");
      expect(textBlocks(result)[0]).toContain("Partial failures: stac_items:");
      expect(textBlocks(result)[0]).toContain("https://api.geo.bs.ch/stac/v1/collections/STNA");
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("search_datasets_ogc -> query_features_ogc reuses exact IDs without fetching the full upstream catalog", async () => {
    vi.stubGlobal("fetch", fetchMock);
    const { client, server } = await connectClient();
    try {
      const search = await client.callTool({ name: "search_datasets_ogc", arguments: { query: "Strassennamen" } });
      expect(search.isError).toBeFalsy();
      expect(structuredContentFromText(search)).toEqual(search.structuredContent);
      expect(fetchMock).not.toHaveBeenCalled();
      const id = (search.structuredContent as { collections: Array<{ id: string }> }).collections[0]!.id;
      expect(id).toBe(STNA_COLLECTION_ID);
      const features = await client.callTool({ name: "query_features_ogc", arguments: { collectionId: id, limit: 1, includeGeometry: false } });
      expect(features.isError).toBeFalsy();
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(fetchMock.mock.calls.every(([input]) => new URL(String(input)).pathname !== "/ogc/v1/wfs3/collections")).toBe(true);
    } finally { await client.close(); await server.close(); }
  });

  it("discovers exactly seven tool schemas and their read-only annotations", async () => {
    const { client, server } = await connectClient();
    try {
      const { tools } = await client.listTools();
      expect(tools.map((tool) => tool.name)).toEqual([
        "search_api_v2", "get_dataset_stac", "query_features_ogc", "get_property_info", "search_datasets_ogc", "get_oereb_extract", "get_oereb_pdf_link"
      ]);
      for (const tool of tools) {
        expectPortableArrays(tool.inputSchema);
        expectPortableArrays(tool.outputSchema);
        expect(tool.inputSchema.type).toBe("object");
        expect(tool.outputSchema?.type).toBe("object");
        expect(tool.annotations).toMatchObject({
          readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false
        });
      }
      // Published schemas must retain their constraints, not only runtime validation.
      const inputs = Object.fromEntries(tools.map((tool) => [tool.name, tool.inputSchema]));
      expect(inputs.get_dataset_stac).toMatchObject({ properties: {
        id: { type: "string", pattern: "^[A-Za-z0-9._-]{1,100}$" }
      } });
      expect(inputs.query_features_ogc).toMatchObject({ properties: {
        bbox: { type: "array", items: { type: "number" }, minItems: 4, maxItems: 4 },
        collectionId: { pattern: "^[A-Za-z0-9._-]{1,300}$" },
        limit: { default: 10, minimum: 1, maximum: 25 },
        properties: { type: "array", maxItems: 30, items: { type: "string", minLength: 1, maxLength: 100 } },
        filters: { type: "array", maxItems: 5, items: { properties: { property: { type: "string", minLength: 1, maxLength: 100 } } } }
      } });
      expect(inputs.get_property_info).toMatchObject({ properties: {
        ids: { minItems: 1, maxItems: 10, items: { pattern: "^[A-Za-z0-9-]{2,40}$" } }
      } });
      expect(inputs.search_datasets_ogc).toMatchObject({ properties: {
        query: { minLength: 2, maxLength: 300 },
        limit: { default: 8, minimum: 1, maximum: 20 }
      } });
      expect(tools.find(tool => tool.name === "search_datasets_ogc")?.outputSchema)
        .toMatchObject({ properties: { collections: { items: { properties: {
          stacDatasetId: { type: "string", pattern: "^[A-Z0-9]{4}$" }
        } } } } });
    } finally {
      await client.close();
      await server.close();
    }
  });

  it.each([
    [], [0, 0, 1], [0, 0, 1, 1, 2], [0, 0, 1, "1"], [0, 0, 1, null]
  ])("rejects malformed bbox %j before any upstream call", async (...bbox) => {
    vi.stubGlobal("fetch", fetchMock);
    const { client, server } = await connectClient();
    try {
      const result = await client.callTool({ name: "query_features_ogc", arguments: {
        collectionId: STNA_COLLECTION_ID, bbox
      } });
      expect(result.isError).toBe(true);
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      await client.close();
      await server.close();
    }
  });

  it.each([
    {
      name: "search_api_v2", arguments: { query: "Basel" },
      path: "/search/v2/search",
      body: [{ label: "Basel", layer_name: "Adresse", geom: "POINT (0 0)", details: { text: "x".repeat(130_000) } }]
    },
    {
      name: "get_dataset_stac", arguments: { id: "STNA" },
      path: "/stac/v1/collections/STNA",
      body: { id: "STNA", assets: { bulk: { href: "https://api.geo.bs.ch/" + "x".repeat(130_000) } } }
    },
    {
      name: "query_features_ogc", arguments: { collectionId: STNA_COLLECTION_ID },
      path: `/ogc/v1/wfs3/collections/${STNA_COLLECTION_ID}/items`,
      body: { features: [{ type: "Feature", properties: { text: "x".repeat(130_000) } }] }
    },
    {
      name: "get_property_info", arguments: { ids: ["CH773573575017"] },
      path: "/grundstueckinfo/v1/realestatesinformation",
      body: { RealEstates: [{ text: "x".repeat(130_000) }] }
    }
  ])("$name returns a bounded MCP error for oversized data", async (testCase) => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      return url.pathname === testCase.path ? jsonResponse(testCase.body) : routeFetch(url)!;
    }));
    const { client, server } = await connectClient();
    try {
      const result = await client.callTool({ name: testCase.name, arguments: testCase.arguments });
      expect(result.isError).toBe(true);
      expect(structuredContentFromText(result)).toMatchObject({ error: "RESPONSE_TOO_LARGE" });
      expect(jsonByteLength(result)).toBeLessThanOrEqual(LIMITS.maxToolOutputBytes);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("query_features_ogc reports the reduced count in both JSON and its MCP summary", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.pathname === `/ogc/v1/wfs3/collections/${STNA_COLLECTION_ID}/items`) {
        return jsonResponse({
          numberMatched: 3,
          features: Array.from({ length: 3 }, (_, id) => ({
            type: "Feature", id, properties: { text: "x".repeat(50_000) }
          }))
        });
      }
      return routeFetch(url)!;
    }));
    const { client, server } = await connectClient();
    try {
      const result = await client.callTool({ name: "query_features_ogc", arguments: { collectionId: STNA_COLLECTION_ID } });
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toMatchObject({ numberReturned: 2, numberMatched: 3, outputTruncated: true });
      expect(structuredContentFromText(result)).toEqual(result.structuredContent);
      expect(textBlocks(result)[0]).toContain(`Returned 2 bbox feature(s) from ${STNA_COLLECTION_ID}.`);
      expect(textBlocks(result)[0]).toContain("Complete for this query: false (output_byte_limit)");
      expect(textBlocks(result)[0]).toContain("https://api.geo.bs.ch/");
      expect(textBlocks(result)[0]).toContain("Feature update date: unknown");
      expect(jsonByteLength(result)).toBeLessThanOrEqual(LIMITS.maxToolOutputBytes);
    } finally {
      await client.close();
      await server.close();
    }
  });
});
