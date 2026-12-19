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

function createFakeCtx(cwd: string, isIdle: () => boolean = () => true) {
  const widgetCalls: Array<{ key: string; value: any; options?: any }> = [];
  const ctx = {
    cwd,
    hasUI: true,
    isIdle,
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

function toolContext(
  cwd: string,
  model?: { provider: string; id: string; contextWindow?: number },
  isIdle: () => boolean = () => true,
) {
  return {
    cwd,
    isIdle,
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

async function waitFor(predicate: () => boolean, message: string, timeoutMs = 500): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await waitTurn();
  }
  assert.ok(predicate(), message);
}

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

async function createSubagentHarness(
  t: test.TestContext,
  options: { followUpStartTimeoutMs?: number; herdrStatusOptions?: any } = {},
) {
  setTestEnv(t);
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagent-test-cwd-"));
  const children: any[] = [];
  const reports: HerdrStatusState[] = [];
  const fake = createFakePi();
  subagentsPlugin(fake.api, {
    spawn: ((..._args: any[]) => {
      const child = createFakeChild();
      children.push(child);
      return child;
    }) as any,
    followUpStartTimeoutMs: options.followUpStartTimeoutMs,
    herdrStatusOptions: {
      report: (state) => reports.push(state),
      ...options.herdrStatusOptions,
    },
  });
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const { ctx } = createFakeCtx(cwd);
  await fake.emit("session_start", {}, ctx);
  return { cwd, children, reports, fake, ctx, tool: fake.getTool("subagent") };
}

function emitAssistantOutput(child: any, text: string): void {
  child.stdout.emit(
    "data",
    Buffer.from(
      `${JSON.stringify({
        type: "message_end",
        message: { role: "assistant", content: [{ type: "text", text }], usage: {} },
      })}\n`,
    ),
  );
}

async function startBackground(tool: any, cwd: string, task: string): Promise<string> {
  const result = await tool.execute(
    "call-background",
    { action: "run", agent: "general", task },
    undefined,
    undefined,
    toolContext(cwd),
  );
  return result.details.id;
}

test("result read before flush suppresses the pending follow-up notification", async (t) => {
  const { cwd, children, fake, tool } = await createSubagentHarness(t);
  await fake.emit("agent_start", {});
  const id = await startBackground(tool, cwd, "read before settle");
  children[0].emit("close", 0, null);
  await waitTurn();
  assert.equal(fake.messages.length, 0);

  const result = await tool.execute(
    "call-result",
    { action: "result", id },
    undefined,
    undefined,
    toolContext(cwd),
  );
  assert.match(result.content[0].text, /completed|no output/);

  await fake.emit("agent_settled", { aborted: false });
  await waitTurn();
  assert.equal(fake.messages.length, 0);
  await fake.emit("session_shutdown", {});
});

test("reading result while the task is still running does not mark it read", async (t) => {
  const { cwd, children, fake, tool } = await createSubagentHarness(t);
  await fake.emit("agent_start", {});
  const id = await startBackground(tool, cwd, "read while running");
  const running = await tool.execute(
    "call-result-running",
    { action: "result", id },
    undefined,
    undefined,
    toolContext(cwd),
  );
  assert.match(running.content[0].text, /still running/);

  children[0].emit("close", 0, null);
  await waitTurn();
  assert.equal(fake.messages.length, 0);

  await fake.emit("agent_settled", { aborted: false });
  assert.equal(fake.messages.length, 1);
  assert.match(fake.messages[0].message.content, new RegExp(id));
  await fake.emit("session_shutdown", {});
});

test("finish while active defers delivery until agent_settled", async (t) => {
  const { cwd, children, fake, tool } = await createSubagentHarness(t);
  await fake.emit("agent_start", {});
  const id = await startBackground(tool, cwd, "deferred work");
  children[0].emit("close", 0, null);
  await waitTurn();
  // No delivery while the main agent is still active.
  assert.equal(fake.messages.length, 0);

  await fake.emit("agent_settled", { aborted: false });
  assert.equal(fake.messages.length, 1);
  assert.equal(fake.messages[0].message.customType, "subagent-result");
  assert.match(fake.messages[0].message.content, new RegExp(id));
  assert.equal(fake.messages[0].message.details.id, id);
  assert.equal(fake.messages[0].message.details.status, "completed");
  assert.deepEqual(fake.messages[0].message.details.tasks, [
    { id, agent: "general", status: "completed" },
  ]);
  assert.deepEqual(fake.messages[0].options, { deliverAs: "followUp", triggerTurn: true });
  await fake.emit("session_shutdown", {});
});

test("finish while idle delivers the pending result without waiting for another settle", async (t) => {
  const { cwd, children, fake, tool } = await createSubagentHarness(t);
  await fake.emit("agent_start", {});
  await fake.emit("agent_settled", { aborted: false });

  const id = await startBackground(tool, cwd, "idle finish");
  emitAssistantOutput(children[0], "idle output");
  children[0].emit("close", 0, null);
  await waitTurn();

  assert.equal(fake.messages.length, 1);
  assert.match(fake.messages[0].message.content, new RegExp(id));
  assert.match(fake.messages[0].message.content, /idle output/);
  await fake.emit("session_shutdown", {});
});

test("multiple completed tasks are batched into one follow-up message", async (t) => {
  const { cwd, children, fake, tool } = await createSubagentHarness(t);
  await fake.emit("agent_start", {});
  const first = await startBackground(tool, cwd, "batch one");
  const second = await startBackground(tool, cwd, "batch two");
  emitAssistantOutput(children[0], "output one");
  emitAssistantOutput(children[1], "output two");
  children[0].emit("close", 0, null);
  children[1].emit("close", 0, null);
  await waitTurn();
  assert.equal(fake.messages.length, 0);

  await fake.emit("agent_settled", { aborted: false });
  assert.equal(fake.messages.length, 1);
  const message = fake.messages[0].message;
  assert.match(message.content, new RegExp(first));
  assert.match(message.content, /output one/);
  assert.match(message.content, new RegExp(second));
  assert.match(message.content, /output two/);
  assert.deepEqual(message.details, {
    tasks: [
      { id: first, agent: "general", status: "completed" },
      { id: second, agent: "general", status: "completed" },
    ],
  });
  await fake.emit("session_shutdown", {});
});

test("result-read task is skipped when delivering a batch of pending tasks", async (t) => {
  const { cwd, children, fake, tool } = await createSubagentHarness(t);
  await fake.emit("agent_start", {});
  const read = await startBackground(tool, cwd, "already read");
  const unread = await startBackground(tool, cwd, "still unread");
  children[0].emit("close", 0, null);
  children[1].emit("close", 0, null);
  await waitTurn();

  await tool.execute(
    "call-read",
    { action: "result", id: read },
    undefined,
    undefined,
    toolContext(cwd),
  );
  await fake.emit("agent_settled", { aborted: false });

  assert.equal(fake.messages.length, 1);
  const message = fake.messages[0].message;
  assert.doesNotMatch(message.content, new RegExp(read));
  assert.match(message.content, new RegExp(unread));
  assert.equal(message.details.id, unread);
  assert.deepEqual(message.details.tasks, [{ id: unread, agent: "general", status: "completed" }]);
  await fake.emit("session_shutdown", {});
});

test("foreground runs are unaffected and never send follow-up notifications", async (t) => {
  const { cwd, children, fake, tool } = await createSubagentHarness(t);
  await fake.emit("agent_start", {});

  const pending = tool.execute(
    "call-foreground",
    { action: "run", agent: "general", task: "foreground work", background: false },
    undefined,
    undefined,
    toolContext(cwd),
  );
  emitAssistantOutput(children[0], "foreground output");
  children[0].emit("close", 0, null);
  const result = await pending;
  assert.match(result.content[0].text, /foreground output/);
  assert.equal(fake.messages.length, 0);

  await fake.emit("agent_settled", { aborted: false });
  await waitTurn();
  assert.equal(fake.messages.length, 0);
  await fake.emit("session_shutdown", {});
});

test("a task finishing just after a send stays pending until the next settle", async (t) => {
  const { cwd, children, fake, tool } = await createSubagentHarness(t);
  await fake.emit("agent_start", {});
  await fake.emit("agent_settled", { aborted: false });

  const first = await startBackground(tool, cwd, "first");
  const second = await startBackground(tool, cwd, "second");
  children[0].emit("close", 0, null);
  await waitTurn();
  assert.equal(fake.messages.length, 1);
  assert.match(fake.messages[0].message.content, new RegExp(first));

  children[1].emit("close", 0, null);
  await waitTurn();
  assert.equal(fake.messages.length, 1);

  await fake.emit("agent_start", {});
  await fake.emit("agent_settled", { aborted: false });
  assert.equal(fake.messages.length, 2);
  assert.match(fake.messages[1].message.content, new RegExp(second));
  await fake.emit("session_shutdown", {});
});

const waitMs = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("task finishing during startup before agent_start does not deliver while session is busy", async (t) => {
  setTestEnv(t);
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagent-test-cwd-"));
  const children: any[] = [];
  let idle = true;
  const fake = createFakePi();
  subagentsPlugin(fake.api, {
    spawn: ((..._args: any[]) => {
      const child = createFakeChild();
      children.push(child);
      return child;
    }) as any,
  });
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const { ctx } = createFakeCtx(cwd, () => idle);
  await fake.emit("session_start", {}, ctx);
  const tool = fake.getTool("subagent");
  const isIdle = () => idle;
  const started = await tool.execute(
    "call-start",
    { action: "run", agent: "general", task: "finishes during startup" },
    undefined,
    undefined,
    toolContext(cwd, undefined, isIdle),
  );

  // Simulate _startRun/compaction/before_agent_start: session is busy but agent_start has not fired.
  idle = false;
  children[0].emit("close", 0, null);
  await waitTurn();
  assert.equal(fake.messages.length, 0);

  idle = true;
  await fake.emit("agent_start", {}, ctx);
  await fake.emit("agent_settled", { aborted: false }, ctx);
  assert.equal(fake.messages.length, 1);
  assert.match(fake.messages[0].message.content, new RegExp(started.details.id));
  await fake.emit("session_shutdown", {});
});

test("follow-up start timeout retries awaiting tasks and confirms delivery once a run starts", async (t) => {
  const { cwd, children, fake, ctx, tool } = await createSubagentHarness(t, {
    followUpStartTimeoutMs: 25,
  });
  await fake.emit("agent_start", {}, ctx);
  await fake.emit("agent_settled", { aborted: false }, ctx);

  const first = await startBackground(tool, cwd, "first follow-up never starts");
  children[0].emit("close", 0, null);
  await waitTurn();
  assert.equal(fake.messages.length, 1);
  assert.match(fake.messages[0].message.content, new RegExp(first));

  const second = await startBackground(tool, cwd, "second waits for timeout");
  children[1].emit("close", 0, null);
  await waitTurn();
  assert.equal(fake.messages.length, 1);

  await waitFor(
    () => fake.messages.length >= 2,
    "timed-out follow-up should retry with pending tasks",
  );
  const retried = fake.messages[1].message;
  assert.match(retried.content, new RegExp(first));
  assert.match(retried.content, new RegExp(second));
  assert.deepEqual(
    retried.details.tasks.map((task: any) => task.id),
    [first, second],
  );

  // Once the follow-up run actually starts, confirmed tasks are never resend.
  await fake.emit("agent_start", {}, ctx);
  await fake.emit("agent_settled", { aborted: false }, ctx);
  await waitMs(60);
  assert.equal(fake.messages.length, 2);
  await fake.emit("session_shutdown", {});
});

test("follow-up timeout during busy startup keeps notification confirmed without duplicate delivery", async (t) => {
  setTestEnv(t);
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagent-test-cwd-"));
  const children: any[] = [];
  let idle = true;
  const fake = createFakePi();
  subagentsPlugin(fake.api, {
    spawn: ((..._args: any[]) => {
      const child = createFakeChild();
      children.push(child);
      return child;
    }) as any,
    followUpStartTimeoutMs: 20,
  });
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const { ctx } = createFakeCtx(cwd, () => idle);
  await fake.emit("session_start", {}, ctx);
  await fake.emit("agent_start", {}, ctx);
  await fake.emit("agent_settled", { aborted: false }, ctx);
  const tool = fake.getTool("subagent");

  const result = await tool.execute(
    "call-start",
    { action: "run", agent: "general", task: "follow-up during slow startup" },
    undefined,
    undefined,
    toolContext(cwd, undefined, () => idle),
  );
  const id = result.details.id;

  children[0].emit("close", 0, null);
  await waitTurn();
  assert.equal(fake.messages.length, 1);

  // sendMessage claimed the session for a pre-start phase (e.g. compaction) that
  // lasts past the follow-up timeout, without emitting agent_start yet.
  idle = false;
  await waitMs(60);
  assert.equal(fake.messages.length, 1);

  idle = true;
  await fake.emit("agent_start", {}, ctx);
  await fake.emit("agent_settled", { aborted: false }, ctx);
  await waitMs(60);
  assert.equal(fake.messages.length, 1);
  assert.match(fake.messages[0].message.content, new RegExp(id));
  await fake.emit("session_shutdown", {});
});

test("flush microtask retries when the session becomes busy before delivery", async (t) => {
  setTestEnv(t);
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagent-test-cwd-"));
  const children: any[] = [];
  let idle = true;
  const fake = createFakePi();
  subagentsPlugin(fake.api, {
    spawn: ((..._args: any[]) => {
      const child = createFakeChild();
      children.push(child);
      return child;
    }) as any,
    followUpStartTimeoutMs: 20,
  });
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const { ctx } = createFakeCtx(cwd, () => idle);
  await fake.emit("session_start", {}, ctx);
  await fake.emit("agent_start", {}, ctx);
  await fake.emit("agent_settled", { aborted: false }, ctx);
  const tool = fake.getTool("subagent");

  const result = await tool.execute(
    "call-start",
    { action: "run", agent: "general", task: "busy before flush microtask" },
    undefined,
    undefined,
    toolContext(cwd, undefined, () => idle),
  );
  const id = result.details.id;

  // Finish while idle schedules the flush microtask, then a pre-agent_start run claims
  // the session before that microtask runs.
  children[0].emit("close", 0, null);
  idle = false;
  await waitTurn();
  assert.equal(fake.messages.length, 0);

  idle = true;
  await waitFor(() => fake.messages.length === 1, "pending notification should retry once idle");
  assert.match(fake.messages[0].message.content, new RegExp(id));
  await fake.emit("session_shutdown", {});
});

test("delivery truncates non-completed task output and caps the overall batch size", async (t) => {
  const { cwd, children, fake, tool } = await createSubagentHarness(t);
  await fake.emit("agent_start", {});

  const first = await startBackground(tool, cwd, "cap one");
  const second = await startBackground(tool, cwd, "cap two");
  const third = await startBackground(tool, cwd, "cap three");
  const failed = await startBackground(tool, cwd, "long failed output");
  emitAssistantOutput(children[0], "a".repeat(5_000));
  emitAssistantOutput(children[1], "b".repeat(5_000));
  emitAssistantOutput(children[2], "c".repeat(5_000));
  emitAssistantOutput(children[3], "d".repeat(7_000));
  children[0].emit("close", 0, null);
  children[1].emit("close", 0, null);
  children[2].emit("close", 0, null);
  children[3].emit("close", 1, null);
  await waitTurn();
  assert.equal(fake.messages.length, 0);

  await fake.emit("agent_settled", { aborted: false });
  assert.equal(fake.messages.length, 1);
  const message = fake.messages[0].message;
  assert.ok(message.content.length <= 12_000, `batch length ${message.content.length} exceeds cap`);
  assert.match(message.content, /\[truncated:/);
  assert.doesNotMatch(message.content, new RegExp("d".repeat(6_500)));
  assert.deepEqual(
    message.details.tasks.map((task: any) => task.id),
    [first, second, third, failed],
  );
  assert.equal(message.details.tasks.find((task: any) => task.id === failed).status, "failed");
  await fake.emit("session_shutdown", {});
});

test("pruning hard-caps pending tasks and keeps running tasks", async (t) => {
  const { cwd, children, fake, tool } = await createSubagentHarness(t);
  await fake.emit("agent_start", {});
  const running = await startBackground(tool, cwd, "keep running");
  const completedIds: string[] = [];
  for (let index = 0; index < 50; index++) {
    const id = await startBackground(tool, cwd, `pending ${index}`);
    completedIds.push(id);
    children.at(-1).emit("close", 0, null);
  }
  await waitTurn();
  assert.equal(fake.messages.length, 0);

  const statusRunning = await tool.execute(
    "call-status-running",
    { action: "status", id: running },
    undefined,
    undefined,
    toolContext(cwd),
  );
  assert.match(statusRunning.content[0].text, /\[running\]/);
  // Over the cap, the oldest pending task is dropped deterministically while newer ones stay.
  const droppedOldestPending = await tool.execute(
    "call-status-dropped",
    { action: "status", id: completedIds[0] },
    undefined,
    undefined,
    toolContext(cwd),
  );
  assert.match(droppedOldestPending.content[0].text, /Unknown task id/);
  const statusPending = await tool.execute(
    "call-status-pending",
    { action: "status", id: completedIds[1] },
    undefined,
    undefined,
    toolContext(cwd),
  );
  assert.match(statusPending.content[0].text, /\[completed\]/);
  const statusNewest = await tool.execute(
    "call-status-newest",
    { action: "status", id: completedIds[49] },
    undefined,
    undefined,
    toolContext(cwd),
  );
  assert.match(statusNewest.content[0].text, /\[completed\]/);

  // Mark a finished task as non-pending; exceeding the cap drops it before pending tasks.
  await tool.execute(
    "call-read",
    { action: "result", id: completedIds[1] },
    undefined,
    undefined,
    toolContext(cwd),
  );
  await startBackground(tool, cwd, "trigger prune");

  const statusRead = await tool.execute(
    "call-status-read",
    { action: "status", id: completedIds[1] },
    undefined,
    undefined,
    toolContext(cwd),
  );
  assert.match(statusRead.content[0].text, /Unknown task id/);
  const statusStillPending = await tool.execute(
    "call-status-still-pending",
    { action: "status", id: completedIds[2] },
    undefined,
    undefined,
    toolContext(cwd),
  );
  assert.match(statusStillPending.content[0].text, /\[completed\]/);
  const statusRunningAfter = await tool.execute(
    "call-status-running-after",
    { action: "status", id: running },
    undefined,
    undefined,
    toolContext(cwd),
  );
  assert.match(statusRunningAfter.content[0].text, /\[running\]/);
  await fake.emit("session_shutdown", {});
});

test("follow-up status stays pending until agent_start instead of settling prematurely", async (t) => {
  const { cwd, children, reports, fake, ctx, tool } = await createSubagentHarness(t, {
    followUpStartTimeoutMs: 25,
    herdrStatusOptions: { followUpFallbackMs: 1_000 },
  });
  await fake.emit("agent_start", {});
  await fake.emit("agent_settled", { aborted: false });

  const first = await startBackground(tool, cwd, "status first");
  children[0].emit("close", 0, null);
  await waitTurn();
  assert.equal(fake.messages.length, 1);
  assert.match(fake.messages[0].message.content, new RegExp(first));

  // A second task finishes while the plugin awaits the first follow-up start.
  const second = await startBackground(tool, cwd, "status second");
  children[1].emit("close", 0, null);
  await waitTurn();
  assert.equal(fake.messages.length, 1);
  assert.equal(reports.includes("done"), false);
  assert.equal(reports.at(-1), "working");

  await fake.emit("agent_start", {}, ctx);
  await fake.emit("agent_settled", { aborted: false }, ctx);
  assert.equal(fake.messages.length, 2);
  assert.match(fake.messages[1].message.content, new RegExp(second));
  await fake.emit("session_shutdown", {});
});

test("status recovers promptly when follow-up is cleared before herdr fallback", async (t) => {
  const { cwd, children, reports, fake, ctx, tool } = await createSubagentHarness(t, {
    followUpStartTimeoutMs: 25,
    herdrStatusOptions: { followUpFallbackMs: 1000 },
  });
  await fake.emit("agent_start", {}, ctx);
  await fake.emit("agent_settled", { aborted: false }, ctx);

  const id = await startBackground(tool, cwd, "status clears before fallback");
  children[0].emit("close", 0, null);
  await waitTurn();
  assert.equal(fake.messages.length, 1);
  assert.match(fake.messages[0].message.content, new RegExp(id));

  // Reading the result clears the pending notification while awaiting the follow-up start.
  await tool.execute(
    "call-result",
    { action: "result", id },
    undefined,
    undefined,
    toolContext(cwd),
  );
  await waitFor(
    () => reports.at(-1) === "done",
    "status should recover on follow-up timeout well before the 1000ms fallback",
    250,
  );
  await fake.emit("session_shutdown", {});
});
