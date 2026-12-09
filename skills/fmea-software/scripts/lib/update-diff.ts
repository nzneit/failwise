// The structure of an update, computed from the stored copy and the draft: the edge, element and
// function changes, the rows they reach, the rows left unmarked, the removed links, the orphans,
// the re-rated providers and the re-rating order. It shares graph.ts's index and parent walk, and
// imports no CLI.
import { chainElement, edgeJoins, indexDocument, providerIds, resolvedLinks } from "./graph.ts";
import type { DocIndex, ResolvedLink } from "./graph.ts";
import type { Issue } from "./codes.ts";
import { ptr } from "./pointer.ts";
import type { Chain, Element, Flow, FlowUsers, FmeaDocument, Fn, Rating, RatingReview, Source, StaleReason } from "./types.ts";

export type EdgeField = "strength" | "sla" | "limits";
export type ElementField = "kind" | "boundary" | "security_relevant";
export type FlowField = "users" | "name" | "value_priority" | "steps" | "steps_partial" | "sources" | "users.review";
export type FunctionField = "statement" | "conditions" | "for_whom";
export interface EdgeChange { change: "added" | "removed" | "changed"; from: string; to: string; fields: EdgeField[] }
export interface ElementChange { change: "added" | "removed" | "changed"; id: string; fields: ElementField[] }
export interface FunctionChange { change: "added" | "removed" | "changed"; id: string; fields: FunctionField[] }
export interface FlowChange { change: "added" | "removed" | "changed"; id: string; fields: FlowField[] }
/** A chain whose `flows[]` set differs between the copy and the draft; `from` and `to` each keep their document's own order. */
export interface ChainRepoint { chainId: string; index: number; from: string[]; to: string[] }
/** `index` is the row's index in the draft; `reason` is the reason this reach gives the row. */
export interface ReachedRow { chainId: string; index: number; rule: string; reason: StaleReason }
/** The one precedence order, highest first. The stated reason is the reach's reason, or the reason the
 *  stored copy records on the row when that reason is earlier in the order. */
export const STALE_REASON_ORDER: readonly StaleReason[] = ["element-changed", "function-changed", "flow-changed", "control-removed", "scales-version"];
export interface UnmarkedRow { chainId: string; rule: string }
/** `index` is the consumer's index in the draft. */
export interface RemovedLink { chainId: string; index: number; cause: number; removed: string; candidates: string[] }
/** A flow the update removes; `chains` are the draft rows that still name it and `candidates` the
 *  draft's flows a row could be re-pointed to. */
export interface RemovedFlow { flow: string; chains: string[]; candidates: string[] }
export interface Orphan { element: string; why: string }
/** `index` is the consumer's index in the draft. */
export interface ChangedProvider { chainId: string; index: number; cause: number; provider: string; changed: ("failure_mode" | "O")[] }
export interface UpdateDiff { edges: EdgeChange[]; elements: ElementChange[]; functions: FunctionChange[]; flows: FlowChange[]; reached: ReachedRow[]; repointed: ChainRepoint[]; removedFlows: RemovedFlow[]; unmarked: UnmarkedRow[]; removedLinks: RemovedLink[]; orphans: Orphan[]; changedProviders: ChangedProvider[]; order: string[] }

interface Pair { copy: FmeaDocument; draft: FmeaDocument; ci: DocIndex; di: DocIndex }
interface Ctx extends Pair { links: ResolvedLink[]; edges: EdgeChange[]; elements: ElementChange[]; functions: FunctionChange[]; flows: FlowChange[]; repointed: ChainRepoint[] }
type Change = "added" | "removed" | "changed";

function pair(copy: FmeaDocument, draft: FmeaDocument): Pair {
  return { copy, draft, ci: indexDocument(copy), di: indexDocument(draft) };
}

/** The copy index of draft chain `i`'s id, when draft chain `i` is the first chain with its id. */
function copyRowIndex(p: Pair, i: number): number | undefined {
  const id = p.draft.chains[i].id;
  return p.di.chain.get(id) === i ? p.ci.chain.get(id) : undefined;
}

/** Rows are matched by chain id: a chain the copy lacks is new, never reached, unmarked or ordered. */
function inBoth(p: Pair, i: number): boolean {
  return copyRowIndex(p, i) !== undefined;
}

/** The draft's chain ids the copy lacks, in draft order, first occurrence only. */
function newChainIds(p: Pair): string[] {
  return [...p.di.chain.keys()].filter((id) => !p.ci.chain.has(id));
}

/** The draft chains on element `elementId`, ascending. */
function chainsOn(ctx: Ctx, elementId: string): number[] {
  const el = ctx.di.element.get(elementId);
  if (el === undefined) return [];
  return ctx.draft.chains.flatMap((_, i) => (chainElement(ctx.draft, ctx.di, i) === el ? [i] : []));
}

function firstByKey<T>(items: readonly T[], key: (x: T) => string): Map<string, T> {
  const map = new Map<string, T>();
  for (const item of items) if (!map.has(key(item))) map.set(key(item), item);
  return map;
}

/** Added and changed items in draft order, then removed items in copy order; first occurrence wins.
 *  A field differs when `same` says so, or by `!==` where no `same` is given (an object field needs one). */
function diffKeyed<F extends string, T extends { readonly [K in F]?: unknown }>(copy: readonly T[], draft: readonly T[], key: (x: T) => string, fields: readonly F[], same?: (field: F, a: T, b: T) => boolean): { change: Change; item: T; fields: F[] }[] {
  const before = firstByKey(copy, key);
  const after = firstByKey(draft, key);
  const out: { change: Change; item: T; fields: F[] }[] = [];
  for (const [k, item] of after) {
    const old = before.get(k);
    if (old === undefined) {
      out.push({ change: "added", item, fields: [] });
      continue;
    }
    const differ = fields.filter((f) => (same === undefined ? old[f] !== item[f] : !same(f, old, item)));
    if (differ.length > 0) out.push({ change: "changed", item, fields: differ });
  }
  for (const [k, item] of before) if (!after.has(k)) out.push({ change: "removed", item, fields: [] });
  return out;
}

function diffEdges(copy: FmeaDocument, draft: FmeaDocument): EdgeChange[] {
  return diffKeyed(copy.dependencies, draft.dependencies, (e) => JSON.stringify([e.from, e.to]), ["strength", "sla", "limits"] as const)
    .map(({ change, item, fields }) => ({ change, from: item.from, to: item.to, fields }));
}

/** diffKeyed over items keyed by `id`, each change named by that id. */
function diffById<F extends string, T extends { readonly id: string } & { readonly [K in F]?: unknown }>(copy: readonly T[], draft: readonly T[], fields: readonly F[], same?: (field: F, a: T, b: T) => boolean): { change: Change; id: string; fields: F[] }[] {
  return diffKeyed(copy, draft, (x) => x.id, fields, same).map(({ change, item, fields: differ }) => ({ change, id: item.id, fields: differ }));
}

function diffElements(copy: FmeaDocument, draft: FmeaDocument): ElementChange[] {
  return diffById(copy.elements, draft.elements, ["kind", "boundary", "security_relevant"] as const);
}

/** A function's text with its ends trimmed and each run of whitespace read as one space. */
function words(text: string): string {
  return text.trim().replace(/\s+/g, " ");
}

/** `conditions` read as a set of entries, each read by `words`: order and repeats do not count. */
function sameConditions(a: readonly string[], b: readonly string[]): boolean {
  const before = new Set(a.map(words));
  const after = new Set(b.map(words));
  return before.size === after.size && [...before].every((c) => after.has(c));
}

const FUNCTION_COMPARE: Record<FunctionField, (a: Fn, b: Fn) => boolean> = {
  statement: (a, b) => words(a.statement) === words(b.statement),
  conditions: (a, b) => sameConditions(a.conditions, b.conditions),
  for_whom: (a, b) => words(a.for_whom) === words(b.for_whom),
};

/** Functions added, changed in `statement`, `conditions` or `for_whom`, and removed, by id; a function
 *  id is compared byte for byte, so a rename is a removal and an addition. `element` is no field of a
 *  function change: a move reaches its rows through `markMovedChains`. */
function diffFunctions(copy: FmeaDocument, draft: FmeaDocument): FunctionChange[] {
  return diffById(copy.functions, draft.functions, ["statement", "conditions", "for_whom"] as const, (field, a, b) => FUNCTION_COMPARE[field](a, b));
}

/** The three parts of `users` that feed the Severity denominator; the review block is not one of them.
 *  `steps` and `steps_partial` feed it only through the partial-prefix reading (`markPrefixReach`). */
function sameReferent(a: FlowUsers | undefined, b: FlowUsers | undefined): boolean {
  if (a === undefined || b === undefined) return a === b;
  return a.population === b.population && a.share === b.share && a.selecting_condition === b.selecting_condition;
}

/** A rating-style review of a referent: evidence and status, never a value, so it moves no band. */
function sameReview(a: RatingReview | undefined, b: RatingReview | undefined): boolean {
  if (a === undefined || b === undefined) return a === b;
  return a.status === b.status && a.by === b.by && a.date === b.date;
}

function sameStrings(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  if (a === undefined || b === undefined) return a === b;
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

function sameSources(a: readonly Source[] | undefined, b: readonly Source[] | undefined): boolean {
  if (a === undefined || b === undefined) return a === b;
  return a.length === b.length && a.every((s, i) => s.kind === b[i].kind && s.ref === b[i].ref);
}

/** `users` reads only its referent parts and `users.review` only its review; the rest are values. */
const FLOW_COMPARE: Record<FlowField, (a: Flow, b: Flow) => boolean> = {
  users: (a, b) => sameReferent(a.users, b.users),
  name: (a, b) => a.name === b.name,
  value_priority: (a, b) => a.value_priority === b.value_priority,
  steps: (a, b) => sameStrings(a.steps, b.steps),
  steps_partial: (a, b) => a.steps_partial === b.steps_partial,
  sources: (a, b) => sameSources(a.sources, b.sources),
  "users.review": (a, b) => sameReview(a.users?.review, b.users?.review),
};

function sameFlowField(field: FlowField, a: Flow, b: Flow): boolean {
  return FLOW_COMPARE[field](a, b);
}

const FLOW_FIELDS = ["users", "name", "value_priority", "steps", "steps_partial", "sources", "users.review"] as const;

/** Flows added, changed by field and removed, by id; a clone makes every object distinct, so each
 *  field needs a value compare rather than the engine's `!==`. */
function diffFlows(copy: FmeaDocument, draft: FmeaDocument): FlowChange[] {
  return diffById(copy.flows ?? [], draft.flows ?? [], FLOW_FIELDS, sameFlowField);
}

function sortedKey(items: readonly string[]): string {
  return [...items].sort().join("\u0000");
}

/** The draft chains, in draft order, whose `flows[]` set differs from the copy's: a re-point. */
function repointedChains(copy: FmeaDocument, draft: FmeaDocument): ChainRepoint[] {
  const before = firstByKey(copy.chains, (c) => c.id);
  return draft.chains.flatMap((c, index): ChainRepoint[] => {
    const old = before.get(c.id);
    if (old === undefined) return [];
    const from = old.flows ?? [];
    const to = c.flows ?? [];
    return sortedKey(from) === sortedKey(to) ? [] : [{ chainId: c.id, index, from, to }];
  });
}

/** The links into a chain on `to` from a chain on `from`, an ancestor or a descendant of it. */
function consumerLinks(ctx: Ctx, e: EdgeChange): ResolvedLink[] {
  const toEl = ctx.di.element.get(e.to);
  if (toEl === undefined) return [];
  return ctx.links.filter((l) => {
    const consumer = chainElement(ctx.draft, ctx.di, l.chain);
    const provider = chainElement(ctx.draft, ctx.di, l.provider);
    return consumer !== undefined && provider === toEl && edgeJoins(ctx.di, e, consumer, provider);
  });
}

/** The draft chains, in draft order, whose `flows[]` names `flowId`. */
function chainsNaming(ctx: Pair, flowId: string): number[] {
  return ctx.draft.chains.flatMap((c, i) => (c.flows?.includes(flowId) ? [i] : []));
}

/** Records a reach text and its reason on a row; where reaches compete, the highest-precedence reason
 *  (the earliest in `STALE_REASON_ORDER`) wins, so a tie keeps the first reach computed. */
type Mark = (i: number, text: string, reason: StaleReason) => void;

function markChangedElements(ctx: Ctx, mark: Mark): void {
  for (const el of ctx.elements) if (el.change === "changed") for (const i of chainsOn(ctx, el.id)) mark(i, `element ${el.id} ${el.fields.join(", ")} changed`, "element-changed");
}

function markChangedEdges(ctx: Ctx, mark: Mark): void {
  for (const e of ctx.edges) for (const i of chainsOn(ctx, e.to)) mark(i, `edge ${e.from} to ${e.to} changed`, "element-changed");
  for (const e of ctx.edges) for (const l of consumerLinks(ctx, e)) {
    mark(l.chain, `link /chains/${l.chain}/causes/${l.cause} into ${ctx.draft.chains[l.provider].id} across edge ${e.from} to ${e.to}`, "element-changed");
  }
}

/** The draft chains, ascending, whose `function` is `fnId`. */
function chainsWithFunction(ctx: Pair, fnId: string): number[] {
  return ctx.draft.chains.flatMap((c, i) => (c.function === fnId ? [i] : []));
}

/** A changed function reaches each chain on it, and marks no consumer. */
function markChangedFunctions(ctx: Ctx, mark: Mark): void {
  for (const f of ctx.functions) if (f.change === "changed") for (const i of chainsWithFunction(ctx, f.id)) mark(i, `function ${f.id} ${f.fields.join(", ")} changed`, "function-changed");
}

/** The element id function `fnId` names in `doc`, or undefined when no function has that id. */
function functionElement(doc: FmeaDocument, index: DocIndex, fnId: string): string | undefined {
  const at = index.fn.get(fnId);
  return at === undefined ? undefined : doc.functions[at].element;
}

/** The reach of a kept chain whose element or function differs from the copy's. A row now on another
 *  element is element-changed when its old element is still in the draft (a move), or when its new
 *  element was already in the copy (a merge). A row moved off a removed element onto an added one
 *  reaches nothing: a re-parent is a removed element and a new one, and ids alone cannot tell it from
 *  a merge onto a new element. A row on another function of the same element is function-changed. */
function moveReach(ctx: Ctx, i: number): { text: string; reason: StaleReason } | undefined {
  const at = copyRowIndex(ctx, i);
  if (at === undefined) return undefined;
  const c = ctx.draft.chains[i];
  const was = ctx.copy.chains[at].function;
  const from = functionElement(ctx.copy, ctx.ci, was);
  const to = functionElement(ctx.draft, ctx.di, c.function);
  if (from === undefined || to === undefined) return undefined;
  if (from !== to) return ctx.di.element.has(to) && (ctx.di.element.has(from) || ctx.ci.element.has(to)) ? { text: `chain ${c.id} is on element ${to} in place of ${from}`, reason: "element-changed" } : undefined;
  return was === c.function ? undefined : { text: `chain ${c.id} is on ${c.function} in place of ${was}`, reason: "function-changed" };
}

function markMovedChains(ctx: Ctx, mark: Mark): void {
  ctx.draft.chains.forEach((_, i) => {
    const r = moveReach(ctx, i);
    if (r !== undefined) mark(i, r.text, r.reason);
  });
}

/** One side of a re-point as printed: its flow ids joined, or `none` for a chain that names no flow. */
function flowList(ids: readonly string[]): string {
  return ids.length > 0 ? ids.join(", ") : "none";
}

/** The partial-prefix reading of scales-software.md: the flow's recorded steps are a prefix
 *  (`steps_partial`) without the function, so a chain on that function reads the flow as subset. */
function prefixReading(flow: Flow, fn: string): boolean {
  return flow.steps_partial === true && !(flow.steps ?? []).includes(fn);
}

const PREFIX_FIELDS: readonly FlowField[] = ["steps", "steps_partial"];

/** A `steps` or `steps_partial` change reaches a chain naming the flow only where it starts or ends
 *  the partial-prefix reading for the chain's function; any other such change moves no class. Both
 *  sides read the draft chain's function, so only the flow's own change decides. */
function markPrefixReach(ctx: Ctx, mark: Mark, f: FlowChange, old: Flow, now: Flow): void {
  const fields = f.fields.filter((x) => PREFIX_FIELDS.includes(x));
  if (fields.length === 0) return;
  for (const i of chainsNaming(ctx, f.id)) {
    const fn = ctx.draft.chains[i].function;
    const is = prefixReading(now, fn);
    if (prefixReading(old, fn) !== is) mark(i, `flow ${f.id} changed ${fields.join(", ")}, so its recorded steps are ${is ? "now" : "no longer"} a prefix without ${fn}`, "flow-changed");
  }
}

/** Each changed flow's partial-prefix reaches, the copy's and the draft's flow read by id. */
function markPrefixReaches(ctx: Ctx, mark: Mark): void {
  const before = firstByKey(ctx.copy.flows ?? [], (f) => f.id);
  const after = firstByKey(ctx.draft.flows ?? [], (f) => f.id);
  for (const f of ctx.flows) {
    const old = before.get(f.id);
    const now = after.get(f.id);
    if (old !== undefined && now !== undefined) markPrefixReach(ctx, mark, f, old, now);
  }
}

/** The three flow reaches: a chain re-pointed to another flow, a chain naming a flow whose `users`
 *  moved, and a chain whose partial-prefix reading a `steps` or `steps_partial` change starts or ends. */
function markFlowReaches(ctx: Ctx, mark: Mark): void {
  for (const r of ctx.repointed) mark(r.index, `chain ${r.chainId} names ${flowList(r.to)} in place of ${flowList(r.from)}`, "flow-changed");
  for (const f of ctx.flows) if (f.fields.includes("users")) for (const i of chainsNaming(ctx, f.id)) mark(i, `flow ${f.id} changed users`, "flow-changed");
  markPrefixReaches(ctx, mark);
}

/** The row for every chain the structural and flow reaches touch, first reach winning; each row
 *  carries the reason its reach justifies for the checker to read against the precedence order. */
function reachedRows(ctx: Ctx): ReachedRow[] {
  const rule = new Map<number, { text: string; reason: StaleReason }>();
  const mark: Mark = (i, text, reason) => {
    if (!inBoth(ctx, i)) return;
    const prev = rule.get(i);
    if (prev !== undefined && STALE_REASON_ORDER.indexOf(prev.reason) <= STALE_REASON_ORDER.indexOf(reason)) return;
    rule.set(i, { text, reason });
  };
  markChangedElements(ctx, mark);
  markChangedEdges(ctx, mark);
  markMovedChains(ctx, mark);
  markChangedFunctions(ctx, mark);
  markFlowReaches(ctx, mark);
  return [...rule].sort((a, b) => a[0] - b[0]).map(([index, v]) => ({ chainId: ctx.draft.chains[index].id, index, rule: v.text, reason: v.reason }));
}

/** The first changed edge whose `from` shares a lineage with the consumer element and whose `to` is
 *  an ancestor of the provider element. */
function descendantEdge(ctx: Ctx, consumer: number | undefined, provider: number | undefined): EdgeChange | undefined {
  if (consumer === undefined || provider === undefined) return undefined;
  return ctx.edges.find((e) => edgeJoins(ctx.di, e, consumer, provider) && ctx.di.element.get(e.to) !== provider);
}

/** The rule of the first link of the row that qualifies, descendant form before marked form. */
function unmarkedRule(ctx: Ctx, i: number, marked: ReadonlySet<number>): string | undefined {
  for (const l of ctx.links) {
    if (l.chain !== i) continue;
    const head = `link /chains/${l.chain}/causes/${l.cause} into ${ctx.draft.chains[l.provider].id}`;
    const providerEl = chainElement(ctx.draft, ctx.di, l.provider);
    const e = descendantEdge(ctx, chainElement(ctx.draft, ctx.di, l.chain), providerEl);
    if (e !== undefined && providerEl !== undefined) return `${head} on ${ctx.draft.elements[providerEl].id}, a descendant of ${e.to}`;
    if (marked.has(l.provider)) return `${head}, a row this update marks`;
  }
  return undefined;
}

function unmarkedRows(ctx: Ctx, reached: ReachedRow[]): UnmarkedRow[] {
  const marked = new Set(reached.map((r) => r.index));
  const out: UnmarkedRow[] = [];
  ctx.draft.chains.forEach((c, i) => {
    if (!inBoth(ctx, i) || marked.has(i)) return;
    const rule = unmarkedRule(ctx, i, marked);
    if (rule !== undefined) out.push({ chainId: c.id, rule });
  });
  return out;
}

/** Draft chain `target` is reachable from draft chain `start` along the draft's links. */
function reaches(ctx: Ctx, start: number, target: number): boolean {
  const seen = new Set<number>([start]);
  const queue = [start];
  while (queue.length > 0) {
    const at = queue.shift() ?? start;
    if (at === target) return true;
    for (const l of ctx.links) {
      if (l.chain === at && !seen.has(l.provider)) {
        seen.add(l.provider);
        queue.push(l.provider);
      }
    }
  }
  return false;
}

function removedLinks(ctx: Ctx): RemovedLink[] {
  const fresh = newChainIds(ctx);
  return resolvedLinks(ctx.copy, ctx.ci).flatMap((l) => {
    const chainId = ctx.copy.chains[l.chain].id;
    const removed = ctx.copy.chains[l.provider].id;
    const index = ctx.di.chain.get(chainId);
    if (ctx.di.chain.has(removed) || index === undefined) return [];
    const candidates = fresh.filter((id) => !reaches(ctx, ctx.di.chain.get(id) ?? index, index));
    return [{ chainId, index, cause: l.cause, removed, candidates }];
  });
}

/** One removed flow: its name, the draft rows that still name it, and the draft's flows a row could
 *  be re-pointed to. */
function removedFlow(draft: FmeaDocument, flow: string, candidates: string[]): RemovedFlow {
  return { flow, chains: draft.chains.filter((c) => c.flows?.includes(flow)).map((c) => c.id), candidates };
}

/** Each flow in the copy the draft lacks, in copy order, with the surviving flows as candidates. */
function removedFlows(copy: FmeaDocument, draft: FmeaDocument): RemovedFlow[] {
  const survivors = (draft.flows ?? []).map((f) => f.id);
  const after = new Set(survivors);
  return (copy.flows ?? []).flatMap((f) => (after.has(f.id) ? [] : [removedFlow(draft, f.id, survivors)]));
}

/** Why an outside element is the `to` of no edge in the draft. */
function orphanWhy(ctx: Ctx, el: Element): string {
  const at = ctx.ci.element.get(el.id);
  if (at === undefined) return "it is added with no consumer";
  const last = ctx.copy.dependencies.findLast((e) => e.to === el.id);
  if (last !== undefined) {
    return ctx.di.element.has(last.from)
      ? `its last edge, from ${last.from}, was removed`
      : `its last edge, from ${last.from}, went with removed element ${last.from}`;
  }
  if (ctx.copy.elements[at].boundary !== el.boundary) return `its boundary changed to ${el.boundary} and no edge names it`;
  return "it had no consumer in the stored copy either";
}

function orphans(ctx: Ctx): Orphan[] {
  const providers = providerIds(ctx.draft);
  return ctx.draft.elements
    .filter((el, i) => ctx.di.element.get(el.id) === i && el.boundary !== "in_scope" && !providers.has(el.id))
    .map((el) => ({ element: el.id, why: orphanWhy(ctx, el) }));
}

function sameOccurrence(a: Rating, b: Rating): boolean {
  return a.value === b.value && a.evidence_kind === b.evidence_kind && a.evidence_ref === b.evidence_ref;
}

function changedProviders(ctx: Ctx): ChangedProvider[] {
  return ctx.links.flatMap((l) => {
    const provider = ctx.draft.chains[l.provider];
    const at = ctx.ci.chain.get(provider.id);
    if (at === undefined) return [];
    const before = ctx.copy.chains[at];
    const changed: ChangedProvider["changed"] = [];
    if (provider.failure_mode !== before.failure_mode) changed.push("failure_mode");
    if (!sameOccurrence(provider.ratings.O, before.ratings.O)) changed.push("O");
    if (changed.length === 0) return [];
    return [{ chainId: ctx.draft.chains[l.chain].id, index: l.chain, cause: l.cause, provider: provider.id, changed }];
  });
}

/** The stale rows, provider before consumer over the links among them; ties by draft index. */
function reratingOrder(ctx: Ctx, reached: ReachedRow[]): string[] {
  const stale = new Set(reached.map((r) => r.index));
  ctx.draft.chains.forEach((c, i) => { if (c.stale.flag && inBoth(ctx, i)) stale.add(i); });
  const links = ctx.links.filter((l) => stale.has(l.chain) && stale.has(l.provider));
  const waiting = new Map([...stale].map((i) => [i, links.filter((l) => l.chain === i).length]));
  const order: number[] = [];
  while (waiting.size > 0) {
    const ready = [...waiting].filter(([, n]) => n === 0).map(([i]) => i);
    const next = Math.min(...(ready.length > 0 ? ready : waiting.keys())); // a cycle, which validate.ts refuses: lowest index first
    waiting.delete(next);
    order.push(next);
    for (const l of links) if (l.provider === next && waiting.has(l.chain)) waiting.set(l.chain, (waiting.get(l.chain) ?? 0) - 1);
  }
  return order.map((i) => ctx.draft.chains[i].id);
}

export function diffUpdate(copy: FmeaDocument, draft: FmeaDocument): UpdateDiff {
  const p = pair(copy, draft);
  const ctx: Ctx = {
    ...p,
    links: resolvedLinks(draft, p.di),
    edges: diffEdges(copy, draft),
    elements: diffElements(copy, draft),
    functions: diffFunctions(copy, draft),
    flows: diffFlows(copy, draft),
    repointed: repointedChains(copy, draft),
  };
  const reached = reachedRows(ctx);
  return {
    edges: ctx.edges,
    elements: ctx.elements,
    functions: ctx.functions,
    flows: ctx.flows,
    reached,
    repointed: ctx.repointed,
    removedFlows: removedFlows(copy, draft),
    unmarked: unmarkedRows(ctx, reached),
    removedLinks: removedLinks(ctx),
    orphans: orphans(ctx),
    changedProviders: changedProviders(ctx),
    order: reratingOrder(ctx, reached),
  };
}

/** At most one UPDATE_BASELINE issue: a meta.id that differs, failing that a draft version the copy's
 *  version does not allow, which is the copy's version plus one under --check and either on the first run. */
export function baselineIssues(copy: FmeaDocument, draft: FmeaDocument, check: boolean): Issue[] {
  const issue = (message: string, pointer: string): Issue[] => [{ code: "UPDATE_BASELINE", rule: "update-baseline", message, pointer }];
  if (copy.meta.id !== draft.meta.id) return issue(`the stored copy has meta.id ${copy.meta.id} but the draft has ${draft.meta.id}`, ptr("meta", "id"));
  const c = copy.meta.version;
  const v = draft.meta.version;
  const allowed = check ? [c + 1] : [c, c + 1];
  if (allowed.includes(v)) return [];
  return issue(`the draft's meta.version ${v} is not ${check ? c + 1 : `${c} or ${c + 1}`} as the stored copy's meta.version ${c} requires`, ptr("meta", "version"));
}

interface CheckCtx extends Pair { reached: ReadonlyMap<number, ReachedRow>; removed: readonly RemovedLink[]; removedFlows: readonly RemovedFlow[]; flows: ReadonlyMap<string, number>; fresh: ReadonlySet<string> }
type CheckRule = (ctx: CheckCtx, i: number) => Issue[];

/** The draft's first index per flow id. */
function flowIndices(draft: FmeaDocument): Map<string, number> {
  const map = new Map<string, number>();
  (draft.flows ?? []).forEach((f, i) => { if (!map.has(f.id)) map.set(f.id, i); });
  return map;
}

function checkContext(copy: FmeaDocument, draft: FmeaDocument, diff: UpdateDiff): CheckCtx {
  const p = pair(copy, draft);
  return { ...p, reached: new Map(diff.reached.map((r) => [r.index, r])), removed: diff.removedLinks, removedFlows: diff.removedFlows, flows: flowIndices(draft), fresh: new Set(newChainIds(p)) };
}

function mismatch(rule: string, message: string, pointer: string): Issue[] {
  return [{ code: "UPDATE_MISMATCH", rule, message, pointer }];
}

function copyRow(ctx: CheckCtx, i: number): Chain | undefined {
  const at = copyRowIndex(ctx, i);
  return at === undefined ? undefined : ctx.copy.chains[at];
}

/** The draft row carries an entry of its history[] at the draft's meta.version. */
function hasClearingEntry(ctx: CheckCtx, i: number): boolean {
  return ctx.draft.chains[i].history.some((h) => h.version === ctx.draft.meta.version);
}

const staleMissing: CheckRule = (ctx, i) => {
  const reach = ctx.reached.get(i);
  const c = ctx.draft.chains[i];
  if (reach === undefined || c.stale.flag || hasClearingEntry(ctx, i)) return [];
  return mismatch("stale-missing", `chain ${c.id} is reached by ${reach.rule} but its stale.flag is false`, ptr("chains", i, "stale", "flag"));
};

/** `a` comes before `b` in `STALE_REASON_ORDER`. */
function earlier(a: StaleReason, b: StaleReason): boolean {
  return STALE_REASON_ORDER.indexOf(a) < STALE_REASON_ORDER.indexOf(b);
}

/** The reason the stored copy records on draft row `i`, when the copy flags that row. */
function copyReason(ctx: CheckCtx, i: number): StaleReason | undefined {
  const before = copyRow(ctx, i);
  return before?.stale.flag === true ? before.stale.reason : undefined;
}

/** Why no element or function rule reaches a row the stored copy holds and whose function and element
 *  the draft holds, when the reason is not that the part is unchanged: the copy's own reference is
 *  missing, the row's element in the copy is gone from the draft (a re-parent, or a merge onto an
 *  added element), or its function is new. `was` is the function the copy's row names. */
function copyCause(ctx: CheckCtx, c: Chain, was: string, reason: StaleReason): string | undefined {
  const before = functionElement(ctx.copy, ctx.ci, was);
  if (before !== undefined && !ctx.ci.element.has(before)) return `element ${before} is not in the stored copy`;
  if (before !== undefined && !ctx.di.element.has(before)) return `its element ${before} in the stored copy is removed in the draft`;
  if (reason === "function-changed" && !ctx.ci.fn.has(c.function)) return `function ${c.function} is new in this update`;
  return before === undefined ? `function ${was} is not in the stored copy` : undefined;
}

/** The flow part of a refusal: the flows the row still names, or that it names none. */
function flowPart(c: Chain): string {
  return c.flows !== undefined && c.flows.length > 0 ? `it names the same flows (${c.flows.join(", ")}), and no change to their users or steps reaches it` : "it names no flow";
}

/** What makes the stated reason one no rule gives the row, for a refusal to name, so that the run
 *  corrects the document rather than the reason. The draft is read first: the row is new, or names a
 *  function or element the draft lacks. Then the copy (`copyCause`). Else the part the reason names
 *  is unchanged in the draft. No missing reference is called unchanged or new. */
function unchangedPart(ctx: CheckCtx, i: number, reason: StaleReason): string {
  const c = ctx.draft.chains[i];
  const at = ctx.ci.chain.get(c.id);
  if (at === undefined) return `chain ${c.id} is new in this update`;
  if (reason === "flow-changed") return flowPart(c);
  const element = functionElement(ctx.draft, ctx.di, c.function);
  if (element === undefined) return `function ${c.function} is not in the draft`;
  if (!ctx.di.element.has(element)) return `element ${element} is not in the draft`;
  const cause = copyCause(ctx, c, ctx.copy.chains[at].function, reason);
  if (cause !== undefined) return cause;
  return reason === "element-changed" ? `element ${element} is unchanged in the draft` : `function ${c.function} is unchanged in the draft`;
}

/** The end of a stale-reason line: for a reason earlier than the one due, what did not change, and
 *  the stored copy's reason when the copy sets the due reason; for a later one, the copy's reason
 *  when the copy sets it. */
function reasonTail(ctx: CheckCtx, i: number, stated: StaleReason, due: StaleReason, reach: StaleReason): string {
  const records = due === reach ? "" : `the stored copy records ${due}`;
  if (earlier(stated, due)) return `: ${unchangedPart(ctx, i, stated)}${records === "" ? "" : `; ${records}`}`;
  return records === "" ? "" : ` where ${records}`;
}

/** On a row no rule reaches, a stated reason later in `STALE_REASON_ORDER` than the reason the
 *  stored copy records: no rule moves a reason later. An earlier one is `staleUnreached`'s, or
 *  unchecked for `control-removed` and `scales-version`. */
function laterThanCopy(ctx: CheckCtx, i: number): Issue[] {
  const c = ctx.draft.chains[i];
  const kept = copyReason(ctx, i);
  const stated = c.stale.reason;
  if (kept === undefined || stated === undefined || !earlier(kept, stated)) return [];
  return mismatch("stale-reason", `chain ${c.id} is reached by no rule but its stale.reason is ${stated} where the stored copy records ${kept}`, ptr("chains", i, "stale", "reason"));
}

/** The stated reason must equal the reason due: the reach's reason, or the reason the stored copy
 *  records on the row when that reason is earlier in `STALE_REASON_ORDER`. */
const staleReason: CheckRule = (ctx, i) => {
  const reach = ctx.reached.get(i);
  const c = ctx.draft.chains[i];
  const stated = c.stale.reason;
  if (!c.stale.flag) return [];
  if (reach === undefined) return laterThanCopy(ctx, i);
  const head = `chain ${c.id} is reached by ${reach.rule} but its stale.reason is ${stated ?? "absent"}`;
  if (stated === undefined) return mismatch("stale-reason", head, ptr("chains", i, "stale", "reason"));
  const kept = copyReason(ctx, i);
  const due = kept !== undefined && earlier(kept, reach.reason) ? kept : reach.reason;
  if (stated === due) return [];
  return mismatch("stale-reason", `${head}${reasonTail(ctx, i, stated, due, reach.reason)}`, ptr("chains", i, "stale", "reason"));
};

/** A row flagged in the copy keeps its since_version, reached or not; a newly flagged row a rule
 *  reaches takes the draft's version. */
const staleSinceVersion: CheckRule = (ctx, i) => {
  const c = ctx.draft.chains[i];
  const before = copyRow(ctx, i);
  const carried = before?.stale.flag === true;
  if (!c.stale.flag || (!carried && !ctx.reached.has(i))) return [];
  const want = carried ? before?.stale.since_version : ctx.draft.meta.version;
  const got = c.stale.since_version;
  if (got === want) return [];
  return mismatch("stale-since-version", `chain ${c.id} has stale.since_version ${got ?? "absent"} where ${want ?? "absent"} is due`, ptr("chains", i, "stale", "since_version"));
};

/** The reasons the diff computes in full; `control-removed` and `scales-version` it does not compute. */
const COMPUTED_REASONS: readonly StaleReason[] = ["element-changed", "function-changed", "flow-changed"];

/** A row no rule reaches may state a computed reason only when the stored copy records that reason on
 *  it; a reason later than the copy's is `laterThanCopy`'s. */
const staleUnreached: CheckRule = (ctx, i) => {
  const c = ctx.draft.chains[i];
  const stated = c.stale.reason;
  if (ctx.reached.has(i) || !c.stale.flag || stated === undefined || !COMPUTED_REASONS.includes(stated)) return [];
  const kept = copyReason(ctx, i);
  if (kept === stated || (kept !== undefined && earlier(kept, stated))) return [];
  const records = kept === undefined ? "" : `; the stored copy records ${kept}`;
  return mismatch("stale-unreached", `chain ${c.id} is flagged ${stated}, which no rule reaches and the stored copy does not record: ${unchangedPart(ctx, i, stated)}${records}`, ptr("chains", i, "stale", "reason"));
};

const FACTORS = ["S", "O", "D"] as const;

const ratingOutsideSet: CheckRule = (ctx, i) => {
  const c = ctx.draft.chains[i];
  const before = copyRow(ctx, i);
  if (before === undefined || c.stale.flag || hasClearingEntry(ctx, i)) return [];
  const f = FACTORS.find((k) => c.ratings[k].value !== before.ratings[k].value);
  if (f === undefined) return [];
  return mismatch("rating-outside-set", `chain ${c.id} is not stale but its ${f} moved from ${before.ratings[f].value} to ${c.ratings[f].value} with no history entry at version ${ctx.draft.meta.version}`,
    ptr("chains", i, "ratings", f, "value"));
};

/** A review a person's name stands on: the status is rescored or authored. */
function namedReview(review: RatingReview): boolean {
  return review.status === "rescored" || review.status === "authored";
}

/** A carried-forward rating keeps its rating object as stored. One issue per rating of a row the
 *  copy holds whose stored review is rescored or authored, whose draft review keeps that status,
 *  by and date, and whose rationale differs; S, O, D in order. A row the copy lacks is new and
 *  never read. Rule id rationale-under-kept-review. */
const rationaleUnderKeptReview: CheckRule = (ctx, i) => {
  const c = ctx.draft.chains[i];
  const before = copyRow(ctx, i);
  if (before === undefined) return [];
  return FACTORS.flatMap((f) => {
    const was = before.ratings[f];
    const now = c.ratings[f];
    if (!namedReview(was.review) || !sameReview(was.review, now.review) || was.rationale === now.rationale) return [];
    return mismatch("rationale-under-kept-review", `chain ${c.id} keeps the ${was.review.status} review of ${was.review.by ?? "absent"} on ${was.review.date ?? "absent"} on its ${f} but its rationale changed`,
      ptr("chains", i, "ratings", f, "rationale"));
  });
};

/** One issue per cause of the row still linked into a removed chain to a chain that is not new; a
 *  missing cause, or one with no chain, counts as dropped. */
const linkIntoRemoved: CheckRule = (ctx, i) => {
  const c = ctx.draft.chains[i];
  return ctx.removed.filter((r) => r.index === i).flatMap((r) => {
    const target = c.causes.at(r.cause)?.chain;
    if (target === undefined || ctx.fresh.has(target)) return [];
    return mismatch("link-into-removed", `cause ${r.cause} of chain ${c.id} links to ${target}, which is neither dropped nor a chain new in this update`, ptr("chains", i, "causes", r.cause, "chain"));
  });
};

/** One issue per row still naming a flow this update removes: that name resolves to no flow. */
const removedFlowStillNamed: CheckRule = (ctx, i) => {
  const c = ctx.draft.chains[i];
  return (c.flows ?? []).flatMap((flow, pos) => ctx.removedFlows.some((r) => r.flow === flow)
    ? mismatch("removed-flow-still-named", `chain ${c.id} names ${flow}, which this update removes`, ptr("chains", i, "flows", pos))
    : []);
};

/** One issue per draft flow that a row names and that has no source whose kind is not catalog: the
 *  denominator would rest on a catalog row alone. The issue is given at the first row naming the
 *  flow and lists every row naming it, in draft order. It reads the draft only, so its message
 *  states the draft's sources, not a change. A name with no draft flow is the guard above's. */
const flowSourcesLost: CheckRule = (ctx, i) => {
  const c = ctx.draft.chains[i];
  return [...new Set(c.flows ?? [])].flatMap((flow) => {
    const at = ctx.flows.get(flow);
    if (at === undefined || (ctx.draft.flows?.[at].sources ?? []).some((s) => s.kind !== "catalog")) return [];
    const naming = chainsNaming(ctx, flow);
    if (naming[0] !== i) return [];
    const ids = naming.map((n) => ctx.draft.chains[n].id);
    return mismatch("flow-sources-lost", `flow ${flow} is named by ${ids.length === 1 ? "chain" : "chains"} ${ids.join(", ")} and has no source whose kind is not catalog`, ptr("flows", at, "sources"));
  });
};

const CHECK_RULES: readonly CheckRule[] = [staleMissing, staleReason, staleSinceVersion, staleUnreached, ratingOutsideSet, rationaleUnderKeptReview, linkIntoRemoved, removedFlowStillNamed, flowSourcesLost];

/** The UPDATE_MISMATCH issues of --check, rows in draft order, one line per row per rule in rule order. */
export function mismatchIssues(copy: FmeaDocument, draft: FmeaDocument, diff: UpdateDiff): Issue[] {
  const ctx = checkContext(copy, draft, diff);
  return draft.chains.flatMap((_, i) => CHECK_RULES.flatMap((rule) => rule(ctx, i)));
}

function section(name: string, items: string[]): string[] {
  return [`${name}:`, ...(items.length > 0 ? items : ["none"]).map((x) => `  ${x}`)];
}

function counted(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

function changeLine(change: Change, name: string, fields: readonly string[]): string {
  return change === "changed" ? `changed ${name}: ${fields.join(", ")}` : `${change} ${name}`;
}

function removedLine(r: RemovedLink): string {
  const head = `/chains/${r.index}/causes/${r.cause} into ${r.removed}`;
  return r.candidates.length > 0 ? `${head}: repoint to ${r.candidates.join(", ")}, or drop` : `${head}: drop`;
}

/** The removed-flow guard's line: the rows that still name the flow and where they could point. */
function removedFlowLine(r: RemovedFlow): string {
  if (r.chains.length === 0) return `${r.flow}: named by no chain`;
  const head = `${r.flow}: named by ${r.chains.join(", ")}`;
  return r.candidates.length > 0 ? `${head}; repoint to ${r.candidates.join(", ")}, or drop` : `${head}; drop`;
}

/** The stdout of update-check.ts: one section per part of the diff, then the counts line. */
export function diffLines(diff: UpdateDiff, check: boolean): string[] {
  const providers = check ? section("consumer causes whose linked chain changed", diff.changedProviders.map((p) => `/chains/${p.index}/causes/${p.cause} into ${p.provider}: ${p.changed.join(", ")}`)) : [];
  const counts = [
    counted(diff.edges.length, "edge change", "edge changes"),
    counted(diff.elements.length, "element change", "element changes"),
    counted(diff.functions.length, "function change", "function changes"),
    counted(diff.reached.length, "stale row", "stale rows"),
    counted(diff.unmarked.length, "unmarked row", "unmarked rows"),
    counted(diff.removedLinks.length, "link into a removed chain", "links into removed chains"),
    counted(diff.orphans.length, "outside element with no consumer", "outside elements with no consumer"),
    counted(diff.flows.length, "flow change", "flow changes"),
    counted(diff.repointed.length, "chain re-pointed", "chains re-pointed"),
    ...(check ? [counted(diff.changedProviders.length, "changed provider", "changed providers")] : []),
  ];
  return [
    ...section("edges", diff.edges.map((e) => changeLine(e.change, `${e.from} to ${e.to}`, e.fields))),
    ...section("elements", diff.elements.map((e) => changeLine(e.change, e.id, e.fields))),
    ...section("functions", diff.functions.map((f) => changeLine(f.change, f.id, f.fields))),
    ...section("flows", diff.flows.map((f) => changeLine(f.change, f.id, f.fields))),
    ...section("chains re-pointed", diff.repointed.map((r) => `${r.chainId}: ${flowList(r.from)} to ${flowList(r.to)}`)),
    ...section("flows removed", diff.removedFlows.map(removedFlowLine)),
    ...section("stale", diff.reached.map((r) => `${r.chainId}: ${r.rule}`)),
    ...section("unmarked", diff.unmarked.map((r) => `${r.chainId}: ${r.rule}`)),
    ...section("links into removed chains", diff.removedLinks.map(removedLine)),
    ...section("outside elements with no consumer", diff.orphans.map((o) => `${o.element}: ${o.why}`)),
    ...providers,
    ...section("re-rating order", diff.order.length > 0 ? [diff.order.join(", ")] : []),
    `update-check: ${counts.join(", ")}`,
  ];
}
