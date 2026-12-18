import assert from "node:assert/strict";
import test from "node:test";
import { activatePlugins } from "./plugin-activation.ts";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

test("activatePlugins starts sync and async plugins immediately, in parallel, and isolates failures", async () => {
  const slow = deferred();
  const secondSlow = deferred();
  const events: string[] = [];
  const errors: Array<{ name: string; message: string }> = [];

  const activation = activatePlugins(
    [
      {
        name: "slow",
        activate: async () => {
          events.push("slow:start");
          await slow.promise;
          events.push("slow:end");
        },
      },
      {
        name: "failing",
        activate: async () => {
          events.push("failing:start");
          await Promise.resolve();
          throw new Error("boom");
        },
      },
      {
        name: "second-slow",
        activate: async () => {
          events.push("second-slow:start");
          await secondSlow.promise;
          events.push("second-slow:end");
        },
      },
      {
        name: "sync",
        activate: () => {
          events.push("sync");
        },
      },
      {
        name: "sync-throw",
        activate: () => {
          events.push("sync-throw");
          throw new Error("sync boom");
        },
      },
      {
        name: "after-sync-throw",
        activate: () => {
          events.push("after-sync-throw");
        },
      },
    ],
    (name, error) => {
      errors.push({ name, message: error instanceof Error ? error.message : String(error) });
    },
  );

  // Manager handlers (or other sync setup) can run before any async activation settles.
  events.push("manager-handlers");

  assert.deepEqual(events, [
    "slow:start",
    "failing:start",
    "second-slow:start",
    "sync",
    "sync-throw",
    "after-sync-throw",
    "manager-handlers",
  ]);

  let settled = false;
  activation.then(() => {
    settled = true;
  });
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(settled, false);
  assert.deepEqual(errors, [{ name: "sync-throw", message: "sync boom" }, { name: "failing", message: "boom" }]);

  slow.resolve();
  await Promise.resolve();
  let settledAfterFirst = false;
  void activation.then(() => {
    settledAfterFirst = true;
  });
  await Promise.resolve();
  assert.equal(settledAfterFirst, false);

  secondSlow.resolve();
  await activation;
  assert.equal(settled, true);
  assert.deepEqual(events.slice(-2), ["slow:end", "second-slow:end"]);
});

test("safe reporter failure does not reject activatePlugins or suppress later plugins", async () => {
  const events: string[] = [];
  const activation = activatePlugins(
    [
      {
        name: "rejects",
        activate: async () => {
          throw new Error("nope");
        },
      },
      {
        name: "works",
        activate: () => {
          events.push("works");
        },
      },
    ],
    () => {
      throw new Error("reporter failed");
    },
  );

  await activation;
  assert.deepEqual(events, ["works"]);
});
