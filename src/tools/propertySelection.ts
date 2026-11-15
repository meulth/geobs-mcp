import { z } from "zod";
import type { OerebClient } from "../clients/oereb";
import { oerebPointSchema } from "../clients/oereb";
import { oerebChoices, type PropertyChoiceReader } from "./oerebChoices";

export const propertyChoiceSchema = z.object({
  egrid: z.string(), propertyType: z.string().nullable(), section: z.string().nullable(),
  parcelNumber: z.string(), numberingArea: z.string(), label: z.string(),
  detailStatus: z.enum(["available", "unavailable"]), detailSource: z.record(z.string(), z.json()).nullable()
});

// OGC only enriches the official candidates. It never adds IDs or selects one.
export async function resolvePropertyPoint(
  client: Pick<OerebClient, "findEgrids">,
  point: z.infer<typeof oerebPointSchema>,
  reader?: PropertyChoiceReader
) {
  const lookup = await client.findEgrids(point);
  const egrids = [...new Set(lookup.candidates.map(candidate => candidate.egrid.toUpperCase()))];
  return { ...lookup, egrids,
    choices: egrids.length > 1 ? await oerebChoices(lookup.candidates, point, reader) : undefined };
}
