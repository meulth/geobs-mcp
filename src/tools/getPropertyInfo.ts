import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/server";
import { registerReadOnlyTool } from "../mcp/register";
import { pointSchema, propertyIdsSchema } from "../schemas";
import { OerebClient } from "../clients/oereb";
import type { PropertyChoiceReader } from "./oerebChoices";
import { propertyChoiceSchema, resolvePropertyPoint } from "./propertySelection";
import type { PropertyInfoClient } from "../clients/propertyInfo";
import { GeoBsError } from "../errors";
import { fitsToolOutput } from "../mcp/results";
import { API_URLS } from "../config";
import { sourceSummary } from "./output";

const getPropertyInfoShape = {
  ids: propertyIdsSchema.optional().describe("E-GRID or section/parcel IDs."),
  point: pointSchema.optional().describe("Exact EPSG:2056 point from search_api_v2. Multiple properties require user selection before details are loaded."),
  withGeometry: z.boolean().default(false)
};

const getPropertyInfoInput = z.object(getPropertyInfoShape);

const getPropertyInfoOutputShape = {
  status: z.enum(["information_available", "selection_required"]),
  resolvedFrom: z.object({ type: z.enum(["ids", "point"]) }).catchall(z.json()),
  requestedIds: z.array(z.string()),
  realEstates: z.array(z.record(z.string(), z.json())),
  choices: z.array(propertyChoiceSchema).optional(),
  guidance: z.string().optional()
};

function stripGeometry(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripGeometry);
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => key.toLocaleLowerCase("en") !== "geometry")
      .map(([key, child]) => [key, stripGeometry(child)])
  );
}

export async function getPropertyInfo(
  propertyClient: PropertyInfoClient,
  ogcClient: PropertyChoiceReader,
  input: unknown,
  resolver: Pick<OerebClient, "findEgrids"> = new OerebClient()
) {
  const parsed = getPropertyInfoInput.parse(input);
  if ((!parsed.ids && !parsed.point) || (parsed.ids && parsed.point)) {
    throw new GeoBsError(
      "INVALID_INPUT",
      "Provide exactly one of ids or point."
    );
  }

  let ids = parsed.ids;
  let resolvedFrom: Record<string, unknown> = { type: "ids" };

  if (parsed.point) {
    if (parsed.point.epsg !== 2056) {
      throw new GeoBsError("INVALID_INPUT", "Point lookup requires EPSG:2056. Resolve the address with search_api_v2 using epsg=2056, or provide explicit property IDs.");
    }
    const point = { ...parsed.point, epsg: 2056 as const };
    const lookup = await resolvePropertyPoint(resolver, point, ogcClient);
    resolvedFrom = {
      type: "point", point,
      lookupSource: { url: lookup.url, retrievedAt: new Date().toISOString() },
      note: "Official E-GRID candidate lookup with a one-metre capture radius, not verified exact containment. An address point is not a verified entrance."
    };
    if (lookup.egrids.length > 1) {
      const output = {
        status: "selection_required", resolvedFrom, requestedIds: [], realEstates: [],
        candidates: lookup.candidates, choices: lookup.choices!,
        source: { url: lookup.url, retrievedAt: new Date().toISOString(), dataUpdatedAt: null },
        guidance: "Multiple different E-GRIDs were returned. Ask which property/property form the user means. Show ALL choices labels (full property type, section, parcel number) and E-GRIDs, with numberingArea for context. Never prefer Liegenschaft or choose by order. Use exact OGC labels only when detailStatus=available; otherwise disclose unavailable detail, which may not distinguish Baurecht from Unterbaurecht. Then call get_property_info with ids containing the selected exact E-GRID. No property details have been fetched. The official point lookup permits a one-metre capture radius, not verified exact containment."
      };
      if (!fitsToolOutput(output, summarize(output))) {
        throw new GeoBsError("RESPONSE_TOO_LARGE", `The full property choice exceeds the MCP output limit; no candidates were silently removed. Official lookup: ${lookup.url}`);
      }
      return output;
    }
    ids = lookup.egrids;
  }

  const response = await propertyClient.getInformation(ids!, parsed.withGeometry);
  let output: Record<string, unknown> = {
    status: "information_available",
    resolvedFrom,
    requestedIds: ids,
    crs: parsed.withGeometry ? "EPSG:2056" : undefined,
    date: response.Date,
    source: { url: API_URLS.propertyInfo, retrievedAt: new Date().toISOString(), dataUpdatedAt: null,
      note: "The response Date is not a verified last update date. Cite the returned per-property links and E-GRID. This is not a complete legal or functional dossier." },
    realEstates: response.RealEstates
  };
  if (!fitsToolOutput(output, summarize(output))) {
    output = {
      ...(stripGeometry(output) as Record<string, unknown>),
      geometryOmitted: true
    };
  }
  if (!fitsToolOutput(output, summarize(output))) {
    throw new GeoBsError(
      "RESPONSE_TOO_LARGE",
      "The property response is too large even without geometry."
    );
  }
  return output;
}

function summarize(output: Record<string, unknown>): string {
  if (output.status === "selection_required") {
    const choices = output.choices as Array<{ label: string; egrid: string }>;
    return "Select a property before requesting information: " + choices.map(choice => `${choice.label} (E-GRID ${choice.egrid})`).join("; ") +
      ". Ask the user, then call get_property_info with ids containing the selected E-GRID. No property details fetched." + sourceSummary(output.source);
  }
  return `Returned information for ${Array.isArray(output.realEstates) ? output.realEstates.length : 0} real estate(s).` + sourceSummary(output.source);
}

export function registerGetPropertyInfo(server: McpServer, propertyInfo: PropertyInfoClient, ogc: PropertyChoiceReader, resolver: OerebClient = new OerebClient()) {
  registerReadOnlyTool(server, {
    name: "get_property_info",
    title: "Get Basel-Stadt property information",
    description:
      "Get parcel, building, address and land-cover information from Grundstückinfo. Accepts explicit E-GRID/parcel IDs or an exact search_api_v2 point in EPSG:2056. Uses the official key-free OEREB E-GRID resolver. With multiple E-GRIDs returns selection_required and ALL property choices; ask the user before calling again with the selected E-GRID in ids. Never automatically prefer Liegenschaft, Baurecht or Unterbaurecht. One unique match loads details directly. The point lookup has a one-metre capture radius, not verified exact containment. Missing detail labels are disclosed, never inferred.",
    inputSchema: getPropertyInfoShape,
    example: { point: { x: 2611300, y: 1266600, epsg: 2056 }, withGeometry: false },
    outputSchema: getPropertyInfoOutputShape,
    execute: (input) => getPropertyInfo(propertyInfo, ogc, input, resolver),
    summarize
  });
}
