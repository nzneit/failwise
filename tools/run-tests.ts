// Runs the three test suites, skill, tools and fuzz, with Node's test runner, expanding
// the file lists here instead of in the shell, so the command behaves the same in bash and
// fish. A suite is every *.test.ts file in its folder and in the folders below it,
// node_modules left out.
//
//   node tools/run-tests.ts        # Node 24.2 or later on PATH (bash: source ~/.nvm/nvm.sh)
//   bun tools/run-tests.ts         # a shell where only Bun is on PATH
//
// Either way the suites run under Node 24.2 or later (`node --test`, spec D5):
// when the runner itself is not running under such a Node it finds one through
// PATH, NVM_BIN, or the nvm install directory; that lookup is in tools/lib/host.ts.
// 24.2 is the floor, not 24.0, because every entry point reads `import.meta.main`,
// which Node 24 has only from 24.2: on 23.6 to 24.1, which strip types but lack
// it, a script that does not check first loads, runs nothing, and exits 0, so this
// file checks. Every suite runs even after one fails. Exit status 0 when every suite
// that was asked for passes, 1 when a suite fails, when a suite has no test file or a
// folder of it cannot be listed (an EMPTY line naming the folder), when the fuzz suite
// has no fast-check (a FUZZ_DEPS line), when an argument is refused (a USAGE line), or
// when no Node 24.2 or later can be found (a NODE line).
//
// The flags pick one suite, and give the fuzz suite more runs or another seed; USAGE below
// says what each takes.

import { randomInt } from "node:crypto";
import { join } from "node:path";
import { isEntry } from "./lib/entry.ts";
import { defaultHost, findNode, MIN_LABEL, type DirEntry, type Host } from "./lib/host.ts";

export interface Suite {
  name: string;
  dir: string;
}

export const SUITES: readonly Suite[] = [
  { name: "skill", dir: "skills/fmea-software/scripts" },
  { name: "tools", dir: "tools" },
  { name: "fuzz", dir: "dev/fuzz" },
];

/** The fixed seed and the runs per property of the gate, exported from the
 *  runner so that the helper falls back to the same two numbers. */
export const GATE = { seed: 20261007, runs: 200 } as const;

const MAX_SEED = 2 ** 31 - 1;
const FAST_CHECK = "dev/node_modules/fast-check/package.json";

const USAGE = `usage: node tools/run-tests.ts [--suite=skill|tools|fuzz] [--runs=N] [--seed=N|random]
  --suite  run one suite only
  --runs   runs per fuzz property, 200 or more (the gate runs 200)
  --seed   seed of the fuzz suite, 0 to 2147483647, or random (the gate uses 20261007)
The fuzz suite, dev/fuzz/, holds properties of the tracker code, checked on generated input.
A failure prints the shrunk case and the command that runs it again. Fix what is wrong: the
code, the generator or the oracle. Never lower a floor to get a pass. Then add the case to the
property's examples and, when the code was wrong, to the module's own test file as a plain row.
After a change to a generator or to the version of fast-check, run this at five random seeds:
  node tools/run-tests.ts --suite=fuzz --seed=random`;

/** What the command line asked for. An absent field means the gate's default:
 *  every suite, 200 runs, the fixed seed. */
export interface Flags {
  suite?: string;
  runs?: number;
  seed?: number;
}

function refused(argument: string, why: string): { usage: string } {
  return { usage: `${argument} is refused: ${why}.` };
}

/** The number a string of digits spells, or null for any other string. */
function wholeNumber(text: string): number | null {
  const value = Number(text);
  return /^\d+$/.test(text) && Number.isSafeInteger(value) ? value : null;
}

/** What one argument asks for, or why it is refused. */
function readFlag(argument: string, drawSeed: () => number): Flags | { usage: string } {
  const [, name, value = ""] = /^--(suite|runs|seed)=(.*)$/.exec(argument) ?? [];
  const number = wholeNumber(value);
  switch (name) {
    case "suite":
      return SUITES.some((suite) => suite.name === value) ? { suite: value } : refused(argument, "--suite takes skill, tools or fuzz");
    case "runs":
      return number !== null && number >= GATE.runs ? { runs: number } : refused(argument, `--runs takes a whole number, ${GATE.runs} or more`);
    case "seed":
      if (value === "random") return { seed: drawSeed() };
      return number !== null && number <= MAX_SEED ? { seed: number } : refused(argument, `--seed takes random or a whole number from 0 to ${MAX_SEED}`);
    default:
      return refused(argument, "the runner takes only --suite=, --runs= and --seed=");
  }
}

/** The flags, or one sentence saying which argument is refused and why. The
 *  word random as the seed becomes the number drawSeed returns, so a caller
 *  never sees the word. Never throws. */
export function parseFlags(argv: readonly string[], drawSeed: () => number): Flags | { usage: string } {
  let flags: Flags = {};
  for (const argument of argv) {
    const flag = readFlag(argument, drawSeed);
    if ("usage" in flag) return flag;
    flags = { ...flags, ...flag };
  }
  if (flags.suite === undefined || flags.suite === "fuzz") return flags;
  const idle = argv.find((argument) => /^--(runs|seed)=/.test(argument));
  return idle === undefined ? flags : refused(idle, `the ${flags.suite} suite runs no property, so it would do nothing`);
}

/** A folder of a suite that could not be listed, relative to the root, and the error's message. */
export interface Unlisted {
  unlisted: string;
  reason: string;
}

/** The suite's files, or the first folder that could not be listed. */
export type Collected = { files: string[] } | Unlisted;

// node_modules holds packages, never this repository's tests.
const SKIPPED_FOLDER = "node_modules";

function listOrUnlisted(root: string, dir: string, listEntries: (path: string) => DirEntry[]): DirEntry[] | Unlisted {
  try {
    return listEntries(join(root, dir));
  } catch (err) {
    return { unlisted: dir, reason: err instanceof Error ? err.message : String(err) };
  }
}

function walk(root: string, dir: string, listEntries: (path: string) => DirEntry[], files: string[]): Unlisted | null {
  const entries = listOrUnlisted(root, dir, listEntries);
  if (!Array.isArray(entries)) return entries;
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (!entry.dir) {
      if (entry.name.endsWith(".test.ts")) files.push(path);
      continue;
    }
    if (entry.name === SKIPPED_FOLDER) continue;
    const failed = walk(root, path, listEntries, files);
    if (failed) return failed;
  }
  return null;
}

// Every *.test.ts file in the folder and the folders below it, node_modules left out, sorted and
// relative to the root. A symbolic link to a folder is not walked; a symbolic link whose own name
// ends in .test.ts is handed to node --test as it is.
export function collectTests(root: string, dir: string, listEntries: (path: string) => DirEntry[]): Collected {
  const files: string[] = [];
  return walk(root, dir, listEntries, files) ?? { files: files.sort() };
}

// The suites run in a fresh test context: `node --test` marks its child
// processes with NODE_TEST_CONTEXT, and a runner started from inside one (this
// file's own end-to-end test, for instance) must not pass that mark on.
export function suiteEnv(env: Record<string, string | undefined>): Record<string, string | undefined> {
  const clean = { ...env };
  delete clean.NODE_TEST_CONTEXT;
  return clean;
}

/** The files of a suite that can start, or null after the error line that says why it cannot. */
function startable(root: string, host: Host, suite: Suite, writeError: (line: string) => void): string[] | null {
  const collected = collectTests(root, suite.dir, host.listEntries);
  if ("unlisted" in collected) {
    writeError(`error EMPTY: the ${suite.name} suite ran nothing: ${collected.unlisted}/ could not be listed (${collected.reason})`);
    return null;
  }
  const { files } = collected;
  if (files.length === 0) {
    writeError(`error EMPTY: the ${suite.name} suite ran nothing: no *.test.ts file under ${suite.dir}/`);
    return null;
  }
  if (suite.name === "fuzz" && !host.exists(join(root, FAST_CHECK))) {
    writeError("error FUZZ_DEPS: fast-check is not installed: run npm ci --prefix dev --ignore-scripts");
    return null;
  }
  return files;
}

/** Starts one suite with the given Node and returns whether it passed. The fuzz suite is always told
 *  its seed and run count, so that a variable left in the shell cannot change the gate. */
function passes(root: string, host: Host, node: { path: string; version: number[] }, suite: Suite, files: string[], flags: Flags, write: (line: string) => void): boolean {
  write(`## ${suite.name}: node --test over ${files.length} file(s) under ${suite.dir}/ (node v${node.version.join(".")})`);
  let env = suiteEnv(host.env);
  if (suite.name === "fuzz") {
    const { seed = GATE.seed, runs = GATE.runs } = flags;
    write(`fuzz seed ${seed}, ${runs} runs per property`);
    env = { ...env, FAILWISE_FUZZ_SEED: String(seed), FAILWISE_FUZZ_RUNS: String(runs) };
  }
  return host.spawn(node.path, ["--test", ...files], { cwd: root, stdio: "inherit", env }).status === 0;
}

/** Runs the chosen suites and returns the exit status, 0 only when each of them
 *  ran and passed. A missing fast-check fails the fuzz suite alone; the other
 *  suites still run. */
export function runSuites(
  root: string,
  host: Host,
  flags: Flags,
  write: (line: string) => void = (line) => process.stdout.write(line + "\n"),
  writeError: (line: string) => void = (line) => process.stderr.write(line + "\n"),
): number {
  const node = findNode(host);
  if (!node) {
    writeError(`error NODE: no Node ${MIN_LABEL} or later found on PATH, in NVM_BIN, or under nvm's versions directory`);
    return 1;
  }
  let status = 0;
  for (const suite of SUITES) {
    if (flags.suite !== undefined && flags.suite !== suite.name) continue;
    const files = startable(root, host, suite, writeError);
    if (!files || !passes(root, host, node, suite, files, flags, write)) status = 1;
  }
  return status;
}

function main(argv: readonly string[]): number {
  const flags = parseFlags(argv, () => randomInt(2 ** 31));
  if ("usage" in flags) {
    process.stderr.write(`error USAGE: ${flags.usage}\n${USAGE}\n`);
    return 1;
  }
  return runSuites(join(import.meta.dirname, ".."), defaultHost(), flags);
}

if (isEntry(import.meta)) {
  process.exit(main(process.argv.slice(2)));
}
