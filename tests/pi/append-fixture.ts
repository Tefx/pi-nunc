import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { record } from "../../src/engine/validation.js";

/** Synthetic last-user text only. Never ambient or personal content. */
export const SYNTHETIC_LAST_USER_APPEND = "nunc-synthetic-last-user-append";
export const SYNTHETIC_LAST_USER_APPEND_B = "nunc-synthetic-last-user-append-b";

/** Verification-only callback for stock CLI payload-append extensions. */
export function createAppendExtension(text: string): (pi: ExtensionAPI) => void {
  return pi => {
    pi.on("before_provider_request", event => {
      const result = applyLastUserTextAppend(event.payload, text);
      return result.changed ? result.payload : undefined;
    });
  };
}

type LastUserTextAppendResult =
  | { changed: true; payload: unknown }
  | { changed: false; payload: unknown; reason: "empty-content" | "unsupported-payload-shape" | "missing-user-message" | "unsupported-user-content-shape" };

/** Clone the wire payload, preserving the original content as the prefix of a text append. */
export function applyLastUserTextAppend(payload: unknown, content: string): LastUserTextAppendResult {
  if (content.trim().length === 0) return { changed: false, payload, reason: "empty-content" };
  if (!record(payload)) return { changed: false, payload, reason: "unsupported-payload-shape" };
  const key = Array.isArray(payload.input) ? "input" : Array.isArray(payload.messages) ? "messages" : undefined;
  if (!key) return { changed: false, payload, reason: "unsupported-payload-shape" };
  const next = structuredClone(payload);
  const list = next[key];
  if (!Array.isArray(list)) return { changed: false, payload, reason: "unsupported-payload-shape" };
  const message = list.findLast((item): item is Record<string, unknown> => record(item) && item.role === "user");
  if (!message) return { changed: false, payload, reason: "missing-user-message" };
  const type = key === "input" ? "input_text" : "text";
  const current = message.content;
  const prefix = Array.isArray(current) ? current : typeof current === "string" && current.trim() ? [{ type, text: current }] : undefined;
  if (!prefix) return { changed: false, payload, reason: "unsupported-user-content-shape" };
  message.content = [...prefix, { type, text: content }];
  return { changed: true, payload: next };
}
