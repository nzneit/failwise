// What the designs say the right answer is, restated without the code under
// test. It imports types from the skill, and nothing else from it.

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
