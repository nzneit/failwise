// The Jira adapter over the answers acli can give and the targets a person can configure: P1, P2,
// P3, P6, P7 and P8.
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after } from "node:test";
import { isDeepStrictEqual } from "node:util";
import * as fc from "fast-check";
import {
  authStatus, body, count, created, epic, fakeAcli, HOST, jiraConfig, ok, project, status, TRACKED, viewed,
} from "../../skills/fmea-software/scripts/tracker-acli.ts";
import { ScriptError } from "../../skills/fmea-software/scripts/lib/codes.ts";
import { checkSchema, loadSchema } from "../../skills/fmea-software/scripts/lib/schema.ts";
import { actionRefs, buildItem } from "../../skills/fmea-software/scripts/lib/tracker/items.ts";
import { jiraProvider } from "../../skills/fmea-software/scripts/lib/tracker/jira.ts";
import type { Acli } from "../../skills/fmea-software/scripts/lib/tracker/jira.ts";
import { CreatedWithFault } from "../../skills/fmea-software/scripts/lib/tracker/provider.ts";
import type { Link, Observation, Provider } from "../../skills/fmea-software/scripts/lib/tracker/provider.ts";
import type { ProcessResult } from "../../skills/fmea-software/scripts/lib/tracker/spawn.ts";
import type { TrackerConfig, TrackerStates } from "../../skills/fmea-software/scripts/lib/types.ts";
import { drawnDocument, text } from "./arb.ts";
import { crlf, drawnListing, entry, resolutionDate, script, scripted, trackerConfig, written } from "./arb-jira.ts";
import type { Listing, Script } from "./arb-jira.ts";
import { expectedCalls, expectedState, listingFaults, rawControl, terminalUnsafe, utcDateOf } from "./oracles.ts";
import { property } from "./property.ts";

const SCHEMA = loadSchema();
const PARENTED: TrackerConfig = { ...jiraConfig, parent: "FAILW-4" };
const LINK: Link = { provider: "jira", id: "10015", key: "FAILW-5", url: `https://${HOST}/browse/FAILW-5` };

/** The four methods, each called once. Two actions may name one item, so the read asks twice. */
const METHODS: Record<keyof Provider, (provider: Provider) => Promise<unknown>> = {
  describe: (provider) => provider.describe(),
  listMarked: (provider) => provider.listMarked(),
  create: (provider) => provider.create(TRACKED),
  read: (provider) => provider.read([LINK, LINK]),
};

const HANG_MS = 2000;

/** What the call settles to, or a failure when it takes so long that it must hang. Without the limit
 *  a call that hangs would leave the suite waiting instead of failing it. */
async function settled<T>(call: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const hang = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => { reject(new Error(`the call did not settle within ${HANG_MS} ms`)); }, HANG_MS);
  });
  try {
    return await Promise.race([call, hang]);
  } finally {
    clearTimeout(timer);
  }
}

type Outcome<T> = { value: T } | { refusal: ScriptError | CreatedWithFault };

/** What a call came to. A rejection of any other kind is thrown on and fails the property, a hang
 *  and a request that the fake does not know among them. */
async function outcomeOf<T>(call: Promise<T>): Promise<Outcome<T>> {
  try {
    return { value: await settled(call) };
  } catch (error) {
    if (error instanceof ScriptError || error instanceof CreatedWithFault) return { refusal: error };
    throw new Error(`a rejection that is no refusal: ${String(error)}`, { cause: error });
  }
}

const codeOf = (refusal: ScriptError | CreatedWithFault): string => (refusal instanceof ScriptError ? refusal.code : refusal.name);

/** A folder for the description files of one property, removed when the file is done. */
function freshRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "failwise-fuzz-"));
  after(() => { rmSync(root, { recursive: true, force: true }); });
  return root;
}

/** The acli, and the answers it has given so far. */
function heard(acli: Acli): { acli: Acli; given: ProcessResult[] } {
  const given: ProcessResult[] = [];
  return { given, acli: async (args) => {
    const answer = await acli(args);
    given.push(answer);
    return answer;
  } };
}

/** Whether the message shows, escaped, a control that the answer held raw. */
function showsControl(message: string, { stdout, stderr }: ProcessResult): boolean {
  return Array.from(stdout + stderr).some((ch) => terminalUnsafe(ch) && message.includes(`\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`));
}

const REFUSALS = ["TRACKER_REJECTED", "TRACKER_UNAVAILABLE", "TRACKER_CONFIG"];
const P1_ROOT = freshRoot();

// The message clause is L15 of the design; the test "a failure whose stderr line holds an escape
// sequence and 300 characters is TRACKER_REJECTED with no control character and a quoted part of at
// most 200 code points" of tracker-jira.test.ts pins it.
property(
  "P1 a method that rejects does so with a coded refusal whose message is safe to print",
  fc.record({ script, rootMissing: fc.nat(3).map((n) => n === 3) }),
  async ({ script: drawn, rootMissing }, reach) => {
    const tempRoot = rootMissing ? join(P1_ROOT, "missing") : P1_ROOT;
    for (const [method, call] of Object.entries(METHODS)) {
      const { acli, given } = heard(scripted(drawn));
      const outcome = await outcomeOf(call(jiraProvider(PARENTED, acli, tempRoot)));
      if ("value" in outcome) {
        reach("accepted");
        continue;
      }
      const { message } = outcome.refusal;
      const code = codeOf(outcome.refusal);
      const allowed = method === "create" ? [...REFUSALS, "CreatedWithFault", ...(rootMissing ? ["IO_WRITE"] : [])] : REFUSALS;
      assert.ok(allowed.includes(code), `${method} was refused with ${code}: ${message}`);
      assert.ok(!terminalUnsafe(message), `a raw control in the message ${JSON.stringify(message)}`);
      assert.ok(Array.from(message).length <= 2000, "a message over 2000 code points");
      reach(code);
      if (given.some((answer) => showsControl(message, answer))) reach("control in the tracker text");
    }
    assert.deepEqual(readdirSync(P1_ROOT), [], "a folder left behind");
  },
  { floors: {
    accepted: 0.1, TRACKER_REJECTED: 0.025, TRACKER_UNAVAILABLE: 0.025, TRACKER_CONFIG: 0.025, IO_WRITE: 0.025, CreatedWithFault: 0.025, "control in the tracker text": 0.025,
  } },
);

/** The one observation of a view, or `refused` when the read fails as section 8 of the Jira design says. */
async function readOf(view: ProcessResult, config: TrackerConfig): Promise<Observation | "refused"> {
  const outcome = await outcomeOf(jiraProvider(config, fakeAcli([view]).acli).read([LINK]));
  if ("refusal" in outcome) {
    assert.equal(codeOf(outcome.refusal), "TRACKER_REJECTED", outcome.refusal.message);
    return "refused";
  }
  assert.equal(outcome.value.length, 1);
  return outcome.value[0];
}

/** A view as drawn. A null category is one that is missing; `misnamed` puts a value that is no
 *  string in the place of the status name or of the resolution name; null `states` are the defaults. */
interface DrawnView {
  category: string | null;
  statusName: string;
  resolutionName: string | null;
  misnamed: { where: "status" | "resolution"; value: unknown } | null;
  dated: boolean;
  states: TrackerStates | null;
}

const NAMES = ["Done", "done", "Won't Do", "Won't do", "Closed", "Cancelled"];
const aName = fc.oneof({ weight: 6, arbitrary: fc.constantFrom(...NAMES) }, { weight: 1, arbitrary: text });
const category = fc.oneof(
  { weight: 6, arbitrary: fc.constant("done") },
  { weight: 3, arbitrary: fc.constantFrom("new", "indeterminate", "undefined") },
  { weight: 2, arbitrary: fc.oneof(fc.constantFrom("Done", "DONE", "closed", "", "toString"), text) },
  { weight: 2, arbitrary: fc.constant(null) },
);
const misnamed = fc.oneof(
  { weight: 3, arbitrary: fc.constant(null) },
  { weight: 1, arbitrary: fc.record({ where: fc.constantFrom("status", "resolution"), value: fc.constantFrom<unknown>(null, 7, ["Done"], { name: "Done" }) }) },
);

/** The lists of a site, each absent, empty or some of the names in play. The schema keeps a list to
 *  names with no control character. */
function statesOver(names: readonly string[]): fc.Arbitrary<TrackerStates | null> {
  const pool = [...new Set([...NAMES, ...names.filter((name) => !rawControl(name))])];
  const list = fc.oneof({ weight: 1, arbitrary: fc.constant<string[]>([]) }, { weight: 3, arbitrary: fc.subarray(pool) });
  return fc.option(fc.record({ done: list, dropped: list }, { requiredKeys: [] }));
}

const drawnView: fc.Arbitrary<DrawnView> = fc
  .record({ category, statusName: aName, resolutionName: fc.option(aName, { freq: 3 }), misnamed, dated: fc.boolean() })
  .chain((view) => statesOver(namesOf(view)).map((states) => ({ ...view, states })));

/** The names the item carries: its status, and its resolution when it has one. */
function namesOf({ statusName, resolutionName }: Pick<DrawnView, "statusName" | "resolutionName">): string[] {
  return resolutionName === null ? [statusName] : [statusName, resolutionName];
}

/** The view as acli answers it. */
function answered(view: DrawnView): ProcessResult {
  const wrong = view.misnamed;
  const named = view.resolutionName === null ? null : { name: view.resolutionName };
  return viewed("FAILW-5", {
    status: {
      ...status(view.statusName, "done"),
      statusCategory: view.category === null ? {} : { key: view.category },
      ...(wrong?.where === "status" ? { name: wrong.value } : {}),
    },
    resolution: wrong?.where === "resolution" ? { name: wrong.value } : named,
    resolutiondate: view.dated ? "2026-10-07T00:50:25.583-0400" : null,
  });
}

/** The one fault of a view that has no other, which its refusal then shows to be refused. */
function soleFault(view: DrawnView): string | null {
  if (view.misnamed !== null) return view.category === "done" ? "a name that is no string" : null;
  return view.category === null ? "no category" : "another category";
}

property("P2 a view's state is the one its category and its names map to", drawnView, async (view, reach) => {
  const { states, dated } = view;
  const observation = await readOf(answered(view), states === null ? jiraConfig : { ...jiraConfig, states });
  const lists = { done: states?.done ?? ["Done"], dropped: states?.dropped ?? ["Won't Do"] };
  const state = view.category === null || view.misnamed !== null ? "refused" : expectedState(view.category, namesOf(view), lists);
  if (observation === "refused") {
    assert.equal(observation, state);
    const fault = soleFault(view);
    if (fault !== null) reach(fault);
    return;
  }
  assert.equal(observation.state, state);
  assert.equal(observation.closed_date, dated && state !== "open" ? "2026-10-07" : undefined);
  reach("accepted");
}, { floors: { accepted: 0.1, "another category": 0.025, "no category": 0.025, "a name that is no string": 0.025 } });

property("P3 a closed date is the UTC date of a real timestamp, and any other timestamp is refused", resolutionDate, async (drawn, reach) => {
  const date = typeof drawn === "string" ? null : utcDateOf(drawn);
  const resolutiondate = typeof drawn === "string" ? drawn : written(drawn);
  const observation = await readOf(viewed("FAILW-5", { resolutiondate }), jiraConfig);
  assert.equal(observation === "refused" ? null : observation.closed_date, date, `the timestamp ${JSON.stringify(resolutiondate)}`);
  reach(date === null ? "refused" : "valid");
}, { floors: { valid: 0.1, refused: 0.025 } });

/** The arguments with the two values emptied that `expectedCalls` leaves open. */
const emptied = (calls: string[][]): string[][] => calls.map((args) => args.map((arg) => /^--(?:summary|description-file)=/.exec(arg)?.[0] ?? arg));

const P6_ROOT = freshRoot();

property(
  "P6 every request is the one the configuration asks for",
  fc.record({ config: trackerConfig, drawn: drawnDocument("jira") }),
  async ({ config, drawn }, reach) => {
    const doc = { ...drawn.doc, meta: { ...drawn.doc.meta, tracker: config } };
    assert.deepEqual(checkSchema(doc, SCHEMA), []);
    const { host = "", label, type = "Task", parent } = config;
    const key = `${config.project}-5`;
    const auth = authStatus(host);
    /** The value of one method, and what it asked acli. */
    const asked = async <T>(answers: ProcessResult[], call: (provider: Provider) => Promise<T>): Promise<{ value: T; calls: string[][] }> => {
      const { acli, calls } = fakeAcli(answers);
      const value = await settled(call(jiraProvider(config, acli, P6_ROOT)));
      assert.deepEqual(calls.flat().filter((arg) => Array.from(arg).some((ch) => ch < " " || ch === String.fromCodePoint(0x7f))), [], "an argument with a control character");
      return { value, calls: emptied(calls) };
    };
    const expected = expectedCalls(config);
    const described = await asked(
      [auth, project(config.project, [{ name: type, hierarchyLevel: 0, subtask: false }]), ...(parent === undefined ? [] : [epic(parent, "10013", config.project)])],
      (provider) => provider.describe(),
    );
    assert.deepEqual(described.calls, expected.describe);
    assert.equal(described.value.no_create, undefined);
    const listed = await asked([count(0), ok("[]")], (provider) => provider.listMarked());
    assert.deepEqual(listed.calls, expected.list);
    const link = { provider: "jira", id: "10015", key, url: `https://${host}/browse/${key}` } as const;
    const read = await asked([viewed(key)], (provider) => provider.read([link]));
    assert.deepEqual(read.calls, expected.read);
    const made = await asked([auth, created(key, "10015", { labels: [label], parent })], (provider) => provider.create(buildItem(doc, config, actionRefs(doc)[0])));
    assert.deepEqual(made.calls, expected.create);
    assert.deepEqual(made.value, link);
    reach("create");
    if (parent !== undefined) reach("create with a parent");
    assert.deepEqual(readdirSync(P6_ROOT), [], "a folder left behind");
  },
  { floors: { create: 0.1, "create with a parent": 0.1 } },
);

/** The script with each of its answers rewritten. */
function rewritten({ auth, project: projects, parent, view, count: counts, search, create }: Script, by: (answer: ProcessResult) => ProcessResult): Script {
  return {
    auth: auth.map(by), project: projects.map(by), parent: parent.map(by), view: view.map(by), count: counts.map(by), search: search.map(by), create: create.map(by),
  };
}

const withoutCr = (r: ProcessResult): ProcessResult => ({ ...r, stdout: r.stdout.replaceAll("\r", ""), stderr: r.stderr.replaceAll("\r", "") });

const P7_ROOT = freshRoot();

property("P7 an answer with CRLF line ends means what it means with line feeds", script, async (drawn, reach) => {
  const lines = rewritten(drawn, withoutCr);
  for (const call of Object.values(METHODS)) {
    const under = async (answers: Script): Promise<{ given: ProcessResult[]; came: unknown }> => {
      const { acli, given } = heard(scripted(answers));
      const outcome = await outcomeOf(call(jiraProvider(PARENTED, acli, P7_ROOT)));
      if ("value" in outcome) return { given, came: outcome };
      const { refusal } = outcome;
      return { given, came: { refused: refusal.name, code: codeOf(refusal), message: refusal.message } };
    };
    const [lf, cr] = [await under(lines), await under(rewritten(lines, crlf))];
    assert.deepEqual(cr.came, lf.came);
    // Compact JSON on one line has no CRLF form, so only a method that was answered in two forms counts.
    if (!isDeepStrictEqual(cr.given, lf.given)) reach("value" in (lf.came as object) ? "same value" : "same refusal");
  }
}, { floors: { "same value": 0.1, "same refusal": 0.025 } });

const DESCRIPTIONS: Record<Listing["entries"][number]["description"], unknown> = { none: null, marked: body, text: "failwise", array: [body] };

property("P8 a listing is complete and names each item once, or is refused", drawnListing, async ({ listing, faults, empty }, reach) => {
  const { entries } = listing;
  const search = entries.length === 0 ? ok(empty) : ok(entries.map(({ id, key, description }) => entry(id, key, DESCRIPTIONS[description])));
  const outcome = await outcomeOf(jiraProvider(jiraConfig, fakeAcli([count(listing.count), search]).acli).listMarked());
  const codes = listingFaults(listing);
  if ("refusal" in outcome) {
    const code = codeOf(outcome.refusal);
    assert.ok(codes.has(code), `refused with ${code} where the faults give ${[...codes].join(", ") || "none"}`);
    // With two faults the design does not say which one decides, so neither is shown to be refused.
    if (faults.length === 1) reach(faults[0]);
    return;
  }
  assert.deepEqual([...codes], [], "a listing with a fault was accepted");
  assert.deepEqual(outcome.value.map(({ link, marker }) => [link.id, link.key, marker !== null]), entries.map(({ id, key, description }) => [id, key, description === "marked"]));
  reach("resolved");
  if (entries.length > listing.count) reach("longer than its count");
}, { floors: {
  resolved: 0.1, "longer than its count": 0.025, short: 0.025, repeated: 0.025, "outside the grammar": 0.025, "not a description": 0.025,
} });
