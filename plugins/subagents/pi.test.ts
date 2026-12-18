import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import { registerHooks } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import type { HerdrStatusState } from "./herdr-status.ts";
import type { SubagentsPluginDeps } from "./pi.ts";

const piStub = `
export const CONFIG_DIR_NAME = ".pi";
export const getAgentDir = () => "/nonexistent/skillset-test-agent-dir";
export function parseFrontmatter(content) {
  const match = content.match(/^---\\r?\\n([\\s\\S]*?)\\r?\\n---\\r?\\n?([\\s\\S]*)$/);
  if (!match) return { frontmatter: {}, body: content };
  const frontmatter = {};
  for (const line of match[1].split(/\\r?\\n/)) {
    const index = line.indexOf(":");
    if (index <= 0) continue;
    const key = line.slice(0, index).trim();
    let value = line.slice(index + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    frontmatter[key] = value;
  }
  return { frontmatter, body: match[2] };
}
`;

const typeboxStub = `
const field = (type) => ({ type, optional() { return this; } });
export const Type = {
  Optional: (value) => value,
  Literal: (value) => field("literal"),
  String: () => field("string"),
  Union: () => field("union"),
  Boolean: () => field("boolean"),
  Object: () => field("object"),
};
`;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@earendil-works/pi-coding-agent") {
      return { url: `data:text/javascript,${encodeURIComponent(piStub)}`, shortCircuit: true };
    }
    if (specifier === "typebox") {
      return { url: `data:text/javascript,${encodeURIComponent(typeboxStub)}`, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});

const { default: subagentsPlugin } = await import("./pi.ts");

const ENV_KEYS = ["SKILLSET_SUBAGENT_DEPTH", "HERDR_ENV", "PI_PROGRAM_STATUS"];

function setTestEnv(t: test.TestContext): void {
  const previous = new Map(ENV_KEYS.map((key) => [key, process.env[key]]));
  process.env.SKILLSET_SUBAGENT_DEPTH = "0";
  process.env.HERDR_ENV = "1";
  delete process.env.PI_PROGRAM_STATUS;
  t.after(() => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

function createFakePi() {
  type Handler = (event: any, ctx?: any) => unknown;
  const handlers = new Map<string, Handler[]>();
  const tools = new Map<string, any>();
  const messages: Array<{ message: any; options: any }> = [];
  const usage: any[] = [];

  const api = {
    on(event: string, handler: Handler) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
      return () => {};
    },
    registerTool(tool: any) {
      tools.set(tool.name, tool);
    },
    sendMessage(message: any, options: any) {
      messages.push({ message, options });
    },
    appendUsage(entry: any) {
      usage.push(entry);
    },
  };

  return {
    api: api as any,
    messages,
    usage,
    async emit(event: string, payload: any = {}, ctx?: any) {
      for (const handler of [...(handlers.get(event) ?? [])]) await handler(payload, ctx);
    },
    getTool(name: string) {
      const tool = tools.get(name);
      assert.ok(tool, `tool ${name} not registered`);
      return tool;
    },
  };
}

function createFakeCtx(cwd: string) {
  const widgetCalls: Array<{ key: string; value: any; options?: any }> = [];
  const ctx = {
    cwd,
    hasUI: true,
    isProjectTrusted: () => false,
    ui: {
      setWidget(key: string, value: any, options?: any) {
        widgetCalls.push({ key, value, options });
      },
      notify() {},
    },
  };
  return { ctx, widgetCalls };
}

function toolContext(cwd: string, model?: { provider: string; id: string; contextWindow?: number }) {
  return {
    cwd,
    isProjectTrusted: () => false,
    model,
    modelRegistry: undefined,
    thinkingLevel: undefined,
  } as any;
}

function createFakeChild() {
  const child = new EventEmitter() as any;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.exitCode = null;
  child.signalCode = null;
  child.killedSignals = [] as string[];
  child.kill = (signal: string) => {
    child.killedSignals.push(signal);
    child.signalCode = signal;
    return true;
  };
  return child;
}

const waitTurn = () => new Promise((resolve) => setTimeout(resolve, 5));

test("prompt preparation failure cleans up tmpDir and delivers the failed background result", async (t) => {
  setTestEnv(t);
  const createdDirs: string[] = [];
  const reports: HerdrStatusState[] = [];
  let spawnCalls = 0;
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagent-test-cwd-"));
  t.after(() => {
    for (const dir of createdDirs) fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  });

  const deps: SubagentsPluginDeps = {
    spawn: ((..._args: any[]) => {
      spawnCalls++;
      throw new Error("spawn must not be called when prompt preparation fails");
    }) as any,
    mkdtempSync: ((prefix: fs.PathLike) => {
      const dir = fs.mkdtempSync(prefix);
      createdDirs.push(dir);
      return dir;
    }) as any,
    writeFileSync: (() => {
      throw new Error("disk full");
    }) as any,
    herdrStatusOptions: {
      report: (state) => reports.push(state),
    },
  };

  const fake = createFakePi();
  subagentsPlugin(fake.api, deps);
  const { ctx, widgetCalls } = createFakeCtx(cwd);
  await fake.emit("session_start", {}, ctx);
  await fake.emit("agent_start", {});
  await fake.emit("agent_settled", { aborted: false });

  const tool = fake.getTool("subagent");
  const result = await tool.execute(
    "call-1",
    { action: "run", agent: "worker", task: "do the thing" },
    undefined,
    undefined,
    toolContext(cwd),
  );
  const id = result.details.id;
  await waitTurn();

  assert.equal(spawnCalls, 0);
  assert.equal(createdDirs.length, 1);
  assert.equal(fs.existsSync(createdDirs[0]), false);
  assert.equal(fake.messages.length, 1);
  assert.equal(fake.messages[0].message.customType, "subagent-result");
  assert.match(fake.messages[0].message.content, /failed/);
  assert.match(fake.messages[0].message.content, /Failed to prepare subagent prompt: disk full/);
  assert.equal(fake.messages[0].message.details.status, "failed");
  assert.deepEqual(fake.messages[0].options, { deliverAs: "followUp", triggerTurn: true });

  const lastWidget = widgetCalls.at(-1);
  assert.equal(lastWidget?.key, "subagent-status");
  assert.ok(Array.isArray(lastWidget?.value));
  assert.match(lastWidget!.value[0], /\x1b\[31m/);
  assert.deepEqual(reports, ["working"]);

  const status = await tool.execute(
    "call-2",
    { action: "status", id },
    undefined,
    undefined,
    toolContext(cwd),
  );
  assert.match(status.content[0].text, /\[failed\]/);
  assert.match(status.content[0].text, /Failed to prepare subagent prompt: disk full/);
  await fake.emit("session_shutdown", {});
});

test("session shutdown/start bump generation and suppress stale child finish side effects", async (t) => {
  setTestEnv(t);
  const reports: HerdrStatusState[] = [];
  const children: any[] = [];
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagent-test-cwd-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));

  const deps: SubagentsPluginDeps = {
    spawn: ((..._args: any[]) => {
      const child = createFakeChild();
      children.push(child);
      return child;
    }) as any,
    herdrStatusOptions: {
      report: (state) => reports.push(state),
    },
  };

  const fake = createFakePi();
  subagentsPlugin(fake.api, deps);
  const first = createFakeCtx(cwd);
  await fake.emit("session_start", {}, first.ctx);
  await fake.emit("agent_start", {});
  await fake.emit("agent_settled", { aborted: false });

  const tool = fake.getTool("subagent");
  await tool.execute(
    "call-1",
    { action: "run", agent: "general", task: "stale work" },
    undefined,
    undefined,
    toolContext(cwd, { provider: "test", id: "model" }),
  );
  assert.equal(children.length, 1);

  const second = createFakeCtx(cwd);
  await fake.emit("session_shutdown", {});
  await fake.emit("session_start", {}, second.ctx);
  assert.deepEqual(children[0].killedSignals, ["SIGTERM"]);

  fake.messages.length = 0;
  fake.usage.length = 0;
  reports.length = 0;
  first.widgetCalls.length = 0;
  second.widgetCalls.length = 0;

  children[0].emit("close", 0, null);
  await waitTurn();

  assert.equal(fake.messages.length, 0);
  assert.equal(fake.usage.length, 0);
  assert.deepEqual(reports, []);
  assert.equal(first.widgetCalls.length, 0);
  assert.equal(second.widgetCalls.length, 0);
  await fake.emit("session_shutdown", {});
});
