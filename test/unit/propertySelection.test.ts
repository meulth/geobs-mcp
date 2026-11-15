import { describe, expect, it, vi } from "vitest";
import { McpServer } from "@modelcontextprotocol/server";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { OerebClient } from "../../src/clients/oereb";
import { PropertyInfoClient } from "../../src/clients/propertyInfo";
import { getPropertyInfo, registerGetPropertyInfo } from "../../src/tools/getPropertyInfo";
import { getOerebExtract } from "../../src/tools/getOerebExtract";
import type { PropertyChoiceReader } from "../../src/tools/oerebChoices";

// Public Petersgraben 4 example, with synthetic upstream responses.
const point = { x: 2611031.639, y: 1267821.879, epsg: 2056 as const };
const candidates = [
  { egrid: "CH555889776758", number: "0479", identDN: "BSS100000000", type: { Code: "RealEstate" } },
  { egrid: "CH467289678830", number: "2596", identDN: "BSS100000000", type: { Code: "Distinct_and_permanent_rights.BuildingRight" } },
  { egrid: "CH876772948919", number: "2763", identDN: "BSS100000000", type: { Code: "Distinct_and_permanent_rights.BuildingRight" } }
];
const forms = ["Liegenschaft.Liegenschaft", "SelbstRecht.Baurecht.Baurecht", "SelbstRecht.Baurecht.UnterBaurecht"];

function fixture(rows = candidates) {
  const lookupFetch = vi.fn(async (_input: RequestInfo | URL) => Response.json({ GetEGRIDResponse: rows }));
  const resolver = new OerebClient(lookupFetch);
  const infoFetch = vi.fn(async (url: RequestInfo | URL) => Response.json({
    Date: "synthetic response date", RealEstates: [{ EGRID: new URL(String(url)).searchParams.get("ids") }]
  }));
  const property = new PropertyInfoClient("synthetic-key", infoFetch);
  const listCollections = vi.fn(async () => [
    // The old description-based selector could choose this boundary-point layer.
    { id: "boundary", title: "Amtliche Vermessung Parzellen - Liegenschaftsgrenzpunkt", description: "Liegenschaft Parzellen" },
    { id: "parcel", title: "Amtliche Vermessung Parzellen - Liegenschaft" },
    { id: "rights", title: "Amtliche Vermessung Parzellen - Selbstrecht" }
  ]);
  const queryFeatures = vi.fn(async (id: string) => ({ featureCollection: {
    features: candidates.flatMap((c, i) => (id === "parcel" ? i === 0 : i > 0) ? [{
      properties: { EGRID: c.egrid, "Grundstücksart": forms[i], Sektionsname: "1", Parzellennummer: c.number }
    }] : [])
  }, evidence: { url: `https://api.geo.bs.ch/ogc/v1/wfs3/collections/${id}/items`, retrievedAt: "2026-11-15T00:00:00Z" } }));
  const reader = { listCollections, queryFeatures } as unknown as PropertyChoiceReader;
  return { resolver, property, lookupFetch, infoFetch, reader, listCollections, queryFeatures };
}

describe("property point selection", () => {
  it("returns the same three choices as OEREB, without fetching property details or an extract", async () => {
    const f = fixture();
    const property = await getPropertyInfo(f.property, f.reader, { point }, f.resolver);
    const oereb = await getOerebExtract(f.resolver, { point }, f.reader);
    expect(property).toMatchObject({ status: "selection_required", requestedIds: [], realEstates: [],
      resolvedFrom: { point, lookupSource: { url: "https://api.oereb.bs.ch/getegrid/json/?EN=2611031.639%2C1267821.879" } },
      choices: candidates.map((c, i) => ({ egrid: c.egrid, propertyType: forms[i], section: "1", parcelNumber: c.number })) });
    if (oereb.status !== "selection_required") throw new Error("Expected OEREB choices");
    expect(property.choices).toEqual(oereb.choices);
    expect(f.infoFetch).not.toHaveBeenCalled();
    expect(f.lookupFetch).toHaveBeenCalledTimes(2);
    expect(f.lookupFetch.mock.calls.every(([url]) => String(url).includes("/getegrid/json/"))).toBe(true);
    expect(f.queryFeatures.mock.calls.every(([id]) => id !== "boundary")).toBe(true);
  });

  it("fetches a unique E-GRID directly, including duplicate case variants, without OGC discovery", async () => {
    const f = fixture([candidates[2]!, { ...candidates[2]!, egrid: candidates[2]!.egrid.toLowerCase() }]);
    const output = await getPropertyInfo(f.property, f.reader, { point, withGeometry: true }, f.resolver);
    expect(output).toMatchObject({ status: "information_available", requestedIds: [candidates[2]!.egrid] });
    expect(f.infoFetch).toHaveBeenCalledOnce();
    const url = new URL(String(f.infoFetch.mock.calls[0]![0]));
    expect(url.searchParams.get("ids")).toBe(candidates[2]!.egrid);
    expect(url.searchParams.get("withgeometry")).toBe("true");
    expect(f.listCollections).not.toHaveBeenCalled();
  });

  it.each(candidates)("loads only the user's explicit choice $egrid and skips all point lookups", async c => {
    const f = fixture();
    expect(await getPropertyInfo(f.property, f.reader, { ids: [c.egrid] }, f.resolver))
      .toMatchObject({ status: "information_available", requestedIds: [c.egrid], realEstates: [{ EGRID: c.egrid }] });
    expect(f.lookupFetch).not.toHaveBeenCalled();
    expect(f.listCollections).not.toHaveBeenCalled();
    expect(f.infoFetch).toHaveBeenCalledOnce();
  });

  it("keeps all choices when enrichment fails, without inventing Unterbaurecht or choosing the first", async () => {
    const f = fixture([...candidates].reverse());
    f.listCollections.mockRejectedValue(new Error("unavailable"));
    const output = await getPropertyInfo(f.property, f.reader, { point }, f.resolver);
    expect(output).toMatchObject({ status: "selection_required", choices: [...candidates].reverse().map(c => ({
      egrid: c.egrid, detailStatus: "unavailable", section: null
    })) });
    expect(JSON.stringify(output.choices)).not.toContain("UnterBaurecht");
    expect(f.infoFetch).not.toHaveBeenCalled();
  });

  it("propagates no-match and upstream errors without falling back to the old parcel heuristic", async () => {
    for (const response of [() => Response.json({ GetEGRIDResponse: [] }), () => new Response(null, { status: 503 })]) {
      const f = fixture();
      const resolver = new OerebClient(vi.fn(async () => response()));
      await expect(getPropertyInfo(f.property, f.reader, { point }, resolver)).rejects.toMatchObject({
        code: response().status === 503 ? "UPSTREAM_UNAVAILABLE" : "NO_RESULTS"
      });
      expect(f.infoFetch).not.toHaveBeenCalled();
      expect(f.listCollections).not.toHaveBeenCalled();
    }
  });

  it("rejects mixed inputs and non-LV95 points before any request", async () => {
    const f = fixture();
    for (const input of [{ point, ids: [candidates[0]!.egrid] }, { point: { x: 7.59, y: 47.56, epsg: 4326 } }]) {
      await expect(getPropertyInfo(f.property, f.reader, input, f.resolver)).rejects.toMatchObject({ code: "INVALID_INPUT" });
    }
    expect(f.lookupFetch).not.toHaveBeenCalled();
    expect(f.infoFetch).not.toHaveBeenCalled();
  });

  it("never silently truncates an oversized choice list or fetches details instead", async () => {
    const f = fixture();
    const resolver = new OerebClient(async () => Response.json({ GetEGRIDResponse: [
      { ...candidates[0], extra: "x".repeat(140_000) }, candidates[1]
    ] }));
    await expect(getPropertyInfo(f.property, f.reader, { point }, resolver)).rejects.toMatchObject({ code: "RESPONSE_TOO_LARGE" });
    expect(f.infoFetch).not.toHaveBeenCalled();
  });

  it("publishes all choices in MCP short text and JSON, then accepts the selected E-GRID", async () => {
    const f = fixture();
    const server = new McpServer({ name: "property-selection-test", version: "1" });
    registerGetPropertyInfo(server, f.property, f.reader, f.resolver);
    const client = new Client({ name: "property-selection-test", version: "1" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a); await client.connect(b);
    try {
      const listed = await client.listTools();
      expect(listed.tools[0]?.outputSchema?.properties).toHaveProperty("choices");
      const result = await client.callTool({ name: "get_property_info", arguments: { point } });
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toMatchObject({ status: "selection_required" });
      const text = result.content.filter(c => c.type === "text").map(c => c.text);
      expect(JSON.parse(text[1]!)).toEqual(result.structuredContent);
      for (const [i, candidate] of candidates.entries()) {
        expect(text[0]).toContain(candidate.egrid);
        expect(text[0]).toContain(forms[i]);
      }
      expect(f.infoFetch).not.toHaveBeenCalled();
      const chosen = await client.callTool({ name: "get_property_info", arguments: { ids: [candidates[2]!.egrid] } });
      expect(chosen.isError).toBeFalsy();
      expect(chosen.structuredContent).toMatchObject({ requestedIds: [candidates[2]!.egrid], status: "information_available" });
      expect(f.infoFetch).toHaveBeenCalledOnce();
    } finally { await client.close(); await server.close(); }
  });
});
