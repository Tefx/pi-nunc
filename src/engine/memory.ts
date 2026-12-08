import type { Message } from "@earendil-works/pi-ai";
import type { Memory, MechanicalFallbackInfo, RequiredObservation, Slot, ToolResultEdit } from "./types.js";
import { EngineError, integer, keys, nonempty, record, requireThat, validateMemory } from "./validation.js";

export function emptyMemory(): Memory { return { version: 1, slots: [], nextId: 1 }; }
export function isMemoryUnchanged(before: Memory, after: Memory): boolean {
  if (before.slots.length !== after.slots.length) return false;
  return before.slots.every((slot, i) => slot.id === after.slots[i]!.id && slot.text === after.slots[i]!.text);
}
export function renderMemory(slots: Slot[]): string {
  return slots.length === 0 ? "" : `Nunc working memory (session-local, reference only):\n${JSON.stringify(slots)}`;
}
export function formatMechanicalFallbackNotice(fallback: MechanicalFallbackInfo): string {
  return `[Nunc Mechanical Roll Fallback: LLM extraction failed (${fallback.code}: ${fallback.message}); retired ${fallback.retiredEntryCount} entries before ${fallback.firstKeptEntryId} without updating M. Use nunc_memory_read / nunc_memory_patch if retired history needs to be recorded.]`;
}
export function renderMemoryWithFallback(slots: Slot[], fallback?: MechanicalFallbackInfo): string {
  if (!fallback) return renderMemory(slots);
  return (slots.length ? renderMemory(slots) + "\n\n" : "") + formatMechanicalFallbackNotice(fallback);
}
export function legacyRenderMemory(slots: Slot[]): string {
  return slots.length === 0 ? "" : `Nunc working memory (session-local):\n${JSON.stringify(slots)}`;
}
/** Use the selected host's public projection for the working memory carrier. */
export function memoryMessage(slots: Slot[], fallback?: MechanicalFallbackInfo): Message {
  return {
    role: "user",
    content: [{ type: "text", text: renderMemoryWithFallback(slots, fallback) }],
    timestamp: 0,
  };
}

export interface Patch {
  add: { key: string; text: string }[];
  update?: { id: string; text: string }[];
  remove: string[];
  priority: string[];
  required: string[];
  toolResultEdits?: ToolResultEdit[];
}
export interface PatchResult {
  memory: Memory;
  droppedSlotIds: string[];
  required: RequiredObservation;
  keyToSlotMap: Map<string, string>;
  retainedKeys: Set<string>;
  patch: Patch;
}
// Freeze the constant schema in place once; no copy of runtime request data.
function freezeSchema<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const child of Object.values(value)) freezeSchema(child);
    Object.freeze(value);
  }
  return value;
}

export const PATCH_RESPONSE_JSON_SCHEMA = freezeSchema({
  "type": "object",
  "additionalProperties": false,
  "required": [
    "priority",
    "required"
  ],
  "properties": {
    "priority": {
      "type": "array",
      "items": {
        "type": "string"
      }
    },
    "required": {
      "type": "array",
      "items": {
        "type": "string"
      }
    },
    "remove": {
      "type": "array",
      "items": {
        "type": "string"
      }
    },
    "add": {
      "type": "array",
      "items": {
        "type": "object",
        "additionalProperties": false,
        "required": [
          "key",
          "text"
        ],
        "properties": {
          "key": {
            "type": "string"
          },
          "text": {
            "type": "string"
          }
        }
      }
    },
    "update": {
      "type": "array",
      "items": {
        "type": "object",
        "additionalProperties": false,
        "required": [
          "id",
          "text"
        ],
        "properties": {
          "id": {
            "type": "string"
          },
          "text": {
            "type": "string"
          }
        }
      }
    },
    "toolResultEdits": {
      "type": "array",
      "items": {
        "type": "object",
        "additionalProperties": false,
        "required": [
          "entryId",
          "messageIndex",
          "action"
        ],
        "properties": {
          "entryId": {
            "type": "string"
          },
          "messageIndex": {
            "type": "integer"
          },
          "action": {
            "type": "string",
            "enum": [
              "omit",
              "replace"
            ]
          },
          "text": {
            "type": "string"
          },
          "memoryRefs": {
            "type": "array",
            "items": {
              "type": "string"
            }
          },
          "sourceRefs": {
            "type": "array",
            "items": {
              "type": "object",
              "additionalProperties": false,
              "required": [
                "entryId",
                "messageIndex"
              ],
              "properties": {
                "entryId": {
                  "type": "string"
                },
                "messageIndex": {
                  "type": "integer"
                }
              }
            }
          }
        }
      }
    }
  }
});

export const RESPONSE_CONTRACT = `Return ONLY one complete JSON object with required priority and required arrays, and optional add, remove, update and toolResultEdits:
Prefer multiline indented JSON. First output priority, required and remove to settle the slot plan, then add, update and toolResultEdits. Close each array element with one }, close each array on a new line indented two spaces as shown below, and close the top-level object with } only after all fields are complete.
{
  "priority": ["new1", "surviving-old-id"],
  "required": ["new1"],
  "remove": ["old-id"],
  "add": [
    {"key": "new1", "text": "self-contained note"}
  ],
  "update": [
    {"id": "surviving-old-id", "text": "complete revised note"}
  ],
  "toolResultEdits": [
    {"entryId": "e1", "messageIndex": 0, "action": "replace", "text": "short continuation note", "memoryRefs": ["new1"], "sourceRefs": [{"entryId": "e2", "messageIndex": 0}]}
  ]
}
add: optional; omission means no additions. If supplied it must be an array (null is invalid). Zero or more new candidates. Keys must be unique nonempty strings, distinct from ALL existing slot IDs. Text must be nonempty. Markdown is encouraged inside text (lists, paragraphs, inline code, and necessary short code blocks).
update: optional complete body replacements for existing slots, preserving ID and relative position. Each item has only id and nonempty text; IDs must exist, appear once, and cannot also be removed. Preserve still-valid parts of mixed slots. Omit unchanged bodies. Merge/split may use remove plus add.
remove: optional; omission means no deletions, never implicit retirement. If supplied it must be an array (null is invalid). Each existing slot explicitly invalidated/retired, exactly once.
priority: ALL surviving old IDs (including updated IDs) and ALL added keys, each exactly once, most valuable first. Omission is invalid, never silent deletion.
required: subset of priority reserved for all candidates necessary to execute active or unfinished work or honor enduring user-established constraints and boundaries. Include active goals, decisive completion criteria, unresolved blockers, and concrete materials, decisions and recovery pointers needed by unfinished steps. An empty array is valid when nothing qualifies. Retain all declared required jointly even if they alone exceed the organizing target, in which case retain no optional items. Only an explicit hard limit can reject the required set.
Candidates in priority but not required are optional: completed milestones, closed-topic baselines and answered standalone side-question conclusions kept for session context. Order them most valuable first in priority. Keep them all if the rendered memory fits the organizing target; otherwise admit those that fit in priority order so lower-priority history yields first.
toolResultEdits: optional array of semantic cleanups for completed tool results in candidate scope. Each item specifies entryId, zero-based messageIndex, action ("omit" or "replace"), non-empty text for replace (omit must not include text), and optional memoryRefs (string[] of slot IDs or added keys in this transaction's final M) and sourceRefs (array of {"entryId": string, "messageIndex": integer} objects for full retained sources). Later M changes do not automatically reverse committed edits. Omit this field if no semantic cleanup is requested.
Compliant unchanged slots reuse their bodies; do not regenerate them. Priority controls whole-slot capacity selection for optional items, not memory order. Old survivors keep relative order; additions append.
A removed or unselected updated slot never reverts to its old body. Empty arrays and empty memory are valid. No tools, outer code fences around the JSON, commentary, or rewriting retained history.`;

// Diagnostics name the offending field/ref without disclosing an unbounded reply.
const describeRef = (ref: unknown): string => typeof ref === "string"
  ? JSON.stringify(ref.length > 80 ? `${ref.slice(0, 80)}…` : ref)
  : `[${ref === null ? "null" : Array.isArray(ref) ? "array" : typeof ref}]`;
const describeRefs = (refs: Iterable<string>): string => {
  const values = [...refs];
  return values.slice(0, 4).map(describeRef).join(", ") + (values.length > 4 ? ` (+${values.length - 4} more)` : "");
};

export interface MemoryEditsInput { add?: unknown; update?: unknown; remove?: unknown }

type MemoryEdits = Pick<Patch, "add" | "update" | "remove">;

function parseMemoryEdits(value: MemoryEditsInput, memory: Memory): MemoryEdits {
  const additions = "add" in value ? value.add : [];
  const removals = "remove" in value ? value.remove : [];
  requireThat(Array.isArray(additions), "RESPONSE", "add: expected an array if provided");
  requireThat(Array.isArray(removals), "RESPONSE", "remove: expected an array if provided");
  requireThat(value.update === undefined || Array.isArray(value.update), "RESPONSE", "update: expected an array if provided");
  const ids = new Set(memory.slots.map(s => s.id));
  const removed = new Set<string>();
  for (const [index, id] of removals.entries()) {
    const field = `remove[${index}]`;
    requireThat(typeof id === "string", "RESPONSE", `${field}: expected a slot ID, received ${describeRef(id)}`);
    requireThat(ids.has(id), "RESPONSE", `${field}: unknown reference ${describeRef(id)}`);
    requireThat(!removed.has(id), "RESPONSE", `${field}: duplicate reference ${describeRef(id)}`);
    removed.add(id);
  }
  const updated = new Set<string>();
  const update: NonNullable<Patch["update"]> = [];
  for (const [index, item] of (value.update ?? []).entries()) {
    const field = `update[${index}]`;
    requireThat(record(item) && keys(item, ["id", "text"]), "RESPONSE", `${field}: expected only id and text fields`);
    requireThat(nonempty(item.id), "RESPONSE", `${field}.id: expected a nonempty slot ID`);
    requireThat(nonempty(item.text), "RESPONSE", `${field}.text: expected a nonempty replacement body`);
    requireThat(ids.has(item.id), "RESPONSE", `${field}.id: unknown reference ${describeRef(item.id)}`);
    requireThat(!updated.has(item.id), "RESPONSE", `${field}.id: duplicate update reference ${describeRef(item.id)}`);
    requireThat(!removed.has(item.id), "RESPONSE", `${field}.id: deleted reference ${describeRef(item.id)} cannot also be updated`);
    updated.add(item.id);
    update.push({ id: item.id, text: item.text });
  }
  const added = new Set<string>();
  const add: Patch["add"] = [];
  for (const [index, item] of additions.entries()) {
    const field = `add[${index}]`;
    requireThat(record(item) && keys(item, ["key", "text"]) && nonempty(item.key) && nonempty(item.text), "RESPONSE", `${field}: expected only nonempty key and text fields`);
    requireThat(!ids.has(item.key), "RESPONSE", `${field}.key: collides with existing slot ID ${describeRef(item.key)}`);
    requireThat(!added.has(item.key), "RESPONSE", `${field}.key: duplicate addition key ${describeRef(item.key)}`);
    added.add(item.key);
    add.push({ key: item.key, text: item.text });
  }
  return { add, ...(value.update !== undefined ? { update } : {}), remove: [...removed] };
}

export function parsePatch(value: unknown, memory: Memory): Patch {
  requireThat(record(value), "RESPONSE", "Expected a patch object with priority/required arrays and optional add/remove arrays");
  const fields = ["add", "update", "remove", "priority", "required", "toolResultEdits"];
  requireThat(keys(value, fields), "RESPONSE", `Unsupported patch fields: ${describeRefs(Object.keys(value).filter(key => !fields.includes(key)))}`);
  requireThat(Array.isArray(value.priority), "RESPONSE", "priority: expected an array");
  requireThat(Array.isArray(value.required), "RESPONSE", "required: expected an array");
  const edits = parseMemoryEdits(value, memory);
  const removed = new Set(edits.remove);
  const candidates = new Set([...memory.slots.flatMap(slot => removed.has(slot.id) ? [] : [slot.id]), ...edits.add.map(item => item.key)]);
  const allCandidateKeys = new Set(candidates);
  const priority: string[] = [];
  for (const [index, ref] of value.priority.entries()) {
    const field = `priority[${index}]`;
    requireThat(typeof ref === "string", "RESPONSE", `${field}: expected a candidate reference, received ${describeRef(ref)}`);
    requireThat(!removed.has(ref), "RESPONSE", `${field}: deleted reference ${describeRef(ref)}`);
    requireThat(allCandidateKeys.has(ref), "RESPONSE", `${field}: unknown reference ${describeRef(ref)}`);
    requireThat(candidates.delete(ref), "RESPONSE", `${field}: duplicate reference ${describeRef(ref)}`);
    priority.push(ref);
  }
  requireThat(candidates.size === 0, "RESPONSE", `priority: omitted candidate references ${describeRefs(candidates)}`);

  const required: string[] = [];
  const seenRequired = new Set<string>();
  for (const [index, ref] of value.required.entries()) {
    const field = `required[${index}]`;
    requireThat(typeof ref === "string", "RESPONSE", `${field}: expected a candidate reference, received ${describeRef(ref)}`);
    requireThat(!removed.has(ref), "RESPONSE", `${field}: deleted reference ${describeRef(ref)}`);
    requireThat(allCandidateKeys.has(ref), "RESPONSE", `${field}: unknown reference ${describeRef(ref)}`);
    requireThat(!seenRequired.has(ref), "RESPONSE", `${field}: duplicate reference ${describeRef(ref)}`);
    seenRequired.add(ref);
    required.push(ref);
  }

  const toolResultEdits = "toolResultEdits" in value && value.toolResultEdits !== undefined
    ? (value.toolResultEdits as ToolResultEdit[])
    : undefined;

  return { ...edits, priority, required, ...(toolResultEdits !== undefined ? { toolResultEdits } : {}) };
}

function assembleMemoryEdits(memory: Memory, edits: MemoryEdits) {
  const removed = new Set(edits.remove);
  const allIds = new Set(memory.slots.map(s => s.id));
  const updates = new Map(edits.update?.map(item => [item.id, item.text]));
  let nextId = memory.nextId;
  const candidates = memory.slots
    .filter(s => !removed.has(s.id))
    .map(slot => ({ key: slot.id, slot: { ...slot, text: updates.get(slot.id) ?? slot.text } }));
  for (const addition of edits.add) {
    let id: string;
    do {
      requireThat(integer(nextId + 1, 1), "INPUT", "Memory ID counter exhausted");
      id = `s${nextId++}`;
    } while (allIds.has(id));
    allIds.add(id);
    candidates.push({ key: addition.key, slot: { id, text: addition.text } });
  }

  return { nextId, candidates, keyToSlotMap: new Map(candidates.map(c => [c.key, c.slot.id])) };
}

/** Shared validation and allocation for direct edits, with no capacity selection or side effects.
 * Use Object.fromEntries for a JSON receipt; arbitrary addition keys are not object setters. */
export function applyMemoryEdits(memory: Memory, value: MemoryEditsInput): { memory: Memory; keyToSlotMap: Map<string, string> } {
  validateMemory(memory);
  const { nextId, candidates, keyToSlotMap } = assembleMemoryEdits(memory, parseMemoryEdits(value, memory));
  return { memory: { version: 1, nextId, slots: candidates.map(c => c.slot) }, keyToSlotMap };
}

export interface MemorySelectionBudget { targetTokens: number; hardMaxTokens?: number }
/** Numeric budget retains the legacy explicit-hard-limit API. */
export function applyPatch(
  memory: Memory,
  value: unknown,
  budget: number | MemorySelectionBudget,
  measure: (slots: Slot[]) => number
): PatchResult {
  validateMemory(memory);
  const { targetTokens, hardMaxTokens } = typeof budget === "number" ? { targetTokens: budget, hardMaxTokens: budget } : budget;
  requireThat(integer(targetTokens) && (hardMaxTokens === undefined || integer(hardMaxTokens)), "CONFIG", "Invalid memory budget");
  const limit = Math.min(targetTokens, hardMaxTokens ?? Infinity);
  const patch = parsePatch(value, memory);
  const { nextId, candidates, keyToSlotMap } = assembleMemoryEdits(memory, patch);
  const requiredKeys = new Set(patch.required);
  // Only an explicit hard limit may reject required; the organizing target is soft.
  const requiredCandidates = candidates.filter(c => requiredKeys.has(c.key));
  const requiredProposal = requiredCandidates.map(c => c.slot);
  const requiredTokens = measure(requiredProposal);
  if (hardMaxTokens !== undefined && requiredTokens > hardMaxTokens) {
    const err = new EngineError("CAPACITY", "Declared required memory items cannot fit within explicit memory hard limit");
    (err as unknown as { required: RequiredObservation }).required = {
      declared: patch.required,
      retainedSlotIds: [],
      failed: true,
    };
    throw err;
  }

  const natural = candidates.map(c => c.slot);
  const selected = new Set<string>(patch.required);
  if (measure(natural) <= limit) {
    candidates.forEach(c => selected.add(c.key));
  } else if (requiredTokens <= limit) {
    for (const key of patch.priority) {
      if (selected.has(key)) continue;
      // Measure in final rendering order, including each ID and all wrapping.
      const proposal = candidates.filter(c => selected.has(c.key) || c.key === key).map(c => c.slot);
      if (measure(proposal) <= limit) {
        selected.add(key);
      }
    }
  }

  const finalSlots = candidates.filter(c => selected.has(c.key)).map(c => c.slot);
  const retainedRequiredSlotIds = patch.required.map(key => keyToSlotMap.get(key)!);

  return {
    memory: { version: 1, nextId, slots: finalSlots },
    droppedSlotIds: candidates.filter(c => !selected.has(c.key)).map(c => c.slot.id),
    required: {
      declared: patch.required,
      retainedSlotIds: retainedRequiredSlotIds,
      failed: false,
    },
    keyToSlotMap,
    retainedKeys: selected,
    patch,
  };
}
