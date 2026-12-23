// Generators of the text, the ids and the documents an analysis can hold. It
// draws no lone surrogate, no deep nesting and no text of great size (spec,
// sections 6 and 16).
//
// The invisible characters are written by number, so that a reader can see which ones are drawn.

import * as fc from "fast-check";
import { jiraConfig } from "../../skills/fmea-software/scripts/tracker-acli.ts";
import { minimalDoc } from "../../skills/fmea-software/scripts/test-helpers.ts";
import type { FmeaDocument, TrackerConfig, TrackerProvider } from "../../skills/fmea-software/scripts/lib/types.ts";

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

const action = fc.record({
  id: plainId,
  description,
  owner: hostile,
  status: fc.constantFrom("Open", "Decision pending", "Implementation pending", "Completed", "Not Implemented"),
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
