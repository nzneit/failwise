// Generators of the text, the ids and the documents an analysis can hold, and
// of the marked items a tracker can list for one. It draws no lone surrogate,
// no deep nesting and no text of great size (spec, sections 6 and 16).
//
// The invisible characters are written by number, so that a reader can see which ones are drawn.

import * as fc from "fast-check";
import { jiraConfig } from "../../skills/fmea-software/scripts/tracker-acli.ts";
import { minimalDoc } from "../../skills/fmea-software/scripts/test-helpers.ts";
import type { Link, RemoteItem, Target } from "../../skills/fmea-software/scripts/lib/tracker/provider.ts";
import type { Action, FmeaDocument, TrackerConfig, TrackerProvider } from "../../skills/fmea-software/scripts/lib/types.ts";
import { expectedHash } from "./oracles.ts";

const TEXT_LIMIT = 80;

/** One character of a range of code points, both ends included. */
const between = (min: number, max: number): fc.Arbitrary<string> => fc.integer({ min, max }).map((code) => String.fromCodePoint(code));

const SEPARATORS = [0x2028, 0x2029];
const ZERO_WIDTH = [0x200b, 0xfeff];
const EMOJI = [0x1f600, 0x1f680];
const FORGED = "failwise:key=a/b/c text=0123456789ab";

const special = fc.oneof(
  fc.constantFrom(...[...SEPARATORS, ...ZERO_WIDTH, ...EMOJI].map((code) => String.fromCodePoint(code))),
  between(0x202a, 0x202e),
  between(0x2066, 0x2069),
);

const fragment = fc.constantFrom(
  FORGED, `<!-- ${FORGED} -->`, "```", "\n\n### x\n", "\n- [ ] x", "](https://x.example)", "@someone", "#12", "0123456789abcdef",
);

/** One to eighty units side by side, cut at the limit between two code points. */
function joined(unit: fc.Arbitrary<string>): fc.Arbitrary<string> {
  return fc.array(unit, { minLength: 1, maxLength: TEXT_LIMIT }).map((units) => Array.from(units.join("")).slice(0, TEXT_LIMIT).join(""));
}

/** Text of 1 to 80 characters of which nothing is left once controls become spaces and the ends are trimmed. */
export const blank: fc.Arbitrary<string> = joined(fc.oneof(
  between(0x00, 0x20),
  between(0x7f, 0xa0),
  fc.constantFrom(...[...SEPARATORS, 0xfeff].map((code) => String.fromCodePoint(code))),
));

/** Free text of 1 to 80 characters that is hostile on purpose: controls, line
 *  and bidi separators, zero-width and astral characters, Markdown, HTML, URLs,
 *  mentions and forged markers. One draw in ten is blank once controls become
 *  spaces. */
export const text: fc.Arbitrary<string> = fc.oneof(
  { weight: 9, arbitrary: joined(fc.oneof(
    { weight: 5, arbitrary: between(0x20, 0x7e) },
    { weight: 2, arbitrary: between(0x00, 0xa0) },
    { weight: 2, arbitrary: special },
    { weight: 1, arbitrary: fragment },
  )) },
  { weight: 1, arbitrary: blank },
);

const ALPHANUMERIC = Array.from("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789");

/** An id of 1 to 20 characters in the plain-id grammar of the schema. */
export const plainId: fc.Arbitrary<string> = fc
  .tuple(fc.constantFrom(...ALPHANUMERIC), fc.string({ unit: fc.constantFrom(...ALPHANUMERIC, ".", "_", ":", "-"), maxLength: 19 }))
  .map(([first, rest]) => first + rest);

/** A document with hostile text in every field an item shows, and the same
 *  document with each of those texts replaced by the word x. */
export interface DrawnDocument { doc: FmeaDocument; twin: FmeaDocument }

/** A text that the twin replaces. It stands in the drawn parts until `fill` writes the document or its twin. */
class Hostile {
  readonly text: string;

  constructor(drawn: string) {
    this.text = drawn;
  }
}

/** The drawn parts with `word` of each hostile text in its place. */
function fill(value: unknown, word: (drawn: string) => string): unknown {
  if (value instanceof Hostile) return word(value.text);
  if (Array.isArray(value)) return value.map((item) => fill(item, word));
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, fill(item, word)]));
}

const hostile = text.map((drawn) => new Hostile(drawn));
// The schema lets a trigger and the reference of an evidence be empty.
const hostileOrEmpty = fc.oneof({ weight: 9, arbitrary: hostile }, { weight: 1, arbitrary: fc.constant(new Hostile("")) });
// At least one letter: a description of control characters alone gives an empty Jira summary, which
// the maintainer accepted on 2026-12-23, so it is not drawn. The long middle is one a title cuts.
const description = fc
  .tuple(fc.oneof(text, fc.constant("")), fc.constantFrom("a", "Z", "a retry budget ".repeat(8)), fc.oneof(text, fc.constant("")))
  .map((parts) => new Hostile(parts.join("")));

const day = fc.constantFrom("2024-02-29", "2026-11-01", "2027-12-31");

const review = fc.oneof(
  fc.constant({ status: "provisional" }),
  fc.record({ status: fc.constantFrom("rescored", "authored"), by: hostile, date: day }, { requiredKeys: ["status"] }),
);

const rating = fc.record({
  value: fc.integer({ min: 1, max: 10 }),
  rationale: hostile,
  evidence_kind: fc.constantFrom("observed_incident", "test_result", "estimate"),
  evidence_ref: hostileOrEmpty,
  review,
}, { requiredKeys: ["value", "rationale", "evidence_kind", "review"] });

const ratings = fc.record({ S: rating, O: rating, D: rating });
const priority = fc.record({ value: hostile, table: hostile, rpn: fc.integer({ min: 1, max: 1000 }) });

const cause = fc.record({
  text: hostile,
  origin: fc.constantFrom("specification", "design", "code"),
  adversarial: fc.boolean(),
}, { requiredKeys: ["text"] });

const control = fc.record({
  kind: fc.constantFrom("prevention", "detection", "compensating"),
  description: hostile,
  status: fc.constantFrom("existing", "planned"),
  evidence: fc.record({ kind: fc.constantFrom("observed_incident", "test_result", "estimate", "none"), ref: hostileOrEmpty }, { requiredKeys: ["kind"] }),
});

const stale = fc.oneof(
  fc.constant({ flag: false }),
  fc.record({
    flag: fc.constant(true),
    reason: fc.constantFrom("element-changed", "function-changed", "flow-changed", "control-removed", "scales-version"),
    since_version: fc.integer({ min: 1, max: 99 }),
  }, { requiredKeys: ["flag"] }),
);

const actionStatus = fc.constantFrom("Open", "Decision pending", "Implementation pending", "Completed", "Not Implemented");

const action = fc.record({
  id: plainId,
  description,
  owner: hostile,
  status: actionStatus,
  target_date: day,
  source_incident: hostile,
}, { requiredKeys: ["id", "description", "owner", "status", "target_date"] });

const chainParts = {
  id: plainId,
  failure_mode: hostile,
  effects: fc.record({ local: hostile, next_level: hostile, end: hostile }),
  causes: fc.array(cause, { minLength: 1, maxLength: 3 }),
  controls: fc.oneof(fc.constant([]), fc.array(control, { minLength: 1, maxLength: 2 })),
  ratings,
  priority,
  actions: fc.uniqueArray(action, { minLength: 1, maxLength: 3, selector: ({ id }) => id }),
  stale,
};

// The post-action ratings and their priority come together or not at all, as priority.ts writes them.
const chain = fc
  .record({
    parts: fc.record({ ...chainParts, trigger: hostileOrEmpty, source_incident: hostile }, { requiredKeys: ["id", "failure_mode", "effects", "causes", "controls", "ratings", "priority", "actions", "stale"] }),
    rerated: fc.oneof(fc.constant({}), fc.record({ post_ratings: ratings, post_priority: priority })),
    handoffReason: fc.option(hostile),
  })
  .map(({ parts, rerated, handoffReason }) => {
    const handoff = handoffReason === null ? {} : { handoff: { to: "threat-model", reason: handoffReason, adversary_cause: parts.causes[0].text } };
    return { ...parts, ...rerated, ...handoff };
  });

const element = fc.record({
  name: hostile,
  kind: fc.constantFrom("service", "datastore", "event_stream", "interface", "component"),
  boundary: fc.constantFrom("in_scope", "owned_outside", "third_party"),
  security_relevant: fc.boolean(),
});

const fn = fc.record({ statement: hostile, for_whom: hostile, conditions: fc.array(hostile, { maxLength: 3 }) });

/** Report addresses in the schema's grammar, the Markdown characters it allows included. */
const recordUrl = fc
  .string({ unit: fc.constantFrom(...ALPHANUMERIC, ".", "_", "~", "%", "/", "-"), maxLength: 12 })
  .map((path) => `https://reports.example.com/${path}`);

const TARGETS: Record<TrackerProvider, TrackerConfig> = {
  github: { provider: "github", project: "o/r", label: "failwise" },
  jira: jiraConfig,
};

/** Documents of one chain and one to three actions that the schema accepts,
 *  with a target of the given provider. Every optional part of an item, the
 *  record URL among them, is present in some and absent in others. */
export function drawnDocument(provider: TrackerProvider): fc.Arbitrary<DrawnDocument> {
  const meta = fc.record({ id: plainId, name: hostile, version: fc.integer({ min: 1, max: 99 }) });
  return fc.record({ meta, element, fn, chain, url: fc.option(recordUrl) }).map((drawn) => {
    const base = minimalDoc();
    const tracker = drawn.url === null ? TARGETS[provider] : { ...TARGETS[provider], record_url: drawn.url };
    const parts = {
      ...base,
      meta: { ...base.meta, ...drawn.meta, tracker },
      elements: [{ ...base.elements[0], ...drawn.element }],
      functions: [{ ...base.functions[0], ...drawn.fn }],
      chains: [{ ...base.chains[0], ...drawn.chain }],
    };
    // Each property holds the document against the schema before it uses it.
    const written = (word: (drawnText: string) => string): FmeaDocument => fill(parts, word) as FmeaDocument;
    return { doc: written((drawnText) => drawnText), twin: written(() => "x") };
  });
}

/** A document and the marked items its tracker lists, each id once. */
export interface PlanInput { doc: FmeaDocument; target: Target; marked: RemoteItem[] }

const PLAN_TARGET: Target = { provider: "github", host: "github.com", project: "o/r", label: "failwise", visibility: "private", write_gap_ms: 1000 };

const MOST_ITEMS = 8;
/** A link names an item up to this number: few enough that two actions often link to one item, and
 *  more than a short listing holds. */
const LINKED_ITEMS = 4;

/** The link to an item. Its key and its URL follow from its number, as they do in a tracker. */
const linkTo = (n: number): Link => ({ provider: "github", id: `I_${n}`, key: `o/r#${n}`, url: `https://github.com/o/r/issues/${n}` });

// An action id is unique only within its chain, so the ids of a few actions are often the same.
const plannedAction = fc
  .record({
    id: fc.oneof(fc.constantFrom("act-1", "act-2"), plainId),
    // The text hash collapses white space. The ends hold none, since the design does not say
    // whether the hash trims them.
    description: fc.tuple(plainId, fc.constantFrom("", " ", "  ", "\t\n"), plainId).map((parts) => parts.join("")),
    status: actionStatus,
    linked: fc.oneof({ weight: 3, arbitrary: fc.constant(null) }, { weight: 2, arbitrary: fc.integer({ min: 1, max: LINKED_ITEMS }) }),
  })
  .map(({ linked, ...parts }): Action => {
    const unlinked = { ...parts, owner: "team", target_date: "2026-11-01" };
    return linked === null ? unlinked : { ...unlinked, tracker: { ...linkTo(linked), linked: "2026-10-02" } };
  });

const plannedChain = fc.record({
  id: plainId,
  actions: fc.uniqueArray(plannedAction, { maxLength: 3, selector: ({ id }) => id }),
});

const plannedDoc = fc
  .record({ id: plainId, chains: fc.uniqueArray(plannedChain, { minLength: 1, maxLength: 3, selector: ({ id }) => id }) })
  .map(({ id, chains }): FmeaDocument => {
    const base = minimalDoc();
    return { ...base, meta: { ...base.meta, id, tracker: TARGETS.github }, chains: chains.map((parts) => ({ ...base.chains[0], ...parts })) };
  });

/** What a marker names: an action of the document, a chain that is gone, the same chain and action
 *  of another analysis, a key that is not three ids, or nothing. */
type Named = "action" | "gone" | "foreign" | "short" | "none";

/** What an item's marker is made from. `of` picks the action; `foreign` is another analysis's id, or
 *  null for one that begins with the document's own; `current` gives the marker the action's hash. */
interface DrawnMarker { named: Named; of: number; foreign: string | null; current: boolean }

const markerNaming = (named: fc.Arbitrary<Named>): fc.Arbitrary<DrawnMarker> =>
  fc.record({ named, of: fc.nat(8), foreign: fc.option(plainId, { freq: 2 }), current: fc.boolean() });

function keyOf(meta: string, chain: string, action: string, { named, foreign }: DrawnMarker): string {
  switch (named) {
    case "foreign": return `${foreign === null || foreign === meta ? `${meta}-2` : foreign}/${chain}/${action}`;
    case "gone": return `${meta}/gone/act-1`;
    case "short": return `${meta}/x`;
    default: return `${meta}/${chain}/${action}`;
  }
}

/** The item of a number. In a document without actions, every marker is about an action that is gone. */
function remoteItem({ meta, chains }: FmeaDocument, n: number, drawn: DrawnMarker): RemoteItem {
  const link = linkTo(n);
  if (drawn.named === "none") return { link, marker: null };
  const actions = chains.flatMap(({ id, actions: own }) => own.map((one) => ({ chain: id, action: one.id, description: one.description })));
  const named = actions[drawn.of % actions.length] ?? { chain: "gone", action: "act-1", description: "gone" };
  return { link, marker: { key: keyOf(meta.id, named.chain, named.action, drawn), text: drawn.current ? expectedHash(named.description) : "000000000000" } };
}

const anyMarker = markerNaming(fc.oneof(
  { weight: 2, arbitrary: fc.constant<Named>("action") },
  { weight: 1, arbitrary: fc.constantFrom<Named>("gone", "foreign", "short", "none") },
));

/** Documents of one to three chains with up to three actions each, over every
 *  status, linked, unlinked and two to one item; and listings that reach every
 *  outcome and every finding. */
export const planInput: fc.Arbitrary<PlanInput> = fc
  .tuple(plannedDoc, fc.array(anyMarker, { maxLength: MOST_ITEMS }))
  .map(([doc, markers]) => ({ doc, target: PLAN_TARGET, marked: markers.map((drawn, i) => remoteItem(doc, i + 1, drawn)) }));

/** The input of a plan, its listing in another order, and its listing with items of another
 *  analysis put among its own, which no action links to. */
export interface PlanVariants { input: PlanInput; permuted: RemoteItem[]; widened: RemoteItem[]; added: number }

/** Listings that the plan may not tell apart, but for the count of the added items. */
export const planVariants: fc.Arbitrary<PlanVariants> = planInput.chain((input) => fc
  .record({
    permuted: fc.shuffledSubarray(input.marked, { minLength: input.marked.length }),
    foreign: fc.array(fc.record({ at: fc.nat(MOST_ITEMS), drawn: markerNaming(fc.constant("foreign")) }), { maxLength: 3 }),
  })
  .map(({ permuted, foreign }) => {
    const widened = [...input.marked];
    foreign.forEach(({ at, drawn }, i) => { widened.splice(at, 0, remoteItem(input.doc, MOST_ITEMS + 1 + i, drawn)); });
    return { input, permuted, widened, added: foreign.length };
  }));
