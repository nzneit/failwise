# failwise

failwise is a Claude Code plugin that runs a design-side [Failure Mode and Effects Analysis](https://en.wikipedia.org/wiki/Failure_mode_and_effects_analysis) (FMEA) on a software system. You describe the system; Claude works through it with you, writes the analysis as one JSON document and renders an HTML report. It is a [pre-release](#status).

An FMEA asks what each part of a system must do, how that can fail, what that does to the system and its users, what causes it, and what prevents or detects it today. One failure mode with its effects, causes and controls is one failure chain. Its Severity, Occurrence and Detection ratings, each from 1 to 10, give it a priority that says where to act first. A design-side FMEA examines the design before the incident.

## Install

failwise needs Claude Code and Node.js 24.2 or later on PATH; the scripts are TypeScript that Node runs directly. Tracking adds the GitHub CLI, `gh`, or the Atlassian CLI, `acli`.

```
claude plugin marketplace add nzneit/failwise
claude plugin install failwise@failwise
```

Or inside a session, `/plugin marketplace add nzneit/failwise` then `/plugin install failwise@failwise`. Start a new session or run `/reload-plugins`; update with `claude plugin update failwise@failwise`. To try a checkout without installing it, run `claude --plugin-dir /path/to/failwise`.

## Use it

failwise holds one skill, `fmea-software`; ask in your own words or invoke `/failwise:fmea-software`. It handles four kinds of request:

- **A new analysis.** See [your first run](#your-first-run).
- **A seeded analysis.** "Seed an FMEA baseline from these postmortems and identify the gaps."
- **A conversion.** "Convert this legacy RPN spreadsheet to the JSON model." The sheet's ratings are kept as authored.
- **An update.** See [update it later](#update-it-later).

### Your first run

Start with one service. Tell Claude what it does, its main user flows, its parts, what it depends on, and any known limits, incidents and controls. You can name files or a repository for Claude to read instead. For example:

> Run a design FMEA of the checkout service in this repository. It depends on a payment gateway and a pricing service. Save the analysis and the report in `docs/fmea/`.

Claude asks for what is missing and records what you cannot answer as an open assumption. It then derives and rates the failure chains, plans actions and writes the report. In our tests, a new analysis from a written description of a small service took 7 to 9 minutes with nobody answering questions. The full input list is [`design-inputs.md`](skills/fmea-software/references/design-inputs.md).

### Review the ratings

Every rating Claude suggests is provisional until a named person re-scores it. Start with the highest priorities and say, for example, "Let's re-score the ratings of chain ch-1. I am Sam Lee." For each rating, compare Claude's rationale with the [scale](skills/fmea-software/references/scales-software.md#severity-1-to-10) and give your value. Claude records your name and the date, recomputes the priority and renders the report again. In the report, a Severity also stays provisional until you re-score the user population of each flow its chain names.

### Update it later

Keep the JSON file: the report is made from it. When the design changes, give Claude that file and describe the change. Claude keeps a copy of the old version, marks each chain the change affects as stale, meaning its ratings need another look, and re-rates those chains.

## What you get

A **JSON analysis** against [`fmea.schema.json`](skills/fmea-software/schemas/fmea.schema.json) and an **HTML report**: one self-contained file, no JavaScript, no network access. It opens with a summary and what needs attention, then gives the assumptions, structure, flows, one section per chain, actions, automated checks and provenance.

Each chain has a priority: `H` (act here first), `M` or `L`. A script reads it from a table by the three ratings, where 10 is the worst: the most severe effect, the most frequent cause, the failure least likely to be detected. RPN, the three ratings multiplied, is there only for comparison with older sheets.

The report file also embeds the whole JSON analysis, including fields the page does not show. Share it only with people who may read the analysis.

The priority table is the skill's own. Your own, a licensed one included, replaces it through `--table-file`; see [the scripts page](docs/scripts.md#bringing-your-own-table).

An [example report](https://nzneit.github.io/failwise/) of a synthetic checkout service is published; the inputs file it cites, `checkout-inputs.md`, is not. Render it yourself:

```
git clone https://github.com/nzneit/failwise.git
cd failwise
node skills/fmea-software/scripts/render.ts dev/fixtures/checkout-service.fmea.json --out checkout-report.html
```

## Status

failwise is pre-1.0 and experimental: until 1.0.0, a release may change the schema, the scales or [what a script refuses](docs/scripts.md#compatibility-between-versions). Version 0.13.1 passed the acceptance gate on Claude Opus 5.5 and Sonnet 5.5. Several earlier rounds failed; see [the test rounds](docs/status.md).

### Known limitations

- Claude does not always ask for a missing input. The test inputs leave out a dependency's scaling limit on purpose, and some runs recorded it as a fact instead of an open question.
- Results vary between runs. The same inputs have produced 12 failure chains in one run and 18 in another.
- Read priorities from the analysis or report. The scripts compute both; a closing message once named a priority the analysis did not carry.
- No person took part in the tested runs, so the session's back-and-forth and the re-score step were never exercised. Tracking was not evaluated.

### Not in this version

- Ready-made failure modes for every element kind. Interfaces, event streams, datastores and ML or LLM components get elicitation questions instead.
- Threat modeling. An adversarial cause is written as a handoff; the modeling happens elsewhere.
- Process-side FMEA beyond a stub answer.
- More than one owner or tracker target per analysis.

## Tracking actions as GitHub issues or Jira work items

When you ask, Claude can create a GitHub issue or Jira work item per action and read their state back later. For example: "Track these actions as GitHub issues in acme/checkout." Nothing is created before you agree to the plan. [The tracking page](docs/tracking.md) gives the commands, Jira differences and caveats.

## What leaves your machine

The analysis runs in your Claude Code session, so what you describe or paste, and every file Claude reads for it, reaches the model under your session's terms; the plugin adds no service. With your consent, Claude can read, but never writes to, a documentation space such as Confluence through your session's own tools. The analysis and the report are files on your disk. Of the plugin's scripts, only `track.ts` reaches the network, and only the tracker you named: `plan` and `refresh` read from it, and `apply` writes into it the fields [the tracking page](docs/tracking.md#what-an-item-says) lists, after you agree to its plan. A public or unknown-visibility target needs your explicit agreement, and Claude names the threat-model handoff actions first. Redaction is yours: leave out what the tracker must not hold.

## The scripts

Claude runs the plugin's five scripts for you. [The scripts page](docs/scripts.md) gives every command, flag and refusal.

## Provenance

Every statement in the reference files carries a record id that traces to a source, or the tag `skill-authored`. The tags, license permissions and source register are in [`provenance.md`](skills/fmea-software/references/provenance.md). The design history and the full evaluation records are private, because they quote restricted material. The plugin ships no AIAG-VDA cell values, no Google SRE Book text and no detail of a real system.

## Contributing

[`CONTRIBUTING.md`](CONTRIBUTING.md) covers setup, checks and pull request rules. The design is [`docs/design.md`](docs/design.md).

## License

Apache-2.0, Copyright 2026 Nathan Neitman; see [`LICENSE`](LICENSE). Third-party material the skill reproduces or adapts keeps its own license and is listed in [`NOTICES.md`](skills/fmea-software/licenses/NOTICES.md).
