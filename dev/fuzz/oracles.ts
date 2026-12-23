// What the designs say the right answer is, restated without the code under
// test. It imports types from the skill, and nothing else from it.

import { createHash } from "node:crypto";
import type { RemoteItem } from "../../skills/fmea-software/scripts/lib/tracker/provider.ts";
import type { ActionStatus, FmeaDocument, ObservedState, TrackerConfig } from "../../skills/fmea-software/scripts/lib/types.ts";
import type { Listing, Stamp } from "./arb-jira.ts";

type Fields = Record<string, unknown>;

function isFields(value: unknown): value is Fields {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The first fault of several, or null when there is none. */
function firstOf(faults: readonly (string | null)[]): string | null {
  return faults.find((fault) => fault !== null) ?? null;
}

/** The first key of an object outside the ones its rule names. */
function strayKey(fields: Fields, named: readonly string[], at: string): string | null {
  const stray = Object.keys(fields).find((key) => !named.includes(key));
  return stray === undefined ? null : `${at} has the key ${stray}`;
}

/** What each node that holds others may hold, and how many at least. */
const PARENTS: Record<string, { children: readonly string[]; least: number }> = {
  doc: { children: ["paragraph", "bulletList"], least: 0 },
  paragraph: { children: ["text"], least: 0 },
  bulletList: { children: ["listItem"], least: 1 },
  listItem: { children: ["paragraph"], least: 1 },
};

function markFault(mark: unknown, at: string): string | null {
  if (!isFields(mark)) return `${at} is not an object`;
  if (mark.type === "strong" || mark.type === "code") return strayKey(mark, ["type"], at);
  if (mark.type !== "link") return `${at} is of the type ${String(mark.type)}`;
  if (!isFields(mark.attrs) || typeof mark.attrs.href !== "string") return `${at} has no href`;
  return firstOf([strayKey(mark, ["type", "attrs"], at), strayKey(mark.attrs, ["href"], `${at}/attrs`)]);
}

function marksFault(marks: unknown, at: string): string | null {
  if (!Array.isArray(marks)) return `${at} is not an array`;
  const types = marks.map((mark: unknown) => (isFields(mark) ? mark.type : undefined));
  if (types.includes("code") && types.includes("strong")) return `${at} has code beside strong`;
  return firstOf(marks.map((mark, i) => markFault(mark, `${at}/${i}`)));
}

function textFault(node: Fields, at: string): string | null {
  if (typeof node.text !== "string" || node.text === "") return `${at} has no text`;
  return firstOf([strayKey(node, ["type", "text", "marks"], at), "marks" in node ? marksFault(node.marks, `${at}/marks`) : null]);
}

function nodeFault(node: unknown, allowed: readonly string[], at: string): string | null {
  if (!isFields(node)) return `${at} is not an object`;
  const type = String(node.type);
  if (!allowed.includes(type)) return `${at} is of the type ${type}`;
  if (type === "text") return textFault(node, at);
  const { children, least } = PARENTS[type];
  const { content } = node;
  if (!Array.isArray(content) || content.length < least) return `${at} holds no list of ${least} or more nodes`;
  return firstOf([
    strayKey(node, type === "doc" ? ["version", "type", "content"] : ["type", "content"], at),
    ...content.map((child, i) => nodeFault(child, children, `${at}/content/${i}`)),
  ]);
}

/** The first way in which a value is not a description Jira accepts, or null
 *  when it is one. The rules are Atlassian's published schema, the file
 *  json-schema/v1/full.json of @atlaskit/adf-schema 57.9.2, narrowed to the
 *  nodes and marks that section 9 of the Jira design allows. */
export function adfFault(value: unknown): string | null {
  if (isFields(value) && value.version !== 1) return "the document is not of version 1";
  return nodeFault(value, ["doc"], "the document");
}

/** Whether the text holds a control character or a line or paragraph separator:
 *  what section 9 of the Jira design, and I2 in section 19.4 of the
 *  work-tracking design, replace by a space. */
export function rawControl(value: string): boolean {
  return /[\p{Cc}\p{Zl}\p{Zp}]/u.test(value);
}

const ZERO_WIDTH_NO_BREAK_SPACE = String.fromCodePoint(0xfeff);

/** Whether nothing is left of a title once controls and white space go. White
 *  space is what ECMAScript trims, the zero width no-break space included
 *  (the fuzz-testing design, section 5, P5). */
export function isBlankTitle(title: string): boolean {
  return Array.from(title).every((ch) => ch === ZERO_WIDTH_NO_BREAK_SPACE || /[\p{Cc}\p{Z}]/u.test(ch));
}

const within = (value: number, least: number, most: number): boolean => value >= least && value <= most;

/** Whether the text holds a raw control or a bidi control: what no message may
 *  show as it came from acli (Jira design, end of section 7). */
export function terminalUnsafe(value: string): boolean {
  const bidi = Array.from(value, (ch) => ch.codePointAt(0) ?? 0).some((code) => within(code, 0x202a, 0x202e) || within(code, 0x2066, 0x2069));
  return bidi || rawControl(value);
}

/** The neutral state of an item, by the table of the Jira design, section 8. */
export function expectedState(
  category: string,
  names: readonly string[],
  lists: { done: readonly string[]; dropped: readonly string[] },
): ObservedState | "refused" {
  if (["new", "indeterminate", "undefined"].includes(category)) return "open";
  if (category !== "done") return "refused";
  const table = [["dropped", lists.dropped], ["done", lists.done]] as const;
  return table.find(([, list]) => names.some((name) => list.includes(name)))?.[0] ?? "closed";
}

function daysIn(year: number, month: number): number {
  if (month === 2) return year % 400 === 0 || (year % 4 === 0 && year % 100 !== 0) ? 29 : 28;
  return [4, 6, 9, 11].includes(month) ? 30 : 31;
}

function isReal({ year, month, day, hour, minute, second, t, fraction, offset }: Stamp): boolean {
  const date = within(month, 1, 12) && within(day, 1, daysIn(year, month));
  const time = within(hour, 0, 23) && within(minute, 0, 59) && within(second, 0, 59);
  const zone = "letter" in offset ? offset.letter === "Z" : within(offset.hour, 0, 23) && within(offset.minute, 0, 59);
  return date && time && zone && t === "T" && fraction !== ".";
}

type CalendarDay = Pick<Stamp, "year" | "month" | "day">;

function dayBefore({ year, month, day }: CalendarDay): CalendarDay {
  if (day > 1) return { year, month, day: day - 1 };
  return month > 1 ? { year, month: month - 1, day: daysIn(year, month - 1) } : { year: year - 1, month: 12, day: 31 };
}

function dayAfter({ year, month, day }: CalendarDay): CalendarDay {
  if (day < daysIn(year, month)) return { year, month, day: day + 1 };
  return month < 12 ? { year, month: month + 1, day: 1 } : { year: year + 1, month: 1, day: 1 };
}

/** The UTC date of a timestamp, or null when it is not a real one in the form
 *  Jira writes. Computed from its own calendar (Jira design, section 8 as
 *  amended; plan ruling R3). An offset is under a day, so UTC is on the day
 *  written or on the one beside it, 0000-12-31 for the first of the years drawn. */
export function utcDateOf(stamp: Stamp): string | null {
  if (!isReal(stamp)) return null;
  const { offset } = stamp;
  const ahead = "letter" in offset ? 0 : (offset.hour * 60 + offset.minute) * (offset.sign === "-" ? -1 : 1);
  const minutes = stamp.hour * 60 + stamp.minute - ahead;
  const beside = minutes < 0 ? dayBefore(stamp) : dayAfter(stamp);
  const { year, month, day } = within(minutes, 0, 24 * 60 - 1) ? stamp : beside;
  return [String(year).padStart(4, "0"), String(month).padStart(2, "0"), String(day).padStart(2, "0")].join("-");
}

/** The refusal codes a listing may be answered with; empty when it is sound
 *  (Jira design, section 7: `listMarked`, and `read` for the grammar of an id;
 *  section 5.1 for that of a key). The design does not say which fault decides
 *  when there are several. */
export function listingFaults({ count, entries }: Listing): ReadonlySet<string> {
  const incomplete = entries.length < count || new Set(entries.map(({ id }) => id)).size < entries.length;
  const unreadable = entries.some(({ id, key, description }) =>
    !/^[1-9][0-9]*$/.test(id) || !/^[A-Z][A-Z0-9_]*-[1-9][0-9]*$/.test(key) || !["none", "marked"].includes(description));
  return new Set([...(incomplete ? ["TRACKER_UNAVAILABLE"] : []), ...(unreadable ? ["TRACKER_REJECTED"] : [])]);
}

/** Every request of each method, whole, for a configuration; the read is of the
 *  item 10015. The summary and the path of the description file are left as
 *  empty values (Jira design, sections 6 and 7; section 5.1 for the default type). */
export function expectedCalls(config: TrackerConfig): { describe: string[][]; list: string[][]; create: string[][]; read: string[][] } {
  const { project, label, type = "Task", parent } = config;
  const auth = ["jira", "auth", "status"];
  const search = ["jira", "workitem", "search", `--jql=project = "${project}" AND labels = "${label}"`];
  const parentView = parent === undefined ? [] : [["jira", "workitem", "view", parent, "--fields=project,issuetype", "--json"]];
  const parentFlag = parent === undefined ? [] : [`--parent=${parent}`];
  return {
    describe: [auth, ["jira", "project", "view", `--key=${project}`, "--json"], ...parentView],
    list: [[...search, "--count"], [...search, "--fields=description,labels", "--paginate", "--json"]],
    create: [auth, ["jira", "workitem", "create", `--project=${project}`, `--type=${type}`, "--summary=", `--label=${label}`, ...parentFlag, "--description-file=", "--json"]],
    read: [["jira", "workitem", "view", "10015", "--fields=status,resolution,resolutiondate,description", "--json"]],
  };
}

/** The three parts of a marker key, or null when it is not three plain ids joined by `/`
 *  (work-tracking design, section 5.1). */
function keyParts(key: string): string[] | null {
  const parts = key.split("/");
  return parts.length === 3 && parts.every((part) => /^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(part)) ? parts : null;
}

/** The text hash of a description (work-tracking design, section 5.1). The design does not say
 *  whether the ends are trimmed. */
export function expectedHash(description: string): string {
  return createHash("sha256").update(description.replace(/\s+/g, " ")).digest("hex").slice(0, 12);
}

/** A finding of a plan: its kind, the key it names if any, and the items it is about. */
export interface ExpectedFinding { kind: string; key?: string; urls: string[] }

/** The findings in one order, each with the set of its urls sorted: the design gives neither order. */
export function sortedFindings(findings: readonly ExpectedFinding[]): ExpectedFinding[] {
  const sorted = findings.map((finding) => ({ ...finding, urls: [...new Set(finding.urls)].sort() }));
  const rank = ({ kind, key = "", urls }: ExpectedFinding): string => [kind, key, ...urls].join(" ");
  return sorted.sort((a, b) => (rank(a) < rank(b) ? -1 : 1));
}

interface PlannedWork { key: string; hash: string; status: ActionStatus; link?: { id: string; url: string } }

function outcomeFor({ key, hash, status, link }: PlannedWork, ours: readonly RemoteItem[]): { key: string; outcome: string; text_changed?: boolean } {
  if (link !== undefined) return { key, outcome: "linked" };
  const carriers = ours.filter(({ marker }) => marker?.key === key);
  if (carriers.length >= 2) return { key, outcome: "blocked" };
  if (carriers.length === 1) return { key, outcome: "adopt", text_changed: carriers[0].marker?.text !== hash };
  return { key, outcome: status === "Completed" || status === "Not Implemented" ? "skip" : "create" };
}

/** `duplicate` once for a key that two or more items of ours carry, and `orphan` for a single item
 *  whose key belongs to no action without a link. */
function findingsOfOurs(works: readonly PlannedWork[], ours: readonly RemoteItem[]): ExpectedFinding[] {
  const waiting = works.filter(({ link }) => link === undefined).map(({ key }) => key);
  return [...new Set(ours.flatMap(({ marker }) => (marker === null ? [] : [marker.key])))].flatMap((key) => {
    const urls = ours.filter(({ marker }) => marker?.key === key).map(({ link }) => link.url);
    if (urls.length >= 2) return [{ kind: "duplicate", key, urls }];
    return waiting.includes(key) ? [] : [{ kind: "orphan", key, urls }];
  });
}

/** `link-mismatch` for each action whose item, when it is listed, does not carry its key, and
 *  `link-shared` once for each item that two or more actions link to. */
function findingsOfLinks(works: readonly PlannedWork[], marked: readonly RemoteItem[]): ExpectedFinding[] {
  const mismatched = works.flatMap(({ key, link }) => marked
    .filter((item) => item.link.id === link?.id && item.marker?.key !== key)
    .map((item) => ({ kind: "link-mismatch", key, urls: [item.link.url] })));
  const links = works.flatMap(({ link }) => (link === undefined ? [] : [link]));
  const shared = links
    .filter(({ id }, i) => links.findIndex((other) => other.id === id) === i && links.filter((other) => other.id === id).length >= 2)
    .map(({ url }) => ({ kind: "link-shared", urls: [url] }));
  return [...mismatched, ...shared];
}

/** The outcome of each action in document order, and the findings, sorted, with
 *  each one's urls sorted, by section 6.1 of the work-tracking design. */
export function expectedPlan(
  doc: FmeaDocument,
  marked: readonly RemoteItem[],
): { actions: { key: string; outcome: string; text_changed?: boolean }[]; findings: ExpectedFinding[] } {
  const works = doc.chains.flatMap((chain) => chain.actions.map((action): PlannedWork => ({
    key: `${doc.meta.id}/${chain.id}/${action.id}`, hash: expectedHash(action.description), status: action.status, link: action.tracker,
  })));
  const unclaimed = marked.filter((item) => !works.some(({ link }) => link?.id === item.link.id));
  const analysisOf = ({ marker }: RemoteItem): string | undefined => (marker === null ? undefined : keyParts(marker.key)?.[0]);
  const ours = unclaimed.filter((item) => analysisOf(item) === doc.meta.id);
  const unmarked = unclaimed.filter((item) => analysisOf(item) === undefined).map(({ link }) => ({ kind: "unmarked", urls: [link.url] }));
  return {
    actions: works.map((work) => outcomeFor(work, ours)),
    findings: sortedFindings([...findingsOfOurs(works, ours), ...unmarked, ...findingsOfLinks(works, marked)]),
  };
}
