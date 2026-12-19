import * as fs from "node:fs";

export type HerdrRestingState = "done" | "error" | "idle";
export type HerdrStatusState = "working" | HerdrRestingState;

export interface GenerationalTask {
  status: string;
  generation?: number;
}

export function countRunningTasksForGeneration(
  tasks: Iterable<GenerationalTask>,
  generation: number,
): number {
  let count = 0;
  for (const task of tasks) {
    if (task.generation === generation && task.status === "running") count++;
  }
  return count;
}

export function hasRunningTasksForGeneration(
  tasks: Iterable<GenerationalTask>,
  generation: number,
): boolean {
  return countRunningTasksForGeneration(tasks, generation) > 0;
}

export function isHerdrStatusEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.HERDR_ENV === "1" && env.PI_PROGRAM_STATUS !== "0";
}

export type HerdrOscWriteFile = (
  file: string,
  data: string,
  options: { encoding: "utf-8" },
  callback: (error: NodeJS.ErrnoException | null) => void,
) => void;

interface HerdrOscQueue {
  inFlight: boolean;
  pendingState?: HerdrStatusState;
  promise: Promise<void>;
  resolve: () => void;
  writeFile: HerdrOscWriteFile;
}

/**
 * Creates a non-blocking, coalescing OSC writer. At most one async write is in flight per
 * target; newer states replace any pending one and share its promise so a stalled tty cannot
 * queue writes or promises without bound. Errors are swallowed because reporting is best-effort.
 */
export function createHerdrOscWriter(
  writeFile: HerdrOscWriteFile = fs.writeFile,
): (state: HerdrStatusState, env?: NodeJS.ProcessEnv) => Promise<void> {
  const queues = new Map<string, HerdrOscQueue>();

  const createQueue = (): HerdrOscQueue => {
    let resolvePromise!: () => void;
    const promise = new Promise<void>((resolve) => {
      resolvePromise = resolve;
    });
    return { inFlight: false, promise, resolve: resolvePromise, writeFile };
  };

  const settle = (target: string, queue: HerdrOscQueue) => {
    if (queues.get(target) === queue) queues.delete(target);
    queue.resolve();
  };

  const flush = (target: string, queue: HerdrOscQueue) => {
    if (queue.inFlight) return;
    const state = queue.pendingState;
    if (state === undefined) {
      settle(target, queue);
      return;
    }
    queue.pendingState = undefined;
    queue.inFlight = true;
    try {
      writeFile(target, `\x1b]7501;state=${state}\x07`, { encoding: "utf-8" }, () => {
        queue.inFlight = false;
        if (queue.pendingState !== undefined) flush(target, queue);
        else settle(target, queue);
      });
    } catch {
      queue.inFlight = false;
      if (queue.pendingState !== undefined) flush(target, queue);
      else settle(target, queue);
    }
  };

  return function writeHerdrOsc(state: HerdrStatusState, env: NodeJS.ProcessEnv = process.env): Promise<void> {
    const target = env.HERDR_OSC_TTY || "/dev/tty";
    let queue = queues.get(target);
    if (!queue) {
      queue = createQueue();
      queues.set(target, queue);
    }
    queue.pendingState = state;
    const promise = queue.promise;
    flush(target, queue);
    return promise;
  };
}

export const writeHerdrOsc = createHerdrOscWriter();

type TimerHandle = ReturnType<typeof setTimeout>;

export interface HerdrStatusOptions {
  hasRunningTasks: () => boolean;
  enabled?: () => boolean;
  report?: (state: HerdrStatusState) => void;
  schedule?: (callback: () => void, delayMs: number) => TimerHandle;
  cancel?: (handle: TimerHandle) => void;
  setInterval?: (callback: () => void, intervalMs: number) => TimerHandle;
  clearInterval?: (handle: TimerHandle) => void;
  watchdogIntervalMs?: number;
  followUpFallbackMs?: number;
}

export interface HerdrWiringApi {
  on(event: string, handler: (event: any) => unknown): unknown;
}

/**
 * Wires Pi's lifecycle events into a status controller. Kept dependency-free so the event
 * handling can be exercised directly in tests with a fake extension API.
 */
export function registerHerdrStatusEvents(api: HerdrWiringApi, controller: HerdrStatusController): void {
  api.on("session_start", () => {
    controller.onSessionStart();
  });
  api.on("agent_start", () => {
    controller.onAgentStart();
  });
  api.on("message_end", (event) => {
    if (event?.message?.role === "assistant") {
      controller.onAssistantMessage(event.message.stopReason);
    }
  });
  api.on("agent_settled", (event) => {
    controller.onAgentSettled(Boolean(event?.aborted));
  });
  api.on("session_shutdown", () => {
    controller.onShutdown();
  });
}

/**
 * Mirrors Pi's own run state plus running subagent tasks into herdr's OSC 7501 status.
 *
 * Pi reports `done` on `agent_settled` after extension handlers return, so an override
 * for running subagents is scheduled for the next macrotask instead of being written
 * synchronously. While the main run stays settled and subagents keep running, a periodic
 * watchdog re-asserts `working` over any later Pi status updates. The saved resting state
 * is restored once all tasks drain, unless a follow-up turn was requested.
 */
export class HerdrStatusController {
  private readonly hasRunningTasks: () => boolean;
  private readonly enabled: () => boolean;
  private readonly reportState: (state: HerdrStatusState) => void;
  private readonly scheduleFn: (callback: () => void, delayMs: number) => TimerHandle;
  private readonly cancelFn: (handle: TimerHandle) => void;
  private readonly setIntervalFn: (callback: () => void, intervalMs: number) => TimerHandle;
  private readonly clearIntervalFn: (handle: TimerHandle) => void;
  private readonly watchdogIntervalMs: number;
  private readonly followUpFallbackMs: number;
  private mainActive = false;
  private mainSettled = false;
  private shutdown = false;
  private runOutcome: HerdrRestingState = "done";
  private restingState: HerdrRestingState = "idle";
  private followUpPending = false;
  private pendingOverride: TimerHandle | undefined;
  private watchdog: TimerHandle | undefined;
  private followUpTimer: TimerHandle | undefined;

  constructor(options: HerdrStatusOptions) {
    this.hasRunningTasks = options.hasRunningTasks;
    this.enabled = options.enabled ?? isHerdrStatusEnabled;
    this.reportState = options.report ?? writeHerdrOsc;
    this.watchdogIntervalMs = options.watchdogIntervalMs ?? 1000;
    this.followUpFallbackMs = options.followUpFallbackMs ?? 2000;
    this.scheduleFn =
      options.schedule ??
      ((callback, delayMs) => {
        const timer = setTimeout(callback, delayMs);
        timer.unref?.();
        return timer;
      });
    this.cancelFn = options.cancel ?? ((handle) => clearTimeout(handle));
    this.setIntervalFn =
      options.setInterval ??
      ((callback, intervalMs) => {
        const timer = setInterval(callback, intervalMs);
        timer.unref?.();
        return timer;
      });
    this.clearIntervalFn = options.clearInterval ?? ((handle) => clearInterval(handle));
  }

  onSessionStart(): void {
    this.shutdown = false;
    this.mainActive = false;
    this.mainSettled = false;
    this.runOutcome = "done";
    this.restingState = "idle";
    this.followUpPending = false;
    this.cancelPending();
    this.stopWatchdog();
    this.cancelFollowUpFallback();
  }

  onAgentStart(): void {
    if (this.shutdown) return;
    this.mainActive = true;
    this.mainSettled = false;
    this.runOutcome = "done";
    this.followUpPending = false;
    this.cancelPending();
    this.stopWatchdog();
    this.cancelFollowUpFallback();
  }

  onAssistantMessage(stopReason?: string): void {
    if (this.shutdown) return;
    this.runOutcome = stopReason === "error" ? "error" : "done";
  }

  onAgentSettled(aborted = false): void {
    if (this.shutdown) return;
    this.mainActive = false;
    this.mainSettled = true;
    this.restingState = aborted ? "idle" : this.runOutcome;
    this.followUpPending = false;
    this.cancelPending();
    this.cancelFollowUpFallback();
    if (this.hasRunningTasks()) {
      this.startWatchdog();
      this.scheduleWorkingOverride();
    } else {
      this.stopWatchdog();
    }
  }

  onTasksChanged(options: { followUpRequested?: boolean } = {}): void {
    if (this.shutdown) return;
    if (this.mainActive) {
      this.cancelPending();
      this.stopWatchdog();
      return;
    }
    if (!this.mainSettled) return;

    const running = this.hasRunningTasks();
    const followUpRequested = options.followUpRequested === true;
    if (options.followUpRequested === false && this.followUpPending) {
      this.followUpPending = false;
      this.cancelFollowUpFallback();
    }
    this.cancelPending();

    if (running) {
      if (followUpRequested) {
        this.followUpPending = true;
        this.cancelFollowUpFallback();
        this.scheduleFollowUpFallback();
      }
      this.startWatchdog();
      this.scheduleWorkingOverride();
      return;
    }

    if (followUpRequested) {
      this.followUpPending = true;
      this.stopWatchdog();
      this.scheduleWorkingOverride();
      this.cancelFollowUpFallback();
      this.scheduleFollowUpFallback();
      return;
    }

    if (this.followUpPending) {
      // The follow-up run is still expected; do not report the resting state prematurely.
      this.stopWatchdog();
      return;
    }

    this.stopWatchdog();
    this.cancelFollowUpFallback();
    this.emit(this.restingState);
  }

  onShutdown(): void {
    this.shutdown = true;
    this.mainActive = false;
    this.mainSettled = false;
    this.followUpPending = false;
    this.cancelPending();
    this.stopWatchdog();
    this.cancelFollowUpFallback();
  }

  private startWatchdog(): void {
    if (this.watchdog !== undefined) return;
    if (this.shutdown || !this.enabled()) return;
    this.watchdog = this.setIntervalFn(() => {
      if (this.shutdown || !this.enabled()) return;
      if (this.mainActive || !this.mainSettled || !this.hasRunningTasks()) {
        this.stopWatchdog();
        return;
      }
      this.reportState("working");
    }, this.watchdogIntervalMs);
  }

  private stopWatchdog(): void {
    if (this.watchdog === undefined) return;
    this.clearIntervalFn(this.watchdog);
    this.watchdog = undefined;
  }

  private scheduleWorkingOverride(): void {
    this.cancelPending();
    if (this.shutdown || !this.enabled()) return;
    this.pendingOverride = this.scheduleFn(() => {
      this.pendingOverride = undefined;
      if (this.shutdown || !this.enabled()) return;
      if (this.mainActive || !this.mainSettled) return;
      if (this.hasRunningTasks() || this.followUpPending) {
        this.reportState("working");
      }
    }, 0);
  }

  private scheduleFollowUpFallback(): void {
    if (this.followUpTimer !== undefined) return;
    if (this.shutdown || !this.enabled()) return;
    this.followUpTimer = this.scheduleFn(() => {
      this.followUpTimer = undefined;
      if (this.shutdown || !this.enabled() || !this.followUpPending) return;
      this.followUpPending = false;
      if (this.mainActive || !this.mainSettled) return;
      if (this.hasRunningTasks()) {
        this.startWatchdog();
        this.scheduleWorkingOverride();
      } else {
        this.stopWatchdog();
        this.emit(this.restingState);
      }
    }, this.followUpFallbackMs);
  }

  private cancelPending(): void {
    if (this.pendingOverride === undefined) return;
    this.cancelFn(this.pendingOverride);
    this.pendingOverride = undefined;
  }

  private cancelFollowUpFallback(): void {
    if (this.followUpTimer === undefined) return;
    this.cancelFn(this.followUpTimer);
    this.followUpTimer = undefined;
  }

  private emit(state: HerdrStatusState): void {
    if (this.shutdown || !this.enabled()) return;
    this.reportState(state);
  }
}
