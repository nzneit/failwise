// The structural check of an update: lib/update-diff.ts driven directly, then update-check.ts through runCli.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { STALE_REASON_ORDER, diffUpdate } from "./lib/update-diff.ts";
import type { UpdateDiff } from "./lib/update-diff.ts";
import { legacyIssues } from "./lib/legacy.ts";
import { loadSchema } from "./lib/schema.ts";
import type { Cause, Chain, DependencyEdge, Flow, FmeaDocument, Fn, StaleReason } from "./lib/types.ts";
import { SKILL_ROOT, clone, edge, fixturePath, graphDoc, loadFixture, moveEdgesIntoBlocks, newElement, rating, runCli, withTempDir, writeJson } from "./test-helpers.ts";

const EMPTY: UpdateDiff = { edges: [], elements: [], functions: [], flows: [], reached: [], repointed: [], removedFlows: [], unmarked: [], removedLinks: [], orphans: [], changedProviders: [], order: [] };

/** The operating document, read to cross-check its precedence sentence against STALE_REASON_ORDER. */
const skill = readFileSync(join(SKILL_ROOT, "SKILL.md"), "utf8");

/** diffUpdate of `copy` against a clone of it that `edit` changes. */
function changed(copy: FmeaDocument, edit: (draft: FmeaDocument) => void): UpdateDiff {
  const draft = clone(copy);
  edit(draft);
  return diffUpdate(copy, draft);
}

function edgeDoc(): FmeaDocument {
  return graphDoc({ elements: ["a", "b", "c", "d"], edges: [edge("a", "b", "strong", { sla: "99.9%" }), edge("a", "c"), edge("a", "d", "weak", { limits: "10 rps" }), edge("b", "c")] });
}

test("diffUpdate diffs edges by from and to: changed per field, an absent sla against a present one, added in draft order, removed last", () => {
  const diff = changed(edgeDoc(), (d) => {
    d.dependencies = [edge("a", "b", "weak", { sla: "99.9%" }), edge("a", "c", "strong", { sla: "99.95%" }), edge("a", "d", "weak", { limits: "20 rps" }), edge("c", "d")];
  });
  assert.deepEqual(diff.edges, [
    { change: "changed", from: "a", to: "b", fields: ["strength"] },
    { change: "changed", from: "a", to: "c", fields: ["sla"] },
    { change: "changed", from: "a", to: "d", fields: ["limits"] },
    { change: "added", from: "c", to: "d", fields: [] },
    { change: "removed", from: "b", to: "c", fields: [] },
  ]);
});

test("diffUpdate finds no change in a draft equal to the copy, nor in edges carried forward in another order", () => {
  assert.deepEqual(diffUpdate(edgeDoc(), clone(edgeDoc())), EMPTY);
  assert.deepEqual(changed(edgeDoc(), (d) => { d.dependencies.reverse(); }), EMPTY);
});

test("diffUpdate: a boundary change reaches its element's own chains only, and lists their consumer as unmarked", () => {
  const copy = graphDoc({ elements: ["checkout", "pricing"], edges: [edge("checkout", "pricing", "weak")],
    chains: [["ch-1", "checkout"], ["ch-2", "pricing"], ["ch-3", "checkout"]], links: [["ch-3", "ch-2"]] });
  assert.deepEqual(changed(copy, (d) => { d.elements[1].boundary = "owned_outside"; }), {
    ...EMPTY,
    elements: [{ change: "changed", id: "pricing", fields: ["boundary"] }],
    reached: [{ chainId: "ch-2", index: 1, rule: "element pricing boundary changed", reason: "element-changed" }],
    unmarked: [{ chainId: "ch-3", rule: "link /chains/2/causes/0 into ch-2, a row this update marks" }],
    order: ["ch-2"],
  });
});

test("diffUpdate: an element change in two fields names both in its chains' rule, joined as the elements section joins them", () => {
  const copy = graphDoc({ elements: ["checkout", "pricing"], chains: [["ch-1", "checkout"], ["ch-2", "pricing"]] });
  assert.deepEqual(changed(copy, (d) => { d.elements[1].kind = "datastore"; d.elements[1].security_relevant = true; }), {
    ...EMPTY,
    elements: [{ change: "changed", id: "pricing", fields: ["kind", "security_relevant"] }],
    reached: [{ chainId: "ch-2", index: 1, rule: "element pricing kind, security_relevant changed", reason: "element-changed" }],
    order: ["ch-2"],
  });
});

test("diffUpdate: a re-parented consumer marks the provider's chains through the added edge, and its new chain is never reached", () => {
  const copy = graphDoc({ elements: ["checkout", "checkout.api", { id: "gw", boundary: "third_party" }], edges: [edge("checkout.api", "gw")],
    chains: [["ch-1", "gw"], ["ch-2", "checkout.api"]], links: [["ch-2", "ch-1"]] });
  const diff = changed(copy, (d) => {
    d.elements[1] = newElement("api");
    d.functions[1] = { ...d.functions[1], id: "fn-api", element: "api" };
    d.dependencies = [edge("api", "gw")];
    d.chains[1] = { ...d.chains[1], id: "ch-3", function: "fn-api" };
  });
  assert.deepEqual(diff, {
    ...EMPTY,
    edges: [{ change: "added", from: "api", to: "gw", fields: [] }, { change: "removed", from: "checkout.api", to: "gw", fields: [] }],
    elements: [{ change: "added", id: "api", fields: [] }, { change: "removed", id: "checkout.api", fields: [] }],
    functions: [{ change: "added", id: "fn-api", fields: [] }, { change: "removed", id: "fn-checkout.api", fields: [] }],
    reached: [{ chainId: "ch-1", index: 0, rule: "edge api to gw changed", reason: "element-changed" }],
    order: ["ch-1"],
  });
});

test("diffUpdate: a re-parented provider marks nothing, its new chain is never stale, and the link into its removed chain lists the new chain", () => {
  const copy = graphDoc({ elements: ["checkout", { id: "checkout.gw", boundary: "third_party" }], edges: [edge("checkout", "checkout.gw")],
    chains: [["ch-1", "checkout.gw"], ["ch-2", "checkout"]], links: [["ch-2", "ch-1"]] });
  const diff = changed(copy, (d) => {
    d.elements[1] = newElement("gw", { boundary: "third_party" });
    d.functions[1] = { ...d.functions[1], id: "fn-gw", element: "gw" };
    d.dependencies = [edge("checkout", "gw")];
    d.chains[0] = { ...d.chains[0], id: "ch-3", function: "fn-gw" };
  });
  assert.deepEqual(diff, {
    ...EMPTY,
    edges: [{ change: "added", from: "checkout", to: "gw", fields: [] }, { change: "removed", from: "checkout", to: "checkout.gw", fields: [] }],
    elements: [{ change: "added", id: "gw", fields: [] }, { change: "removed", id: "checkout.gw", fields: [] }],
    functions: [{ change: "added", id: "fn-gw", fields: [] }, { change: "removed", id: "fn-checkout.gw", fields: [] }],
    removedLinks: [{ chainId: "ch-2", index: 1, cause: 0, removed: "ch-1", candidates: ["ch-3"] }],
  });
});

test("diffUpdate: a link into a removed chain lists no candidate that reaches the consumer, directly or through another new chain", () => {
  const copy = graphDoc({ elements: ["checkout", { id: "checkout.gw", boundary: "third_party" }], edges: [edge("checkout", "checkout.gw")],
    chains: [["ch-1", "checkout.gw"], ["ch-2", "checkout"]], links: [["ch-2", "ch-1"]] });
  const diff = changed(copy, (d) => {
    d.elements[1] = newElement("gw", { boundary: "third_party" });
    d.functions[1] = { ...d.functions[1], id: "fn-gw", element: "gw" };
    d.dependencies = [edge("checkout", "gw")];
    const base = { ...d.chains[0], function: "fn-gw" };
    const linked = (id: string, into: string): Chain => ({ ...clone(base), id, causes: [{ ...clone(base.causes[0]), chain: into }] });
    d.chains[0] = { ...clone(base), id: "ch-4" };
    d.chains.push(linked("ch-5", "ch-2"), linked("ch-6", "ch-5"));
  });
  assert.deepEqual(diff.removedLinks, [{ chainId: "ch-2", index: 1, cause: 0, removed: "ch-1", candidates: ["ch-4"] }]);
});

test("diffUpdate: an edge change reaches the chains on to and the links into them from from, an ancestor of from and a descendant of from, and no further", () => {
  const copy = graphDoc({
    elements: ["shop", "shop.api", "shop.api.handler", "shop.store", { id: "gw", boundary: "third_party" }, "gw.auth"],
    edges: [edge("shop.api", "gw", "strong", { sla: "99.9%" })],
    chains: [["ch-1", "gw"], ["ch-2", "gw.auth"], ["ch-3", "shop.api"], ["ch-4", "shop"], ["ch-5", "shop.api.handler"], ["ch-6", "shop.store"], ["ch-7", "shop.api"]],
    links: [["ch-3", "ch-1"], ["ch-4", "ch-1"], ["ch-5", "ch-1"], ["ch-6", "ch-1"], ["ch-7", "ch-2"]],
  });
  assert.deepEqual(changed(copy, (d) => { d.dependencies[0].sla = "99.95%"; }), {
    ...EMPTY,
    edges: [{ change: "changed", from: "shop.api", to: "gw", fields: ["sla"] }],
    reached: [
      { chainId: "ch-1", index: 0, rule: "edge shop.api to gw changed", reason: "element-changed" },
      { chainId: "ch-3", index: 2, rule: "link /chains/2/causes/0 into ch-1 across edge shop.api to gw", reason: "element-changed" },
      { chainId: "ch-4", index: 3, rule: "link /chains/3/causes/0 into ch-1 across edge shop.api to gw", reason: "element-changed" },
      { chainId: "ch-5", index: 4, rule: "link /chains/4/causes/0 into ch-1 across edge shop.api to gw", reason: "element-changed" },
    ],
    unmarked: [
      { chainId: "ch-6", rule: "link /chains/5/causes/0 into ch-1, a row this update marks" },
      { chainId: "ch-7", rule: "link /chains/6/causes/0 into ch-2 on gw.auth, a descendant of gw" },
    ],
    order: ["ch-1", "ch-3", "ch-4", "ch-5"],
  });
});

test("diffUpdate: a re-rated provider marks no consumer, and the consumer's cause is listed with what changed", () => {
  const copy = graphDoc({ elements: ["checkout", { id: "gw", boundary: "third_party" }], edges: [edge("checkout", "gw")],
    chains: [["ch-1", "gw"], ["ch-2", "checkout"]], links: [["ch-2", "ch-1"]] });
  const diff = changed(copy, (d) => { d.chains[0].failure_mode = "times out"; d.chains[0].ratings.O = rating(5); });
  assert.deepEqual(diff, { ...EMPTY, changedProviders: [{ chainId: "ch-2", index: 1, cause: 0, provider: "ch-1", changed: ["failure_mode", "O"] }] });
});

test("diffUpdate orders the stale rows provider before consumer over a three-chain link path, ties by draft index", () => {
  const copy = graphDoc({ elements: ["a", "b", "c", "d"], chains: [["ch-c", "c"], ["ch-b", "b"], ["ch-a", "a"], ["ch-d", "d"]], links: [["ch-c", "ch-b"], ["ch-b", "ch-a"]] });
  const diff = changed(copy, (d) => {
    d.meta.version = 2;
    for (const c of d.chains) c.stale = { flag: true, reason: "function-changed", since_version: 2 };
  });
  assert.deepEqual(diff.reached, []);
  assert.deepEqual(diff.order, ["ch-a", "ch-b", "ch-c", "ch-d"]);
});

test("diffUpdate lists each outside element that is the to of no edge with what left it so, and the re-run after a confirmed removal lists the next", () => {
  const copy = graphDoc({ elements: ["checkout", { id: "platform", boundary: "owned_outside" }, { id: "vendor", boundary: "third_party" }, "checkout.cache", { id: "legacy", boundary: "third_party" }],
    edges: [edge("checkout", "platform"), edge("platform", "vendor")] });
  const first = clone(copy);
  first.dependencies = [edge("platform", "vendor")];
  first.elements[3].boundary = "owned_outside";
  first.elements.push(newElement("ext", { boundary: "third_party" }));
  const tail = [
    { element: "checkout.cache", why: "its boundary changed to owned_outside and no edge names it" },
    { element: "legacy", why: "it had no consumer in the stored copy either" },
    { element: "ext", why: "it is added with no consumer" },
  ];
  assert.deepEqual(diffUpdate(copy, first).orphans, [{ element: "platform", why: "its last edge, from checkout, was removed" }, ...tail]);
  const second = clone(first);
  second.elements = second.elements.filter((e) => e.id !== "platform");
  second.functions = second.functions.filter((f) => f.element !== "platform");
  second.dependencies = [];
  assert.deepEqual(diffUpdate(copy, second).orphans, [{ element: "vendor", why: "its last edge, from platform, went with removed element platform" }, ...tail]);
});

test("diffUpdate: a removed codebase and a cleared or relabelled element mark nothing", () => {
  const copy = graphDoc({ elements: [{ id: "checkout", codebase: "checkout" }, { id: "checkout.auth", codebase: "auth" }], chains: [["ch-1", "checkout.auth"]] });
  copy.meta.codebases = [{ id: "checkout", name: "Checkout", repo: "acme/checkout" }, { id: "auth", name: "Auth", repo: "acme/auth" }];
  assert.deepEqual(changed(copy, (d) => {
    d.meta.codebases = [{ id: "checkout", name: "Checkout", repo: "acme/checkout" }];
    delete d.elements[1].codebase;
    d.elements[1].name = "Auth library";
  }), EMPTY);
});

test("diffUpdate: a chain-named flow's users change reaches its chain as flow-changed and marks nothing else", () => {
  const copy = flowDoc();
  const seen = changed(copy, (d) => { flowOf(d, "flow-1").users = { population: "internal only: operators" }; });
  assert.deepEqual(seen.reached.map((r) => [r.chainId, r.rule, r.reason]), [["ch-1", "flow flow-1 changed users", "flow-changed"]]);
  assert.deepEqual(seen.flows, [{ change: "changed", id: "flow-1", fields: ["users"] }]);
});

test("diffUpdate: a chain's flows set change reaches it as flow-changed, and a name or a tier change marks nothing", () => {
  const copy = flowDoc();
  const repointed = changed(copy, (d) => { chainOf(d, "ch-1").flows = ["flow-2"]; });
  assert.deepEqual(repointed.reached.map((r) => [r.chainId, r.rule, r.reason]), [["ch-1", "chain ch-1 names flow-2 in place of flow-1", "flow-changed"]]);
  assert.deepEqual(repointed.repointed, [{ chainId: "ch-1", index: 0, from: ["flow-1"], to: ["flow-2"] }]);
  assert.deepEqual(changed(copy, (d) => { flowOf(d, "flow-1").name = "Checkout submission again"; flowOf(d, "flow-1").value_priority = "Low"; }).reached, []);
});

/** flowDoc with flow-1's `steps` and, where given, its `steps_partial`; ch-1 names flow-1 and is on fn-checkout. */
function stepsDoc(steps: string[], partial?: boolean): FmeaDocument {
  const doc = flowDoc();
  setSteps(flowOf(doc, "flow-1"), steps, partial);
  return doc;
}

/** Sets a flow's `steps`, and its `steps_partial`, or removes the flag where none is given. */
function setSteps(f: Flow, steps: string[], partial: boolean | undefined): void {
  f.steps = steps;
  if (partial === undefined) delete f.steps_partial;
  else f.steps_partial = partial;
}

/** The reaches of a draft of `copy` whose flow-1 takes `steps` and `partial`, as chain, rule and reason. */
function stepsReach(copy: FmeaDocument, steps: string[], partial: boolean | undefined): [string, string, StaleReason][] {
  return changed(copy, (d) => setSteps(flowOf(d, "flow-1"), steps, partial)).reached.map((r) => [r.chainId, r.rule, r.reason]);
}

test("diffUpdate: a steps or steps_partial change that moves the chain's function into a partial prefix, or completes the steps, reaches it as flow-changed", () => {
  // The prefix fn-pay leaves out ch-1's fn-checkout, so the partial-prefix rule of scales-software.md reads the flow as subset.
  const copy = stepsDoc(["fn-pay"], true);
  assert.deepEqual(stepsReach(copy, ["fn-pay", "fn-checkout"], true), [["ch-1", "flow flow-1 changed steps, so its recorded steps are no longer a prefix without fn-checkout", "flow-changed"]]);
  assert.deepEqual(stepsReach(copy, ["fn-pay"], undefined), [["ch-1", "flow flow-1 changed steps_partial, so its recorded steps are no longer a prefix without fn-checkout", "flow-changed"]]);
  assert.deepEqual(stepsReach(copy, ["fn-pay", "fn-checkout"], false), [["ch-1", "flow flow-1 changed steps, steps_partial, so its recorded steps are no longer a prefix without fn-checkout", "flow-changed"]]);
});

test("diffUpdate: a steps or steps_partial change that moves the chain's function out of a partial prefix reaches it as flow-changed", () => {
  assert.deepEqual(stepsReach(stepsDoc(["fn-checkout"], true), ["fn-pay"], true), [["ch-1", "flow flow-1 changed steps, so its recorded steps are now a prefix without fn-checkout", "flow-changed"]]);
  assert.deepEqual(stepsReach(stepsDoc(["fn-pay"]), ["fn-pay"], true), [["ch-1", "flow flow-1 changed steps_partial, so its recorded steps are now a prefix without fn-checkout", "flow-changed"]]);
  assert.deepEqual(stepsReach(stepsDoc(["fn-checkout"]), [], true), [["ch-1", "flow flow-1 changed steps, steps_partial, so its recorded steps are now a prefix without fn-checkout", "flow-changed"]]);
});

test("diffUpdate: a steps or steps_partial change that moves no function into or out of a partial prefix reports the change and marks nothing", () => {
  const cases: [FmeaDocument, string[], boolean | undefined, string][] = [
    [stepsDoc(["fn-pay"], true), ["fn-pay", "fn-ship"], true, "steps"], // still a prefix without fn-checkout
    [stepsDoc(["fn-checkout"], true), ["fn-checkout", "fn-pay"], true, "steps"], // the prefix keeps fn-checkout
    [stepsDoc(["fn-checkout"], true), ["fn-checkout"], undefined, "steps_partial"], // complete steps that keep fn-checkout
    [stepsDoc(["fn-checkout"]), ["fn-pay"], undefined, "steps"], // complete steps without fn-checkout are no prefix
  ];
  for (const [copy, steps, partial, field] of cases) {
    const diff = changed(copy, (d) => setSteps(flowOf(d, "flow-1"), steps, partial));
    assert.deepEqual(diff.flows, [{ change: "changed", id: "flow-1", fields: [field] }]);
    assert.deepEqual(diff.reached, [], `${field} to ${steps.join(", ")}`);
  }
});

test("diffUpdate: the partial-prefix reach reads each naming chain's own function", () => {
  const copy = graphDoc({ elements: ["checkout", "pay"], chains: [["ch-1", "checkout"], ["ch-2", "pay"]] });
  copy.flows = [{ ...flow("flow-1"), steps: ["fn-checkout"], steps_partial: true }];
  chainOf(copy, "ch-1").flows = ["flow-1"];
  chainOf(copy, "ch-2").flows = ["flow-1"];
  const seen = changed(copy, (d) => { flowOf(d, "flow-1").steps = ["fn-checkout", "fn-pay"]; });
  assert.deepEqual(seen.reached.map((r) => [r.chainId, r.rule]), [["ch-2", "flow flow-1 changed steps, so its recorded steps are no longer a prefix without fn-pay"]]);
});

function flowOf(doc: FmeaDocument, id: string): Flow {
  const f = doc.flows?.find((x) => x.id === id);
  assert.ok(f, `no flow ${id}`);
  return f;
}

/** A bare flow: the id, its name and the tier the schema requires, no users and no sources. */
function flow(id: string): Flow {
  return { id, name: id, value_priority: "High" };
}

/** ch-1 on checkout names flow-1; flow-2 is named by no chain. */
function flowDoc(): FmeaDocument {
  const doc = graphDoc({ elements: ["checkout"], chains: [["ch-1", "checkout"]] });
  doc.flows = [flow("flow-1"), flow("flow-2")];
  chainOf(doc, "ch-1").flows = ["flow-1"];
  return doc;
}

test("update-check.ts prints the flows section, calls a name change informational, and counts the chain re-points", () => {
  const copy = flowDoc();
  const renamedDraft = clone(copy);
  flowOf(renamedDraft, "flow-1").name = "Checkout submission again";
  const renamed = runCheck(copy, renamedDraft);
  assert.equal(renamed.status, 0, renamed.stderr);
  assert.ok(renamed.stdout.includes("flows:\n  changed flow-1: name\n"), renamed.stdout);
  assert.ok(renamed.stdout.includes("stale:\n  none"), "a name change marks nothing stale");
  const repointedDraft = clone(copy);
  chainOf(repointedDraft, "ch-1").flows = ["flow-2"];
  const repointed = runCheck(copy, repointedDraft);
  assert.ok(repointed.stdout.includes("chains re-pointed:\n  ch-1: flow-1 to flow-2\n"), repointed.stdout);
  // The counts line ends with the last count, so match its tail rather than a substring with a trailing comma.
  assert.ok(/update-check: [^\n]*, 1 chain re-pointed\n$/.test(repointed.stdout), repointed.stdout);
});

test("update-check.ts prints none for the empty side of a re-point, in the chains re-pointed line, the stale rule and the --check refusal", () => {
  const unnamed = groundedFlowDoc();
  delete chainOf(unnamed, "ch-1").flows;
  const firstNaming = bumped(unnamed);
  chainOf(firstNaming, "ch-1").flows = ["flow-1"];
  const named = groundedFlowDoc();
  const unnaming = bumped(named);
  chainOf(unnaming, "ch-1").flows = [];
  chainOf(unnaming, "ch-1").stale = { flag: true, reason: "control-removed", since_version: unnaming.meta.version };
  for (const [copy, draft, line, rule, refusal] of [
    [unnamed, firstNaming, "ch-1: none to flow-1", "chain ch-1 names flow-1 in place of none", "stale-missing: chain ch-1 is reached by chain ch-1 names flow-1 in place of none but its stale.flag is false at /chains/0/stale/flag"],
    [named, unnaming, "ch-1: flow-1 to none", "chain ch-1 names none in place of flow-1", "stale-reason: chain ch-1 is reached by chain ch-1 names none in place of flow-1 but its stale.reason is control-removed at /chains/0/stale/reason"],
  ] as const) {
    const r = runCheck(copy, draft, "--check");
    assert.equal(r.status, 2, r.stdout);
    assert.ok(r.stdout.includes(`chains re-pointed:\n  ${line}\n`), r.stdout);
    assert.ok(r.stdout.includes(`stale:\n  ch-1: ${rule}\n`), r.stdout);
    assert.ok(r.stderr.split("\n").includes(`error UPDATE_MISMATCH: ${refusal}`), r.stderr);
  }
});

test("a removed flow a chain still names is refused and listed with the flows to re-point to", () => {
  const copy = flowDoc();
  const draft = bumped(copy);
  draft.flows = draft.flows!.filter((f) => f.id !== "flow-1");
  const r = runCheck(copy, draft, "--check");
  assert.equal(r.status, 2, r.stdout);
  assert.ok(r.stdout.includes("flows removed:\n  flow-1: named by ch-1; repoint to flow-2, or drop\n"), r.stdout);
  assert.match(r.stderr, /^error UPDATE_MISMATCH: removed-flow-still-named: chain ch-1 names flow-1, which this update removes at \/chains\/0\/flows\/0$/m);
});

test("a chain-named flow with no non-catalog source is refused by the same guard", () => {
  const copy = flowDoc();
  const draft = bumped(copy);
  flowOf(draft, "flow-1").sources = [{ kind: "catalog", ref: "cat-service-01" }];
  const r = runCheck(copy, draft, "--check");
  assert.equal(r.status, 2, r.stdout);
  assert.match(r.stderr, /^error UPDATE_MISMATCH: flow-sources-lost: flow flow-1 is named by chain ch-1 and has no source whose kind is not catalog at \/flows\/0\/sources$/m);
});

test("flow-sources-lost gives one line per flow, at the first chain naming it, and lists every chain that names it", () => {
  const copy = graphDoc({ elements: ["checkout"], chains: [["ch-1", "checkout"], ["ch-2", "checkout"]] });
  copy.flows = [flow("flow-1"), flow("flow-2")];
  chainOf(copy, "ch-1").flows = ["flow-1"];
  chainOf(copy, "ch-2").flows = ["flow-2", "flow-1"];
  const draft = bumped(copy);
  flowOf(draft, "flow-1").sources = [{ kind: "catalog", ref: "cat-service-01" }];
  const r = runCheck(copy, draft, "--check");
  assert.equal(r.status, 2, r.stdout);
  assert.deepEqual(r.stderr.split("\n").filter((l) => l.includes("flow-sources-lost")), [
    "error UPDATE_MISMATCH: flow-sources-lost: flow flow-1 is named by chains ch-1, ch-2 and has no source whose kind is not catalog at /flows/0/sources",
    "error UPDATE_MISMATCH: flow-sources-lost: flow flow-2 is named by chain ch-2 and has no source whose kind is not catalog at /flows/1/sources",
  ]);
});

test("a removed flow no chain names is reported and marks nothing stale", () => {
  const copy = flowDoc();
  const draft = clone(copy);
  draft.flows = draft.flows!.filter((f) => f.id !== "flow-2");
  const r = runCheck(copy, draft);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.stdout.includes("flows removed:\n  flow-2: named by no chain\n"), r.stdout);
  assert.ok(r.stdout.includes("stale:\n  none"), r.stdout);
});

test("STALE_REASON_ORDER is the schema's stale reason enum, in order", () => {
  const declared = (((loadSchema().$defs as Record<string, Record<string, unknown>>).stale as Record<string, Record<string, unknown>>).properties.reason as { enum: StaleReason[] }).enum;
  assert.deepEqual([...STALE_REASON_ORDER], declared);
});

test("SKILL.md's precedence sentence names the stale reasons in STALE_REASON_ORDER's order", () => {
  const line = skill.split("\n").find((l) => l.includes("the order of the stale reason set v2"));
  assert.ok(line, "SKILL.md states the precedence order");
  const named = [...line.matchAll(/`([a-z-]+)`/g)].map((m) => m[1]).filter((x) => (STALE_REASON_ORDER as readonly string[]).includes(x));
  assert.deepEqual(named, [...STALE_REASON_ORDER]);
});

/** flowDoc with flow-1 grounded in a non-catalog source, so a --check of a users change cannot also trip flow-sources-lost. */
function groundedFlowDoc(): FmeaDocument {
  const doc = flowDoc();
  flowOf(doc, "flow-1").sources = [{ kind: "document", ref: "flow notes" }];
  return doc;
}

test("stale-reason: a row reached by a flow change accepts flow-changed only, and refuses every reason above it and below it", () => {
  for (const [reason, status] of [["element-changed", 2], ["function-changed", 2], ["flow-changed", 0], ["control-removed", 2], ["scales-version", 2]] as const) {
    const copy = groundedFlowDoc();
    const draft = bumped(copy);
    chainOf(draft, "ch-1").stale = { flag: true, reason, since_version: draft.meta.version };
    flowOf(draft, "flow-1").users = { population: "internal only: operators" };
    const r = runCheck(copy, draft, "--check");
    assert.equal(r.status, status, reason);
    assert.equal(r.stderr.startsWith("error UPDATE_MISMATCH: stale-reason: chain ch-1 is reached by flow flow-1 changed users"), status === 2, `${reason}: ${r.stderr}`);
  }
});

test("stale-reason: a row reached by both an element change and a flow change keeps element-changed, and stating it is accepted", () => {
  const copy = groundedFlowDoc();
  const draft = bumped(copy);
  draft.elements[0].kind = "datastore";
  flowOf(draft, "flow-1").users = { population: "internal only: operators" };
  chainOf(draft, "ch-1").stale = { flag: true, reason: "element-changed", since_version: draft.meta.version };
  assert.deepEqual(diffUpdate(copy, draft).reached.map((r) => [r.chainId, r.reason]), [["ch-1", "element-changed"]]);
  assert.equal(runCheck(copy, draft, "--check").status, 0);
});

test("stale-reason: a row reached by an element change still refuses function-changed alone", () => {
  const copy = storedCopy();
  const draft = goodDraft(copy);
  chainOf(draft, "ch-1").stale = { flag: true, reason: "function-changed", since_version: draft.meta.version };
  const r = runCheck(copy, draft, "--check");
  assert.equal(r.status, 2, r.stdout);
  assert.match(r.stderr, /^error UPDATE_MISMATCH: stale-reason: chain ch-1 is reached by edge checkout to gw changed but its stale.reason is function-changed at \/chains\/0\/stale\/reason$/m);
});

test("update-check.ts --check refuses a row the partial-prefix reach leaves unflagged, in both directions, and accepts it flagged flow-changed", () => {
  for (const [before, after, partial, rule] of [
    [["fn-pay"], ["fn-pay", "fn-checkout"], true, "flow flow-1 changed steps, so its recorded steps are no longer a prefix without fn-checkout"],
    [["fn-checkout"], ["fn-pay"], true, "flow flow-1 changed steps, so its recorded steps are now a prefix without fn-checkout"],
  ] as const) {
    const copy = groundedFlowDoc();
    setSteps(flowOf(copy, "flow-1"), [...before], partial);
    const draft = bumped(copy);
    setSteps(flowOf(draft, "flow-1"), [...after], partial);
    const unflagged = runCheck(copy, draft, "--check");
    assert.equal(unflagged.status, 2, unflagged.stdout);
    assert.ok(unflagged.stdout.includes(`stale:\n  ch-1: ${rule}\n`), unflagged.stdout);
    assert.ok(unflagged.stderr.split("\n").includes(`error UPDATE_MISMATCH: stale-missing: chain ch-1 is reached by ${rule} but its stale.flag is false at /chains/0/stale/flag`), unflagged.stderr);
    chainOf(draft, "ch-1").stale = { flag: true, reason: "flow-changed", since_version: draft.meta.version };
    const flagged = runCheck(copy, draft, "--check");
    assert.equal(flagged.status, 0, flagged.stderr);
  }
});

test("update-check.ts: a flow's users.review change is reported as users.review and marks nothing stale", () => {
  const copy = groundedFlowDoc();
  flowOf(copy, "flow-1").users = { population: "internal only: operators" };
  const draft = clone(copy);
  flowOf(draft, "flow-1").users = { population: "internal only: operators", review: { status: "provisional" } };
  assert.deepEqual(diffUpdate(copy, draft).flows, [{ change: "changed", id: "flow-1", fields: ["users.review"] }]);
  assert.deepEqual(diffUpdate(copy, draft).reached, []);
  const r = runCheck(copy, draft);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.stdout.includes("flows:\n  changed flow-1: users.review\n"), r.stdout);
  assert.ok(r.stdout.includes("stale:\n  none"), r.stdout);
});

function functionOf(doc: FmeaDocument, id: string): Fn {
  const f = doc.functions.find((x) => x.id === id);
  assert.ok(f, `no function ${id}`);
  return f;
}

/** checkout and pricing, each with its own function; ch-1 on checkout, ch-2 on pricing. */
function fnDoc(): FmeaDocument {
  const doc = graphDoc({ elements: ["checkout", "pricing"], chains: [["ch-1", "checkout"], ["ch-2", "pricing"]] });
  functionOf(doc, "fn-checkout").conditions = ["under promotion traffic", "for a signed-in shopper"];
  return doc;
}

/** The reaches of a diff as chain, rule and reason. */
function reachOf(diff: UpdateDiff): [string, string, StaleReason][] {
  return diff.reached.map((r) => [r.chainId, r.rule, r.reason]);
}

test("diffUpdate: a statement, conditions or for_whom change reaches the function's chains as function-changed and marks no consumer", () => {
  const copy = graphDoc({ elements: ["checkout", { id: "gw", boundary: "third_party" }], edges: [edge("checkout", "gw")],
    chains: [["ch-1", "gw"], ["ch-2", "checkout"]], links: [["ch-2", "ch-1"]] });
  const diff = changed(copy, (d) => { functionOf(d, "fn-gw").statement = "authorize a card"; functionOf(d, "fn-gw").for_whom = "checkout"; });
  assert.deepEqual(diff, {
    ...EMPTY,
    functions: [{ change: "changed", id: "fn-gw", fields: ["statement", "for_whom"] }],
    reached: [{ chainId: "ch-1", index: 0, rule: "function fn-gw statement, for_whom changed", reason: "function-changed" }],
    unmarked: [{ chainId: "ch-2", rule: "link /chains/1/causes/0 into ch-1, a row this update marks" }],
    order: ["ch-1"],
  });
  assert.deepEqual(reachOf(changed(fnDoc(), (d) => { functionOf(d, "fn-checkout").conditions.push("during a failover"); })),
    [["ch-1", "function fn-checkout conditions changed", "function-changed"]]);
});

test("diffUpdate: a function edit to whitespace only, reordered conditions or a repeated condition is no change (E7)", () => {
  const diff = changed(fnDoc(), (d) => {
    const f = functionOf(d, "fn-checkout");
    f.statement = `  ${f.statement.replace(" ", "\n  ")} `;
    f.for_whom = `${f.for_whom}\t`;
    f.conditions = ["for a  signed-in shopper ", "under promotion traffic", "under promotion traffic"];
  });
  assert.deepEqual(diff, EMPTY);
});

test("diffUpdate: conditions compare as a set of whole entries, so one entry is not two entries that join to it", () => {
  const copy = fnDoc();
  functionOf(copy, "fn-checkout").conditions = [`a${String.fromCharCode(0)}b`];
  const diff = changed(copy, (d) => { functionOf(d, "fn-checkout").conditions = ["a", "b"]; });
  assert.deepEqual(diff.functions, [{ change: "changed", id: "fn-checkout", fields: ["conditions"] }]);
});

test("diffUpdate: a function added or removed is listed and marks nothing, and a rename is a removal and an addition", () => {
  const added = changed(fnDoc(), (d) => { d.functions.push({ id: "fn-quote", element: "pricing", statement: "quote a cart", conditions: [], for_whom: "checkout" }); });
  assert.deepEqual(added, { ...EMPTY, functions: [{ change: "added", id: "fn-quote", fields: [] }] });
  const copy = fnDoc();
  copy.functions.push({ id: "fn-quote", element: "pricing", statement: "quote a cart", conditions: [], for_whom: "checkout" });
  assert.deepEqual(changed(copy, (d) => { d.functions.pop(); }), { ...EMPTY, functions: [{ change: "removed", id: "fn-quote", fields: [] }] });
  const renamed = changed(fnDoc(), (d) => { functionOf(d, "fn-pricing").id = "fn-price"; chainOf(d, "ch-2").function = "fn-price"; });
  assert.deepEqual(renamed.functions, [{ change: "added", id: "fn-price", fields: [] }, { change: "removed", id: "fn-pricing", fields: [] }]);
  assert.deepEqual(reachOf(renamed), [["ch-2", "chain ch-2 is on fn-price in place of fn-pricing", "function-changed"]]);
});

test("diffUpdate: a chain re-pointed to another function on the same element reaches it as function-changed", () => {
  const copy = fnDoc();
  copy.functions.push({ id: "fn-checkout-2", element: "checkout", statement: "confirm an order", conditions: [], for_whom: "shoppers" });
  const diff = changed(copy, (d) => { chainOf(d, "ch-1").function = "fn-checkout-2"; });
  assert.deepEqual(diff, { ...EMPTY, reached: [{ chainId: "ch-1", index: 0, rule: "chain ch-1 is on fn-checkout-2 in place of fn-checkout", reason: "function-changed" }], order: ["ch-1"] });
});

test("diffUpdate: a function moved to another element the draft keeps reaches its chains as element-changed, and so does a chain re-pointed to another element's function (E1)", () => {
  const moved = changed(fnDoc(), (d) => { functionOf(d, "fn-pricing").element = "checkout"; });
  assert.deepEqual(moved, { ...EMPTY, reached: [{ chainId: "ch-2", index: 1, rule: "chain ch-2 is on element checkout in place of pricing", reason: "element-changed" }], order: ["ch-2"] });
  const repointed = changed(fnDoc(), (d) => { chainOf(d, "ch-2").function = "fn-checkout"; });
  assert.deepEqual(reachOf(repointed), [["ch-2", "chain ch-2 is on element checkout in place of pricing", "element-changed"]]);
  const both = changed(fnDoc(), (d) => { functionOf(d, "fn-pricing").element = "checkout"; functionOf(d, "fn-pricing").statement = "quote a cart"; });
  assert.deepEqual(reachOf(both), [["ch-2", "chain ch-2 is on element checkout in place of pricing", "element-changed"]]);
});

test("diffUpdate: a re-parent that keeps the function's and the chain's ids reaches nothing (E8)", () => {
  const copy = graphDoc({ elements: ["checkout", "checkout.auth"], chains: [["ch-1", "checkout.auth"]] });
  const diff = changed(copy, (d) => { d.elements[1] = newElement("auth"); functionOf(d, "fn-checkout.auth").element = "auth"; });
  assert.deepEqual(diff, { ...EMPTY, elements: [{ change: "added", id: "auth", fields: [] }, { change: "removed", id: "checkout.auth", fields: [] }] });
  const draft = bumped(copy);
  draft.elements[1] = newElement("auth");
  functionOf(draft, "fn-checkout.auth").element = "auth";
  const r = runCheck(copy, draft, "--check");
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.stdout.includes(NONE("functions") + NONE("flows")), r.stdout);
  assert.ok(r.stdout.includes(NONE("stale")), r.stdout);
});

test("diffUpdate: precedence over a function change, element-changed above it and flow-changed below it", () => {
  const copy = fnDoc();
  copy.flows = [flow("flow-1")];
  chainOf(copy, "ch-1").flows = ["flow-1"];
  const withElement = changed(copy, (d) => { d.elements[0].kind = "datastore"; functionOf(d, "fn-checkout").statement = "take an order"; });
  assert.deepEqual(reachOf(withElement), [["ch-1", "element checkout kind changed", "element-changed"]]);
  const withFlow = changed(copy, (d) => { flowOf(d, "flow-1").users = { population: "internal only: operators" }; functionOf(d, "fn-checkout").statement = "take an order"; });
  assert.deepEqual(reachOf(withFlow), [["ch-1", "function fn-checkout statement changed", "function-changed"]]);
});

test("update-check.ts prints the functions section after elements and counts the function changes after the element changes", () => {
  const copy = fnDoc();
  copy.functions.push({ id: "fn-old", element: "pricing", statement: "quote a cart", conditions: [], for_whom: "checkout" });
  const draft = clone(copy);
  functionOf(draft, "fn-checkout").statement = "take an order";
  draft.functions = draft.functions.filter((f) => f.id !== "fn-old");
  draft.functions.push({ id: "fn-new", element: "pricing", statement: "quote a cart", conditions: [], for_whom: "checkout" });
  const r = runCheck(copy, draft);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.stdout.includes(NONE("elements") + "functions:\n  changed fn-checkout: statement\n  added fn-new\n  removed fn-old\n" + NONE("flows")), r.stdout);
  assert.ok(r.stdout.includes("stale:\n  ch-1: function fn-checkout statement changed\n"), r.stdout);
  assert.ok(r.stdout.endsWith("\nupdate-check: 0 edge changes, 0 element changes, 3 function changes, 1 stale row, 0 unmarked rows, 0 links into removed chains, 0 outside elements with no consumer, 0 flow changes, 0 chains re-pointed\n"), r.stdout);
});

test("update-check.ts --check accepts element-changed on a row whose function moved to another kept element, and refuses function-changed there (E1)", () => {
  const copy = fnDoc();
  const draft = bumped(copy);
  functionOf(draft, "fn-pricing").element = "checkout";
  chainOf(draft, "ch-2").stale = { flag: true, reason: "element-changed", since_version: 2 };
  const ok = runCheck(copy, draft, "--check");
  assert.equal(ok.status, 0, ok.stderr);
  assert.ok(ok.stdout.includes("stale:\n  ch-2: chain ch-2 is on element checkout in place of pricing\n"), ok.stdout);
  chainOf(draft, "ch-2").stale.reason = "function-changed";
  const refused = runCheck(copy, draft, "--check");
  assert.equal(refused.status, 2, refused.stdout);
  assert.equal(refused.stderr, "error UPDATE_MISMATCH: stale-reason: chain ch-2 is reached by chain ch-2 is on element checkout in place of pricing but its stale.reason is function-changed at /chains/1/stale/reason\n");
});

test("stale-reason: a row reached by a flow change that states function-changed is refused, naming its function as unchanged", () => {
  const copy = groundedFlowDoc();
  const draft = bumped(copy);
  flowOf(draft, "flow-1").users = { population: "internal only: operators" };
  chainOf(draft, "ch-1").stale = { flag: true, reason: "function-changed", since_version: 2 };
  const r = runCheck(copy, draft, "--check");
  assert.equal(r.status, 2, r.stdout);
  assert.equal(r.stderr, "error UPDATE_MISMATCH: stale-reason: chain ch-1 is reached by flow flow-1 changed users but its stale.reason is function-changed: function fn-checkout is unchanged in the draft at /chains/0/stale/reason\n");
});

test("stale-reason: a row the stored copy flags with a reason above the reach must keep that reason, and one flagged below it takes the reach", () => {
  for (const [kept, stated, status] of [
    ["function-changed", "function-changed", 0], ["function-changed", "flow-changed", 2], ["function-changed", "element-changed", 2],
    ["control-removed", "flow-changed", 0], ["control-removed", "control-removed", 2],
  ] as const) {
    const copy = groundedFlowDoc();
    chainOf(copy, "ch-1").stale = { flag: true, reason: kept, since_version: 1 };
    const draft = bumped(copy);
    flowOf(draft, "flow-1").users = { population: "internal only: operators" };
    chainOf(draft, "ch-1").stale = { flag: true, reason: stated, since_version: 1 };
    const r = runCheck(copy, draft, "--check");
    assert.equal(r.status, status, `${kept} kept, ${stated} stated: ${r.stderr}`);
  }
  const copy = groundedFlowDoc();
  chainOf(copy, "ch-1").stale = { flag: true, reason: "function-changed", since_version: 1 };
  const draft = bumped(copy);
  flowOf(draft, "flow-1").users = { population: "internal only: operators" };
  chainOf(draft, "ch-1").stale = { flag: true, reason: "flow-changed", since_version: 1 };
  assert.equal(runCheck(copy, draft, "--check").stderr,
    "error UPDATE_MISMATCH: stale-reason: chain ch-1 is reached by flow flow-1 changed users but its stale.reason is flow-changed where the stored copy records function-changed at /chains/0/stale/reason\n");
});

test("diffUpdate: a function moved to an element added in this update, its old element kept, reaches its chains as element-changed", () => {
  const diff = changed(fnDoc(), (d) => { d.elements.push(newElement("pricing.cache", { kind: "datastore" })); functionOf(d, "fn-pricing").element = "pricing.cache"; });
  assert.deepEqual(diff, {
    ...EMPTY,
    elements: [{ change: "added", id: "pricing.cache", fields: [] }],
    reached: [{ chainId: "ch-2", index: 1, rule: "chain ch-2 is on element pricing.cache in place of pricing", reason: "element-changed" }],
    order: ["ch-2"],
  });
});

test("update-check.ts --check accepts element-changed on a row moved to an added element, and refuses the row unflagged with stale-missing", () => {
  const copy = fnDoc();
  const draft = bumped(copy);
  draft.elements.push(newElement("pricing.cache", { kind: "datastore" }));
  functionOf(draft, "fn-pricing").element = "pricing.cache";
  const unflagged = runCheck(copy, draft, "--check");
  assert.equal(unflagged.status, 2, unflagged.stdout);
  assert.equal(unflagged.stderr, "error UPDATE_MISMATCH: stale-missing: chain ch-2 is reached by chain ch-2 is on element pricing.cache in place of pricing but its stale.flag is false at /chains/1/stale/flag\n");
  chainOf(draft, "ch-2").stale = { flag: true, reason: "element-changed", since_version: 2 };
  const flagged = runCheck(copy, draft, "--check");
  assert.equal(flagged.status, 0, flagged.stderr);
});

test("diffUpdate: a chain new in this update on a changed function is not reached", () => {
  const diff = changed(fnDoc(), (d) => {
    functionOf(d, "fn-checkout").statement = "take an order";
    d.chains.push({ ...clone(chainOf(d, "ch-1")), id: "ch-3" });
  });
  assert.deepEqual(reachOf(diff), [["ch-1", "function fn-checkout statement changed", "function-changed"]]);
});

test("stale-reason: a row reached by a flow change that states element-changed is refused, naming its element as unchanged", () => {
  const copy = groundedFlowDoc();
  const draft = bumped(copy);
  flowOf(draft, "flow-1").users = { population: "internal only: operators" };
  chainOf(draft, "ch-1").stale = { flag: true, reason: "element-changed", since_version: 2 };
  const r = runCheck(copy, draft, "--check");
  assert.equal(r.status, 2, r.stdout);
  assert.equal(r.stderr, "error UPDATE_MISMATCH: stale-reason: chain ch-1 is reached by flow flow-1 changed users but its stale.reason is element-changed: element checkout is unchanged in the draft at /chains/0/stale/reason\n");
});

test("diffUpdate: a function moved off a removed element onto one the stored copy held, a merge, reaches its chains as element-changed (B)", () => {
  const diff = changed(fnDoc(), (d) => { d.elements = d.elements.filter((e) => e.id !== "pricing"); functionOf(d, "fn-pricing").element = "checkout"; });
  assert.deepEqual(diff, {
    ...EMPTY,
    elements: [{ change: "removed", id: "pricing", fields: [] }],
    reached: [{ chainId: "ch-2", index: 1, rule: "chain ch-2 is on element checkout in place of pricing", reason: "element-changed" }],
    order: ["ch-2"],
  });
});

test("update-check.ts --check accepts element-changed on a merged row, and refuses the row unflagged with stale-missing (B)", () => {
  const copy = fnDoc();
  const draft = bumped(copy);
  draft.elements = draft.elements.filter((e) => e.id !== "pricing");
  functionOf(draft, "fn-pricing").element = "checkout";
  const unflagged = runCheck(copy, draft, "--check");
  assert.equal(unflagged.status, 2, unflagged.stdout);
  assert.equal(unflagged.stderr, "error UPDATE_MISMATCH: stale-missing: chain ch-2 is reached by chain ch-2 is on element checkout in place of pricing but its stale.flag is false at /chains/1/stale/flag\n");
  chainOf(draft, "ch-2").stale = { flag: true, reason: "element-changed", since_version: 2 };
  const flagged = runCheck(copy, draft, "--check");
  assert.equal(flagged.status, 0, flagged.stderr);
});

test("diffUpdate: a function moved off a removed element onto an added one reaches nothing, a known limit", () => {
  const diff = changed(fnDoc(), (d) => { d.elements[1] = newElement("quotes"); functionOf(d, "fn-pricing").element = "quotes"; });
  assert.deepEqual(diff.reached, []);
});

test("stale-reason: a reached row that states a reason earlier than the one the stored copy records is refused, naming the copy's reason (T1)", () => {
  const copy = groundedFlowDoc();
  chainOf(copy, "ch-1").stale = { flag: true, reason: "function-changed", since_version: 1 };
  const draft = bumped(copy);
  flowOf(draft, "flow-1").users = { population: "internal only: operators" };
  chainOf(draft, "ch-1").stale = { flag: true, reason: "element-changed", since_version: 1 };
  const r = runCheck(copy, draft, "--check");
  assert.equal(r.status, 2, r.stdout);
  assert.equal(r.stderr, "error UPDATE_MISMATCH: stale-reason: chain ch-1 is reached by flow flow-1 changed users but its stale.reason is element-changed: element checkout is unchanged in the draft; the stored copy records function-changed at /chains/0/stale/reason\n");
});

function chainOf(doc: FmeaDocument, id: string): Chain {
  const c = doc.chains.find((x) => x.id === id);
  assert.ok(c, `no chain ${id}`);
  return c;
}

function edgeOf(doc: FmeaDocument, from: string, to: string): DependencyEdge {
  const e = doc.dependencies.find((x) => x.from === from && x.to === to);
  assert.ok(e, `no edge ${from} to ${to}`);
  return e;
}

/** The copy one version on, with a meta.history entry at that version. */
function bumped(copy: FmeaDocument): FmeaDocument {
  const d = clone(copy);
  d.meta.version = copy.meta.version + 1;
  d.meta.history.push({ version: d.meta.version, date: "2026-10-08", change: "test update" });
  return d;
}

/** checkout consumes the third-party gw; ch-1 on gw, ch-2 on checkout links into ch-1, ch-3 on checkout.api. */
function storedCopy(): FmeaDocument {
  return graphDoc({ elements: ["checkout", "checkout.api", { id: "gw", boundary: "third_party" }], edges: [edge("checkout", "gw")],
    chains: [["ch-1", "gw"], ["ch-2", "checkout"], ["ch-3", "checkout.api"]], links: [["ch-2", "ch-1"]] });
}

/** The draft the rules accept: the gw edge weak, ch-1 and ch-2 flagged element-changed at the draft's version. */
function goodDraft(copy: FmeaDocument): FmeaDocument {
  const d = bumped(copy);
  edgeOf(d, "checkout", "gw").strength = "weak";
  for (const id of ["ch-1", "ch-2"]) chainOf(d, id).stale = { flag: true, reason: "element-changed", since_version: d.meta.version };
  return d;
}

type Run = { status: number; stdout: string; stderr: string };

function runCheck(copy: unknown, draft: unknown, ...flags: string[]): Run {
  return withTempDir((dir) => runCli("update-check.ts", [writeJson(dir, "copy.json", copy), writeJson(dir, "draft.json", draft), ...flags]));
}

/** A change to the stored copy, made before goodDraft is built from it, and a change to that draft. */
type Edit = { copy?: (c: FmeaDocument) => void; edit: (d: FmeaDocument) => void };

/** --check of storedCopy, changed by `e.copy`, against goodDraft of it, changed by `e.edit`. */
function checkEdited(e: Edit): Run {
  const copy = storedCopy();
  e.copy?.(copy);
  const draft = goodDraft(copy);
  e.edit(draft);
  return runCheck(copy, draft, "--check");
}

const NONE = (name: string): string => `${name}:\n  none\n`;

test("update-check.ts prints the diff on the first run and refuses nothing a draft has not yet flagged", () => {
  const copy = storedCopy();
  const draft = bumped(copy);
  edgeOf(draft, "checkout", "gw").strength = "weak";
  const r = runCheck(copy, draft);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stderr, "");
  assert.equal(r.stdout, "edges:\n  changed checkout to gw: strength\n" + NONE("elements") + NONE("functions") + NONE("flows") + NONE("chains re-pointed") + NONE("flows removed") +
    "stale:\n  ch-1: edge checkout to gw changed\n  ch-2: link /chains/1/causes/0 into ch-1 across edge checkout to gw\n" +
    NONE("unmarked") + NONE("links into removed chains") + NONE("outside elements with no consumer") +
    "re-rating order:\n  ch-1, ch-2\n" +
    "update-check: 1 edge change, 0 element changes, 0 function changes, 2 stale rows, 0 unmarked rows, 0 links into removed chains, 0 outside elements with no consumer, 0 flow changes, 0 chains re-pointed\n");
});

test("update-check.ts --check accepts a draft whose flags the rules reach, and prints the changed-provider section and count", () => {
  const r = runCheck(storedCopy(), goodDraft(storedCopy()), "--check");
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stderr, "");
  assert.ok(r.stdout.includes(NONE("outside elements with no consumer") + NONE("consumer causes whose linked chain changed") + "re-rating order:\n  ch-1, ch-2\n"), r.stdout);
  assert.ok(r.stdout.endsWith("\nupdate-check: 1 edge change, 0 element changes, 0 function changes, 2 stale rows, 0 unmarked rows, 0 links into removed chains, 0 outside elements with no consumer, 0 flow changes, 0 chains re-pointed, 0 changed providers\n"), r.stdout);
});

test("update-check.ts given one path as both copy and draft prints every section none, and --check refuses it at /meta/version", () => {
  const path = fixturePath("update", "before.fmea.json");
  const r = runCli("update-check.ts", [path, path]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, ["edges", "elements", "functions", "flows", "chains re-pointed", "flows removed", "stale", "unmarked", "links into removed chains", "outside elements with no consumer", "re-rating order"].map(NONE).join("") +
    "update-check: 0 edge changes, 0 element changes, 0 function changes, 0 stale rows, 0 unmarked rows, 0 links into removed chains, 0 outside elements with no consumer, 0 flow changes, 0 chains re-pointed\n");
  const c = runCli("update-check.ts", [path, path, "--check"]);
  assert.equal(c.status, 2);
  assert.equal(c.stderr, "error UPDATE_BASELINE: update-baseline: the draft's meta.version 1 is not 2 as the stored copy's meta.version 1 requires at /meta/version\n");
});

const MISMATCHES: (Edit & { name: string; stderr: string })[] = [
  { name: "stale-missing: each reached row with stale.flag false and no clearing entry is refused at its flag",
    edit: (d) => { for (const id of ["ch-1", "ch-2"]) chainOf(d, id).stale = { flag: false }; },
    stderr: "error UPDATE_MISMATCH: stale-missing: chain ch-1 is reached by edge checkout to gw changed but its stale.flag is false at /chains/0/stale/flag\n" +
      "error UPDATE_MISMATCH: stale-missing: chain ch-2 is reached by link /chains/1/causes/0 into ch-1 across edge checkout to gw but its stale.flag is false at /chains/1/stale/flag\n" },
  { name: "stale-reason: a reached row flagged for another reason is refused at its reason",
    edit: (d) => { chainOf(d, "ch-1").stale.reason = "function-changed"; },
    stderr: "error UPDATE_MISMATCH: stale-reason: chain ch-1 is reached by edge checkout to gw changed but its stale.reason is function-changed at /chains/0/stale/reason\n" },
  { name: "stale-since-version: a newly flagged row takes the draft's meta.version",
    edit: (d) => { chainOf(d, "ch-2").stale.since_version = 1; },
    stderr: "error UPDATE_MISMATCH: stale-since-version: chain ch-2 has stale.since_version 1 where 2 is due at /chains/1/stale/since_version\n" },
  { name: "stale-unreached: an element-changed flag new in this version that no rule reaches is refused",
    edit: (d) => { chainOf(d, "ch-3").stale = { flag: true, reason: "element-changed", since_version: 2 }; },
    stderr: "error UPDATE_MISMATCH: stale-unreached: chain ch-3 is flagged element-changed, which no rule reaches and the stored copy does not record: element checkout.api is unchanged in the draft at /chains/2/stale/reason\n" },
  { name: "stale-unreached: a function-changed flag that no rule reaches is refused, naming the row's function as unchanged",
    edit: (d) => { chainOf(d, "ch-3").stale = { flag: true, reason: "function-changed", since_version: 2 }; },
    stderr: "error UPDATE_MISMATCH: stale-unreached: chain ch-3 is flagged function-changed, which no rule reaches and the stored copy does not record: function fn-checkout.api is unchanged in the draft at /chains/2/stale/reason\n" },
  { name: "stale-unreached: a flow-changed flag that no rule reaches is refused, naming the row's flows",
    edit: (d) => { chainOf(d, "ch-3").stale = { flag: true, reason: "flow-changed", since_version: 2 }; },
    stderr: "error UPDATE_MISMATCH: stale-unreached: chain ch-3 is flagged flow-changed, which no rule reaches and the stored copy does not record: it names no flow at /chains/2/stale/reason\n" },
  { name: "stale-unreached: a row the stored copy flags with another reason is refused for a reason no rule reaches, and not called newly flagged",
    copy: (c) => { chainOf(c, "ch-3").stale = { flag: true, reason: "control-removed", since_version: 1 }; },
    edit: (d) => { chainOf(d, "ch-3").stale = { flag: true, reason: "function-changed", since_version: 1 }; },
    stderr: "error UPDATE_MISMATCH: stale-unreached: chain ch-3 is flagged function-changed, which no rule reaches and the stored copy does not record: function fn-checkout.api is unchanged in the draft; the stored copy records control-removed at /chains/2/stale/reason\n" },
  { name: "stale-unreached: a row kept through a re-parent and flagged element-changed is refused, naming its removed element (C)",
    edit: (d) => { d.elements[1] = newElement("api"); functionOf(d, "fn-checkout.api").element = "api"; chainOf(d, "ch-3").stale = { flag: true, reason: "element-changed", since_version: 2 }; },
    stderr: "error UPDATE_MISMATCH: stale-unreached: chain ch-3 is flagged element-changed, which no rule reaches and the stored copy does not record: its element checkout.api in the stored copy is removed in the draft at /chains/2/stale/reason\n" },
  { name: "stale-unreached: a row that names a function the draft removed is refused, naming the function as not in the draft (S1)",
    edit: (d) => { d.functions = d.functions.filter((f) => f.id !== "fn-checkout.api"); chainOf(d, "ch-3").stale = { flag: true, reason: "function-changed", since_version: 2 }; },
    stderr: "error UPDATE_MISMATCH: stale-unreached: chain ch-3 is flagged function-changed, which no rule reaches and the stored copy does not record: function fn-checkout.api is not in the draft at /chains/2/stale/reason\n" },
  { name: "stale-unreached: the same row flagged element-changed names the missing function, not a placeholder element (S2)",
    edit: (d) => { d.functions = d.functions.filter((f) => f.id !== "fn-checkout.api"); chainOf(d, "ch-3").stale = { flag: true, reason: "element-changed", since_version: 2 }; },
    stderr: "error UPDATE_MISMATCH: stale-unreached: chain ch-3 is flagged element-changed, which no rule reaches and the stored copy does not record: function fn-checkout.api is not in the draft at /chains/2/stale/reason\n" },
  { name: "stale-unreached: a row whose function names an element no document holds is refused, naming that element as not in the draft (S3)",
    edit: (d) => { functionOf(d, "fn-checkout.api").element = "ghost"; chainOf(d, "ch-3").stale = { flag: true, reason: "element-changed", since_version: 2 }; },
    stderr: "error UPDATE_MISMATCH: stale-unreached: chain ch-3 is flagged element-changed, which no rule reaches and the stored copy does not record: element ghost is not in the draft at /chains/2/stale/reason\n" },
  { name: "stale-unreached: a row whose function names, in the stored copy, an element the copy lacks names that element as not in the stored copy",
    copy: (c) => { functionOf(c, "fn-checkout.api").element = "ghost"; },
    edit: (d) => { d.elements.push(newElement("ghost")); chainOf(d, "ch-3").stale = { flag: true, reason: "element-changed", since_version: 2 }; },
    stderr: "error UPDATE_MISMATCH: stale-unreached: chain ch-3 is flagged element-changed, which no rule reaches and the stored copy does not record: element ghost is not in the stored copy at /chains/2/stale/reason\n" },
  { name: "stale-unreached: a row on a function the stored copy lacks and the draft adds, flagged function-changed, names the function as new",
    copy: (c) => { chainOf(c, "ch-3").function = "fn-ghost"; },
    edit: (d) => { d.functions.push({ id: "fn-ghost", element: "checkout.api", statement: "serve requests", conditions: [], for_whom: "clients" }); chainOf(d, "ch-3").stale = { flag: true, reason: "function-changed", since_version: 2 }; },
    stderr: "error UPDATE_MISMATCH: stale-unreached: chain ch-3 is flagged function-changed, which no rule reaches and the stored copy does not record: function fn-ghost is new in this update at /chains/2/stale/reason\n" },
  { name: "stale-unreached: a row the stored copy puts on a function the copy lacks, re-pointed and flagged element-changed, names that function as not in the stored copy",
    copy: (c) => { chainOf(c, "ch-3").function = "fn-ghost"; },
    edit: (d) => { chainOf(d, "ch-3").function = "fn-checkout.api"; chainOf(d, "ch-3").stale = { flag: true, reason: "element-changed", since_version: 2 }; },
    stderr: "error UPDATE_MISMATCH: stale-unreached: chain ch-3 is flagged element-changed, which no rule reaches and the stored copy does not record: function fn-ghost is not in the stored copy at /chains/2/stale/reason\n" },
  { name: "stale-unreached: a row whose function moved off a removed element onto an added one is refused, naming the removed element",
    edit: (d) => { d.elements[1] = newElement("merged"); functionOf(d, "fn-checkout.api").element = "merged"; chainOf(d, "ch-3").stale = { flag: true, reason: "element-changed", since_version: 2 }; },
    stderr: "error UPDATE_MISMATCH: stale-unreached: chain ch-3 is flagged element-changed, which no rule reaches and the stored copy does not record: its element checkout.api in the stored copy is removed in the draft at /chains/2/stale/reason\n" },
  { name: "stale-unreached: a chain new in this update on a changed function, flagged function-changed, is refused as new (D)",
    edit: (d) => {
      functionOf(d, "fn-checkout.api").statement = "serve api requests";
      chainOf(d, "ch-3").stale = { flag: true, reason: "function-changed", since_version: 2 };
      const fresh = { ...clone(chainOf(d, "ch-3")), id: "ch-4" };
      delete (fresh as Partial<Chain>).priority;
      d.chains.push(fresh);
    },
    stderr: "error UPDATE_MISMATCH: stale-unreached: chain ch-4 is flagged function-changed, which no rule reaches and the stored copy does not record: chain ch-4 is new in this update at /chains/3/stale/reason\n" },
  { name: "stale-reason and stale-since-version: a row no rule reaches whose copy reason is moved later and whose since_version moves is refused for both (K)",
    copy: (c) => { chainOf(c, "ch-3").stale = { flag: true, reason: "function-changed", since_version: 1 }; },
    edit: (d) => { chainOf(d, "ch-3").stale = { flag: true, reason: "control-removed", since_version: 2 }; },
    stderr: "error UPDATE_MISMATCH: stale-reason: chain ch-3 is reached by no rule but its stale.reason is control-removed where the stored copy records function-changed at /chains/2/stale/reason\n" +
      "error UPDATE_MISMATCH: stale-since-version: chain ch-3 has stale.since_version 2 where 1 is due at /chains/2/stale/since_version\n" },
  { name: "stale-reason: a row no rule reaches whose copy reason element-changed is moved later to function-changed is refused once, by stale-reason",
    copy: (c) => { chainOf(c, "ch-3").stale = { flag: true, reason: "element-changed", since_version: 1 }; },
    edit: (d) => { chainOf(d, "ch-3").stale = { flag: true, reason: "function-changed", since_version: 1 }; },
    stderr: "error UPDATE_MISMATCH: stale-reason: chain ch-3 is reached by no rule but its stale.reason is function-changed where the stored copy records element-changed at /chains/2/stale/reason\n" },
  { name: "stale-since-version: a row no rule reaches that keeps the copy's reason but moves its since_version is refused",
    copy: (c) => { chainOf(c, "ch-3").stale = { flag: true, reason: "function-changed", since_version: 1 }; },
    edit: (d) => { chainOf(d, "ch-3").stale.since_version = 2; },
    stderr: "error UPDATE_MISMATCH: stale-since-version: chain ch-3 has stale.since_version 2 where 1 is due at /chains/2/stale/since_version\n" },
  { name: "stale-since-version: a row flagged before keeps its own since_version when element-changed replaces function-changed",
    copy: (c) => { c.meta.version = 2; chainOf(c, "ch-1").stale = { flag: true, reason: "function-changed", since_version: 2 }; },
    edit: () => undefined,
    stderr: "error UPDATE_MISMATCH: stale-since-version: chain ch-1 has stale.since_version 3 where 2 is due at /chains/0/stale/since_version\n" },
  { name: "stale-since-version: a row flagged before with no since_version keeps none, and the line says absent is due",
    copy: (c) => { chainOf(c, "ch-1").stale = { flag: true, reason: "element-changed" }; },
    edit: () => undefined,
    stderr: "error UPDATE_MISMATCH: stale-since-version: chain ch-1 has stale.since_version 2 where absent is due at /chains/0/stale/since_version\n" },
  { name: "rating-outside-set: a rating changed on a row that is not stale, with no history entry at the draft's version, is refused",
    edit: (d) => { chainOf(d, "ch-3").ratings.O = rating(4); },
    stderr: "error UPDATE_MISMATCH: rating-outside-set: chain ch-3 is not stale but its O moved from 3 to 4 with no history entry at version 2 at /chains/2/ratings/O/value\n" },
  { name: "rationale-under-kept-review: a rating whose rescored review is kept while its rationale changes is refused at its rationale",
    edit: (d) => { chainOf(d, "ch-3").ratings.O.rationale = "carried forward"; },
    stderr: "error UPDATE_MISMATCH: rationale-under-kept-review: chain ch-3 keeps the rescored review of T. Tester on 2026-09-03 on its O but its rationale changed at /chains/2/ratings/O/rationale\n" },
  { name: "rationale-under-kept-review: an authored review kept under a changed rationale is refused the same way on a stale row",
    copy: (c) => { chainOf(c, "ch-1").ratings.D = rating(4, "authored"); },
    edit: (d) => { chainOf(d, "ch-1").ratings.D.rationale = "carried forward"; },
    stderr: "error UPDATE_MISMATCH: rationale-under-kept-review: chain ch-1 keeps the authored review of T. Tester on 2026-09-03 on its D but its rationale changed at /chains/0/ratings/D/rationale\n" },
  { name: "one line per row per rule: a row with a wrong reason and a wrong since_version gets both lines, in rule order",
    edit: (d) => { chainOf(d, "ch-1").stale = { flag: true, reason: "function-changed", since_version: 1 }; },
    stderr: "error UPDATE_MISMATCH: stale-reason: chain ch-1 is reached by edge checkout to gw changed but its stale.reason is function-changed at /chains/0/stale/reason\n" +
      "error UPDATE_MISMATCH: stale-since-version: chain ch-1 has stale.since_version 1 where 2 is due at /chains/0/stale/since_version\n" },
];

for (const m of MISMATCHES) {
  test(`update-check.ts --check, ${m.name}`, () => {
    const r = checkEdited(m);
    assert.equal(r.status, 2, r.stdout);
    assert.equal(r.stderr, m.stderr);
  });
}

const ACCEPTED: (Edit & { name: string })[] = [
  { name: "a row flagged before, with element-changed in place of function-changed, keeps its own since_version",
    copy: (c) => { c.meta.version = 2; chainOf(c, "ch-1").stale = { flag: true, reason: "function-changed", since_version: 2 }; },
    edit: (d) => { chainOf(d, "ch-1").stale.since_version = 2; } },
  { name: "control-removed on a row no rule reaches, which --check leaves unchecked",
    edit: (d) => { chainOf(d, "ch-3").stale = { flag: true, reason: "control-removed", since_version: 2 }; } },
  { name: "a row no rule reaches whose copy reason scales-version gives way to the earlier control-removed, which --check leaves unchecked",
    copy: (c) => { chainOf(c, "ch-3").stale = { flag: true, reason: "scales-version", since_version: 1 }; },
    edit: (d) => { chainOf(d, "ch-3").stale = { flag: true, reason: "control-removed", since_version: 1 }; } },
  { name: "a row kept through a re-parent that carries the function-changed flag and since_version the stored copy records (S9)",
    copy: (c) => { chainOf(c, "ch-3").stale = { flag: true, reason: "function-changed", since_version: 1 }; },
    edit: (d) => { d.elements[1] = newElement("api"); functionOf(d, "fn-checkout.api").element = "api"; } },
  { name: "a row no rule reaches that keeps the function-changed flag the stored copy records",
    copy: (c) => { chainOf(c, "ch-3").stale = { flag: true, reason: "function-changed", since_version: 1 }; },
    edit: (d) => { chainOf(d, "ch-3").stale = { flag: true, reason: "function-changed", since_version: 1 }; } },
  { name: "a row no rule reaches that keeps the flow-changed flag the stored copy records",
    copy: (c) => { chainOf(c, "ch-3").stale = { flag: true, reason: "flow-changed", since_version: 1 }; },
    edit: (d) => { chainOf(d, "ch-3").stale = { flag: true, reason: "flow-changed", since_version: 1 }; } },
  { name: "a reached row cleared in the same session is accepted by its clearing history entry",
    edit: (d) => { const c = chainOf(d, "ch-2"); c.stale = { flag: false }; c.history.push({ version: 2, date: "2026-10-08", change: "stale flag cleared; since_version 2" }); } },
  { name: "a rating changed outside the stale set is accepted with a history entry at the draft's version",
    edit: (d) => { const c = chainOf(d, "ch-3"); c.ratings.O = rating(4); c.history.push({ version: 2, date: "2026-10-08", change: "O re-scored" }); } },
  { name: "a rationale changed on a row outside the stale set whose review is set to provisional",
    edit: (d) => { const o = chainOf(d, "ch-3").ratings.O; o.rationale = "carried forward"; o.review = { status: "provisional" }; } },
  { name: "a rationale changed under a new rescored review, by another person on another date",
    edit: (d) => { const o = chainOf(d, "ch-3").ratings.O; o.rationale = "carried forward"; o.review = { status: "rescored", by: "A. Reviewer", date: "2026-11-16" }; } },
  { name: "a rationale changed where the stored review is provisional",
    copy: (c) => { chainOf(c, "ch-3").ratings.O = rating(3, "provisional"); },
    edit: (d) => { chainOf(d, "ch-3").ratings.O.rationale = "carried forward"; } },
];

for (const a of ACCEPTED) {
  test(`update-check.ts --check accepts ${a.name}`, () => {
    const r = checkEdited(a);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stderr, "");
  });
}

/** goodDraft of `copy` plus ch-4, new in this update: a clone of ch-3 under the new id with no
 *  priority yet, as the draft holds it before priority.ts writes that block. */
function draftWithNewChain(copy: FmeaDocument): FmeaDocument {
  const d = goodDraft(copy);
  const fresh = { ...clone(chainOf(d, "ch-3")), id: "ch-4" };
  delete (fresh as Partial<Chain>).priority;
  d.chains.push(fresh);
  return d;
}

const BOTH_RUNS: string[][] = [[], ["--check"]];

test("update-check.ts accepts a draft whose new chain has no priority yet, on the first run and under --check", () => {
  const copy = storedCopy();
  const draft = draftWithNewChain(copy);
  for (const flags of BOTH_RUNS) {
    const r = runCheck(copy, draft, ...flags);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stderr, "");
    assert.ok(!r.stdout.includes("undefined"), r.stdout);
  }
});

test("update-check.ts still refuses with SCHEMA a draft that drops the priority of a chain the stored copy holds", () => {
  const copy = storedCopy();
  const draft = goodDraft(copy);
  delete (chainOf(draft, "ch-3") as Partial<Chain>).priority;
  for (const flags of BOTH_RUNS) {
    const r = runCheck(copy, draft, ...flags);
    assert.equal(r.status, 2, r.stdout);
    assert.equal(r.stderr, "error SCHEMA: schema: the draft: missing required property \"priority\" at /chains/2\n");
  }
});

test("update-check.ts still refuses with SCHEMA a new chain that lacks another required field", () => {
  const copy = storedCopy();
  const draft = draftWithNewChain(copy);
  delete (chainOf(draft, "ch-4") as Partial<Chain>).history;
  for (const flags of BOTH_RUNS) {
    const r = runCheck(copy, draft, ...flags);
    assert.equal(r.status, 2, r.stdout);
    assert.equal(r.stderr, "error SCHEMA: schema: the draft: missing required property \"history\" at /chains/3\n");
  }
});

/** The copy one version on with ch-1 removed and ch-4 new on gw; ch-2 still links to ch-1 until an edit changes it. */
function withoutCh1(copy: FmeaDocument): FmeaDocument {
  const d = bumped(copy);
  d.chains = [...d.chains.filter((c) => c.id !== "ch-1"), { ...clone(chainOf(copy, "ch-1")), id: "ch-4" }];
  return d;
}

const LINKS: { name: string; edit: (cause: Cause) => void; status: number; stderr: string }[] = [
  { name: "accepts a link repointed to a chain new in this update",
    edit: (c) => { c.chain = "ch-4"; delete c.cited_o; }, status: 0, stderr: "" },
  { name: "accepts a dropped link", edit: (c) => { delete c.chain; delete c.cited_o; }, status: 0, stderr: "" },
  { name: "link-into-removed: refuses a link repointed to a chain that already existed",
    edit: (c) => { c.chain = "ch-3"; delete c.cited_o; }, status: 2,
    stderr: "error UPDATE_MISMATCH: link-into-removed: cause 0 of chain ch-2 links to ch-3, which is neither dropped nor a chain new in this update at /chains/0/causes/0/chain\n" },
  { name: "link-into-removed: refuses a link left on the removed chain", edit: () => undefined, status: 2,
    stderr: "error UPDATE_MISMATCH: link-into-removed: cause 0 of chain ch-2 links to ch-1, which is neither dropped nor a chain new in this update at /chains/0/causes/0/chain\n" },
];

for (const l of LINKS) {
  test(`update-check.ts --check ${l.name}`, () => {
    const copy = storedCopy();
    const draft = withoutCh1(copy);
    l.edit(chainOf(draft, "ch-2").causes[0]);
    const r = runCheck(copy, draft, "--check");
    assert.equal(r.status, l.status, r.stderr);
    assert.equal(r.stderr, l.stderr);
    assert.ok(r.stdout.includes("links into removed chains:\n  /chains/0/causes/0 into ch-1: repoint to ch-4, or drop\n"), r.stdout);
    assert.ok(r.stdout.includes(", 1 link into a removed chain, "), r.stdout);
  });
}

test("update-check.ts --check link-into-removed: names every cause of one chain left linked into a removed chain, in cause order", () => {
  const copy = storedCopy();
  const consumer = chainOf(copy, "ch-2");
  consumer.causes.push(clone(consumer.causes[0]));
  const draft = withoutCh1(copy);
  const r = runCheck(copy, draft, "--check");
  assert.equal(r.status, 2, r.stderr);
  assert.equal(r.stderr,
    "error UPDATE_MISMATCH: link-into-removed: cause 0 of chain ch-2 links to ch-1, which is neither dropped nor a chain new in this update at /chains/0/causes/0/chain\n" +
    "error UPDATE_MISMATCH: link-into-removed: cause 1 of chain ch-2 links to ch-1, which is neither dropped nor a chain new in this update at /chains/0/causes/1/chain\n");
  assert.ok(r.stdout.includes("  /chains/0/causes/1 into ch-1: repoint to ch-4, or drop\n"), r.stdout);
  assert.ok(r.stdout.includes(", 2 links into removed chains, "), r.stdout);
});

function v2(doc: FmeaDocument): FmeaDocument {
  const d = clone(doc);
  moveEdgesIntoBlocks(d);
  return d;
}
const v2Message = (): string => legacyIssues(v2(loadFixture<FmeaDocument>("checkout-service.fmea.json")))[0].message;

const BASELINES: { name: string; copy: () => FmeaDocument; draft: (c: FmeaDocument) => FmeaDocument; flags: string[]; stderr: () => string }[] = [
  { name: "update-baseline: a draft whose meta.id differs is refused at /meta/id", copy: storedCopy,
    draft: (c) => { const d = goodDraft(c); d.meta.id = "fmea-other"; return d; }, flags: ["--check"],
    stderr: () => "error UPDATE_BASELINE: update-baseline: the stored copy has meta.id fmea-min but the draft has fmea-other at /meta/id\n" },
  { name: "update-baseline: under --check the draft's version is exactly one above the copy's", copy: storedCopy,
    draft: (c) => { const d = goodDraft(c); d.meta.version = 1; return d; }, flags: ["--check"],
    stderr: () => "error UPDATE_BASELINE: update-baseline: the draft's meta.version 1 is not 2 as the stored copy's meta.version 1 requires at /meta/version\n" },
  { name: "update-baseline: on the first run a version two apart is refused", copy: storedCopy,
    draft: (c) => { const d = goodDraft(c); d.meta.version = 3; return d; }, flags: [],
    stderr: () => "error UPDATE_BASELINE: update-baseline: the draft's meta.version 3 is not 1 or 2 as the stored copy's meta.version 1 requires at /meta/version\n" },
  { name: "update-baseline: a v2 copy is refused before the schema runs, with the legacy message",
    copy: () => v2(loadFixture<FmeaDocument>("checkout-service.fmea.json")), draft: () => loadFixture<FmeaDocument>("checkout-service.fmea.json"), flags: [],
    stderr: () => `error UPDATE_BASELINE: update-baseline: the stored copy is not a v3 document: ${v2Message()} at /dependencies\n` },
  { name: "format-legacy: a v2 draft is refused with its own code, prefixed the draft",
    copy: () => loadFixture<FmeaDocument>("checkout-service.fmea.json"), draft: (c) => v2(c), flags: [],
    stderr: () => `error DEPENDENCY_LEGACY: format-legacy: the draft: ${v2Message()} at /dependencies\n` },
  { name: "schema: a copy that fails the schema is refused, naming the stored copy",
    copy: () => { const c = storedCopy(); delete (c.meta as Partial<FmeaDocument["meta"]>).scope; return c; }, draft: () => goodDraft(storedCopy()), flags: [],
    stderr: () => "error SCHEMA: schema: the stored copy: missing required property \"scope\" at /meta\n" },
  { name: "schema: a draft that fails the schema is refused, naming the draft", copy: storedCopy,
    draft: (c) => { const d = goodDraft(c); d.chains[0].ratings.S.value = 11; return d; }, flags: [],
    stderr: () => "error SCHEMA: schema: the draft: value 11 is above the maximum 10 at /chains/0/ratings/S/value\n" },
];

for (const b of BASELINES) {
  test(`update-check.ts: ${b.name}`, () => {
    const copy = b.copy();
    const r = runCheck(copy, b.draft(copy), ...b.flags);
    assert.equal(r.status, 2);
    assert.equal(r.stdout, "");
    assert.equal(r.stderr, b.stderr());
  });
}

test("update-baseline: on the first run a draft at the copy's own version is accepted", () => {
  const copy = storedCopy();
  const draft = goodDraft(copy);
  draft.meta.version = 1;
  assert.equal(runCheck(copy, draft).status, 0);
});

test("update-check.ts refuses a wrong argument count or extension with USAGE, exit 1, and a missing copy with IO_READ, exit 3", () => {
  withTempDir((dir) => {
    const draft = writeJson(dir, "draft.json", storedCopy());
    assert.deepEqual(runCli("update-check.ts", [draft]), { status: 1, stdout: "", stderr: "error USAGE: expected 2 positional argument(s), got 1\n" });
    assert.deepEqual(runCli("update-check.ts", [`${dir}/copy.txt`, draft]), { status: 1, stdout: "", stderr: "error USAGE: the stored copy must end in .json\n" });
    const r = runCli("update-check.ts", [`${dir}/copy.json`, draft]);
    assert.equal(r.status, 3);
    assert.match(r.stderr, /^error IO_READ: cannot read .*copy\.json: /);
  });
});

/** update/before.fmea.json one version on, with the gateway edge weak and expected-stale.json's flags; `bind`
 *  also adds to fn-auth-session the condition that binds its token to the client fingerprint. */
function fixtureDraft(copy: FmeaDocument, bind: boolean): FmeaDocument {
  const draft = bumped(copy);
  edgeOf(draft, "checkout", "checkout.payment-gateway").strength = "weak";
  if (bind) functionOf(draft, "fn-auth-session").conditions.push("only from the client fingerprint recorded when the token was issued");
  const expected = loadFixture<{ stale: Record<string, StaleReason> }>("update", "expected-stale.json");
  for (const [id, reason] of Object.entries(expected.stale)) chainOf(draft, id).stale = { flag: true, reason, since_version: 2 };
  return draft;
}

test("update-check.ts --check exits 0 on update/before.fmea.json against a draft with the gateway edge weak, fn-auth-session's conditions changed and expected-stale.json's flags", () => {
  const copy = loadFixture<FmeaDocument>("update", "before.fmea.json");
  const r = runCheck(copy, fixtureDraft(copy, true), "--check");
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stderr, "");
  assert.equal(r.stdout, "edges:\n  changed checkout to checkout.payment-gateway: strength\n" + NONE("elements") + "functions:\n  changed fn-auth-session: conditions\n" +
    NONE("flows") + NONE("chains re-pointed") + NONE("flows removed") +
    "stale:\n  ch-1: edge checkout to checkout.payment-gateway changed\n  ch-2: function fn-auth-session conditions changed\n" + NONE("unmarked") + NONE("links into removed chains") +
    NONE("outside elements with no consumer") + NONE("consumer causes whose linked chain changed") + "re-rating order:\n  ch-1, ch-2, ch-4\n" +
    "update-check: 1 edge change, 0 element changes, 1 function change, 2 stale rows, 0 unmarked rows, 0 links into removed chains, 0 outside elements with no consumer, 0 flow changes, 0 chains re-pointed, 0 changed providers\n");
});

// The regression test for a draft that claims a function change it never made: no rule reaches ch-2
// (only the gateway edge changed, ch-2 is not on the gateway and links across no changed edge), the
// stored copy flags no row, so stale-unreached refuses its function-changed.
test("update-check.ts --check refuses the same draft with fn-auth-session unchanged, naming ch-2's function as unchanged", () => {
  const copy = loadFixture<FmeaDocument>("update", "before.fmea.json");
  const r = runCheck(copy, fixtureDraft(copy, false), "--check");
  assert.equal(r.status, 2, r.stdout);
  assert.ok(r.stdout.includes(NONE("functions")), r.stdout);
  assert.equal(r.stderr, "error UPDATE_MISMATCH: stale-unreached: chain ch-2 is flagged function-changed, which no rule reaches and the stored copy does not record: function fn-auth-session is unchanged in the draft at /chains/1/stale/reason\n");
});
