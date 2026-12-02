import type { Api, Context, Model } from "@earendil-works/pi-ai";
import { estimateContextTokens, omitsSerializedOutputCap, outputFloor, textTokens } from "../engine/accounting.js";
import { PATCH_RESPONSE_JSON_SCHEMA } from "../engine/memory.js";
import { validateThinkingBudget } from "../engine/pi-model.js";
import { canonical, EngineError, record } from "../engine/validation.js";

export type PayloadMode = "noop" | "identity" | "in-place" | "replacement";
export type PayloadCategory = "output" | "input" | "tools" | "model" | "stream" | "media" | "thinking" | "control" | "metadata" | "unsupported";
export interface PayloadObservation { mode: PayloadMode; categories: PayloadCategory[]; transform?: "last-user-text-append" | "codex-system-instructions" | "system-instructions" }
export interface PayloadDelta {
  googleMaintenanceJsonSchema?: true;
  mode: PayloadMode;
  categories: PayloadCategory[];
  grewTokens: number;
  inputGrewTokens: number;
  grewChars: number;
  imagesAdded: number;
  unsupportedAdded: string[];
  outputBefore: number | undefined;
  outputAfter: number | undefined;
  append: ReturnType<typeof lastUserTextAppend>;
}
export type OutputCapState =
  | { kind: "missing" }
  | { kind: "invalid" }
  | { kind: "conflict" }
  | { kind: "value"; value: number };

const OUTPUT_KEYS = new Set(["max_tokens", "max_output_tokens", "max_completion_tokens", "maxTokens"]);
const NESTED_OUTPUT_PATHS = new Set(["config.maxOutputTokens", "generationConfig.maxOutputTokens",
  "config.generationConfig.maxOutputTokens", "inferenceConfig.maxTokens", "options.maxTokens"]);
const NESTED_CONFIG_PATHS = new Set(["config", "generationConfig", "config.generationConfig", "inferenceConfig", "options"]);
const INPUT_KEYS = new Set(["messages", "input", "contents", "context", "system", "instructions", "prompt", "system_instruction", "systemInstruction"]);
const TOOL_KEYS = new Set(["tools", "functions", "tool_choice", "toolChoice", "toolConfig"]);
const STREAM_KEYS = new Set(["stream", "background"]);
const MODEL_KEYS = new Set(["model"]);
const THINKING_KEYS = new Set(["thinking", "reasoning", "thinkingConfig", "reasoning_effort", "reasoningEffort", "reasoning_details"]);
const CONTROL_KEYS = new Set(["n"]);
const METADATA_KEYS = new Set(["temperature", "top_p", "topP", "top_k", "topK", "presence_penalty", "frequency_penalty", "seed", "user", "metadata"]);
const IMAGE_TYPES = new Set(["image", "input_image", "image_url"]);
const UNSUPPORTED_TYPES = new Set(["audio", "input_audio", "pdf", "document", "video", "file", "input_file"]);
const UNVALIDATED = new Set<PayloadCategory>(["input", "tools", "media", "thinking", "control", "unsupported"]);
const DEFERRED_TOOL_PLACEHOLDER_NAME = "__pi_deferred_placeholder__";
/** JSON-enumerable view. Drops prototypes, undefined, functions; matches HTTP JSON bytes. */
export function jsonView(value: unknown): unknown {
  try { return JSON.parse(JSON.stringify(value)); }
  catch (cause) { throw new EngineError("CONFIG", "Nunc: native payload is not JSON-serializable; request was not sent", { cause }); }
}

function ownDiffers(a: Record<string, unknown>, b: Record<string, unknown>, key: string): boolean {
  return Object.hasOwn(a, key) !== Object.hasOwn(b, key) || canonical(a[key]) !== canonical(b[key]);
}

interface FieldChanges {
  categories: Set<PayloadCategory>;
  grewTokens: number;
  inputGrewTokens: number;
  grewChars: number;
}

function compareFields(before: unknown, after: unknown, path = "", changes: FieldChanges = {
  categories: new Set(), grewTokens: 0, inputGrewTokens: 0, grewChars: 0,
}): FieldChanges {
  const prior = record(before) ? before : {};
  const next = record(after) ? after : {};
  for (const key of new Set([...Object.keys(prior), ...Object.keys(next)])) {
    const field = path ? `${path}.${key}` : key;
    if (!key.includes(".") && NESTED_CONFIG_PATHS.has(field) && (record(prior[key]) || record(next[key]))) {
      compareFields(prior[key], next[key], field, changes);
      continue;
    }
    // Absent keys have no serialized value; present null is the string "null".
    const b = Object.hasOwn(prior, key) ? canonical(prior[key]) : undefined;
    const a = Object.hasOwn(next, key) ? canonical(next[key]) : undefined;
    if (a === b) continue;
    const category = key.includes(".") ? "unsupported" : path && NESTED_OUTPUT_PATHS.has(field) ? "output"
      : NESTED_CONFIG_PATHS.has(field) ? "metadata" : path && OUTPUT_KEYS.has(key) ? "unsupported" : categorize(key);
    changes.categories.add(category);
    if (category === "output") continue;
    const delta = Math.max(0, textTokens(a ?? "") - textTokens(b ?? ""));
    changes.grewTokens += delta;
    if (category === "input") changes.inputGrewTokens += delta;
    changes.grewChars += Math.max(0, (a?.length ?? 0) - (b?.length ?? 0));
  }
  // Record level changes with no members still have wire-visible shape.
  if ((!record(before) || !record(after)) && canonical(before) !== canonical(after) &&
      (!path || !Object.keys(prior).length && !Object.keys(next).length)) changes.categories.add("metadata");
  return changes;
}

export function outputCapPaths(body: unknown): string[] {
  if (!record(body)) return [];
  const paths: string[] = [];
  for (const key of OUTPUT_KEYS) if (Object.hasOwn(body, key)) paths.push(key);
  for (const path of NESTED_OUTPUT_PATHS) {
    const keys = path.split(".");
    const key = keys.pop()!;
    const parent = keys.reduce<unknown>((value, part) => record(value) && Object.hasOwn(value, part) ? value[part] : undefined, body);
    if (record(parent) && Object.hasOwn(parent, key)) paths.push(path);
  }
  return paths.sort();
}

export function outputCapState(body: unknown): OutputCapState {
  if (!record(body)) return { kind: "missing" };
  const found: number[] = [];
  let invalid = false;
  const take = (value: unknown): void => {
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) invalid = true;
    else found.push(value);
  };
  for (const path of outputCapPaths(body)) {
    const value = path.split(".").reduce<unknown>((value, key) => record(value) ? value[key] : undefined, body);
    take(value);
  }
  if (invalid) return { kind: "invalid" };
  if (found.length === 0) return { kind: "missing" };
  if (found.some(n => n !== found[0])) return { kind: "conflict" };
  return { kind: "value", value: found[0]! };
}

export function payloadOutputCeiling(body: unknown): number | undefined {
  const state = outputCapState(body);
  return state.kind === "value" ? state.value : undefined;
}

function categorize(key: string): PayloadCategory {
  if (OUTPUT_KEYS.has(key)) return "output";
  if (INPUT_KEYS.has(key)) return "input";
  if (TOOL_KEYS.has(key)) return "tools";
  if (STREAM_KEYS.has(key)) return "stream";
  if (MODEL_KEYS.has(key)) return "model";
  if (THINKING_KEYS.has(key)) return "thinking";
  if (CONTROL_KEYS.has(key)) return "control";
  if (METADATA_KEYS.has(key)) return "metadata";
  return "unsupported";
}

function census(value: unknown) {
  let images = 0;
  const unsupported = new Set<string>();
  const visit = (node: unknown): void => {
    if (Array.isArray(node)) { for (const child of node) visit(child); return; }
    if (!record(node)) return;
    if (typeof node.type === "string") {
      if (IMAGE_TYPES.has(node.type)) images++;
      if (UNSUPPORTED_TYPES.has(node.type)) unsupported.add(node.type);
    }
    // Protocol content carries media; metadata, arguments and schemas do not.
    for (const key of ["content", "parts"]) if (Object.hasOwn(node, key)) visit(node[key]);
  };
  visit(value);
  return { images, unsupported };
}

export function payloadMode(beforeView: unknown, afterView: unknown, replacement: unknown, original: unknown): PayloadMode {
  const equal = canonical(beforeView) === canonical(afterView);
  const sameRef = replacement === undefined || replacement === original;
  if (equal) return replacement === undefined ? "noop" : "identity";
  return sameRef ? "in-place" : "replacement";
}

function withoutMaintenanceSchema(value: unknown): unknown {
  if (!record(value) || !record(value.config)) return value;
  const { responseMimeType: _mime, responseJsonSchema: _schema, ...config } = value.config;
  return Object.keys(config).length ? { ...value, config } : Object.fromEntries(Object.entries(value).filter(([key]) => key !== "config"));
}
function canonicalMaintenanceSchema(value: unknown): boolean {
  return record(value) && record(value.config) && value.config.responseMimeType === "application/json" &&
    canonical(value.config.responseJsonSchema) === canonical(PATCH_RESPONSE_JSON_SCHEMA);
}
type PayloadReplacement = { value: unknown; original: unknown };

export function classifyPayloadChange(beforeView: unknown, afterView: unknown, edit: PayloadMode | PayloadReplacement, allowGoogleMaintenanceJsonSchema = false): PayloadDelta {
  let schemaChanged = false;
  if (allowGoogleMaintenanceJsonSchema && canonicalMaintenanceSchema(afterView)) {
    schemaChanged = !canonicalMaintenanceSchema(beforeView);
    beforeView = withoutMaintenanceSchema(beforeView);
    afterView = withoutMaintenanceSchema(afterView);
  }
  const { categories, grewTokens, inputGrewTokens, grewChars } = compareFields(beforeView, afterView);
  const beforeRec = record(beforeView) ? beforeView : {};
  const afterRec = record(afterView) ? afterView : {};
  // Only protocol content can introduce media; metadata and tool schemas are opaque.
  const mediaContent = (body: Record<string, unknown>) => [
    ...["messages", "input", "contents", "system", "instructions", "system_instruction", "systemInstruction"].map(key => body[key]),
    ...(record(body.config) ? [body.config.systemInstruction] : []),
    ...(record(body.context) ? [body.context.messages] : []),
  ];
  const beforeBlocks = census(mediaContent(beforeRec)), afterBlocks = census(mediaContent(afterRec));
  const unsupportedAdded = [...afterBlocks.unsupported].filter(type => !beforeBlocks.unsupported.has(type));
  if (beforeBlocks.images !== afterBlocks.images || unsupportedAdded.length) categories.add("media");
  const outputState = outputCapState(afterView);
  const append = categories.has("input") ? lastUserTextAppend(beforeView, afterView) : { ok: false } as const;
  const mode = typeof edit === "string" ? edit : categories.size || schemaChanged
    ? edit.value === undefined || edit.value === edit.original ? "in-place" : "replacement"
    : edit.value === undefined ? "noop" : "identity";
  return {
    ...(allowGoogleMaintenanceJsonSchema ? { googleMaintenanceJsonSchema: true as const } : {}),
    mode,
    categories: [...categories],
    grewTokens, inputGrewTokens, grewChars,
    imagesAdded: Math.max(0, afterBlocks.images - beforeBlocks.images),
    unsupportedAdded,
    outputBefore: payloadOutputCeiling(beforeView),
    outputAfter: outputState.kind === "value" ? outputState.value : undefined,
    append,
  };
}

const LAST_USER_TEXT_PART = { input: "input_text", messages: "text" } as const;

function lastUserIndex(messages: unknown[]): number {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (record(message) && message.role === "user") return index;
  }
  return -1;
}

function textPart(type: "input_text" | "text", text: string): { type: "input_text" | "text"; text: string } {
  return { type, text };
}

function addedLastUserText(beforeContent: unknown, afterContent: unknown, partType: "input_text" | "text"): string | undefined {
  const isPart = (value: unknown): value is { type: string; text: string } => {
    if (!record(value) || value.type !== partType || typeof value.text !== "string" || value.text.trim().length === 0) return false;
    return Object.keys(value).filter(k => value[k] !== undefined).sort().join("\0") === "text\0type";
  };
  const suffix = (prefixLength: number, afterParts: unknown[], prefixEqual: (index: number) => boolean): string | undefined => {
    if (!Array.isArray(afterParts) || afterParts.length <= prefixLength) return;
    for (let i = 0; i < prefixLength; i++) if (!prefixEqual(i)) return;
    const added: string[] = [];
    for (let i = prefixLength; i < afterParts.length; i++) {
      const part = afterParts[i];
      if (!isPart(part)) return;
      added.push(part.text);
    }
    return added.length ? added.join("") : undefined;
  };
  if (typeof beforeContent === "string") {
    if (beforeContent.trim().length === 0 || !Array.isArray(afterContent)) return;
    return suffix(1, afterContent, index => index === 0 && canonical(afterContent[0]) === canonical(textPart(partType, beforeContent)));
  }
  if (!Array.isArray(beforeContent) || !Array.isArray(afterContent)) return;
  return suffix(beforeContent.length, afterContent, index => canonical(beforeContent[index]) === canonical(afterContent[index]));
}

export function lastUserTextAppend(before: unknown, after: unknown): { ok: true; addedTokens: number; addedText: string } | { ok: false } {
  if (!record(before) || !record(after)) return { ok: false };
  const key: "input" | "messages" | undefined = Array.isArray(before.input) && Array.isArray(after.input) ? "input"
    : !Array.isArray(before.input) && !Array.isArray(after.input) && Array.isArray(before.messages) && Array.isArray(after.messages) ? "messages"
    : undefined;
  if (!key) return { ok: false };
  for (const field of INPUT_KEYS) {
    if (field === key) continue;
    if (ownDiffers(before, after, field)) return { ok: false };
  }
  if (ownDiffers(record(before.config) ? before.config : {}, record(after.config) ? after.config : {}, "systemInstruction")) return { ok: false };
  const beforeList = before[key] as unknown[];
  const afterList = after[key] as unknown[];
  if (beforeList.length !== afterList.length) return { ok: false };
  const index = lastUserIndex(beforeList);
  if (index < 0 || lastUserIndex(afterList) !== index) return { ok: false };
  for (let i = 0; i < beforeList.length; i++) {
    if (i === index) continue;
    if (canonical(beforeList[i]) !== canonical(afterList[i])) return { ok: false };
  }
  const prior = beforeList[index], next = afterList[index];
  if (!record(prior) || !record(next) || next.role !== "user") return { ok: false };
  const priorKeys = Object.keys(prior).filter(k => k !== "content" && prior[k] !== undefined).sort();
  const nextKeys = Object.keys(next).filter(k => k !== "content" && next[k] !== undefined).sort();
  if (priorKeys.join("\0") !== nextKeys.join("\0")) return { ok: false };
  for (const field of priorKeys) if (canonical(prior[field]) !== canonical(next[field])) return { ok: false };
  const added = addedLastUserText(prior.content, next.content, LAST_USER_TEXT_PART[key]);
  if (added === undefined) return { ok: false };
  return { ok: true, addedTokens: textTokens(added), addedText: added };
}

function isCanonicalSubset(superset: unknown[], subset: unknown[]): boolean {
  let index = 0;
  for (const item of subset) {
    const key = canonical(item);
    while (index < superset.length && canonical(superset[index]) !== key) index++;
    if (index === superset.length) return false;
    index++;
  }
  return true;
}

function sameOtherKeys(before: Record<string, unknown>, after: Record<string, unknown>, excluded: string): boolean {
  const bKeys = Object.keys(before).filter(k => k !== excluded).sort();
  const aKeys = Object.keys(after).filter(k => k !== excluded).sort();
  if (bKeys.length !== aKeys.length || bKeys.some((k, i) => k !== aKeys[i])) return false;
  return bKeys.every(k => canonical(before[k]) === canonical(after[k]));
}

function isGoogleToolsSubset(beforeTools: unknown[], afterTools: unknown[]): boolean {
  let index = 0;
  for (const after of afterTools) {
    const key = canonical(after);
    const matches = (before: unknown) => canonical(before) === key || record(before) && record(after) &&
      Array.isArray(before.functionDeclarations) && Array.isArray(after.functionDeclarations) &&
      sameOtherKeys(before, after, "functionDeclarations") && isCanonicalSubset(before.functionDeclarations, after.functionDeclarations);
    while (index < beforeTools.length && !matches(beforeTools[index])) index++;
    if (index === beforeTools.length) return false;
    index++;
  }
  return true;
}

function alignInputToolCarriers(beforeInput: unknown[], afterInput: unknown[]): { ok: true; aligned: unknown[] } | { ok: false } {
  const aligned: unknown[] = [];
  const removedCalls = new Set<string>();
  const removedOutputs = new Set<string>();
  let j = 0;
  for (let i = 0; i < beforeInput.length; i++) {
    const b = beforeInput[i];
    if (record(b) && b.type === "additional_tools" && Array.isArray(b.tools)) {
      const a = j < afterInput.length ? afterInput[j] : undefined;
      if (record(a) && a.type === "additional_tools" && Array.isArray(a.tools) &&
          sameOtherKeys(b, a, "tools") && isCanonicalSubset(b.tools, a.tools)) {
        aligned.push(a);
        j++;
      }
      continue;
    }
    if (record(b) && b.type === "tool_search_call" && typeof b.call_id === "string") {
      const a = j < afterInput.length ? afterInput[j] : undefined;
      if (a !== undefined && canonical(b) === canonical(a)) {
        aligned.push(a);
        j++;
      } else {
        removedCalls.add(b.call_id);
      }
      continue;
    }
    if (record(b) && b.type === "tool_search_output" && typeof b.call_id === "string" && Array.isArray(b.tools)) {
      const a = j < afterInput.length ? afterInput[j] : undefined;
      if (record(a) && a.type === "tool_search_output" && a.call_id === b.call_id && Array.isArray(a.tools) &&
          sameOtherKeys(b, a, "tools") && isCanonicalSubset(b.tools, a.tools)) {
        aligned.push(a);
        j++;
      } else {
        removedOutputs.add(b.call_id);
      }
      continue;
    }
    if (j >= afterInput.length) return { ok: false };
    aligned.push(b);
    j++;
  }
  if (j !== afterInput.length) return { ok: false };
  if (removedCalls.size !== removedOutputs.size || [...removedCalls].some(id => !removedOutputs.has(id))) return { ok: false };
  return { ok: true, aligned };
}

function isToolDefBlock(block: unknown): boolean {
  return record(block) && (block.type === "tool_addition" || block.type === "tool_removal");
}

function isAnthropicSystemToolSubset(beforeBlocks: unknown[], afterBlocks: unknown[]): boolean {
  let j = 0;
  for (const b of beforeBlocks) {
    if (j < afterBlocks.length && canonical(b) === canonical(afterBlocks[j])) j++;
    else if (!record(b) || b.type !== "tool_addition") return false;
  }
  return j === afterBlocks.length;
}

function alignMessagesToolCarriers(beforeMessages: unknown[], afterMessages: unknown[]): { ok: true; aligned: unknown[] } | { ok: false } {
  const aligned: unknown[] = [];
  let j = 0;
  for (let i = 0; i < beforeMessages.length; i++) {
    const b = beforeMessages[i];
    if (record(b) && b.role === "system" && Array.isArray(b.tools)) {
      const a = j < afterMessages.length ? afterMessages[j] : undefined;
      if (record(a) && a.role === "system" && sameOtherKeys(b, a, "tools") &&
          (!Object.hasOwn(a, "tools") || Array.isArray(a.tools) && isCanonicalSubset(b.tools, a.tools))) {
        aligned.push(a);
        j++;
      } else if (Object.hasOwn(b, "content")) {
        return { ok: false };
      }
      continue;
    }
    if (record(b) && b.role === "system" && Array.isArray(b.content) && b.content.some(isToolDefBlock)) {
      const a = j < afterMessages.length ? afterMessages[j] : undefined;
      if (record(a) && a.role === "system" && Array.isArray(a.content) &&
          sameOtherKeys(b, a, "content") && isAnthropicSystemToolSubset(b.content, a.content)) {
        aligned.push(a);
        j++;
      } else if (!b.content.every(block => record(block) && block.type === "tool_addition")) {
        return { ok: false };
      }
      continue;
    }
    if (j >= afterMessages.length) return { ok: false };
    aligned.push(b);
    j++;
  }
  if (j !== afterMessages.length) return { ok: false };
  return { ok: true, aligned };
}

function alignToolNarrowing(before: Record<string, unknown>, after: Record<string, unknown>): { ok: true; aligned: Record<string, unknown> } | { ok: false } {
  const aligned: Record<string, unknown> = { ...before };
  if (Object.hasOwn(before, "tools")) {
    if (!Array.isArray(before.tools)) {
      if (ownDiffers(before, after, "tools")) return { ok: false };
    } else if (!Object.hasOwn(after, "tools")) {
      const onlyPlaceholderOrTools = before.tools.every(item => record(item) && (typeof item.name === "string" || record(item.function) || item.name === DEFERRED_TOOL_PLACEHOLDER_NAME));
      if (!onlyPlaceholderOrTools && before.tools.length > 0) return { ok: false };
      delete aligned.tools;
    } else if (Array.isArray(after.tools) && isCanonicalSubset(before.tools, after.tools)) {
      aligned.tools = after.tools;
    } else {
      return { ok: false };
    }
  } else if (Object.hasOwn(after, "tools")) {
    return { ok: false };
  }

  if (record(before.config) && Object.hasOwn(before.config, "tools")) {
    if (!Array.isArray(before.config.tools)) {
      if (!record(after.config) || ownDiffers(before.config, after.config, "tools")) return { ok: false };
    } else if (!Object.hasOwn(after, "config") && Object.keys(before.config).length === 1) {
      delete aligned.config;
    } else if (record(after.config)) {
      if (!Object.hasOwn(after.config, "tools")) {
        const nextConfig = { ...before.config };
        delete nextConfig.tools;
        aligned.config = nextConfig;
      } else if (Array.isArray(after.config.tools) && isGoogleToolsSubset(before.config.tools, after.config.tools)) {
        aligned.config = { ...before.config, tools: after.config.tools };
      } else {
        return { ok: false };
      }
    } else {
      return { ok: false };
    }
  } else if (record(after.config) && Object.hasOwn(after.config, "tools")) {
    return { ok: false };
  }

  if (Object.hasOwn(before, "toolConfig")) {
    if (!record(before.toolConfig) || !Array.isArray(before.toolConfig.tools)) {
      if (ownDiffers(before, after, "toolConfig")) return { ok: false };
    } else if (!Object.hasOwn(after, "toolConfig")) {
      delete aligned.toolConfig;
    } else if (record(after.toolConfig) && Array.isArray(after.toolConfig.tools) &&
        sameOtherKeys(before.toolConfig, after.toolConfig, "tools") &&
        isCanonicalSubset(before.toolConfig.tools, after.toolConfig.tools)) {
      aligned.toolConfig = after.toolConfig;
    } else {
      return { ok: false };
    }
  } else if (Object.hasOwn(after, "toolConfig")) {
    return { ok: false };
  }

  if (Array.isArray(before.input) && Array.isArray(after.input)) {
    const inputAligned = alignInputToolCarriers(before.input, after.input);
    if (!inputAligned.ok) return { ok: false };
    aligned.input = inputAligned.aligned;
  }

  if (Array.isArray(before.messages) && Array.isArray(after.messages)) {
    const messagesAligned = alignMessagesToolCarriers(before.messages, after.messages);
    if (!messagesAligned.ok) return { ok: false };
    aligned.messages = messagesAligned.aligned;
  }

  return { ok: true, aligned };
}

function isNonEmptyInputInstruction(content: unknown): boolean {
  if (typeof content === "string") return content.trim().length > 0;
  if (!Array.isArray(content) || content.length === 0) return false;
  let hasText = false;
  for (const part of content) {
    if (!record(part) || part.type !== "input_text" || typeof part.text !== "string") return false;
    if (Object.keys(part).some(k => k !== "type" && k !== "text" && part[k] !== undefined)) return false;
    if (part.text.trim().length > 0) hasText = true;
  }
  return hasText;
}

function isNonEmptySystemValue(value: unknown): boolean {
  if (typeof value === "string") return value.trim().length > 0;
  if (!Array.isArray(value) || value.length === 0) return false;
  let hasText = false;
  for (const block of value) {
    if (!record(block)) return false;
    if (block.type === "text" && typeof block.text === "string") {
      if (Object.keys(block).some(k => k !== "type" && k !== "text" && k !== "cache_control" && block[k] !== undefined)) return false;
      if (block.text.trim().length > 0) hasText = true;
      continue;
    }
    if (!Object.hasOwn(block, "type") && typeof block.text === "string") {
      if (Object.keys(block).some(k => k !== "text" && block[k] !== undefined)) return false;
      if (block.text.trim().length > 0) hasText = true;
      continue;
    }
    if (Object.hasOwn(block, "cachePoint") && Object.keys(block).every(k => k === "cachePoint")) continue;
    return false;
  }
  return hasText;
}

function isNonEmptyGoogleInstruction(value: unknown): boolean {
  if (typeof value === "string") return value.trim().length > 0;
  if (!record(value) || !Array.isArray(value.parts) || value.parts.length === 0) return false;
  if (Object.keys(value).some(k => k !== "parts" && k !== "role" && value[k] !== undefined)) return false;
  let hasText = false;
  for (const part of value.parts) {
    if (!record(part) || typeof part.text !== "string") return false;
    if (Object.keys(part).some(k => k !== "text" && part[k] !== undefined)) return false;
    if (part.text.trim().length > 0) hasText = true;
  }
  return hasText;
}

function responseInstructionSlots(input: unknown[]): number[] {
  const slots: number[] = [];
  for (const [index, item] of input.entries()) {
    if (!record(item)) break;
    if (item.type === "additional_tools" || item.type === "tool_search_call" || item.type === "tool_search_output") continue;
    if (item.role !== "system" && item.role !== "developer") break;
    slots.push(index);
  }
  return slots;
}

function systemInstructionRewrite(model: Pick<Model<Api>, "api">, before: unknown, after: unknown):
  | { ok: true; addedTokens: number; append: ReturnType<typeof lastUserTextAppend>; transform: "codex-system-instructions" | "system-instructions" }
  | { ok: false } {
  if (!record(before) || !record(after)) return { ok: false };
  let aligned: Record<string, unknown> | undefined;
  const changedSlots: [before: unknown, after: unknown][] = [];
  let transform: "codex-system-instructions" | "system-instructions" = "system-instructions";

  if (model.api === "openai-codex-responses" &&
      typeof before.instructions === "string" && typeof after.instructions === "string" &&
      after.instructions.trim().length > 0 && before.instructions !== after.instructions &&
      Array.isArray(before.input) && Array.isArray(after.input)) {
    aligned = { ...before, instructions: after.instructions };
    changedSlots.push([before.instructions, after.instructions]);
    transform = "codex-system-instructions";
  } else if (["openai-responses", "azure-openai-responses", "openai-codex-responses"].includes(model.api) &&
      Array.isArray(before.input) && Array.isArray(after.input)) {
    const input = [...before.input];
    for (const index of responseInstructionSlots(input)) {
      const bItem = input[index], aItem = after.input[index];
      if (!record(bItem) || !record(aItem) || !sameOtherKeys(bItem, aItem, "content")) return { ok: false };
      if (!ownDiffers(bItem, aItem, "content")) continue;
      if (!isNonEmptyInputInstruction(aItem.content)) return { ok: false };
      changedSlots.push([bItem.content, aItem.content]);
      input[index] = aItem;
    }
    if (changedSlots.length) aligned = { ...before, input };
  } else if (["anthropic-messages", "bedrock-converse-stream"].includes(model.api) &&
      Object.hasOwn(before, "system") && Object.hasOwn(after, "system") &&
      isNonEmptySystemValue(after.system) &&
      canonical(before.system) !== canonical(after.system)) {
    aligned = { ...before, system: after.system };
    changedSlots.push([before.system, after.system]);
  } else if (["google-generative-ai", "google-vertex"].includes(model.api)) {
    if (Object.hasOwn(before, "systemInstruction") && Object.hasOwn(after, "systemInstruction") &&
        isNonEmptyGoogleInstruction(after.systemInstruction) &&
        canonical(before.systemInstruction) !== canonical(after.systemInstruction)) {
      aligned = { ...before, systemInstruction: after.systemInstruction };
      changedSlots.push([before.systemInstruction, after.systemInstruction]);
    } else if (record(before.config) && record(after.config) &&
        Object.hasOwn(before.config, "systemInstruction") && Object.hasOwn(after.config, "systemInstruction") &&
        isNonEmptyGoogleInstruction(after.config.systemInstruction) &&
        canonical(before.config.systemInstruction) !== canonical(after.config.systemInstruction)) {
      aligned = { ...before, config: { ...before.config, systemInstruction: after.config.systemInstruction } };
      changedSlots.push([before.config.systemInstruction, after.config.systemInstruction]);
    }
  }

  if (!aligned) return { ok: false };
  const append = lastUserTextAppend(aligned, after);
  if (!append.ok && [...INPUT_KEYS].some(key => ownDiffers(aligned, after, key))) return { ok: false };
  if (ownDiffers(record(aligned.config) ? aligned.config : {}, record(after.config) ? after.config : {}, "systemInstruction")) return { ok: false };
  const instrTokens = (value: unknown) => typeof value === "string" ? textTokens(value) : textTokens(canonical(value));
  const textGrowth = changedSlots.reduce((total, [prior, next]) => total + Math.max(0, instrTokens(next) - instrTokens(prior)),
    append.ok ? append.addedTokens : 0);
  return { ok: true, addedTokens: textGrowth, append, transform };
}

function validateCoupledThinking(body: Record<string, unknown>, outputCap: number): void {
  const checkAnthropicThinking = (thinking: unknown) => {
    if (!record(thinking) || thinking.budget_tokens === undefined) return;
    validateThinkingBudget("anthropic", thinking.budget_tokens, outputCap);
  };
  checkAnthropicThinking(body.thinking);
  if (record(body.additionalModelRequestFields)) checkAnthropicThinking(body.additionalModelRequestFields.thinking);
  for (const container of [body, record(body.thinking) ? body.thinking : undefined]) {
    if (!container) continue;
    for (const key of ["thinking_budget", "thinking_token_budget", "thinking_budget_tokens"]) {
      const value = container[key];
      if (typeof value === "number" && value > 0 && value >= outputCap) {
        throw new EngineError("CONFIG", `Nunc: ${key} (${value}) must be below output cap (${outputCap}); request was not sent`);
      }
    }
  }
  const nestedConfig = record(body.config) ? body.config : undefined;
  for (const container of [body, nestedConfig, body.generationConfig, nestedConfig?.generationConfig]) {
    if (record(container) && record(container.thinkingConfig) && container.thinkingConfig.thinkingBudget !== undefined) {
      validateThinkingBudget("google", container.thinkingConfig.thinkingBudget, outputCap);
    }
  }
}

export function authorizePayload(args: {
  model: Model<Api>;
  delta?: PayloadDelta;
  replacement?: PayloadReplacement;
  before: unknown;
  after: unknown;
  inputTokens: number;
  inputLimit: number;
  /** False only for main requests without an explicitly configured input limit. */
  enforceInputLimit?: boolean;
  uncapped?: boolean;
  authorizedOutput: number;
  context: Context;
  /** Explicit main-session authorization; maintenance keeps its fixed instructions. */
  allowSystemInstructionRewrite?: boolean;
  allowGoogleMaintenanceJsonSchema?: boolean;
  inspect?: (inspection: {
    delta: PayloadDelta;
    observation: PayloadObservation;
    append: ReturnType<typeof lastUserTextAppend>;
    chargedTokens: number;
    body: Record<string, unknown>;
  }) => void;
}): void {
  const prior = args.before;
  const body = jsonView(args.after);
  if (!record(body)) throw new EngineError("CONFIG", "Nunc: native payload is not a JSON object; request was not sent");
  const priorRec = record(prior) ? prior : {};
  const allowSchema = args.allowGoogleMaintenanceJsonSchema === true && ["google-vertex", "google-generative-ai"].includes(args.model.api);
  const delta = args.delta && (!allowSchema || args.delta.googleMaintenanceJsonSchema) ? args.delta
    : classifyPayloadChange(prior, body, args.delta?.mode ?? args.replacement ?? { value: undefined, original: undefined }, allowSchema);
  const structuralChanges = delta.categories.filter(c => UNVALIDATED.has(c));
  const allowMainRewrites = args.allowSystemInstructionRewrite === true;
  const toolAligned = allowMainRewrites && (structuralChanges.includes("tools") || structuralChanges.includes("input") && !delta.append.ok)
    ? alignToolNarrowing(priorRec, body) : { ok: false } as const;
  const effectivePrior = toolAligned.ok ? toolAligned.aligned : priorRec;
  const structural = toolAligned.ok
    ? [...compareFields(effectivePrior, body).categories].filter(c => UNVALIDATED.has(c))
    : structuralChanges;
  const rewrite = allowMainRewrites && structural.includes("input") ? systemInstructionRewrite(args.model, effectivePrior, body) : { ok: false } as const;
  const append = rewrite.ok ? rewrite.append : toolAligned.ok && !delta.append.ok && structural.includes("input")
    ? lastUserTextAppend(effectivePrior, body) : delta.append;
  const localInputGrowth = rewrite.ok ? rewrite.addedTokens : append.ok ? append.addedTokens : 0;
  const chargedTokens = delta.grewTokens - delta.inputGrewTokens + Math.max(delta.inputGrewTokens, localInputGrowth);
  const transform = rewrite.ok ? rewrite.transform : append.ok ? "last-user-text-append" : undefined;
  args.inspect?.({ delta, chargedTokens, append, body,
    observation: { mode: delta.mode, categories: delta.categories, ...(transform ? { transform } : {}) } });
  if (Object.hasOwn(priorRec, "stream")) {
    if (!Object.hasOwn(body, "stream") || body.stream !== true) throw new EngineError("CONFIG", "Nunc: payload removed or changed its native stream field; request was not sent");
  } else if (body.stream === false) throw new EngineError("CONFIG", "Nunc: non-streaming payload is unsupported; request was not sent");
  if (body.background === true) throw new EngineError("CONFIG", "Nunc: background payload is unsupported; request was not sent");
  if (Object.hasOwn(priorRec, "model")) {
    const sameModel = typeof priorRec.model === "string"
      ? typeof body.model === "string" && body.model.length > 0 && body.model === priorRec.model
      : record(priorRec.model) && record(body.model) && canonical(body.model) === canonical(priorRec.model);
    if (!sameModel) throw new EngineError("CONFIG", "Nunc: payload removed or changed its native model field; request was not sent");
  } else if (Object.hasOwn(body, "model") && body.model !== args.model.id) throw new EngineError("CONFIG", "Nunc: payload model differs from the selected model; request was not sent");
  const beforePaths = outputCapPaths(prior), afterPaths = outputCapPaths(body);
  if (beforePaths.join("\0") !== afterPaths.join("\0")) throw new EngineError("CONFIG", "Nunc: payload output cap field was replaced, added, or removed; request was not sent");
  const caps = outputCapState(body);
  if (caps.kind === "invalid") throw new EngineError("CONFIG", "Nunc: payload output cap is not a positive integer; request was not sent");
  if (caps.kind === "conflict") throw new EngineError("CONFIG", "Nunc: payload output cap fields disagree; request was not sent");
  const uncapped = args.uncapped ?? omitsSerializedOutputCap(args.model);
  const floor = outputFloor(args.model);
  if (uncapped) {
    if (caps.kind === "value") throw new EngineError("CONFIG", "Nunc: payload invented an output cap on an uncapped API; request was not sent");
  } else if (delta.outputBefore !== undefined) {
    if (caps.kind !== "value") throw new EngineError("CONFIG", "Nunc: payload omitted its output cap; request was not sent");
    if (caps.value > delta.outputBefore) throw new EngineError("CONFIG", "Nunc: payload output cap exceeds the native serialized ceiling; request was not sent");
    if (caps.value < floor) throw new EngineError("CONFIG", "Nunc: payload output cap is below the serializer floor; request was not sent");
    if (caps.value > args.authorizedOutput) throw new EngineError("CONFIG", "Nunc: payload output cap exceeds authorization; request was not sent");
  } else if (caps.kind === "value") {
    if (caps.value < floor || caps.value > args.authorizedOutput) throw new EngineError("CONFIG", "Nunc: payload output cap exceeds authorization; request was not sent");
  }
  if (caps.kind === "value" && delta.outputBefore !== undefined && caps.value < delta.outputBefore) {
    validateCoupledThinking(body, caps.value);
  }
  if (delta.unsupportedAdded.length) throw new EngineError("UNSUPPORTED_INPUT", "Nunc: payload contains unsupported media; request was not sent");
  if (delta.imagesAdded > 0 && !args.model.input.includes("image")) throw new EngineError("UNSUPPORTED_INPUT", "Current model does not support images");
  if (delta.categories.includes("unsupported")) throw new EngineError("CONFIG", "Nunc: unrecognized payload field change; request was not sent");
  if (structural.some(c => c !== "input" || !append.ok && !rewrite.ok)) {
    throw new EngineError("CONFIG", `Nunc: unvalidated payload ${structural.join(",")} rewrite; request was not sent`);
  }
  if (args.enforceInputLimit !== false && chargedTokens > 0 && args.inputTokens + chargedTokens > args.inputLimit) {
    throw new EngineError("CAPACITY", `Payload input growth ${chargedTokens} exceeds remaining safe input; request was not sent`);
  }
  const serializedOutput = delta.outputAfter ?? delta.outputBefore;
  if ((allowMainRewrites || append.ok) && chargedTokens > 0 && serializedOutput !== undefined &&
      estimateContextTokens(args.context.messages).tokens + chargedTokens + serializedOutput > args.model.contextWindow) {
    throw new EngineError("CAPACITY", `Payload input growth ${chargedTokens} exceeds remaining context after native output clamp; request was not sent`);
  }
}
