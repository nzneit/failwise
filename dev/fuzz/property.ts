// States a property of the tracker code as one test. It hides the library, the
// seed and the count of cases that reached each branch. It cannot say that a
// generator draws the right cases, only that named branches were reached.
//
// The seed and the run count are the ones tools/run-tests.ts leaves in FAILWISE_FUZZ_SEED and
// FAILWISE_FUZZ_RUNS, or the gate's when a variable is unset, as when a test file is started
// directly with `node --test`. A floor is its share of the runs, rounded up.

import { test } from "node:test";
import * as fc from "fast-check";
import { GATE } from "../../tools/run-tests.ts";

/** The share of its runs a property may skip with `fc.pre` before it fails. */
const MAX_SKIPS_PER_RUN = 0.2;

/** The least share of the runs, from 0 to 1, that must reach each named branch,
 *  and the cases tried first on every run. */
export interface PropertyOptions<T> {
  floors: Record<string, number>;
  examples?: readonly T[];
}

type Body<T> = (value: T, reach: (branch: string) => void) => void | Promise<void>;

interface Settings {
  seed: number;
  runs: number;
}

/** The whole number in a variable, at least `least`, or `unset` when the variable is not there. */
function variable(name: string, unset: number, least: number): number {
  const text = process.env[name];
  if (text === undefined) return unset;
  if (!/^\d+$/.test(text) || Number(text) < least) throw new Error(`${name} is not a whole number of ${least} or more: "${text}"`);
  return Number(text);
}

// No run at all would meet every floor, so the run count is at least 1.
function settingsFromVariables(): Settings {
  return { seed: variable("FAILWISE_FUZZ_SEED", GATE.seed, 0), runs: variable("FAILWISE_FUZZ_RUNS", GATE.runs, 1) };
}

/** The library's report, which holds the shrunk case, then the body's own error, which the library
 *  leaves in `cause`, then the command. A run that gave up on skips has no error of the body. */
function failure(error: unknown, command: string): Error {
  if (!(error instanceof Error)) return new Error(`${String(error)}\n\n${command}`, { cause: error });
  const { cause } = error;
  const own = cause instanceof Error ? [cause.message] : [];
  return new Error([error.message, ...own, command].join("\n\n"), { cause });
}

/** One line for each branch reached too rarely, and one for each branch that has no floor. */
function floorFaults(floors: Record<string, number>, reached: ReadonlyMap<string, number>, runs: number): string[] {
  const short = Object.entries(floors).flatMap(([branch, share]) => {
    const count = reached.get(branch) ?? 0;
    const floor = Math.ceil(share * runs);
    return count < floor ? [`the branch ${branch} was reached in ${count} of ${runs} runs, under its floor of ${floor}`] : [];
  });
  const unknown = [...reached.keys()].filter((branch) => !Object.hasOwn(floors, branch));
  return [...short, ...unknown.map((branch) => `the branch ${branch} was reached and has no floor`)];
}

/** What property registers, without the test around it, so that a failure can
 *  itself be tested. Rejects with the shrunk case, the body's own error and the
 *  command that runs it again. */
export async function runProperty<T>(
  arb: fc.Arbitrary<T>,
  body: Body<T>,
  options: PropertyOptions<T>,
  settings: Settings = settingsFromVariables(),
): Promise<void> {
  const { seed, runs } = settings;
  const command = `run it again: node tools/run-tests.ts --suite=fuzz --runs=${runs} --seed=${seed}`;
  const reached = new Map<string, number>();
  const counted = fc.asyncProperty(arb, async (value) => {
    const branches = new Set<string>();
    await body(value, (branch) => { branches.add(branch); });
    // A value that was skipped or that failed never gets here, so only a run that counts is counted.
    for (const branch of branches) reached.set(branch, (reached.get(branch) ?? 0) + 1);
  });
  try {
    const examples = options.examples?.map((example): [T] => [example]);
    await fc.assert(counted, { seed, numRuns: runs, maxSkipsPerRun: MAX_SKIPS_PER_RUN, examples });
  } catch (error) {
    throw failure(error, command);
  }
  const faults = floorFaults(options.floors, reached, runs);
  if (faults.length > 0) throw new Error([...faults, command].join("\n"));
}

/** Registers a test that calls body with each drawn value. The test fails when
 *  body throws or rejects, or when a branch stays under its floor. Calling
 *  reach marks a branch for this value, once however often it is called. */
export function property<T>(name: string, arb: fc.Arbitrary<T>, body: Body<T>, options: PropertyOptions<T>): void {
  test(name, () => runProperty(arb, body, options));
}
