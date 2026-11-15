import type { OgcCollection } from "./clients/ogcFeatures";
import { datasetIdSchema } from "./schemas";

// User-confirmed GeoBS product codes have four characters. This derives a
// candidate from the product segment only, never from a layer name or title.
// The naming convention is not an upstream-verified STAC relationship.
export function inferStacDatasetId(collectionId: string): string | undefined {
  return /^ch\.bs\.(?:[a-z0-9_]+_)?([a-z0-9]{4})(?:\.[a-z0-9_.-]+)?$/i
    .exec(collectionId)?.[1]?.toUpperCase();
}

// GeoBS naming conventions, not a formal STAC/OGC API relationship.
export function findCollectionsForDataset(
  datasetId: string,
  collections: OgcCollection[]
): OgcCollection[] {
  const parsed = datasetIdSchema.safeParse(datasetId);
  if (!parsed.success) return [];
  const code = parsed.data.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(`(?:^|_)${code}(?:\\.|$)`, "i");
  return collections.filter((collection) => pattern.test(collection.id));
}
