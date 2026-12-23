// Generators of what acli can answer and of what a person can configure. An
// answer starts from a recorded form, but for the few that stand for output acli
// was never seen to give. The file repeats two one-line builders that are local
// to a test file under the skill, which is not to change.

import * as fc from "fast-check";
import {
  authStatus, body, count, created, epic, failed, FAILW_TYPES, FLSCR3, HOST, MISSING, NOT_FOUND, ok, project, status, viewed, workItem,
} from "../../skills/fmea-software/scripts/tracker-acli.ts";
import type { Acli } from "../../skills/fmea-software/scripts/lib/tracker/jira.ts";
import type { ProcessResult } from "../../skills/fmea-software/scripts/lib/tracker/spawn.ts";
import type { TrackerConfig } from "../../skills/fmea-software/scripts/lib/types.ts";
import { plainId, text } from "./arb.ts";

/** The answer with each line feed made CRLF. */
export const crlf = (r: ProcessResult): ProcessResult => ({ ...r, stdout: r.stdout.replaceAll("\n", "\r\n"), stderr: r.stderr.replaceAll("\n", "\r\n") });
/** One entry of a listing, as the search answers it. */
export const entry = (id: string, key: string, description: unknown = null): object => workItem(key, id, { description, labels: ["failwise"] });

/** The seven requests the adapter makes. */
export type CallKind = "auth" | "project" | "parent" | "view" | "count" | "search" | "create";
/** The answers to each request in order; the last one repeats. */
export type Script = Record<CallKind, readonly ProcessResult[]>;

function kindOf(args: readonly string[]): CallKind {
  switch (args.slice(0, 3).join(" ")) {
    case "jira auth status": return "auth";
    case "jira project view": return "project";
    case "jira workitem view": return args.includes("--fields=project,issuetype") ? "parent" : "view";
    case "jira workitem search": return args.includes("--count") ? "count" : "search";
    case "jira workitem create": return "create";
    default: throw new Error(`a request of no known kind: ${args.join(" ")}`);
  }
}

/** An acli that answers from the script. Throws on a request of no known kind,
 *  which is a defect of the adapter or of this file. */
export function scripted(script: Script): Acli {
  const asked = new Map<CallKind, number>();
  return async (args) => {
    const kind = kindOf(args);
    const before = asked.get(kind) ?? 0;
    asked.set(kind, before + 1);
    return script[kind][Math.min(before, script[kind].length - 1)];
  };
}

type Change = "drop" | "null" | "retype" | "beside";

function isParent(value: unknown): value is object {
  return typeof value === "object" && value !== null && Object.keys(value).length > 0;
}

/** The value as another JSON type: string to number, number to string, array to object and back. */
function retyped(value: unknown): unknown {
  if (typeof value === "string") return value.length;
  if (Array.isArray(value)) return Object.fromEntries(value.entries());
  return typeof value === "object" && value !== null ? Object.values(value) : String(value);
}

/** What stands in place of one key and its value. */
function changed(key: string, value: unknown, change: Change): [string, unknown][] {
  switch (change) {
    case "drop": return [];
    case "null": return [[key, null]];
    case "retype": return [[key, retyped(value)]];
    case "beside": return [[key, value], ["unknown", value]];
  }
}

/** The value with one node below it changed: each step picks a child, and the walk ends at a leaf or
 *  with the steps, so a node near the top is changed as often as one deep in a description. */
function damagedNode(value: object, steps: readonly number[], change: Change): unknown {
  const [step, ...deeper] = steps;
  const at = step % Object.keys(value).length;
  const entries = Object.entries(value).flatMap(([key, child]: [string, unknown], i): [string, unknown][] => {
    if (i !== at) return [[key, child]];
    return deeper.length > 0 && isParent(child) ? [[key, damagedNode(child, deeper, change)]] : changed(key, child, change);
  });
  return Array.isArray(value) ? entries.map(([, child]) => child) : Object.fromEntries(entries);
}

type Edit = (stdout: string) => string;

/** One node of the answer changed, at most `depth` steps below its root. The answer hangs under a key
 *  of its own, so its root can be the node, and an answer whose root is dropped says nothing. */
function nodeDamage(depth: number, changes: readonly Change[]): fc.Arbitrary<Edit> {
  return fc.tuple(fc.array(fc.nat(60), { maxLength: depth }), fc.constantFrom(...changes)).map(([path, change]) => (stdout) => {
    if (stdout === "") return stdout;
    const damaged = damagedNode({ answer: JSON.parse(stdout) as unknown }, [0, ...path], change) as { answer?: unknown };
    return damaged.answer === undefined ? "" : JSON.stringify(damaged.answer);
  });
}
const textDamage: fc.Arbitrary<Edit> = fc.oneof(
  // Between two code points, since no lone surrogate is drawn.
  fc.nat(400).map((at): Edit => (stdout) => Array.from(stdout).slice(0, at % (stdout.length + 1)).join("")),
  fc.constant<Edit>((stdout) => `A new version of acli is available\n${stdout}`),
  fc.constant<Edit>((stdout) => String.fromCodePoint(0xfeff) + stdout),
);

/** An answer, its JSON printed on one line or with an indent of two. */
function printed(answer: fc.Arbitrary<ProcessResult>): fc.Arbitrary<ProcessResult> {
  return fc.tuple(answer, fc.boolean()).map(([r, indent]) => (indent && r.stdout !== "" ? { ...r, stdout: JSON.stringify(JSON.parse(r.stdout), null, 2) } : r));
}

function edited(answer: fc.Arbitrary<ProcessResult>, edit: fc.Arbitrary<Edit>): fc.Arbitrary<ProcessResult> {
  return fc.tuple(answer, edit).map(([r, change]) => ({ ...r, stdout: change(r.stdout) }));
}

const stderr = fc.array(text, { maxLength: 3 }).map((lines) => lines.join("\n"));
const failure = fc.oneof(
  text.map((line) => failed(`✗ Error: ${line}`)),
  fc.record({ status: fc.constantFrom(1, 2, 127, null), stdout: fc.constant(""), stderr, missing: fc.constant(false) }),
);
const arbitraryResult: fc.Arbitrary<ProcessResult> = fc.record({
  status: fc.constantFrom(0, 0, 1, null),
  stdout: fc.oneof(text, fc.constant(""), fc.json({ maxDepth: 2 })),
  stderr,
  missing: fc.constant(false),
});

/** One or two answers to a request: mostly the good recorded form, then the other recorded forms of
 *  the same request, then each kind of answer that acli was never seen to give. */
function answers(good: ProcessResult, others: fc.Arbitrary<ProcessResult>, form: "json" | "lines"): fc.Arbitrary<ProcessResult[]> {
  const compact = fc.oneof({ weight: 2, arbitrary: fc.constant(good) }, { weight: 1, arbitrary: others });
  const recorded = (r: fc.Arbitrary<ProcessResult>): fc.Arbitrary<ProcessResult> => (form === "json" ? printed(r) : r);
  const damaged = form === "json"
    ? fc.oneof({ weight: 3, arbitrary: printed(edited(compact, nodeDamage(5, ["drop", "null", "retype", "beside"]))) }, { weight: 1, arbitrary: edited(printed(compact), textDamage) })
    : edited(compact, textDamage);
  // Cross-shrinking turns each answer that has no part in a failure into the good one.
  const answer = fc.oneof(
    { withCrossShrink: true },
    { weight: 10, arbitrary: recorded(fc.constant(good)) },
    { weight: 8, arbitrary: recorded(others) },
    { weight: 2, arbitrary: damaged },
    { weight: 1, arbitrary: failure },
    { weight: 1, arbitrary: arbitraryResult },
    { weight: 1, arbitrary: fc.constant(MISSING) },
  );
  return fc.array(answer, { minLength: 1, maxLength: 2 });
}

const TASK = { name: "Task", hierarchyLevel: 0, subtask: false };
const either = (...forms: ProcessResult[]): fc.Arbitrary<ProcessResult> => fc.constantFrom(...forms);

/** Scripts whose answers are recorded forms, damaged recorded forms, failures
 *  with hostile stderr, arbitrary results, or a missing acli. */
export const script: fc.Arbitrary<Script> = fc.record({
  auth: answers(authStatus(), fc.oneof(
    { weight: 4, arbitrary: either(authStatus(HOST.toUpperCase()), authStatus(HOST, "oauth"), authStatus("other.example.com")) },
    { weight: 1, arbitrary: text.map((site) => authStatus(site.replaceAll(/\s/g, ""))) },
  ), "lines"),
  project: answers(project(), fc.oneof(
    { weight: 4, arbitrary: either(project("OTHER")) },
    { weight: 1, arbitrary: text.map((key) => project(key)) },
    { weight: 1, arbitrary: text.map((name) => project("FAILW", [{ ...TASK, name }])) },
    { weight: 1, arbitrary: either(project("FAILW", [...FAILW_TYPES, TASK]), failed("✗ Error: No project could be found with key 'FAILW'.")) },
  ), "json"),
  parent: answers(epic(), fc.oneof(
    either(failed(NOT_FOUND), epic("OTHER-4"), epic("FAILW-4", "10013", "OTHER")),
    text.map((key) => epic(key)),
  ), "json"),
  view: answers(viewed(), fc.oneof(
    either(failed(NOT_FOUND), FLSCR3, viewed("OTHER-7"), viewed("FAILW-5", { description: null })),
    text.map((name) => viewed("FAILW-5", { status: status(name, "done") })),
    text.map((resolutiondate) => viewed("FAILW-5", { resolutiondate })),
  ), "json"),
  count: answers(count(1), fc.nat(3).map(count), "lines"),
  search: answers(ok([entry("10015", "FAILW-5", body)]), fc.oneof(
    either(ok("[]"), ok("null"), ok(""), ok([entry("10015", "FAILW-5"), entry("10016", "FAILW-6", body)]), ok([entry("10015", "FAILW-5"), entry("10015", "FAILW-5")])),
    text.map((key) => ok([entry("10015", key, body)])),
  ), "json"),
  create: answers(created("FAILW-5", "10015", { parent: "FAILW-4" }), fc.oneof(
    { weight: 4, arbitrary: either(created("FAILW-5", "10015", { labels: [], parent: "FAILW-4" }), created()) },
    { weight: 1, arbitrary: either(created("OTHER-5", "10015", { parent: "FAILW-4" }), created("FAILW-5", "10015", { labels: ["FailWise"], parent: "FAILW-4" })) },
  ), "json"),
});

const only = (answer: ProcessResult): readonly ProcessResult[] => [answer];
/** The keys of a JSON answer that sections 7 and 8 of the Jira design name, and no other. */
const NAMED = {
  project: ok({ key: "FAILW", issueTypes: [TASK] }),
  parent: ok({ key: "FAILW-4", fields: { project: { key: "FAILW" }, issuetype: { hierarchyLevel: 1 } } }),
  view: ok({ id: "10015", key: "FAILW-5", fields: { status: { name: "Done", statusCategory: { key: "done" } }, resolution: { name: "Done" }, resolutiondate: null, description: null } }),
  search: ok([{ id: "10015", key: "FAILW-5", fields: { description: null } }]),
  create: ok({ id: "10015", key: "FAILW-5", fields: { labels: ["failwise"], parent: { key: "FAILW-4" } } }),
};

/** A script whose answers are all good but for one, and the request it answers. */
export interface DamagedScript { script: Script; damaged: CallKind }

/** The script in which one request gets the given answer and every other a good one. */
export function goodButFor(damaged: CallKind, answer: ProcessResult): DamagedScript {
  const good: Script = {
    auth: only(authStatus()), project: only(NAMED.project), parent: only(NAMED.parent), view: only(NAMED.view),
    count: only(count(1)), search: only(NAMED.search), create: only(NAMED.create),
  };
  return { damaged, script: { ...good, [damaged]: only(answer) } };
}

/** One JSON answer has the wrong shape near its root and every other answer is good. In `script`
 *  another bad answer has mostly decided the outcome before such a one is read, and the change falls
 *  mostly on a key that nobody reads. */
export const damagedScript: fc.Arbitrary<DamagedScript> = fc
  .tuple(fc.constantFrom<keyof typeof NAMED>("project", "parent", "view", "search", "create"), nodeDamage(4, ["drop", "null", "retype"]))
  .map(([damaged, edit]) => goodButFor(damaged, ok(edit(NAMED[damaged].stdout))));

/** The two reserved hosts, each letter in either case. */
const host = fc
  .tuple(fc.constantFrom(HOST, "other.example.com"), fc.array(fc.boolean(), { minLength: 17, maxLength: 17 }))
  .map(([name, upper]) => Array.from(name, (ch, i) => (upper[i] ? ch.toUpperCase() : ch)).join(""));
const UPPER = Array.from("ABCDEFGHIJKLMNOPQRSTUVWXYZ");
const DIGITS = Array.from("0123456789");
const projectKey = fc
  .tuple(fc.constantFrom(...UPPER), fc.string({ unit: fc.constantFrom(...UPPER, ...DIGITS, "_"), maxLength: 9 }))
  .map(([first, rest]) => first + rest);
const itemKey = fc.tuple(projectKey, fc.integer({ min: 1, max: 99_999 })).map(([key, n]) => `${key}-${n}`);
// The schema excludes the C0 controls and DEL, and a hyphen at the start.
const typeName = text
  .map((name) => Array.from(name).filter((ch) => ch >= " " && ch !== String.fromCodePoint(0x7f)).join("").replace(/^-+/, ""))
  .map((name) => (name === "" ? "Bug" : name));

/** A Jira target the adapter accepts: a reserved host in any case, a project in
 *  the project-key grammar, and any label, type and parent the schema accepts.
 *  The type and the parent are absent in some. */
export const trackerConfig: fc.Arbitrary<TrackerConfig> = fc.record({
  provider: fc.constant("jira"), host, project: projectKey, label: plainId, type: typeName, parent: itemKey,
}, { requiredKeys: ["provider", "host", "project", "label"] });

/** A timestamp as its written parts, real or not. The fraction holds its dot. */
export interface Stamp {
  year: number; month: number; day: number; hour: number; minute: number; second: number;
  t: string; fraction: string;
  offset: { letter: string } | { sign: string; hour: number; minute: number; colon: boolean };
}

const digits = (value: number, width = 2): string => String(value).padStart(width, "0");

/** The timestamp as it is written in an answer. */
export function written({ year, month, day, hour, minute, second, t, fraction, offset }: Stamp): string {
  const zone = "letter" in offset ? offset.letter : `${offset.sign}${digits(offset.hour)}${offset.colon ? ":" : ""}${digits(offset.minute)}`;
  return `${digits(year, 4)}-${digits(month)}-${digits(day)}${t}${digits(hour)}:${digits(minute)}:${digits(second)}${fraction}${zone}`;
}

const upTo = (max: number): fc.Arbitrary<number> => fc.integer({ min: 0, max });
const fractionOf = (minLength: number): fc.Arbitrary<string> => fc.oneof(
  fc.constant(""),
  fc.string({ unit: fc.constantFrom(...DIGITS), minLength, maxLength: 9 }).map((after) => `.${after}`),
);
const numericOffset = (hours: number, minutes: number): fc.Arbitrary<Stamp["offset"]> =>
  fc.record({ sign: fc.constantFrom("+", "-"), hour: upTo(hours), minute: upTo(minutes), colon: fc.boolean() });
const mostly = (common: string, rare: string): fc.Arbitrary<string> => fc.oneof({ weight: 4, arbitrary: fc.constant(common) }, { weight: 1, arbitrary: fc.constant(rare) });

const year = fc.oneof({ weight: 3, arbitrary: fc.integer({ min: 1, max: 9998 }) }, { weight: 1, arbitrary: fc.constantFrom(1, 1900, 2000, 2023, 2024, 9998) });
const anyStamp: fc.Arbitrary<Stamp> = fc.record({
  year, month: upTo(13), day: upTo(32), hour: upTo(24), minute: upTo(60), second: upTo(61),
  t: mostly("T", "t"), fraction: fractionOf(0),
  offset: fc.oneof(mostly("Z", "z").map((letter) => ({ letter })), numericOffset(24, 60)),
});
const realClock = {
  hour: upTo(23), minute: upTo(59), second: upTo(59), t: fc.constant("T"), fraction: fractionOf(1),
  offset: fc.oneof(fc.constant({ letter: "Z" }), numericOffset(23, 59)),
};
/** Real but for its day, which some months and years have and others do not. */
const doubtfulDay: fc.Arbitrary<Stamp> = fc.record({ year, month: fc.constantFrom(2, 4, 6, 9, 11), day: fc.integer({ min: 29, max: 31 }), ...realClock });
/** The days from which an offset leaves the month, the year or the drawn years. */
const edgeDay: fc.Arbitrary<Stamp> = fc
  .tuple(fc.constantFrom([1, 1, 1], [9998, 12, 31], [2023, 2, 28], [2023, 3, 1], [2024, 2, 28], [2024, 2, 29], [2024, 3, 1], [1900, 3, 1], [2000, 3, 1], [2026, 5, 1]), fc.record(realClock))
  .map(([[y, month, day], clock]) => ({ year: y, month, day, ...clock }));

/** A resolution date as its parts, or a free string, which is never one. */
export const resolutionDate: fc.Arbitrary<Stamp | string> = fc.oneof(
  { weight: 5, arbitrary: anyStamp },
  { weight: 1, arbitrary: doubtfulDay },
  { weight: 1, arbitrary: edgeDay },
  { weight: 1, arbitrary: fc.oneof(text, fc.constantFrom("", "2026-10-07", "2026-10-07T00:50:25", "2026-10-07 00:50:25Z", "Wed, 07 Oct 2026 00:50:25 GMT")) },
);

/** A listing as drawn. Only the first two descriptions are of a kind Jira gives; `absent` is an
 *  entry with no such key. */
export interface Listing { count: number; entries: readonly { id: string; key: string; description: "none" | "marked" | "text" | "array" | "paragraph" | "absent" }[] }

type Entry = Listing["entries"][number];
type Fault = "short" | "repeated" | "outside the grammar" | "not a description";

/** A listing, the faults put into it, and how an empty one is written. */
export interface DrawnListing { listing: Listing; faults: readonly Fault[]; empty: string }

const soundEntries: fc.Arbitrary<Entry[]> = fc.uniqueArray(fc.record({
  id: fc.oneof({ weight: 9, arbitrary: fc.integer({ min: 10_001, max: 10_099 }).map(String) }, { weight: 1, arbitrary: fc.integer({ min: 1, max: 9 }).map((n) => String(n).repeat(40)) }),
  key: itemKey,
  description: fc.constantFrom("none", "marked"),
}), { maxLength: 50, size: "medium", selector: ({ id }) => id });

// Ids outside the pool above, so that each of these entries has one fault and no other.
const badIdentity = fc.oneof(
  fc.constantFrom("", "0", "010015", "-1", "1e4", " 10015", "10015 OR 1=1").map((id) => ({ id, key: "FAILW-5" })),
  fc.constantFrom("", "FAILW", "FAILW-0", "FAILW-05", "failw-5", "-1", "FAILW-5 ", "FAILW-5\n").map((key) => ({ id: "20001", key })),
).map((identity): Entry => ({ ...identity, description: "marked" }));
const badDescription = fc.constantFrom<Entry["description"]>("text", "array", "paragraph", "absent").map((description): Entry => ({ id: "20002", key: "FAILW-5", description }));

/** The entries with the id of one of them a second time, under another key. */
function withRepeat(entries: readonly Entry[], at: number): Entry[] {
  const some: readonly Entry[] = entries.length === 0 ? [{ id: "20003", key: "FAILW-5", description: "none" }] : entries;
  return [...some, { ...some[at % some.length], key: "FAILW-9" }];
}

/** Listings with no fault, one or two. A sound one may be longer than its count, since
 *  an item can be made between the two requests. */
export const drawnListing: fc.Arbitrary<DrawnListing> = fc.record({
  entries: soundEntries,
  faults: fc.oneof(...[[5, 0], [8, 1], [3, 2]].map(([weight, length]) => ({
    weight, arbitrary: fc.uniqueArray(fc.constantFrom<Fault>("short", "repeated", "outside the grammar", "not a description"), { minLength: length, maxLength: length }),
  }))),
  badIdentity, badDescription, at: fc.nat(50),
  fewer: fc.oneof(fc.constant(0), fc.integer({ min: 1, max: 50 })), more: fc.integer({ min: 1, max: 5 }),
  empty: fc.constantFrom("[]", "null", ""),
}).map((drawn) => {
  const { faults, at, empty } = drawn;
  const repeated = faults.includes("repeated") ? withRepeat(drawn.entries, at) : drawn.entries;
  const bad = [...(faults.includes("outside the grammar") ? [drawn.badIdentity] : []), ...(faults.includes("not a description") ? [drawn.badDescription] : [])];
  const entries = repeated.toSpliced(at % (repeated.length + 1), 0, ...bad);
  const counted = faults.includes("short") ? entries.length + drawn.more : Math.max(0, entries.length - drawn.fewer);
  return { listing: { count: counted, entries }, faults, empty };
});
