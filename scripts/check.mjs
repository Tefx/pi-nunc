import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { delimiter, dirname, join, resolve, sep } from "node:path";
import { homedir, tmpdir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import { registerHooks } from "node:module";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const fail = message => { console.error(`check: ${message}`); process.exit(1); };
const json = path => JSON.parse(readFileSync(resolve(root, path), "utf8"));
const pkg = json("package.json");
const selected = process.argv.slice(2);
if (selected.length !== 1 || !["engine", "ci", "all"].includes(selected[0])) fail("Expected nonempty selection: engine, ci or all.");
const [suite] = selected;
// Load the canonical source before a build exists. Pi source uses emitted .js
// specifiers and TypeScript syntax beyond native Node's type stripping.
const compiler = resolve(root, "node_modules/typescript/lib/typescript.js");
if (!existsSync(compiler)) fail("Missing local typescript; install from package-lock.json separately");
const { default: ts } = await import(pathToFileURL(compiler).href);
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if ((specifier.startsWith("./") || specifier.startsWith("../")) && specifier.endsWith(".js") && context.parentURL?.startsWith("file:")) {
      const source = new URL(specifier.slice(0, -3) + ".ts", context.parentURL);
      if (existsSync(source)) return nextResolve(source.href, context);
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.startsWith("file:") && url.endsWith(".ts")) return {
      format: "module", shortCircuit: true,
      source: ts.transpileModule(readFileSync(new URL(url), "utf8"), {
        compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ESNext }, fileName: fileURLToPath(url),
      }).outputText,
    };
    return nextLoad(url, context);
  },
});
let satisfiesStableRange;
try { ({ satisfiesStableRange } = await import("../src/pi/compat.ts")); }
finally { hooks.deregister(); }
if (!satisfiesStableRange(process.versions.node, pkg.engines.node)) fail(`Requires Node ${pkg.engines.node}; found ${process.versions.node}`);
if (process.env.NODE_OPTIONS) fail("Unset NODE_OPTIONS for reproducible checks");
const lock = json("package-lock.json");
for (const name of Object.keys(pkg.devDependencies)) {
  const path = `node_modules/${name}/package.json`;
  if (!existsSync(resolve(root, path))) fail(`Missing local ${name}; install from package-lock.json separately`);
  const wanted = lock.packages?.[`node_modules/${name}`]?.version;
  if (!wanted || json(path).version !== wanted) fail(`Local ${name} differs from the tracked lock`);
}
const hostHome = process.env.HOME ?? homedir();
const npmCache = process.env.npm_config_cache ?? (existsSync(resolve(hostHome, ".npm")) ? resolve(hostHome, ".npm") : resolve(root, ".npm-cache"));
const nodeDirectories = [dirname(process.execPath), dirname(realpathSync(process.execPath))];
const npmCli = [...nodeDirectories.flatMap(dir => [
  resolve(dir, "../lib/node_modules/npm/bin/npm-cli.js"),
  resolve(dir, "node_modules/npm/bin/npm-cli.js"),
]), "/opt/homebrew/lib/node_modules/npm/bin/npm-cli.js"].find(p => existsSync(p));
const npmCommand = npmCli ? process.execPath : "npm";
const npmArgs = npmCli ? [npmCli] : [];
const larvaExtension = process.env.NUNC_LARVA_EXTENSION;
if (suite !== "engine" && larvaExtension === "") fail("NUNC_LARVA_EXTENSION is set but empty");
const env = { PATH: [...new Set([...nodeDirectories, "/usr/bin", "/bin"])].join(delimiter), HOME: resolve(root, ".scratch/offline-home"), npm_config_cache: npmCache, npm_config_update_notifier: "false", PI_CODING_AGENT_DIR: resolve(root, ".scratch/offline-agent"), PI_OFFLINE: "1", PI_SKIP_VERSION_CHECK: "1", PI_TELEMETRY: "0", ...(larvaExtension ? { NUNC_LARVA_EXTENSION: resolve(larvaExtension) } : {}), ...(process.env.DEVELOPER_DIR ? { DEVELOPER_DIR: process.env.DEVELOPER_DIR } : {}) };
const npmEnv = { ...env, PATH: process.env.PATH ?? env.PATH };
const npm = spawnSync(npmCommand, [...npmArgs, "--version"], { encoding: "utf8", env: npmEnv });
const npmVersion = npm.stdout?.trim() ?? "";
if (npm.status !== 0 || !satisfiesStableRange(npmVersion, pkg.engines.npm)) fail(`Requires npm ${pkg.engines.npm}; found ${npmVersion || npm.error || npm.status}`);
console.log(`check: observed Node ${process.versions.node}, npm ${npmVersion}`);
const suites = suite === "all" ? ["engine", "pi", "live"] : suite === "ci" ? ["engine", "pi"] : ["engine"];
const tests = readdirSync(resolve(root, "tests"), { recursive: true }).map(name => name.split(sep).join("/"))
  .filter(name => {
    if (!suites.includes(name.split("/")[0])) return false;
    if (name === "pi/larva.integration.ts") return env.NUNC_LARVA_EXTENSION !== undefined;
    if (suite === "ci" && name === "pi/queue.test.ts" && !satisfiesStableRange(process.versions.node, ">=26.7.0")) return false;
    return name.endsWith(".test.ts");
  }).sort();
for (const required of suites) {
  if (!tests.some(name => name.startsWith(`${required}/`))) fail(`Missing required ${required} inventory`);
}
function run(args, { command = process.execPath, cwd = root, capture = false, timeout, childEnv = env } = {}) {
  // Keep inline module source out of command logs.
  console.log(`> ${command} ${args.includes("--eval") ? "(packaged import probe)" : args.join(" ")}`);
  const result = spawnSync(command, args, { cwd, env: childEnv, stdio: capture ? "pipe" : "inherit", encoding: "utf8", timeout });
  if (result.error || result.status !== 0) throw new Error(`Command failed: ${result.error?.message ?? result.signal ?? result.status}${result.stderr ? `\n${result.stderr}` : ""}`);
  return result.stdout;
}
function checkTarball() {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "nunc-pack-"));
  try {
    if (dir.startsWith(`${realpathSync(root)}${sep}`)) throw new Error("Tarball smoke requires a system temporary directory outside the checkout");
    const rawPacked = JSON.parse(run([...npmArgs, "pack", "--ignore-scripts", "--json", "--pack-destination", dir], { command: npmCommand, capture: true, timeout: 60_000, childEnv: npmEnv }));
    const packed = Array.isArray(rawPacked) ? rawPacked[0] : (rawPacked?.[pkg.name] ?? rawPacked);
    if (!packed || typeof packed.filename !== "string" || !Array.isArray(packed.files)) throw new Error("Unexpected npm pack --json shape");
    const paths = packed.files.map(file => file.path);
    if (paths.some(path => path.endsWith(".js.map"))) throw new Error("Packed runtime contains JavaScript source maps");
    run(["-xf", join(dir, packed.filename), "-C", dir], { command: "tar", timeout: 30_000 });
    // Only peer dependencies resolve from the installed toolchain. The Nunc
    // imports below resolve against the unpacked package's own exports.
    symlinkSync(resolve(root, "node_modules"), join(dir, "node_modules"), "junction");
    const cwd = join(dir, "package");
    const probe = source => run(["--input-type=module", "--eval", source], { cwd, timeout: 30_000 });
    probe(`
      import assert from 'node:assert/strict';
      import extension from 'pi-nunc';
      import { contextSurface } from 'pi-nunc/pi';
      import { readFile } from 'node:fs/promises';
      import { loadPolicy, withTopicBoundaryFlushPolicy } from 'pi-nunc/engine';
      assert.equal(typeof extension, 'function');
      assert.equal(typeof contextSurface, 'function');
      const defaultPolicy = await readFile('policies/default.md', 'utf8');
      const policy = await loadPolicy();
      assert.deepEqual(policy, { builtin: defaultPolicy, user: '' });
      assert.match(policy.builtin, /Shared writing and applicability policy/);
      const configured = Object.freeze({ ...policy, user: 'Keep deployment notes concise.' });
      const flush = withTopicBoundaryFlushPolicy(configured);
      assert.equal(flush.user, configured.user);
      assert(flush.builtin.startsWith(defaultPolicy));
      assert.match(flush.builtin.slice(defaultPolicy.length), /## Explicit topic-boundary flush[\\s\\S]*keep in required/);
      assert.deepEqual(await loadPolicy(), policy, 'The CLI supplement must not affect normal policy loads');
    `);
    const policy = join(cwd, "policies", "default.md");
    rmSync(policy);
    probe(`
      import assert from 'node:assert/strict';
      await assert.rejects(import('pi-nunc'), error => error.code === 'CONFIG' &&
        error.cause?.code === 'ENOENT' && error.cause.path === ${JSON.stringify(policy)});
    `);
    console.log("check: unpacked tarball imports and missing policies/default.md negative control passed");
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
rmSync(resolve(root, "dist"), { recursive: true, force: true });
run([resolve(root, "node_modules/typescript/bin/tsc"), "--project", "tsconfig.json"]);
run([resolve(root, "scripts/bundle.mjs")]);
const compiled = tests.map(name => `dist/tests/${name.replace(/\.ts$/, ".js")}`);
for (const test of compiled) if (!existsSync(resolve(root, test))) fail(`Missing emitted test ${test}`);
// Stock-host suites spawn their own children. Bound file-level concurrency even on large machines.
const concurrency = process.env.NUNC_TEST_CONCURRENCY ?? "2";
if (!["1", "2"].includes(concurrency)) fail("NUNC_TEST_CONCURRENCY must be 1 or 2");
if (suite === "ci") checkTarball();
run(["--test", `--test-concurrency=${concurrency}`, ...compiled]);
console.log(`${suite} checks completed (${tests.length} test files; Node ${process.versions.node}, npm ${npmVersion}). Real-model task effectiveness remains separately authorized evidence.`);
