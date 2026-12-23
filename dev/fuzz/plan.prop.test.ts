// The plan, which matches a document's actions with the items its tracker lists: P11a and P11b.
import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import { checkSchema, loadSchema } from "../../skills/fmea-software/scripts/lib/schema.ts";
import { computePlan } from "../../skills/fmea-software/scripts/lib/tracker/plan.ts";
import { planInput, planVariants } from "./arb.ts";
import { expectedPlan, sortedFindings } from "./oracles.ts";
import { property } from "./property.ts";

const SCHEMA = loadSchema();

property("P11a every action has the outcome, and the plan the findings, that the tables give", planInput, ({ doc, target, marked }, reach) => {
  assert.deepEqual(checkSchema(doc, SCHEMA), []);
  const plan = computePlan(doc, target, marked);
  const expected = expectedPlan(doc, marked);
  const outcomes = plan.actions.map(({ key, outcome, text_changed }) => (text_changed === undefined ? { key, outcome } : { key, outcome, text_changed }));
  assert.deepEqual(outcomes, expected.actions, "the outcomes");
  assert.deepEqual(sortedFindings(plan.findings), expected.findings, "the findings");
  for (const { outcome } of expected.actions) reach(outcome);
  for (const { kind } of expected.findings) reach(kind);
}, { floors: {
  linked: 0.025, create: 0.025, adopt: 0.025, skip: 0.025, blocked: 0.025,
  duplicate: 0.025, orphan: 0.025, unmarked: 0.025, "link-mismatch": 0.025, "link-shared": 0.025,
} });

property("P11b the order of the listing and another analysis's items do not change the plan", planVariants, ({ input, permuted, widened, added }, reach) => {
  const { doc, target, marked } = input;
  const plan = computePlan(doc, target, marked);
  const { actions, counts, digest } = computePlan(doc, target, permuted);
  assert.deepEqual({ actions, counts, digest }, { actions: plan.actions, counts: plan.counts, digest: plan.digest }, "after a permutation");
  if (!isDeepStrictEqual(permuted, marked)) reach("moved entry");
  // The listing with the items and the one without them stand for adding and for removing alike.
  const { other_analyses: others } = plan.counts;
  assert.deepEqual(computePlan(doc, target, widened), { ...plan, counts: { ...plan.counts, other_analyses: others + added } }, "beside another analysis's items");
  if (added > 0) reach("another analysis's item");
}, { floors: { "moved entry": 0.1, "another analysis's item": 0.1 } });
