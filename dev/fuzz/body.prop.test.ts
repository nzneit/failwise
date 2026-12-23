// What an item says, on Jira and on GitHub: P4, P5, P15 and P16.
import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import * as fc from "fast-check";
import { TRACKED } from "../../skills/fmea-software/scripts/tracker-acli.ts";
import { checkSchema, loadSchema } from "../../skills/fmea-software/scripts/lib/schema.ts";
import * as github from "../../skills/fmea-software/scripts/lib/tracker/github-body.ts";
import { actionRefs, buildItem } from "../../skills/fmea-software/scripts/lib/tracker/items.ts";
import * as jira from "../../skills/fmea-software/scripts/lib/tracker/jira-body.ts";
import type { AdfDoc, AdfMark, AdfNode } from "../../skills/fmea-software/scripts/lib/tracker/jira-body.ts";
import type { TrackedItem } from "../../skills/fmea-software/scripts/lib/tracker/provider.ts";
import type { FmeaDocument } from "../../skills/fmea-software/scripts/lib/types.ts";
import { blank, drawnDocument, text } from "./arb.ts";
import type { DrawnDocument } from "./arb.ts";
import { adfFault, isBlankTitle, rawControl } from "./oracles.ts";
import { property } from "./property.ts";

const SCHEMA = loadSchema();
const SUMMARY_LIMIT = 255;

const points = (value: string): number => Array.from(value).length;

/** The item of every action of a document the schema accepts, under the document's own target. */
function itemsOf(doc: FmeaDocument): TrackedItem[] {
  assert.deepEqual(checkSchema(doc, SCHEMA), []);
  const { tracker } = doc.meta;
  assert.ok(tracker);
  return actionRefs(doc).map((ref) => buildItem(doc, tracker, ref));
}

const markerOf = ({ key, text: hash }: TrackedItem): { key: string; text: string } => ({ key, text: hash });

/** The texts the twin replaced: the generator puts hostile text only where an item shows it. */
function hostileTexts({ doc, twin }: DrawnDocument): string[] {
  const differing = (a: unknown, b: unknown): string[] => {
    if (typeof a === "string") return a === b ? [] : [a];
    if (typeof a !== "object" || a === null) return [];
    const other = Object.entries(b as object);
    return Object.values(a).flatMap((value, i) => differing(value, other[i][1]));
  };
  return differing(doc, twin);
}

/** Where the item's one link goes, or null when the document names no report. */
function reportLink(doc: FmeaDocument): string | null {
  const url = doc.meta.tracker?.record_url;
  return url === undefined ? null : `${url}#row-${doc.chains[0].id}`;
}

/** What an editor may leave on a description without unmaking its marker (Jira design, section 9). */
interface Noise { attrs: boolean; marks: AdfMark[] | null; before: string; after: string; inline: AdfNode[]; paragraphs: AdfNode[] }

const space = fc.constantFrom(" ", "  ", "\t", "\n", String.fromCodePoint(0xa0));
const padding = fc.oneof(fc.constant(""), space);
const blankInline = fc.array(fc.oneof(
  fc.constant<AdfNode>({ type: "hardBreak" }),
  space.map((value): AdfNode => ({ type: "text", text: value })),
), { maxLength: 3 });

const noise: fc.Arbitrary<Noise> = fc.record({
  attrs: fc.boolean(),
  marks: fc.constantFrom<AdfMark[] | null>(null, [], [{ type: "code" }], [{ type: "strong" }]),
  before: padding,
  after: padding,
  inline: blankInline,
  paragraphs: fc.array(fc.oneof(
    fc.constant<AdfNode>({ type: "paragraph" }),
    blankInline.map((content): AdfNode => ({ type: "paragraph", content })),
  ), { maxLength: 2 }),
});

function withAttrs(node: AdfNode): AdfNode {
  const own = { ...node, attrs: { ...node.attrs, localId: "afe9c307238a" } };
  return node.content === undefined ? own : { ...own, content: node.content.map(withAttrs) };
}

/** The description as an editor may leave it, its marker still the last thing in it. */
function edited(description: AdfDoc, { attrs, marks, before, after, inline, paragraphs }: Noise): AdfDoc {
  const marker = description.content.at(-1)?.content?.[0];
  assert.ok(marker);
  const padded: AdfNode = { type: "text", text: `${before}${marker.text}${after}` };
  const last: AdfNode = { type: "paragraph", content: [marks === null ? padded : { ...padded, marks }, ...inline] };
  const content = [...description.content.slice(0, -1), last, ...paragraphs];
  return { ...description, content: attrs ? content.map(withAttrs) : content };
}

const WORD: AdfNode = { type: "text", text: "after" };
/** What unmakes a marker inside its own paragraph: a second text beside it, or a word in its own text. */
const spoiled = (left: Noise): Noise[] => [{ ...left, inline: [...left.inline, WORD] }, { ...left, before: "before " }, { ...left, after: " after" }];

const AFTER: AdfNode = { type: "paragraph", content: [WORD] };
const follower = fc.constantFrom<AdfNode>(AFTER, { type: "bulletList", content: [{ type: "listItem", content: [AFTER] }] });

property(
  "P4 the marker is read back, after an editor's noise too, and not when something follows it",
  fc.record({ drawn: drawnDocument("jira"), noise, follower }),
  (value, reach) => {
    for (const item of itemsOf(value.drawn.doc)) {
      const description = jira.renderDescription(item);
      assert.deepEqual(jira.readMarker(description), markerOf(item));
      reach("plain");
      const noisy = edited(description, value.noise);
      assert.deepEqual(jira.readMarker(noisy), markerOf(item));
      if (!isDeepStrictEqual(noisy, description)) reach("noisy");
      const followed = { ...noisy, content: [...noisy.content, value.follower, ...value.noise.paragraphs] };
      assert.equal(jira.readMarker(followed), null);
      for (const left of spoiled(value.noise)) assert.equal(jira.readMarker(edited(description, left)), null, "a marker with more text in its paragraph");
      reach("followed");
    }
  },
  { floors: { plain: 0.1, noisy: 0.1, followed: 0.1 } },
);

const letter = fc.constantFrom("a", "Z", String.fromCodePoint(0xe9), String.fromCodePoint(0x1d4b3));

/** A title of letters and single spaces around the limit, half of them with a space where the cut
 *  ends. A space stands only at an even index, so no two are side by side; 254 is the index of the
 *  255th code point. */
const longTitle = fc.boolean().chain((spaceAtCut) => fc
  .tuple(
    fc.integer({ min: spaceAtCut ? SUMMARY_LIMIT + 1 : 250, max: 260 }).chain((length) => fc.array(letter, { minLength: length, maxLength: length })),
    fc.uniqueArray(fc.integer({ min: 1, max: 126 }).map((half) => half * 2), { maxLength: 40 }),
  )
  .map(([letters, spaces]) => {
    const gaps = new Set(spaceAtCut ? [...spaces, SUMMARY_LIMIT - 1] : spaces);
    return letters.map((ch, i) => (gaps.has(i) && i < letters.length - 1 ? " " : ch)).join("");
  }));

const title = fc.oneof({ weight: 5, arbitrary: text }, { weight: 3, arbitrary: blank }, { weight: 4, arbitrary: longTitle });

// The clause of the trailing space is L13 of the design; the test "renderSummary trims the end after
// the cut, so a space at the 255th code point never ends the summary" of tracker-jira-body.test.ts pins it.
property("P5 the summary is one trimmed line of at most 255 code points, empty only for a blank title", title, (value, reach) => {
  const summary = jira.renderSummary({ ...TRACKED.content, title: value });
  assert.ok(!rawControl(summary), "a raw control in the summary");
  assert.ok(points(summary) <= SUMMARY_LIMIT, "a summary over the limit");
  assert.doesNotMatch(summary, /^ | $/, "a space at an end of the summary");
  assert.doesNotMatch(summary, /\s\s/, "white space not collapsed");
  assert.equal(summary === "", isBlankTitle(value), "empty exactly for a blank title");
  reach(summary === "" ? "empty" : "non-empty");
  // Only a long title passes the limit. It holds single spaces, so the trim after the cut takes one at most.
  if (points(value) > SUMMARY_LIMIT) {
    const kept = Array.from(value).slice(0, SUMMARY_LIMIT);
    assert.equal(summary, (kept.at(-1) === " " ? kept.slice(0, -1) : kept).join(""), "cut at the limit");
    reach("cut at 255");
  }
}, { floors: { empty: 0.1, "non-empty": 0.1, "cut at 255": 0.1 } });

function nodesOf(nodes: readonly AdfNode[]): AdfNode[] {
  return nodes.flatMap((node) => [node, ...nodesOf(node.content ?? [])]);
}

/** Whether a bullet of the item has nothing to say: a condition, or a cause with no tag, that is blank. */
function hasBlankBullet(doc: FmeaDocument): boolean {
  const untagged = doc.chains[0].causes.filter((cause) => cause.origin === undefined && cause.adversarial !== true);
  return [...doc.functions[0].conditions, ...untagged.map((cause) => cause.text)].some(isBlankTitle);
}

property("P15 every action gives a work item that Jira accepts and the marker is read from", drawnDocument("jira"), (drawn, reach) => {
  const { doc } = drawn;
  const link = reportLink(doc);
  for (const item of itemsOf(doc)) {
    const description: unknown = JSON.parse(JSON.stringify(jira.renderDescription(item)));
    assert.equal(adfFault(description), null);
    assert.ok(jira.isAdfDocument(description));
    assert.deepEqual(jira.readMarker(description), markerOf(item));
    const nodes = nodesOf(description.content);
    assert.deepEqual(nodes.filter((node) => rawControl(node.text ?? "")), [], "a text node with a raw control");
    const links = nodes.flatMap((node) => node.marks ?? []).filter((mark) => mark.type === "link");
    assert.deepEqual(links.map((mark) => mark.attrs?.href), link === null ? [] : [link], "the only link is the report's");
    const summary = jira.renderSummary(item.content);
    assert.ok(summary !== "" && points(summary) <= SUMMARY_LIMIT, "an empty summary or one over the limit");
  }
  if (hasBlankBullet(doc)) reach("blank bullet");
  if (hostileTexts(drawn).some(rawControl)) reach("raw control");
  if (link !== null) reach("record_url");
}, { floors: { "blank bullet": 0.025, "raw control": 0.1, record_url: 0.1 } });

/** What a line of the body is: a heading, a fact or a list's label, a list's item, the marker, or
 *  nothing for a plain paragraph. */
const structureOf = (line: string): string => /^(?:### .*|- \*\*[^*]*:\*\*|  - |<!-- failwise:key=)?/.exec(line)?.[0] ?? "";

/** An ASCII punctuation character as the renderer writes a literal one: escaped, or an entity, with a
 *  word joiner after it (work-tracking design, sections 8.3 and 19.1). */
const LITERAL = new RegExp(`(?:\\\\[!-/:-@[-\`{-~]|&(?:amp|lt|gt);)${String.fromCodePoint(0x2060)}`, "g");
/** The punctuation of a line that GitHub may read as markup. */
const markupOf = (line: string): string => line.replaceAll(LITERAL, "").replaceAll(/[^!-/:-@[-`{-~]/g, "");
/** Seven hexadecimal digits in a row, which GitHub links as a commit. The key and the marker, under
 *  the reference, are written whole. */
const commitLike = (body: string): boolean => /[0-9a-fA-F]{7}/.test(body.slice(0, body.indexOf("### Reference")));

property("P16 text from the analysis changes no line's place in a GitHub body, nor its marker", drawnDocument("github"), (drawn, reach) => {
  const link = reportLink(drawn.doc);
  const twins = itemsOf(drawn.twin);
  itemsOf(drawn.doc).forEach((item, i) => {
    const body = github.renderBody(item);
    const lines = body.split("\n");
    const twinLines = github.renderBody(twins[i]).split("\n");
    assert.deepEqual(lines.map(structureOf), twinLines.map(structureOf));
    assert.deepEqual(lines.map(markupOf), twinLines.map(markupOf), "text that GitHub may read as markup");
    assert.ok(!commitLike(body), "text that GitHub may link as a commit");
    assert.deepEqual(lines.filter(rawControl), [], "a line with a raw control");
    assert.deepEqual(body.match(/\]\([^)]*\)/g) ?? [], link === null ? [] : [`](${link})`], "the only link is the report's");
    assert.deepEqual(github.readMarker(body), markerOf(item));
    assert.deepEqual(github.readMarker(body.replaceAll("\n", "\r\n")), markerOf(item));
  });
  const texts = hostileTexts(drawn);
  if (texts.some((value) => /[\r\n]/.test(value))) reach("line break");
  if (texts.some((value) => /<!-- failwise:key=\S+ text=[0-9a-f]{12} -->/.test(value))) reach("forged marker");
  if (link !== null) reach("record_url");
}, { floors: { "line break": 0.1, "forged marker": 0.025, record_url: 0.1 } });
