// The tracker-neutral item built for each action of an analysis. Pure: no tracker, no network.

import { createHash } from "node:crypto";
import { ptr } from "../pointer.ts";
import type { Action, Cause, Chain, Control, Element, Factor, FmeaDocument, Priority, Rating, Ratings, TrackerConfig } from "../types.ts";
import { DONE_CLOSE, DONE_DECISION, DONE_OTHER, NO_CONTROL } from "./passages.ts";
import type { Passage } from "./passages.ts";
import type { Block, Section, TrackedItem } from "./provider.ts";

export interface ActionRef { key: string; pointer: string; chain: Chain; action: Action; handoff: boolean }

const TITLE_LIMIT = 100;
// The schema's `plainId` pattern (schemas/fmea.schema.json), kept identical to it.
export const PLAIN_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;

/** `<meta id>/<chain id>/<action id>`: the plain-id grammar has no "/", so the key splits back. */
export function itemKey(metaId: string, chainId: string, actionId: string): string {
  return `${metaId}/${chainId}/${actionId}`;
}

/** The three ids of a key, or null when it is not three plain ids. */
export function splitKey(key: string): [string, string, string] | null {
  const parts = key.split("/");
  if (parts.length !== 3 || !parts.every((p) => PLAIN_ID.test(p))) return null;
  return [parts[0], parts[1], parts[2]];
}

function collapse(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** The first 12 hexadecimal characters of the SHA-256 of the description, whitespace collapsed. */
export function textHash(description: string): string {
  return createHash("sha256").update(collapse(description)).digest("hex").slice(0, 12);
}

/** Every action, with its key, its pointer and its row's handoff flag, in document order. */
export function actionRefs(doc: FmeaDocument): ActionRef[] {
  const refs: ActionRef[] = [];
  doc.chains.forEach((chain, i) => {
    chain.actions.forEach((action, j) => {
      refs.push({
        key: itemKey(doc.meta.id, chain.id, action.id),
        pointer: ptr("chains", i, "actions", j),
        chain,
        action,
        handoff: chain.handoff !== undefined,
      });
    });
  });
  return refs;
}

function titleOf(description: string, fallback: string): string {
  const text = collapse(description);
  if (text === "") return fallback;
  const points = Array.from(text);
  if (points.length <= TITLE_LIMIT) return text;
  const head = points.slice(0, TITLE_LIMIT);
  const space = head.lastIndexOf(" ");
  const cut = space > 0 ? head.slice(0, space) : head;
  return cut.join("") + "…";
}

function priorityFact(ratings: Ratings, priority: Priority): string {
  const { S, O, D } = ratings;
  const line = `${priority.value} (S ${S.value}, O ${O.value}, D ${D.value})`;
  const provisional = [S, O, D].some((r) => r.review.status === "provisional");
  return provisional ? `${line}, resting on provisional ratings` : line;
}

const fact = (label: string, value: string): Block => ({ kind: "fact", label, value });
const list = (label: string, items: string[]): Block => ({ kind: "list", label, items });
const text = (words: Passage): Block => ({ kind: "text", text: words });

/** An enum id as words: each "_" a space. */
const words = (id: string): string => id.replaceAll("_", " ");

function elementFact(element: Element): string {
  const security = element.security_relevant ? ", security-relevant" : "";
  return `${element.name} (${words(element.kind)}, ${words(element.boundary)}${security})`;
}

/** The function and the element of the chain. Validation refuses a document in which either does not resolve, so a miss here is a fault in the caller. */
function whereSection(doc: FmeaDocument, chain: Chain): Section {
  const fn = doc.functions.find((f) => f.id === chain.function);
  if (fn === undefined) throw new Error(`buildItem: chain ${chain.id} names the function ${chain.function}, which the document does not hold`);
  const element = doc.elements.find((e) => e.id === fn.element);
  if (element === undefined) throw new Error(`buildItem: function ${fn.id} names the element ${fn.element}, which the document does not hold`);
  const blocks = [fact("Element", elementFact(element)), fact("Function", fn.statement), fact("For whom", fn.for_whom)];
  if (fn.conditions.length > 0) blocks.push(list("Conditions", fn.conditions));
  return { heading: "Where", blocks };
}

function causeItem(cause: Cause): string {
  const tags = [...(cause.origin === undefined ? [] : [`origin: ${cause.origin}`]), ...(cause.adversarial === true ? ["adversarial"] : [])];
  return tags.length === 0 ? cause.text : `${cause.text} (${tags.join(", ")})`;
}

/** The evidence words, then the ref when it says something: the schema lets a ref be empty. */
function withRef(evidence: string, ref: string | undefined): string {
  return ref === undefined || ref.trim() === "" ? evidence : `${evidence}, ${ref}`;
}

function controlItem(control: Control): string {
  const { kind, ref } = control.evidence;
  const named = kind === "none" ? "no evidence" : `evidence: ${words(kind)}`;
  return `${control.kind}, ${control.status}: ${control.description} (${withRef(named, ref)})`;
}

function failureSection(chain: Chain): Section {
  const blocks = [fact("Failure mode", chain.failure_mode)];
  if (chain.trigger !== undefined) blocks.push(fact("Trigger", chain.trigger));
  blocks.push(
    fact("Local effect", chain.effects.local),
    fact("Next-level effect", chain.effects.next_level),
    fact("End effect", chain.effects.end),
    list("Causes", chain.causes.map(causeItem)),
    chain.controls.length > 0 ? list("Controls", chain.controls.map(controlItem)) : text(NO_CONTROL),
  );
  return { heading: "The failure", blocks };
}

function reviewOf(rating: Rating): string {
  const { status, by, date } = rating.review;
  if (status === "provisional") return "provisional";
  const name = status === "rescored" ? "re-scored" : "authored";
  return `${name}${by === undefined ? "" : ` by ${by}`}${date === undefined ? "" : ` on ${date}`}`;
}

function ratingValue(rating: Rating): string {
  const evidence = withRef(`evidence: ${words(rating.evidence_kind)}`, rating.evidence_ref);
  return `${rating.rationale} (${evidence}; ${reviewOf(rating)})`;
}

const FACTORS: readonly Factor[] = ["S", "O", "D"];

/** One fact per rating, labelled `<prefix><factor> <value>`. */
function ratingFacts(ratings: Ratings, prefix: string): Block[] {
  return FACTORS.map((f) => fact(`${prefix}${f} ${ratings[f].value}`, ratingValue(ratings[f])));
}

/** The chain's priority and ratings; then, on a chain rated again after a completed action, the post-action priority and ratings. */
function prioritySection(chain: Chain): Section {
  const blocks = [fact("Chain priority", priorityFact(chain.ratings, chain.priority)), fact("Table", chain.priority.table), ...ratingFacts(chain.ratings, "")];
  const { post_ratings, post_priority } = chain;
  if (post_ratings !== undefined && post_priority !== undefined) {
    blocks.push(fact("Priority after actions", priorityFact(post_ratings, post_priority)), ...ratingFacts(post_ratings, "Post-action "));
  }
  return { heading: "Priority", blocks };
}

function staleValue(chain: Chain): string {
  const { reason, since_version } = chain.stale;
  return `${reason ?? "flagged"}${since_version === undefined ? "" : ` since version ${since_version}`}`;
}

function actionSection(chain: Chain, action: Action): Section {
  const blocks = [fact("Owner", action.owner), fact("Target date", action.target_date), fact("Status when created", action.status)];
  if (chain.handoff !== undefined) blocks.push(fact("Threat-model handoff", chain.handoff.reason));
  if (chain.stale.flag) blocks.push(fact("Stale", staleValue(chain)));
  if (chain.source_incident !== undefined) blocks.push(fact("Chain seeded from incident", chain.source_incident));
  if (action.source_incident !== undefined) blocks.push(fact("Action carried over from incident", action.source_incident));
  const others = chain.actions.filter((a) => a.id !== action.id);
  if (others.length > 0) blocks.push(list("Other actions on this chain", others.map((a) => `${a.id}: ${a.status}`)));
  return { heading: "This action", blocks };
}

function doneSection(action: Action): Section {
  return { heading: "Done when", blocks: [text(action.status === "Decision pending" ? DONE_DECISION : DONE_OTHER), text(DONE_CLOSE)] };
}

/** The item for one action: the same content for every tracker (§7). */
export function buildItem(doc: FmeaDocument, config: TrackerConfig, ref: ActionRef): TrackedItem {
  const { chain, action } = ref;
  const sections = [whereSection(doc, chain), failureSection(chain), prioritySection(chain), actionSection(chain, action), doneSection(action)];
  const origin = { analysis: doc.meta.name, version: doc.meta.version, chain: chain.id, action: action.id };
  return {
    key: ref.key,
    text: textHash(action.description),
    label: config.label,
    due: action.target_date,
    content: {
      title: titleOf(action.description, `${chain.id}/${action.id}`),
      action: action.description,
      sections,
      origin: config.record_url === undefined ? origin : { ...origin, url: `${config.record_url}#row-${chain.id}` },
    },
  };
}
