import { LIMITS } from "../config";
import { GeoBsError } from "../errors";

export function jsonByteLength(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).byteLength;
}

function buildResult(summary: string, output: Record<string, unknown>) {
  // Normalize undefined once, so text-only clients and structured clients see
  // exactly the same JSON, including every identifier needed for follow-up calls.
  const text = JSON.stringify(output);
  const structuredContent = JSON.parse(text) as Record<string, unknown>;
  return {
    content: [
      { type: "text" as const, text: summary },
      { type: "text" as const, text }
    ],
    structuredContent
  };
}

export function toolOutputByteLength(output: Record<string, unknown>, summary = ""): number {
  return jsonByteLength(buildResult(summary, output));
}

export function fitsToolOutput(output: Record<string, unknown>, summary = "", maxBytes: number = LIMITS.maxToolOutputBytes): boolean {
  return toolOutputByteLength(output, summary) <= maxBytes;
}

export function successResult(summary: string, output: Record<string, unknown>, maxBytes: number = LIMITS.maxToolOutputBytes) {
  const result = buildResult(summary, output);
  // Every tool passes this final check, including tools without a reduction policy.
  // Count the full result: summary, JSON text, structured content and wrapper keys.
  if (jsonByteLength(result) > maxBytes) {
    throw new GeoBsError(
      "RESPONSE_TOO_LARGE",
      "The tool response exceeds the output limit. Request fewer results or properties."
    );
  }
  return result;
}
