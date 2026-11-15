import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/server";
import { registerReadOnlyTool } from "../mcp/register";
import { API_URLS, CRS, LIMITS } from "../config";
import {
  bboxSchema, collectionIdSchema, epsgSchema, outputPropertiesSchema,
  pointSchema, propertyFiltersSchema
} from "../schemas";
import type { OgcFeaturesClient } from "../clients/ogcFeatures";
import { GeoBsError } from "../errors";
import { compactText, enforceFeatureOutputLimit, sourceSummary } from "./output";
import { candidateCoverage, withinRadius } from "./spatial";

const queryFeaturesShape = {
  collectionId: collectionIdSchema.describe("Exact OGC collection ID returned by search_datasets_ogc or get_dataset_stac."),
  bbox: bboxSchema.optional(),
  point: pointSchema.extend({ radius: z.number().finite().min(0).optional() }).optional().describe("Copy exact coordinates from search_api_v2 or the previous query. For circle mode, radius is required in meters and EPSG must be 2056. An address point is not a verified entrance."),
  spatialMode: z.enum(["bbox", "circle"]).default("bbox").describe("Use circle for point-feature distances within an explicit radius of 0–1000 meters (EPSG:2056 only). Default bbox returns box candidates, never a circle answer. Polygons and lines require bbox."),
  bboxEpsg: epsgSchema.default(2056),
  outputEpsg: epsgSchema.optional(),
  limit: z.number().int().min(1).max(LIMITS.maxFeatures).default(10),
  maxPages: z.number().int().min(1).max(LIMITS.maxFeaturePages).default(1).describe("Candidate pages to load, 1–5 (default 1), at most 25 candidates per page. Use up to 5 when a larger candidate basis matters. Shared 15-second and 8-MB budgets; never guarantees complete results. limit still controls the final 1–25 results."),
  properties: outputPropertiesSchema.optional(),
  filters: propertyFiltersSchema.optional(),
  includeGeometry: z.boolean().default(true)
};

const queryFeaturesInput = z.object(queryFeaturesShape);

const queryFeaturesOutputShape = {
  collection: z.object({ id: z.string() }).catchall(z.json()),
  crs: z.string(),
  numberReturned: z.number().int(),
  features: z.array(z.object({ id: z.union([z.string(), z.number()]).optional(),
    distanceMeters: z.number().optional().describe("Server-calculated horizontal distance; only present for circle mode.") }).catchall(z.json())),
  coverage: z.object({ complete: z.boolean(), candidatesComplete: z.boolean(), reasons: z.array(z.string()) }).catchall(z.json()),
  spatial: z.object({ mode: z.enum(["bbox", "circle"]) }).catchall(z.json()),
  warnings: z.array(z.string()),
  pagination: z.object({ pagesFetched: z.number().int(), maxPages: z.number().int(), stopReason: z.string(),
    terminalReached: z.boolean(), reasons: z.array(z.string()) }).catchall(z.json()).optional()
};

export async function queryFeatures(
  client: OgcFeaturesClient,
  input: unknown
) {
  const parsed = queryFeaturesInput.parse(input);
  if (parsed.bbox && parsed.point) {
    throw new GeoBsError("INVALID_INPUT", "Provide either bbox or point, not both.");
  }
  const circle = parsed.spatialMode === "circle";
  if (circle && (!parsed.point || parsed.point.radius === undefined || parsed.point.epsg !== 2056 ||
    (parsed.outputEpsg !== undefined && parsed.outputEpsg !== 2056))) {
    throw new GeoBsError("INVALID_INPUT", "Circle mode requires point with an explicit radius in meters and input/output EPSG:2056.");
  }

  let bbox = parsed.bbox;
  let bboxEpsg = parsed.bboxEpsg;
  if (parsed.point) {
    const radius = parsed.point.radius ?? 0;
    const geographic = parsed.point.epsg === 4326 || parsed.point.epsg === 4258;
    const maximum = circle ? 1_000 : geographic ? 0.25 : 10_000;
    if (radius > maximum) {
      throw new GeoBsError(
        "INVALID_INPUT",
        `Point radius exceeds the ${maximum} coordinate-unit safety limit for EPSG:${parsed.point.epsg}.`
      );
    }
    bbox = [
      parsed.point.x - radius,
      parsed.point.y - radius,
      parsed.point.x + radius,
      parsed.point.y + radius
    ];
    bboxEpsg = parsed.point.epsg;
  }

  const result = await client.queryFeatures(parsed.collectionId, {
    bbox,
    bboxEpsg,
    outputEpsg: parsed.outputEpsg ?? bboxEpsg,
    limit: circle ? LIMITS.maxFeatures : parsed.limit,
    maxPages: parsed.maxPages,
    properties: parsed.properties,
    filters: parsed.filters
  });

  const features = result.featureCollection.features ?? [];
  if (circle && (result.outputEpsg !== 2056 || (result.evidence?.responseCrs &&
    result.evidence.responseCrs.trim().replace(/^<|>$/g, "") !== CRS[2056]))) {
    throw new GeoBsError("INVALID_UPSTREAM_RESPONSE", "The response CRS conflicts with EPSG:2056; meter distances cannot be calculated.");
  }
  const coverage = candidateCoverage(result);
  const measured = circle ? withinRadius(features, parsed.point!, parsed.point!.radius!) : undefined;
  const selected = measured ? measured.slice(0, parsed.limit) : features.slice(0, parsed.limit).map(feature => ({ feature, distanceMeters: undefined }));
  const matchesInCandidates = measured?.length ?? features.length;
  const reasons = [...coverage.reasons];
  if (selected.length < matchesInCandidates) reasons.push("result_limit");
  const warnings = circle
    ? ["Distances are horizontal air-line meters from the echoed center, not walking distances or times."]
    : ["These are bounding-box candidates, not circle results. Do not label these counts as within a radius."];
  if (!coverage.complete) warnings.push("Candidate coverage is incomplete or unknown; missing features may be closer. No complete or globally nearest list is established.");
  if (parsed.filters?.length) warnings.push("Coverage applies ONLY to the echoed property filters. Complete filtered subsets do not prove complete unfiltered coverage; other, missing or null property values may exist.");
  if (circle && !result.evidence?.responseCrs) warnings.push("CRS_HEADER_MISSING: EPSG:2056 is advertised and explicitly requested, but the upstream did not confirm it in a response header.");
  if (parsed.maxPages > 1) warnings.push("Pages are live reads, not a transactional snapshot. Concurrent upstream changes can cause missing or duplicate features even when counts agree.");
  const mapped = {
    collection: {
      id: result.collection.id,
      title: result.collection.title,
      description: compactText(result.collection.description),
      advertisedCrs: result.collection.crs ?? []
    },
    crs: `EPSG:${result.outputEpsg}`,
    source: {
      url: result.evidence?.url ?? `${API_URLS.ogcFeatures}/collections/${encodeURIComponent(parsed.collectionId)}/items`,
      retrievedAt: result.evidence?.retrievedAt ?? new Date().toISOString(),
      upstreamTimestamp: result.featureCollection.timeStamp ?? null,
      dataUpdatedAt: null,
      note: "Retrieval and response timestamps are not a verified feature update date."
    },
    spatial: { mode: parsed.spatialMode, center: parsed.point ?? null, bbox: bbox ?? null,
      bboxEpsg, distanceMethod: circle ? "horizontal_euclidean_EPSG2056" : null,
      crsEvidence: result.evidence?.responseCrs ? "response_header" : "requested_and_advertised_header_absent",
      matchesInCandidates, sortedBy: circle ? "distanceMeters_ascending" : null },
    query: { collectionId: parsed.collectionId, filters: parsed.filters ?? [] },
    pagination: result.evidence?.pagination,
    coverage: { ...coverage, complete: coverage.complete && reasons.length === 0,
      candidatesComplete: coverage.complete, reasons,
      scope: parsed.filters?.length ? "selected_geometry_AND_property_filters_only"
        : circle ? "circle_in_selected_collection" : "bbox_in_selected_collection" },
    warnings,
    numberMatched: result.featureCollection.numberMatched,
    numberMatchedScope: "upstream_bbox_candidates",
    numberReturned: selected.length,
    features: selected.map(({ feature, distanceMeters }) => ({
      id: feature.id,
      ...(distanceMeters === undefined ? {} : { distanceMeters }),
      properties: feature.properties ?? {},
      bbox: feature.bbox,
      ...(parsed.includeGeometry ? { geometry: feature.geometry } : {})
    }))
  };
  // Final coverage must reflect byte-budget trimming as well as upstream limits.
  return enforceFeatureOutputLimit(mapped, summarize);
}

function summarize(output: { numberReturned: number; collection: { id: string }; source: unknown;
  pagination?: { pagesFetched: number; maxPages: number; stopReason: string };
  spatial: { mode: string }; coverage: { complete: boolean; reasons: string[]; scope: string } }): string {
  return `Returned ${output.numberReturned} ${output.spatial.mode} feature(s) from ${output.collection.id}. ` +
    `Complete for this query: ${output.coverage.complete}${output.coverage.reasons.length ? ` (${output.coverage.reasons.join(", ")})` : ""}; scope: ${output.coverage.scope}.` +
    (output.pagination ? ` Pages loaded: ${output.pagination.pagesFetched}/${output.pagination.maxPages}; stop: ${output.pagination.stopReason}.` : "") + sourceSummary(output.source);
}

export function registerQueryFeatures(server: McpServer, client: OgcFeaturesClient) {
  registerReadOnlyTool(server, {
    name: "query_features_ogc",
    title: "Query GeoBS features",
    description:
      "Query live features by exact discovered collection ID. For air-line distances of Point features use spatialMode=circle, explicit radius in meters, EPSG:2056. maxPages defaults to 1; request up to 5 for a larger candidate basis (up to 125 candidates, shared 15s/8MB budget). All loaded candidates are filtered and distance-sorted before final limit (1–25). Copy the previous center exactly. Default bbox is ONLY box candidates, including polygon queries. Cite source, per-page pagination.sources and unknown dataUpdatedAt; obey coverage, pagination.stopReason and warnings. Budget stops or partial pages never establish globally nearest/complete results. Pages are not a snapshot. Counts alone do not establish greenery, service quality or area rankings. Clarify place, radius and comparison criteria. Supports selected properties and five exact filters; no arbitrary URLs.",
    inputSchema: queryFeaturesShape,
    example: { collectionId: "ch.bs.strassennamen_stna", bbox: [2611200, 1266500, 2611400, 1266700], bboxEpsg: 2056, limit: 3 },
    outputSchema: queryFeaturesOutputShape,
    execute: (input) => queryFeatures(client, input),
    summarize
  });
}
