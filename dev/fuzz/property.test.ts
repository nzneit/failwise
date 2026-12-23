// The helper's own tests: each runs a property that is known to pass or to fail.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fc from "fast-check";
import { property, runProperty } from "./property.ts";

const SETTINGS = { seed: 1, runs: 200 };
const COMMAND = "node tools/run-tests.ts --suite=fuzz --runs=200 --seed=1";
const numbers = fc.integer({ min: 0, max: 1000 });
const nothing = (): void => {};

/** Whether an error's message holds each of the texts; for assert.rejects. */
function holds(...texts: string[]): (error: Error) => boolean {
  return (error) => {
    for (const text of texts) assert.ok(error.message.includes(text), `no ${text} in: ${error.message}`);
    return true;
  };
}

test("a failing body names the case and the command", async () => {
  const run = runProperty(numbers, (value) => assert.ok(value <= 10, "above ten"), { floors: {} }, SETTINGS);
  await assert.rejects(run, holds("Counterexample: [11]", "above ten", COMMAND));
});

test("a branch under its floor fails, with the count and the floor", async () => {
  let first = true;
  const run = runProperty(numbers, (_value, reach) => {
    if (first) reach("rare");
    first = false;
  }, { floors: { rare: 0.1 } }, SETTINGS);
  await assert.rejects(run, holds("the branch rare was reached in 1 of 200 runs, under its floor of 20", COMMAND));
});

test("a branch never reached fails", async () => {
  const run = runProperty(numbers, nothing, { floors: { never: 0.025 } }, SETTINGS);
  await assert.rejects(run, holds("the branch never was reached in 0 of 200 runs, under its floor of 5"));
});

test("reach counts a run once, however often it is called", async () => {
  let first = true;
  const run = runProperty(numbers, (_value, reach) => {
    if (first) for (let i = 0; i < 50; i += 1) reach("a");
    first = false;
  }, { floors: { a: 0.1 } }, SETTINGS);
  await assert.rejects(run, holds("the branch a was reached in 1 of 200 runs"));
});

test("a branch with no floor fails", async () => {
  const run = runProperty(numbers, (_value, reach) => reach("typo"), { floors: {} }, SETTINGS);
  await assert.rejects(run, holds("the branch typo was reached and has no floor"));
});

test("an example is tried first, and counts as one of the runs", async () => {
  const seen: number[] = [];
  await runProperty(numbers, (value) => { seen.push(value); }, { floors: {}, examples: [-1] }, SETTINGS);
  assert.equal(seen[0], -1);
  assert.equal(seen.length, 200);
});

test("a property that skips more than a fifth of its runs fails", async () => {
  let calls = 0;
  const run = runProperty(numbers, () => {
    calls += 1;
    fc.pre(calls % 2 === 0);
  }, { floors: {} }, SETTINGS);
  await assert.rejects(run, holds("too many pre-condition failures", COMMAND));
});

/** Runs the body with the runner's two variables set as given, and puts back what was there. */
async function withVariables(runs: string, seed: string, body: () => Promise<void>): Promise<void> {
  const held = [process.env.FAILWISE_FUZZ_RUNS, process.env.FAILWISE_FUZZ_SEED];
  process.env.FAILWISE_FUZZ_RUNS = runs;
  process.env.FAILWISE_FUZZ_SEED = seed;
  try {
    await body();
  } finally {
    const [heldRuns, heldSeed] = held;
    if (heldRuns === undefined) delete process.env.FAILWISE_FUZZ_RUNS;
    else process.env.FAILWISE_FUZZ_RUNS = heldRuns;
    if (heldSeed === undefined) delete process.env.FAILWISE_FUZZ_SEED;
    else process.env.FAILWISE_FUZZ_SEED = heldSeed;
  }
}

/** Every value one passing run of the numbers draws, with the settings the variables give. */
async function drawn(): Promise<number[]> {
  const values: number[] = [];
  await runProperty(numbers, (value) => { values.push(value); }, { floors: {} });
  return values;
}

test("without settings the run count and the seed come from the runner's two variables", async () => {
  await withVariables("300", "5", async () => {
    const values = await drawn();
    assert.equal(values.length, 300);
    assert.deepEqual(await drawn(), values, "one seed draws the same values");
    const failing = runProperty(numbers, () => assert.fail("no"), { floors: {} });
    await assert.rejects(failing, holds("--runs=300 --seed=5"));
  });
});

test("a variable that is not a whole number throws, and so does a run count of 0", async () => {
  for (const runs of ["5x", "", "-1", "0"]) {
    await withVariables(runs, "5", () => assert.rejects(drawn(), holds("FAILWISE_FUZZ_RUNS")));
  }
  await withVariables("200", "random", () => assert.rejects(drawn(), holds("FAILWISE_FUZZ_SEED")));
});

property("property registers a test, which passes when each floor is met", numbers, (_value, reach) => reach("every"), {
  floors: { every: 1 },
});
