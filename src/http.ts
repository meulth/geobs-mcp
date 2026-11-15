import { GEOBS_ORIGIN, OEREB_ORIGIN, LIMITS } from "./config";
import { GeoBsError, type GeoBsErrorCode } from "./errors";
import { elapsed, recordEvent, upstreamName } from "./telemetry";

export type FetchLike = (
  input: RequestInfo | URL,
  init?: RequestInit
) => Promise<Response>;

export interface JsonRequestOptions {
  service?: "oereb";
  fetcher?: FetchLike;
  headers?: HeadersInit;
  timeoutMs?: number;
  maxBytes?: number;
  notFoundCode?: Extract<
    GeoBsErrorCode,
    "DATASET_NOT_FOUND" | "COLLECTION_NOT_FOUND" | "NO_RESULTS"
  >;
}

export interface JsonResponse<T> {
  data: T;
  bytes: number;
  headers: Headers;
  status: number;
}

function assertAllowedUrl(url: URL, service?: JsonRequestOptions["service"]): void {
  const origin = service === "oereb" ? OEREB_ORIGIN : GEOBS_ORIGIN;
  if (url.origin !== origin || url.protocol !== "https:" || url.username || url.password) {
    throw new GeoBsError(
      "INVALID_INPUT",
      "Only the configured API origin without URL credentials is allowed."
    );
  }
}

function statusError(status: number, notFoundCode?: JsonRequestOptions["notFoundCode"], service = "GeoBS"): GeoBsError {
  if (status === 404 && notFoundCode) {
    const message = notFoundCode === "NO_RESULTS" ? "No OEREB result was found for the supplied input." :
      notFoundCode === "DATASET_NOT_FOUND"
        ? "The requested GeoBS dataset was not found."
        : "The requested OGC feature collection was not found.";
    return new GeoBsError(notFoundCode, message);
  }
  if (status === 429) {
    return new GeoBsError(
      "RATE_LIMIT",
      `The ${service} API rate limit was reached. Try again later.`,
      true
    );
  }
  if (status === 401 || status === 403) {
    return new GeoBsError(
      "UPSTREAM_AUTH_ERROR",
      service === "OEREB" ? "The OEREB API refused access." : "The GeoBS API rejected the server-side API key."
    );
  }
  if (status >= 500) {
    return new GeoBsError(
      "UPSTREAM_UNAVAILABLE",
      `The ${service} API is currently unavailable.`,
      true
    );
  }
  return new GeoBsError(
    "UPSTREAM_REJECTED",
    `The ${service} API rejected the request (HTTP ${status}).`
  );
}

async function readBoundedBody(response: Response, maxBytes: number, service: string, signal: AbortSignal): Promise<Uint8Array> {
  const tooLarge = () => new GeoBsError(
    "RESPONSE_TOO_LARGE",
    `The ${service} API response exceeded the configured safety limit.`
  );
  const declaredLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    await response.body?.cancel();
    throw tooLarge();
  }
  if (!response.body) return new Uint8Array();

  const reader = response.body.getReader();
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener("abort", cancel, { once: true });
  const chunks: Uint8Array[] = [];
  let byteLength = 0;
  try {
    while (true) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      byteLength += value.byteLength;
      if (byteLength > maxBytes) {
        await reader.cancel();
        throw tooLarge();
      }
      chunks.push(value);
    }
  } finally {
    signal.removeEventListener("abort", cancel);
    reader.releaseLock();
  }

  const body = new Uint8Array(byteLength);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

export async function fetchJson<T>(
  url: URL | string,
  options: JsonRequestOptions = {}
): Promise<JsonResponse<T>> {
  const parsedUrl = typeof url === "string" ? new URL(url) : url;
  assertAllowedUrl(parsedUrl, options.service);
  const service = options.service === "oereb" ? "OEREB" : "GeoBS";
  if (options.service === "oereb" && options.headers) {
    throw new GeoBsError("INVALID_INPUT", "Custom headers are not accepted for the key-free OEREB API.");
  }

  const start = performance.now();
  let status: number | undefined;
  let responseBytes: number | undefined;
  let failure: GeoBsError | undefined;

  const controller = new AbortController();
  const timeout = setTimeout(
    () => controller.abort(),
    options.timeoutMs ?? LIMITS.timeoutMs
  );

  try {
    const response = await (options.fetcher ?? fetch)(parsedUrl, {
      method: "GET",
      headers: {
        accept: "application/json",
        ...options.headers
      },
      signal: controller.signal,
      // Workerd intentionally does not implement redirect:"error". Manual mode
      // keeps redirects from being followed; any 3xx is rejected below.
      redirect: "manual"
    });

    status = response.status;
    if (!response.ok) {
      await response.body?.cancel();
      throw statusError(response.status, options.notFoundCode, service);
    }
    if (options.service === "oereb") {
      if (response.status === 204) {
        throw new GeoBsError("NO_RESULTS", "No OEREB result was found for the supplied input.");
      }
      if (response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
        await response.body?.cancel();
        throw new GeoBsError("INVALID_UPSTREAM_RESPONSE", "The OEREB API did not return JSON.");
      }
    }

    const body = await readBoundedBody(response, options.maxBytes ?? LIMITS.maxJsonBytes, service, controller.signal);
    controller.signal.throwIfAborted();
    responseBytes = body.byteLength;

    try {
      const text = new TextDecoder("utf-8", { fatal: true }).decode(body);
      return {
        data: JSON.parse(text) as T,
        bytes: body.byteLength,
        headers: response.headers,
        status: response.status
      };
    } catch (error) {
      if (error instanceof GeoBsError) throw error;
      throw new GeoBsError(
        "INVALID_UPSTREAM_RESPONSE",
        `The ${service} API returned invalid JSON.`
      );
    }
  } catch (error) {
    if (error instanceof GeoBsError) {
      failure = error;
    } else if (
      controller.signal.aborted ||
      (error instanceof DOMException && error.name === "AbortError")
    ) {
      failure = new GeoBsError(
        "TIMEOUT",
        `The ${service} API request timed out.`,
        true
      );
    } else {
      failure = new GeoBsError(
        "UPSTREAM_UNAVAILABLE",
        `The ${service} API could not be reached.`,
        true
      );
    }
    throw failure;
  } finally {
    clearTimeout(timeout);
    recordEvent({ event: "geobs_upstream", upstream: options.service === "oereb" ? "oereb" : upstreamName(parsedUrl.pathname),
      status, response_bytes: responseBytes, outcome: failure ? "error" : "success",
      error_code: failure?.code, duration_ms: elapsed(start) });
  }
}

export function requireApiKey(apiKey?: string): string {
  if (!apiKey?.trim()) {
    throw new GeoBsError(
      "MISSING_API_KEY",
      "GEOBS_API_KEY is not configured on the server."
    );
  }
  return apiKey;
}
