// The passages an item carries in the plugin's own words: the only text a renderer writes as it is.
// A `text` block holds one of these and nothing else, so analysis text cannot reach it.

/** The first passage of "Done when" for an action whose status is Decision pending. */
export const DONE_DECISION = "This action is a decision. It is done when the decision is recorded where the action says. Then close this item.";
/** The first passage of "Done when" for every other action. */
export const DONE_OTHER = "Carry out the action above, then close this item.";
/** The second passage of "Done when", on every item. */
export const DONE_CLOSE = "A close as done proposes Completed in the analysis. A close as not done proposes Not Implemented. A close of any other kind proposes nothing, and a person chooses between the two. A person confirms each proposal. After a Completed, the chain can be rated again.";
/** The one block under the causes of a chain that records no control. */
export const NO_CONTROL = "The chain records no control.";

export type Passage = typeof DONE_DECISION | typeof DONE_OTHER | typeof DONE_CLOSE | typeof NO_CONTROL;
