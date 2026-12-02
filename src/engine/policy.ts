import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { PolicySnapshot } from "./types.js";
import { EngineError, nonempty, requireThat } from "./validation.js";

/** Extract the one shared level-two section, stopping before the next peer heading. */
export function extractSharedWritingGuidance(policyMarkdown: string): string {
  const headings = [...policyMarkdown.matchAll(/^## Shared writing and applicability policy\r?$/gm)];
  requireThat(headings.length === 1, "CONFIG", "Built-in policy must contain exactly one Shared writing and applicability policy section");
  const heading = headings[0]!;
  const rest = policyMarkdown.slice(heading.index! + heading[0].length);
  const next = rest.search(/^#{1,2} /m);
  const body = (next < 0 ? rest : rest.slice(0, next)).trim();
  requireThat(nonempty(body), "CONFIG", "Shared writing and applicability policy is empty");
  return body;
}

/** The bundle lives in dist/src; standalone emission adds the engine directory.
 * Direct source loading also resolves the package policy two levels above.
 */
const root = new URL(new URL(import.meta.url).pathname.endsWith("/dist/src/engine/policy.js") ? "../../../" : "../../", import.meta.url);
export const builtinPolicyPath = fileURLToPath(new URL("policies/default.md", root));
const decoder = new TextDecoder("utf-8", { fatal: true });
const loadError = (path: string, cause: unknown) => new EngineError("CONFIG", `Cannot load UTF-8 policy: ${path}`, { cause });

export async function loadPolicy(options: { policyFile?: string; configFile?: string } = {}): Promise<PolicySnapshot> {
  async function text(path: string): Promise<string> {
    try { return decoder.decode(await readFile(path)); }
    catch (cause) { throw loadError(path, cause); }
  }
  const builtin = await text(builtinPolicyPath);
  extractSharedWritingGuidance(builtin);
  let user = "";
  if (options.policyFile !== undefined) {
    requireThat(nonempty(options.policyFile), "CONFIG", "policyFile must be nonempty");
    requireThat(isAbsolute(options.policyFile) || (options.configFile !== undefined && isAbsolute(options.configFile)), "CONFIG", "Relative policyFile requires an absolute configFile base");
    const path = isAbsolute(options.policyFile) ? options.policyFile : resolve(dirname(options.configFile!), options.policyFile);
    user = await text(path);
  }
  return Object.freeze({ builtin, user });
}

/** Shared guidance for maintenance and direct Agent writes; UI-authored bodies stay verbatim. */
export const MEMORY_WRITING_GUIDANCE = extractSharedWritingGuidance((() => {
  try { return decoder.decode(readFileSync(builtinPolicyPath)); }
  catch (cause) { throw loadError(builtinPolicyPath, cause); }
})());
