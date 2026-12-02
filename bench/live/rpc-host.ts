import { resolve } from "node:path";
import {
  createAgentSessionFromServices, createAgentSessionRuntime, createAgentSessionServices, createEventBus,
  getAgentDir, parseArgs, resolveCliModel, runRpcMode, SessionManager, SettingsManager,
  type CreateAgentSessionRuntimeFactory,
} from "@earendil-works/pi-coding-agent";

// Bootstrap only the offline, explicitly scoped RPC invocation from NativeHost.
// Pi still owns RPC framing, sessions, tools, extension lifecycle, and transport.
const args = parseArgs(process.argv.slice(2));
const { provider: cliProvider, model: cliModel, thinking: cliThinking } = args;
for (const diagnostic of args.diagnostics) console.error(diagnostic.message);
if (args.diagnostics.some(d => d.type === "error") || args.mode !== "rpc" || !args.noExtensions ||
    !cliModel || args.messages.length || args.fileArgs.length) {
  throw new Error("Expected an isolated live RPC host invocation");
}
if (args.offline) {
  process.env.PI_OFFLINE = "1";
  process.env.PI_SKIP_VERSION_CHECK = "1";
}

const cwd = process.cwd();
const agentDir = getAgentDir();
const settingsManager = SettingsManager.create(cwd, agentDir, { projectTrusted: args.projectTrustOverride ?? false });
const sessionDir = args.sessionDir ?? process.env.PI_CODING_AGENT_SESSION_DIR ?? settingsManager.getSessionDir();
const sessionManager = args.noSession ? SessionManager.inMemory(cwd)
  : args.session ? SessionManager.open(resolve(cwd, args.session), sessionDir) : SessionManager.create(cwd, sessionDir);
const createRuntime: CreateAgentSessionRuntimeFactory = async ({ cwd, agentDir, sessionManager, sessionStartEvent }) => {
  const settings = SettingsManager.create(cwd, agentDir, { projectTrusted: args.projectTrustOverride ?? false });
  const eventBus = createEventBus();
  const services = await createAgentSessionServices({
    cwd, agentDir, settingsManager: settings, modelRuntimeSignal: AbortSignal.timeout(15_000),
    extensionFlagValues: args.unknownFlags,
    resourceLoaderOptions: {
      eventBus,
      additionalExtensionPaths: args.extensions?.map(path => resolve(process.cwd(), path)) ?? [],
      noExtensions: true,
      noSkills: args.noSkills ?? false,
      noPromptTemplates: args.noPromptTemplates ?? false,
      noThemes: args.noThemes ?? false,
      noContextFiles: args.noContextFiles ?? false,
      ...(args.systemPrompt !== undefined ? { systemPrompt: args.systemPrompt } : {}),
    },
  });
  eventBus.on("nunc-observer:reload-settings", reply => {
    if (typeof reply === "function") reply(services.settingsManager.reload());
  });
  const { model, thinkingLevel, warning, error } = resolveCliModel({
    cliModel, modelRuntime: services.modelRuntime,
    ...(cliProvider !== undefined ? { cliProvider } : {}),
    ...(cliThinking !== undefined ? { cliThinking } : {}),
  });
  const diagnostics = [...services.diagnostics];
  const extensions = services.resourceLoader.getExtensions();
  for (const { path, error } of extensions.errors) diagnostics.push({ type: "error", message: `Failed to load extension "${path}": ${error}` });
  if (warning) diagnostics.push({ type: "warning", message: warning });
  if (error) diagnostics.push({ type: "error", message: error });
  const thinking = cliThinking ?? thinkingLevel;
  const created = await createAgentSessionFromServices({
    services, sessionManager,
    ...(sessionStartEvent ? { sessionStartEvent } : {}),
    ...(model ? { model } : {}),
    ...(thinking !== undefined ? { thinkingLevel: thinking } : {}),
    ...(args.tools ? { tools: args.tools } : {}),
  });
  if (created.session.model && thinking !== undefined) created.session.setThinkingLevel(created.session.thinkingLevel);
  return { ...created, services, diagnostics };
};

const runtime = await createAgentSessionRuntime(createRuntime, { cwd: sessionManager.getCwd(), agentDir, sessionManager });
for (const diagnostic of runtime.takeUnreportedDiagnostics()) console.error(diagnostic.message);
if (runtime.diagnostics.some(d => d.type === "error") || !runtime.session.model) {
  await runtime.dispose();
  throw new Error("Could not start the live Pi RPC session");
}
await runRpcMode(runtime);
