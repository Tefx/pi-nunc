import { test } from "node:test";
import assert from "node:assert/strict";
import { cp, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { bundleExtension } from "../../build/bundle.js";
import { loadPolicy } from "../../src/engine/policy.js";
import ts from "typescript";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { DefaultResourceLoader, SettingsManager, VERSION } from "@earendil-works/pi-coding-agent";
import { assertPiContextCompatibility, assertSupportedPiVersion, isSupportedPiVersion, SUPPORTED_PI_RANGE } from "../../src/pi/compat.js";
import { EngineError } from "../../src/engine/validation.js";
import { calculateContextTokens, estimateContextTokens, estimateTextAndImageContentTokens, estimateTextTokens, textTokens } from "../../src/engine/accounting.js";
import { calculateContextTokens as sdkCalculateContextTokens, estimateContextTokens as sdkEstimateContextTokens, estimateTextAndImageContentTokens as sdkEstimateContentTokens, estimateTextTokens as sdkEstimateTextTokens } from "@earendil-works/pi-ai/utils/estimate";
import { normalizeContext, type Message, type ToolCall, type TextContent, type ImageContent } from "@earendil-works/pi-ai";
import { answer, usage } from "../engine/fixtures.js";
import { fixture } from "./fixtures.js";

test("stable Pi 1.7.0 and later 1.x versions pass without release-specific changes", () => {
  assert.equal(SUPPORTED_PI_RANGE, "^1.7.0");
  for (const version of ["1.7.0", "1.7.1", "1.8.0", "1.99.0", "1.7.0+build.007", VERSION]) {
    assert.equal(isSupportedPiVersion(version), true, version);
    assert.doesNotThrow(() => assertSupportedPiVersion(version));
  }
  for (const version of [undefined, 1, "", "0.99.0", "1.0.3", "1.6.999", "2.0.0", "1.7.0-beta.1", "1.7", "v1.7.0", "1.07.0", "1.7.03", "1.7.0+", "1.7.0\n", "1.7.0\r", "1.9007199254740992.0"]) {
    assert.equal(isSupportedPiVersion(version), false, String(version));
    assert.throws(() => assertSupportedPiVersion(version), (e: unknown) => e instanceof EngineError && e.code === "CONFIG");
  }
});

test("host-provided peers follow Pi packaging; development lock is a tested reproducible target", async () => {
  const pkg = JSON.parse(await readFile(new URL("../../../package.json", import.meta.url), "utf8"));
  const lock = JSON.parse(await readFile(new URL("../../../package-lock.json", import.meta.url), "utf8"));
  for (const name of ["@earendil-works/pi-ai", "@earendil-works/pi-coding-agent", "@earendil-works/pi-tui"]) {
    assert.equal(pkg.peerDependencies[name], SUPPORTED_PI_RANGE);
    assert.equal(lock.packages[""].peerDependencies[name], SUPPORTED_PI_RANGE);
    assert.equal(pkg.dependencies?.[name], undefined, "host SDK is never a runtime dependency");
    assert.equal(pkg.devDependencies[name], "1.7.0");
    assert.equal(pkg.devDependencies[name], lock.packages[`node_modules/${name}`].version);
  }
});

test("actual host context exposes required public operations; missing APIs fail before mutation", async t => {
  let ctx!: ExtensionContext;
  const f = await fixture({ extras: [{ name: "compat-observer", factory(pi) {
    pi.on("session_start", (_event, c) => { ctx = c; });
  } }] }); t.after(() => f.close());
  assert.doesNotThrow(() => assertPiContextCompatibility(ctx));
  const before = f.runtime.session.sessionManager.getEntries().length;
  for (const [owner, name] of [["sessionManager", "buildContextEntries"], ["modelRegistry", "getProvider"]] as const) {
    const broken = Object.create(ctx[owner]) as Record<string, unknown>;
    broken[name] = undefined;
    assert.throws(() => assertPiContextCompatibility({ ...ctx, [owner]: broken }), (e: unknown) => e instanceof EngineError && e.code === "CONFIG" && e.message.includes(name));
  }
  assert.equal(f.runtime.session.sessionManager.getEntries().length, before);
  assert.equal(f.events.length, 0);
});

test("Nunc text estimates preserve Pi's SDK heuristic", () => {
  for (const text of ["", "next", "user", "\u4e2d\u6587\u6587\u672c", "x".repeat(14000)]) {
    assert.equal(estimateTextTokens(text), sdkEstimateTextTokens(text));
    assert.equal(textTokens(text), sdkEstimateTextTokens(text));
  }
});

test("local content, usage and context estimates preserve Pi SDK semantics", () => {
  const image: ImageContent = { type: "image", data: "aW1hZ2U=", mimeType: "image/png" };
  const contents: (string | Array<TextContent | ImageContent>)[] = [
    "", "small text", [], [image], [image, image],
    [{ type: "text", text: "short" }, image, { type: "text", text: "\u4e2d\u6587" }],
  ];
  for (const content of contents) assert.equal(estimateTextAndImageContentTokens(content), sdkEstimateContentTokens(content));
  for (const sample of [usage, { ...usage, totalTokens: 0 }, { ...usage, totalTokens: 999 }]) {
    assert.equal(calculateContextTokens(sample), sdkCalculateContextTokens(sample));
  }
  const system: Message = { role: "system", content: [{ type: "text", text: "Base." }],
    sections: { first: "Section.", removed: null }, timestamp: 10,
    toolsAdded: [{ name: "read", description: "Read text", parameters: { type: "object" } }],
    toolsRemoved: [{ name: "old" }] };
  const user: Message = { role: "user", content: [{ type: "text", text: "Ask" }, image], timestamp: 11 };
  const assistant = { ...answer(), timestamp: 12, content: [
    { type: "text", text: "Answer." }, { type: "thinking", thinking: "Consider.", thinkingSignature: "not-counted" },
    { type: "toolCall", id: "not-counted", name: "read", arguments: { path: "file.txt" } },
  ] } satisfies Message;
  const tool: Message = { role: "toolResult", toolCallId: "not-counted", toolName: "read", isError: false,
    content: [{ type: "text", text: "Result" }, image], timestamp: 13 };
  const zeroUsage = { ...usage, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 };
  const circular: ToolCall["arguments"] = {};
  circular.self = circular;
  const unserializable = { ...assistant, content: [{ type: "toolCall" as const, id: "call", name: "broken", arguments: circular }] };
  const cases: Message[][] = [
    [], [system], [user], [tool], [assistant],
    [system, user, { ...assistant, usage: zeroUsage }, tool],
    [system, user, assistant, tool],
    [system, user, { ...assistant, usage: { ...usage, totalTokens: 0 } }, tool],
    [system, { ...assistant, stopReason: "error" }, tool],
    [system, { ...assistant, stopReason: "aborted" }, tool],
    [{ ...system, timestamp: 20 }, user, assistant, tool], // inserted newer prefix invalidates usage
    [system, assistant, { ...assistant, usage: zeroUsage, timestamp: 14 }, tool], // retains earlier valid usage
    [assistant, { ...assistant, timestamp: 14, usage: { ...usage, totalTokens: 999 } }, tool],
    [unserializable, user, { ...assistant, usage: zeroUsage }],
  ];
  const compare = (messages: Message[]) => {
    assert.deepEqual(estimateContextTokens(messages), sdkEstimateContextTokens(messages));
    const context = normalizeContext({ messages });
    assert.deepEqual(estimateContextTokens(context), sdkEstimateContextTokens(context));
  };
  for (const messages of cases) compare(messages);
  // These must take the heuristic path so tool-call serialization is measured.
  compare([{ ...unserializable, usage: zeroUsage }]);
});

const root = fileURLToPath(new URL("../../../", import.meta.url));
const builtSource = join(root, "dist/src");
const loaderModules = new Set([
  "@earendil-works/pi-coding-agent",
  "@earendil-works/pi-agent-core",
  "@earendil-works/pi-tui",
  "@earendil-works/pi-ai",
  "@earendil-works/pi-ai/compat",
  "@earendil-works/pi-ai/models",
  "@earendil-works/pi-ai/oauth",
  "@earendil-works/pi-ai/providers/all",
]);

test("built runtime contains only product modules and imports only runtime dependencies", async () => {
  const files = new Set<string>();
  for (const entry of await readdir(builtSource, { recursive: true, withFileTypes: true })) {
    const file = relative(builtSource, join(entry.parentPath, entry.name));
    const [top = "", ...rest] = file.split(sep);
    const product = ["engine", "pi", "ui"].includes(top);
    if (entry.isDirectory()) assert(product, `unexpected runtime directory ${file}`);
    else {
      assert(entry.isFile() && (rest.length ? product : /^index\.(?:js|js\.map|d\.ts)$/.test(top)), `unexpected runtime artifact ${file}`);
      files.add(file);
    }
  }
  assert(files.has("index.js"), "scan the emitted runtime, not an empty directory");
  let hostImports = 0;
  for (const file of files) {
    if (!file.endsWith(".js")) continue;
    const path = join(builtSource, file);
    const source = ts.createSourceFile(file, await readFile(path, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
    const visit = (node: ts.Node): void => {
      const requireCall = ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "require";
      const specifier = ts.isImportDeclaration(node) || ts.isExportDeclaration(node) ? node.moduleSpecifier
        : ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || requireCall) ? node.arguments[0]
        : undefined;
      if (specifier) {
        assert(ts.isStringLiteralLike(specifier), `${file}: runtime import must name a module explicitly`);
        const name = specifier.text;
        if (name.startsWith("./") || name.startsWith("../")) {
          // Bundled factories resolve relative to their original module, not index.js.
          const factory = file === "index.js" && requireCall
            ? ts.findAncestor(node, (parent): parent is ts.ArrowFunction => ts.isArrowFunction(parent) && parent.parameters.some(p => ts.isIdentifier(p.name) && p.name.text === "require"))?.parent
            : undefined;
          const origin = factory && ts.isPropertyAssignment(factory) && ts.isStringLiteral(factory.name) ? join(builtSource, factory.name.text) : path;
          assert(files.has(relative(builtSource, resolve(dirname(origin), name))), `${file}: import outside the emitted runtime: ${name}`);
        } else if (loaderModules.has(name)) hostImports++;
        else assert(name.startsWith("node:"), `${file}: unsupported runtime module ${name}`);
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  assert(hostImports > 0, "the built extension must exercise host module imports");
});

test("jiti reload at the same unpacked path uses upgraded UI, Pi and engine implementations", async t => {
  const isolated = await realpath(await mkdtemp(join(tmpdir(), "nunc-reload-")));
  t.after(() => rm(isolated, { recursive: true, force: true }));
  const entry = join(isolated, "bundled/dist/src/index.js");
  await writeFile(join(isolated, "package.json"), '{"type":"module"}');
  // Use the actual host's jiti entry, including its transitive dependency resolution.
  const host = import.meta.resolve("@earendil-works/pi-coding-agent");
  const { createJiti } = await import(new URL("core/extensions/jiti-loader.js", host).href);
  const alias = Object.fromEntries([...loaderModules].map(name => [name, fileURLToPath(import.meta.resolve(name === "@earendil-works/pi-ai" ? "@earendil-works/pi-ai/compat" : name))]));
  const writeVersion = async (version: number, bundled = true) => {
    const outputs = new Map([
      ["index.js", `import { NuncUi } from './ui/index.js';
        import { version } from './pi/version.js';
        import { VERSION } from '@earendil-works/pi-coding-agent';
        export default function extension() { return [VERSION, new NuncUi().${version === 1 ? "startSession" : "resetSession"}(), version()]; }`],
      ["ui/index.js", `import { version } from '../engine/version.js';
        export class NuncUi { ${version === 1 ? "startSession" : "resetSession"}() { return 'ui-${version}:' + version(); } }`],
      ["pi/version.js", `import { version as engine } from '../engine/version.js'; export const version = () => 'pi-${version}:' + engine();`],
      ["engine/version.js", `export const version = () => 'engine-${version}';`],
    ]);
    // Overwrite all standalone submodules as an on-disk package upgrade does.
    for (const [file, content] of outputs) {
      const path = join(isolated, bundled ? "bundled" : "unbundled", "dist/src", file);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, content);
    }
    if (bundled) await writeFile(entry, bundleExtension(outputs));
  };
  const load = (path = entry) => createJiti(import.meta.url, { moduleCache: false, alias }).import(path, { default: true });
  await writeVersion(1);
  const first = await load();
  assert.deepEqual(first(), [VERSION, "ui-1:engine-1", "pi-1:engine-1"]);
  await writeVersion(2);
  const second = await load();
  assert.deepEqual(second(), [VERSION, "ui-2:engine-2", "pi-2:engine-2"]);
  assert.deepEqual(first(), [VERSION, "ui-1:engine-1", "pi-1:engine-1"], "old factory retains its own module graph");
  // Negative control: identical unbundled ESM hits the original split-brain seam.
  const unbundledEntry = join(isolated, "unbundled/dist/src/index.js");
  await writeVersion(1, false);
  assert.deepEqual((await load(unbundledEntry))(), [VERSION, "ui-1:engine-1", "pi-1:engine-1"]);
  await writeVersion(2, false);
  const stale = await load(unbundledEntry);
  assert.throws(() => stale(), /resetSession.*not a function/, "new entrypoint sees the stale v1 UI class without bundling");
});

test("Pi loads the unpacked built extension outside the repository without local node_modules", async t => {
  const isolated = await realpath(await mkdtemp(join(tmpdir(), "nunc-loader-")));
  t.after(() => rm(isolated, { recursive: true, force: true }));
  assert(relative(await realpath(root), isolated).startsWith(`..${sep}`), "unpack outside the repository");
  const unpacked = join(isolated, "package");
  for (const path of ["package.json", "dist/src", "policies"]) {
    await cp(join(root, path), join(unpacked, path), { recursive: true });
  }
  // Check every potential ancestor search location, not just the package itself.
  for (let path = unpacked; ; path = dirname(path)) {
    await assert.rejects(lstat(join(path, "node_modules")), { code: "ENOENT" });
    if (path === dirname(path)) break;
  }
  const entry = join(unpacked, "dist/src/index.js");
  const bundled = ts.createSourceFile(entry, await readFile(entry, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  for (const statement of bundled.statements) {
    if (ts.isImportDeclaration(statement)) {
      assert(ts.isStringLiteral(statement.moduleSpecifier));
      assert.match(statement.moduleSpecifier.text, /^(node:|@earendil-works\/pi-)/);
    }
  }
  assert((await loadPolicy()).builtin.includes("## Shared writing and applicability policy"), "standalone engine policy resolution");
  for (const name of ["index.d.ts", "pi/index.js", "pi/index.d.ts", "engine/index.js", "engine/index.d.ts"]) {
    assert((await lstat(join(unpacked, "dist/src", name))).isFile(), name);
  }
  // This public resource loader delegates to Pi's loadExtensionsCached and its
  // host module aliases; no inline factory or mocked module resolver is involved.
  const loader = new DefaultResourceLoader({
    cwd: isolated, agentDir: join(isolated, "agent"), settingsManager: SettingsManager.inMemory({}),
    additionalExtensionPaths: [entry], noExtensions: true, noSkills: true, noPromptTemplates: true,
    noThemes: true, noContextFiles: true,
  });
  await loader.reload();
  const result = loader.getExtensions();
  assert.deepEqual(result.errors, []);
  assert.equal(result.extensions.length, 1);
  const extension = result.extensions[0]!;
  assert.equal(extension.resolvedPath, entry);
  assert(extension.flags.has("nunc-config"), "the real Nunc factory registered its flag");
  assert(extension.commands.has("nunc"), "the real Nunc factory registered its command");
  assert(extension.handlers.has("session_start"), "the real Nunc factory registered its lifecycle handler");
});
