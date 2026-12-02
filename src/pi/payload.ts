import { isDeepStrictEqual } from "node:util";
import type { Api, Model } from "@earendil-works/pi-ai";
import { omitsSerializedOutputCap, outputFloor, textTokens } from "../engine/accounting.js";
import { PATCH_RESPONSE_JSON_SCHEMA } from "../engine/memory.js";
import { validateThinkingBudget } from "../engine/pi-model.js";
import { EngineError, record } from "../engine/validation.js";

export type PayloadMode = "noop" | "identity" | "in-place" | "replacement";
export interface PayloadObservation {
  mode: PayloadMode;
  categories: ("output" | "input" | "media" | "model" | "stream" | "metadata")[];
}
export type OutputCapState =
  | { kind: "missing" }
  | { kind: "invalid" }
  | { kind: "conflict" }
  | { kind: "value"; value: number };

const OUTPUT_PATHS = ["max_tokens", "max_output_tokens", "max_completion_tokens", "maxTokens",
  "config.maxOutputTokens", "generationConfig.maxOutputTokens", "config.generationConfig.maxOutputTokens",
  "inferenceConfig.maxTokens", "options.maxTokens"].sort().map(path => path.split("."));

function wireJson(value: unknown): string {
  try {
    const json = JSON.stringify(value);
    if (json !== undefined) return json;
  } catch (cause) {
    throw new EngineError("CONFIG", "Nunc: native payload is not JSON-serializable; request was not sent", { cause });
  }
  throw new EngineError("CONFIG", "Nunc: native payload is not JSON-serializable; request was not sent");
}

/** JSON-enumerable view. Drops prototypes, undefined, functions; matches HTTP JSON bytes. */
export function jsonView(value: unknown): unknown {
  return JSON.parse(wireJson(value));
}

function at(value: unknown, path: string[]): unknown {
  for (const key of path) value = record(value) && Object.hasOwn(value, key) ? value[key] : undefined;
  return value;
}

function outputFields(body: unknown) {
  return OUTPUT_PATHS.flatMap(path => {
    const value = at(body, path);
    return value === undefined ? [] : [{ path: path.join("."), value }];
  });
}

export function outputCapPaths(body: unknown): string[] {
  return outputFields(body).map(({ path }) => path);
}

function capState(fields: ReturnType<typeof outputFields>): OutputCapState {
  const first = fields[0];
  if (!first) return { kind: "missing" };
  if (typeof first.value !== "number" || !Number.isSafeInteger(first.value) || first.value <= 0 ||
      fields.some(({ value }) => typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0)) return { kind: "invalid" };
  return fields.every(({ value }) => value === first.value) ? { kind: "value", value: first.value } : { kind: "conflict" };
}

export function outputCapState(body: unknown): OutputCapState {
  return capState(outputFields(body));
}

export function payloadOutputCeiling(body: unknown): number | undefined {
  const cap = outputCapState(body);
  return cap.kind === "value" ? cap.value : undefined;
}

// Strip only fixed native cap slots (and the canonical Nunc schema on maintenance).
// Other nested fields remain opaque to admission.
function withoutFields(body: Record<string, unknown>, paths: readonly string[][]): Record<string, unknown> {
  const result = { ...body };
  for (const [key, ...rest] of paths) {
    if (key === undefined || !Object.hasOwn(result, key)) continue;
    if (!rest.length) delete result[key];
    else if (record(result[key])) result[key] = withoutFields(result[key], [rest]);
  }
  return result;
}

const IMAGE_TYPES = new Set(["image", "input_image", "image_url"]);
const CONTENT_FIELDS = ["messages", "input", "contents", "context", "system", "systemInstruction", "system_instruction", "instructions"];
function imageFootprint(body: Record<string, unknown>) {
  let blocks = 0, chars = 0;
  // Only visit content carriers, not tool schemas, arguments, or arbitrary metadata.
  function visit(value: unknown): void {
    if (Array.isArray(value)) { for (const part of value) visit(part); return; }
    if (!record(value)) return;
    const mime = at(value, ["inlineData", "mimeType"]) ?? at(value, ["fileData", "mimeType"]);
    if (typeof value.type === "string" && IMAGE_TYPES.has(value.type) ||
        record(value.image) || typeof mime === "string" && mime.startsWith("image/")) {
      blocks++;
      chars += wireJson(value).length;
      return;
    }
    visit(value.content);
    visit(value.parts);
    visit(value.messages);
    visit(at(value, ["toolResult", "content"]));
    visit(at(value, ["functionResponse", "parts"]));
    if (value.type === "function_call_output" || value.type === "custom_tool_call_output") visit(value.output);
  }
  for (const key of CONTENT_FIELDS) visit(body[key]);
  visit(at(body, ["config", "systemInstruction"]));
  return { blocks, chars };
}

function thinkingBudgets(body: Record<string, unknown>) {
  return {
    anthropic: [at(body, ["thinking", "budget_tokens"]), at(body, ["additionalModelRequestFields", "thinking", "budget_tokens"])],
    google: [body, body.config, body.generationConfig, at(body, ["config", "generationConfig"])]
      .map(container => at(container, ["thinkingConfig", "thinkingBudget"])),
  };
}

export function hasCoupledThinkingBudget(body: Record<string, unknown>): boolean {
  const { anthropic, google } = thinkingBudgets(body);
  return [...anthropic, ...google].some(value => typeof value === "number" && value > 0);
}

export function authorizePayload(args: {
  kind: "main" | "maintenance";
  model: Model<Api>;
  replacement?: { value: unknown; original: unknown };
  before: unknown;
  after: unknown;
  inputTokens: number;
  inputLimit: number;
  /** False only for main requests without an explicitly configured input limit. */
  enforceInputLimit?: boolean;
  uncapped?: boolean;
  authorizedOutput: number;
  inspect?: (inspection: {
    observation: PayloadObservation;
    chargedTokens: number;
    outputCap: number | undefined;
    payloadBound: boolean;
  }) => void;
}) {
  const afterJson = wireJson(args.after);
  const body: unknown = JSON.parse(afterJson);
  const before = args.before;
  if (!record(body) || !record(before)) throw new EngineError("CONFIG", "Nunc: native payload is not a JSON object; request was not sent");
  const maintenance = args.kind === "maintenance";
  const changed = !isDeepStrictEqual(before, body);
  const edit = args.replacement;
  const mode = changed ? edit?.value !== undefined && edit.value !== edit.original ? "replacement" : "in-place"
    : edit?.value === undefined ? "noop" : "identity";
  const beforeFields = outputFields(before), afterFields = outputFields(body);
  const beforeCap = capState(beforeFields), cap = capState(afterFields);
  const paths = OUTPUT_PATHS.slice();
  const googleSchema = maintenance && ["google-vertex", "google-generative-ai"].includes(args.model.api) &&
    at(body, ["config", "responseMimeType"]) === "application/json" &&
    isDeepStrictEqual(at(body, ["config", "responseJsonSchema"]), PATCH_RESPONSE_JSON_SCHEMA);
  if (googleSchema) paths.push(["config", "responseMimeType"], ["config", "responseJsonSchema"]);
  let payloadBound = !changed;
  if (changed) {
    const prior = withoutFields(before, paths), next = withoutFields(body, paths);
    if (googleSchema && !Object.hasOwn(prior, "config") && record(next.config) && !Object.keys(next.config).length) delete next.config;
    payloadBound = isDeepStrictEqual(beforeFields.map(field => field.path), afterFields.map(field => field.path)) &&
      isDeepStrictEqual(prior, next);
  }
  const streamChanged = Object.hasOwn(before, "stream") && !isDeepStrictEqual(before.stream, body.stream);
  const modelKey = args.model.api === "bedrock-converse-stream" ? "modelId" : "model";
  const modelChanged = Object.hasOwn(before, modelKey) && !isDeepStrictEqual(before[modelKey], body[modelKey]);
  let imageGrowth = false;
  if (!payloadBound && !args.model.input.includes("image")) {
    const prior = imageFootprint(before), next = imageFootprint(body);
    imageGrowth = next.blocks > prior.blocks || next.chars > prior.chars;
  }
  const categories: PayloadObservation["categories"] = [];
  if (!isDeepStrictEqual(beforeFields, afterFields)) categories.push("output");
  if (streamChanged) categories.push("stream");
  if (modelChanged) categories.push("model");
  if (imageGrowth) categories.push("media");
  if (!payloadBound && !categories.some(category => category !== "output")) {
    const inputChanged = CONTENT_FIELDS.some(key => !isDeepStrictEqual(before[key], body[key])) ||
      !isDeepStrictEqual(at(before, ["config", "systemInstruction"]), at(body, ["config", "systemInstruction"]));
    categories.push(inputChanged ? "input" : "metadata");
  }
  const chargedTokens = maintenance && payloadBound ? 0 : Math.max(0, textTokens(afterJson) - textTokens(wireJson(before)));
  const outputCap = cap.kind === "value" ? cap.value : undefined;
  args.inspect?.({ observation: { mode, categories }, chargedTokens, outputCap, payloadBound });

  if (streamChanged) throw new EngineError("CONFIG", "Nunc: payload removed or changed its native stream field; request was not sent");
  if (modelChanged) throw new EngineError("CONFIG", "Nunc: payload removed or changed its native model field; request was not sent");
  if (maintenance && !payloadBound) {
    throw new EngineError("CONFIG", "Nunc: maintenance payload changed outside the authorized schema or output cap; request was not sent");
  }
  if (cap.kind === "invalid") throw new EngineError("CONFIG", "Nunc: payload output cap is not a positive integer; request was not sent");
  if (cap.kind === "conflict") throw new EngineError("CONFIG", "Nunc: payload output cap fields disagree; request was not sent");
  if (beforeFields.some(({ path }) => !afterFields.some(field => field.path === path))) {
    throw new EngineError("CONFIG", "Nunc: payload omitted its native output cap field; request was not sent");
  }
  if (cap.kind === "value") {
    if (args.uncapped ?? omitsSerializedOutputCap(args.model)) throw new EngineError("CONFIG", "Nunc: payload invented an output cap on an uncapped API; request was not sent");
    if (cap.value < outputFloor(args.model) || cap.value > args.authorizedOutput ||
        maintenance && beforeCap.kind === "value" && cap.value > beforeCap.value) {
      throw new EngineError("CONFIG", "Nunc: payload output cap exceeds authorization or falls below the serializer floor; request was not sent");
    }
    if (beforeCap.kind === "value" && cap.value < beforeCap.value) {
      const { anthropic, google } = thinkingBudgets(body);
      for (const budget of anthropic) if (budget !== undefined) validateThinkingBudget("anthropic", budget, cap.value);
      for (const budget of google) if (budget !== undefined) validateThinkingBudget("google", budget, cap.value);
    }
  }
  if (imageGrowth) throw new EngineError("UNSUPPORTED_INPUT", "Current model does not support images");
  if (args.enforceInputLimit !== false && chargedTokens > 0 && args.inputTokens + chargedTokens > args.inputLimit) {
    throw new EngineError("CAPACITY", `Payload input growth ${chargedTokens} exceeds remaining safe input; request was not sent`);
  }
  return { outputCap, chargedTokens, body };
}
