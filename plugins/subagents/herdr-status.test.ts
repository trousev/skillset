import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import {
  HerdrStatusController,
  countRunningTasksForGeneration,
  createHerdrOscWriter,
  hasRunningTasksForGeneration,
  isHerdrStatusEnabled,
  registerHerdrStatusEvents,
  writeHerdrOsc,
  type GenerationalTask,
  type HerdrStatusState,
} from "./herdr-status.ts";

function createHarness(
  options: { enabled?: boolean; running?: number; hasRunningTasks?: () => boolean } = {},
) {
  let running = options.running ?? 0;
  let enabled = options.enabled ?? true;
  const reports: HerdrStatusState[] = [];
  const timeouts = new Map<number, { callback: () => void; delay: number }>();
  const intervals = new Map<number, { callback: () => void; interval: number }>();
  let nextTimer = 1;

  const controller = new HerdrStatusController({
    hasRunningTasks: options.hasRunningTasks ?? (() => running > 0),
    enabled: () => enabled,
    report: (state) => reports.push(state),
    schedule: (callback, delayMs) => {
      const id = nextTimer++;
      timeouts.set(id, { callback, delay: delayMs });
      return id as unknown as ReturnType<typeof setTimeout>;
    },
    cancel: (handle) => {
      timeouts.delete(handle as unknown as number);
    },
    setInterval: (callback, intervalMs) => {
      const id = nextTimer++;
      intervals.set(id, { callback, interval: intervalMs });
      return id as unknown as ReturnType<typeof setTimeout>;
    },
    clearInterval: (handle) => {
      intervals.delete(handle as unknown as number);
    },
  });

  function flushTimeouts(filter?: (delay: number) => boolean) {
    const entries = [...timeouts.entries()].filter(([, timer]) => !filter || filter(timer.delay));
    for (const [id, timer] of entries) {
      if (!timeouts.delete(id)) continue;
      timer.callback();
    }
  }

  return {
    controller,
    reports,
    setRunning(value: number) {
      running = value;
    },
    setEnabled(value: boolean) {
      enabled = value;
    },
    pendingTimeouts() {
      return timeouts.size;
    },
    pendingIntervals() {
      return intervals.size;
    },
    pendingTimers() {
      return timeouts.size + intervals.size;
    },
    flushImmediate() {
      flushTimeouts((delay) => delay === 0);
    },
    flushDelay(delay: number) {
      flushTimeouts((candidate) => candidate === delay);
    },
    flushAllTimeouts() {
      flushTimeouts();
    },
    tickIntervals() {
      for (const timer of [...intervals.values()]) timer.callback();
    },
  };
}

function createFakeApi() {
  const handlers = new Map<string, Array<(event: any) => unknown>>();
  return {
    api: {
      on(event: string, handler: (event: any) => unknown) {
        const list = handlers.get(event) ?? [];
        list.push(handler);
        handlers.set(event, list);
        return () => {};
      },
    },
    emit(event: string, payload: unknown) {
      for (const handler of handlers.get(event) ?? []) handler(payload);
    },
  };
}

test("isHerdrStatusEnabled only enables reporting inside herdr unless disabled", () => {
  assert.equal(isHerdrStatusEnabled({ HERDR_ENV: "1" }), true);
  assert.equal(isHerdrStatusEnabled({ HERDR_ENV: "1", PI_PROGRAM_STATUS: "1" }), true);
  assert.equal(isHerdrStatusEnabled({ HERDR_ENV: "1", PI_PROGRAM_STATUS: "0" }), false);
  assert.equal(isHerdrStatusEnabled({}), false);
  assert.equal(isHerdrStatusEnabled({ HERDR_ENV: "0" }), false);
});

test("writeHerdrOsc writes the OSC 7501 state sequence to HERDR_OSC_TTY", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-status-"));
  const target = path.join(dir, "tty");
  try {
    for (const state of ["working", "done", "error", "idle"] as const) {
      await writeHerdrOsc(state, { HERDR_OSC_TTY: target });
      assert.equal(fs.readFileSync(target, "utf-8"), `\x1b]7501;state=${state}\x07`);
    }
    // Errors are swallowed.
    await writeHerdrOsc("done", { HERDR_OSC_TTY: path.join(dir, "missing", "tty") });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("writeHerdrOsc coalesces states while a write is in flight", async () => {
  const writes: Array<{ file: string; data: string; callback: (error: NodeJS.ErrnoException | null) => void }> = [];
  const writer = createHerdrOscWriter((file, data, _options, callback) => {
    writes.push({ file, data, callback });
  });

  const first = writer("working", { HERDR_OSC_TTY: "/dev/fake-tty" });
  const second = writer("done", { HERDR_OSC_TTY: "/dev/fake-tty" });
  const third = writer("idle", { HERDR_OSC_TTY: "/dev/fake-tty" });

  assert.equal(writes.length, 1);
  assert.equal(writes[0].data, "\x1b]7501;state=working\x07");

  writes[0].callback(null);
  assert.equal(writes.length, 2);
  assert.equal(writes[1].data, "\x1b]7501;state=idle\x07");

  writes[1].callback(new Error("tty closed"));
  await Promise.all([first, second, third]);
  assert.equal(writes.length, 2);
});

test("agent_settled reports working asynchronously only while tasks are running", () => {
  const noTasks = createHarness();
  noTasks.controller.onAgentStart();
  noTasks.controller.onAgentSettled();
  noTasks.flushImmediate();
  assert.deepEqual(noTasks.reports, []);
  assert.equal(noTasks.pendingTimers(), 0);

  const withTask = createHarness({ running: 1 });
  withTask.controller.onAgentStart();
  withTask.controller.onAgentSettled();
  // Delayed so Pi's own `done` report lands first.
  assert.deepEqual(withTask.reports, []);
  assert.equal(withTask.pendingTimeouts(), 1);
  assert.equal(withTask.pendingIntervals(), 1);
  withTask.flushImmediate();
  assert.deepEqual(withTask.reports, ["working"]);
});

test("a new agent run cancels a pending working override and the watchdog", () => {
  const h = createHarness({ running: 1 });
  h.controller.onAgentStart();
  h.controller.onAgentSettled();
  assert.equal(h.pendingTimeouts(), 1);
  assert.equal(h.pendingIntervals(), 1);
  h.controller.onAgentStart();
  assert.equal(h.pendingTimers(), 0);
  h.flushAllTimeouts();
  h.tickIntervals();
  assert.deepEqual(h.reports, []);
});

test("repeated agent_settled events coalesce into one working override", () => {
  const h = createHarness({ running: 1 });
  h.controller.onAgentStart();
  h.controller.onAgentSettled();
  h.controller.onAgentSettled();
  assert.equal(h.pendingTimeouts(), 1);
  assert.equal(h.pendingIntervals(), 1);
  h.flushImmediate();
  assert.deepEqual(h.reports, ["working"]);
});

test("watchdog re-asserts working while settled and stops when main becomes active", () => {
  const h = createHarness({ running: 1 });
  h.controller.onAgentStart();
  h.controller.onAgentSettled();
  h.flushImmediate();
  h.tickIntervals();
  h.tickIntervals();
  assert.deepEqual(h.reports, ["working", "working", "working"]);

  h.controller.onTasksChanged();
  assert.equal(h.pendingIntervals(), 1);
  assert.equal(h.pendingTimeouts(), 1);
  h.flushImmediate();
  assert.deepEqual(h.reports, ["working", "working", "working", "working"]);

  h.controller.onAgentStart();
  assert.equal(h.pendingTimers(), 0);
  h.tickIntervals();
  assert.equal(h.reports.length, 4);
});

test("finishing the last task after settle cancels the override/watchdog and restores done", () => {
  const h = createHarness({ running: 1 });
  h.controller.onAgentStart();
  h.controller.onAgentSettled();
  h.flushImmediate();
  assert.equal(h.pendingIntervals(), 1);
  h.setRunning(0);
  h.controller.onTasksChanged();
  assert.equal(h.pendingTimers(), 0);
  assert.deepEqual(h.reports, ["working", "done"]);
  h.flushAllTimeouts();
  h.tickIntervals();
  assert.deepEqual(h.reports, ["working", "done"]);
});

test("finishing one of several tasks keeps working until the last one finishes", () => {
  const h = createHarness({ running: 2 });
  h.controller.onAgentStart();
  h.controller.onAgentSettled();
  h.flushImmediate();
  assert.deepEqual(h.reports, ["working"]);

  h.setRunning(1);
  h.controller.onTasksChanged();
  assert.equal(h.pendingIntervals(), 1);
  h.flushImmediate();
  h.tickIntervals();
  assert.deepEqual(h.reports, ["working", "working", "working"]);

  h.setRunning(0);
  h.controller.onTasksChanged();
  assert.equal(h.pendingTimers(), 0);
  assert.deepEqual(h.reports, ["working", "working", "working", "done"]);
});

test("task changes while the main run is active are left to Pi's reporter", () => {
  const h = createHarness({ running: 1 });
  h.controller.onAgentStart();
  h.controller.onTasksChanged();
  h.setRunning(0);
  h.controller.onTasksChanged();
  h.flushAllTimeouts();
  h.tickIntervals();
  assert.deepEqual(h.reports, []);
});

test("resting outcome restores error and idle from assistant messages and aborts", () => {
  const error = createHarness({ running: 1 });
  error.controller.onAgentStart();
  error.controller.onAssistantMessage("error");
  error.controller.onAgentSettled(false);
  error.flushImmediate();
  assert.deepEqual(error.reports, ["working"]);
  error.setRunning(0);
  error.controller.onTasksChanged();
  assert.deepEqual(error.reports, ["working", "error"]);

  const aborted = createHarness({ running: 1 });
  aborted.controller.onAgentStart();
  aborted.controller.onAssistantMessage("error");
  aborted.controller.onAgentSettled(true);
  aborted.flushImmediate();
  aborted.setRunning(0);
  aborted.controller.onTasksChanged();
  assert.deepEqual(aborted.reports, ["working", "idle"]);
});

test("a new agent_start resets the previous outcome", () => {
  const h = createHarness({ running: 1 });
  h.controller.onAgentStart();
  h.controller.onAssistantMessage("error");
  h.controller.onAgentSettled(false);
  h.flushImmediate();
  h.setRunning(0);
  h.controller.onTasksChanged();
  assert.deepEqual(h.reports, ["working", "error"]);

  h.setRunning(1);
  h.controller.onAgentStart();
  h.controller.onAssistantMessage("stop");
  h.controller.onAgentSettled(false);
  h.flushImmediate();
  h.setRunning(0);
  h.controller.onTasksChanged();
  assert.deepEqual(h.reports, ["working", "error", "working", "done"]);
});

test("requested follow-up suppresses the resting state until agent_start arrives", () => {
  const h = createHarness({ running: 1 });
  h.controller.onAgentStart();
  h.controller.onAgentSettled(false);
  h.flushImmediate();
  h.setRunning(0);
  h.controller.onTasksChanged({ followUpRequested: true });
  h.flushImmediate();
  assert.equal(h.reports.includes("done"), false);
  assert.equal(h.pendingIntervals(), 0);
  // Immediate override plus the fallback safety timer.
  assert.equal(h.pendingTimeouts(), 1);

  h.controller.onAgentStart();
  assert.equal(h.pendingTimers(), 0);
  h.flushAllTimeouts();
  h.tickIntervals();
  assert.equal(h.reports.includes("done"), false);
});

test("explicit followUpRequested false clears pending follow-up and restores resting state promptly", () => {
  const h = createHarness({ running: 1 });
  h.controller.onAgentStart();
  h.controller.onAgentSettled(false);
  h.flushImmediate();
  h.setRunning(0);
  h.controller.onTasksChanged({ followUpRequested: true });
  h.flushImmediate();
  assert.equal(h.reports.includes("done"), false);
  assert.equal(h.pendingTimeouts(), 1);

  h.controller.onTasksChanged({ followUpRequested: false });
  assert.equal(h.reports.at(-1), "done");
  assert.equal(h.pendingTimers(), 0);
  h.flushAllTimeouts();
  h.tickIntervals();
  assert.equal(h.reports.at(-1), "done");
});

test("follow-up fallback restores the saved resting state if no turn starts", () => {
  const h = createHarness({ running: 1 });
  h.controller.onAgentStart();
  h.controller.onAssistantMessage("error");
  h.controller.onAgentSettled(false);
  h.flushImmediate();
  h.setRunning(0);
  h.controller.onTasksChanged({ followUpRequested: true });
  h.flushImmediate();
  assert.deepEqual(h.reports, ["working", "working"]);
  assert.equal(h.pendingTimeouts(), 1);
  h.flushDelay(2000);
  assert.deepEqual(h.reports, ["working", "working", "error"]);
  assert.equal(h.pendingTimers(), 0);
});

test("shutdown cancels pending overrides, watchdog, and fallback and suppresses later reports", () => {
  const h = createHarness({ running: 1 });
  h.controller.onAgentStart();
  h.controller.onAgentSettled();
  h.flushImmediate();
  h.setRunning(0);
  h.controller.onTasksChanged({ followUpRequested: true });
  assert.equal(h.pendingIntervals(), 0);
  assert.equal(h.pendingTimeouts(), 2);
  const beforeShutdown = h.reports.length;
  h.controller.onShutdown();
  assert.equal(h.pendingTimers(), 0);
  h.flushAllTimeouts();
  h.tickIntervals();
  h.setRunning(1);
  h.controller.onAgentStart();
  h.controller.onAssistantMessage("error");
  h.controller.onAgentSettled(false);
  h.setRunning(0);
  h.controller.onTasksChanged();
  h.flushAllTimeouts();
  h.tickIntervals();
  assert.equal(h.reports.length, beforeShutdown);

  h.controller.onSessionStart();
  h.setRunning(1);
  h.controller.onAgentStart();
  h.controller.onAgentSettled();
  h.flushImmediate();
  assert.deepEqual(h.reports.slice(beforeShutdown), ["working"]);
});

test("disabled reporting does not schedule or emit anything", () => {
  const h = createHarness({ running: 1, enabled: false });
  h.controller.onAgentStart();
  h.controller.onAgentSettled();
  assert.equal(h.pendingTimers(), 0);
  h.setRunning(0);
  h.controller.onTasksChanged();
  h.flushAllTimeouts();
  h.tickIntervals();
  assert.deepEqual(h.reports, []);
});

test("stale-generation tasks are ignored for running status and task counts", () => {
  const tasks: GenerationalTask[] = [
    { status: "running", generation: 1 },
    { status: "completed", generation: 2 },
    { status: "running", generation: 2 },
  ];
  assert.equal(countRunningTasksForGeneration(tasks, 1), 1);
  assert.equal(countRunningTasksForGeneration(tasks, 2), 1);
  assert.equal(countRunningTasksForGeneration(tasks, 3), 0);
  assert.equal(hasRunningTasksForGeneration(tasks, 1), true);
  assert.equal(hasRunningTasksForGeneration(tasks, 3), false);

  const live: GenerationalTask[] = [{ status: "running", generation: 1 }];
  let generation = 1;
  const h = createHarness({
    hasRunningTasks: () => hasRunningTasksForGeneration(live, generation),
  });
  h.controller.onSessionStart();
  h.controller.onAgentStart();
  h.controller.onAgentSettled();
  assert.equal(h.pendingTimers(), 2);

  // A new session generation makes the old running task stale even before it exits.
  generation = 2;
  h.controller.onAgentStart();
  h.controller.onAgentSettled();
  assert.equal(h.pendingTimers(), 0);
  h.controller.onTasksChanged();
  assert.deepEqual(h.reports, ["done"]);
});

test("registerHerdrStatusEvents wires lifecycle, outcome, follow-up, and shutdown handling", () => {
  const h = createHarness({ running: 1 });
  const fake = createFakeApi();
  registerHerdrStatusEvents(fake.api, h.controller);

  fake.emit("session_start", {});
  fake.emit("agent_start", {});
  fake.emit("message_end", { message: { role: "tool", stopReason: "error" } });
  fake.emit("message_end", { message: { role: "assistant", stopReason: "error" } });
  fake.emit("agent_settled", { aborted: false });
  h.flushImmediate();
  assert.deepEqual(h.reports, ["working"]);
  h.setRunning(0);
  h.controller.onTasksChanged();
  assert.deepEqual(h.reports, ["working", "error"]);

  fake.emit("session_shutdown", {});
  h.setRunning(1);
  fake.emit("agent_start", {});
  fake.emit("agent_settled", { aborted: false });
  h.flushImmediate();
  h.tickIntervals();
  assert.deepEqual(h.reports, ["working", "error"]);

  fake.emit("session_start", {});
  fake.emit("agent_start", {});
  fake.emit("message_end", { message: { role: "assistant", stopReason: "stop" } });
  fake.emit("agent_settled", { aborted: true });
  h.setRunning(0);
  h.controller.onTasksChanged();
  assert.equal(h.reports.at(-1), "idle");
});
