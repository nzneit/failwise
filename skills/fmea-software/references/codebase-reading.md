# Reading a codebase

This file applies when the run reads a codebase: a repository, or a folder in one, that the session can open. [skill-authored]
The plugin ships no code for this, and this file names no tool. [skill-authored]
A codebase is an input like any other, collected against the [design-inputs](design-inputs.md) checklist. [skill-authored]
Its rules follow those of [documentation-spaces](documentation-spaces.md): value before position, a budget, and a record of what was not read. [skill-authored]
A source file is a file of code or configuration that the system runs or is built from, its tests included. [skill-authored]

## Before the code

- Name the critical flows before you open any source file. Take them from the README and the documents, by item 1 of [design-inputs](design-inputs.md). [skill-authored]
- Where no document names the flows, take them from the code's entry points: its commands, routes, jobs and event handlers. [skill-authored]
- List the source files of each codebase, and count the lines of each one before you read it. [skill-authored]

## Choosing what to read

- Read a source file of at most about 300 lines whole. [skill-authored]
- For a longer file, list its declarations with their line numbers first: its functions, methods and types. Where it has none, list its top-level keys or headings. [skill-authored]
- Choose from that list by value, never by position in the file. Read each chosen declaration whole, with the comment above it. [skill-authored]
- Read in order of value. First read the entry point and the code that runs each critical flow, in the flow's order. Then read the code that stops, cleans up, cancels or fails. Then read the rest. A stop then costs least. [skill-authored]

## The reading budget

- Keep a running total of the source lines read. Count each line once, however often the run reads it. [skill-authored]
- A line that only a declaration list or a search result shows is not read. Count nothing for it. [skill-authored]
- One total covers every codebase of the run. [skill-authored]
- At about 6,000 lines read, stop and say what was read and what was not. Attended, ask whether to go on; unattended, record the rest as not read. [skill-authored]
- The figures 300 and 6,000 are starting values. [skill-authored]

## In step 4

- After loading the [design-failure-catalog](design-failure-catalog.md), search each in-scope codebase for five patterns. They are a caught panic or exception, a discarded error, a suppressed checker warning, a retry or repeated attempt, and a credential. [skill-authored]
- Search for these patterns, never for every error check. A search that matches most source files has found nothing: narrow it. [skill-authored]
- Read the declaration around each match, in order of value, inside the same budget. [skill-authored]
- This reading is evidence for the chains of step 4. Write chains per function as step 4 says, never one chain per match. [skill-authored]

## Citing code

- Only a source file the run read is a source, never a listed one. Cite a file read in part only for the lines read. [skill-authored]
- Write the ref to a file read in part as its path, then `, lines <first>-<last>` for each range read. An example is `src/config/load.go, lines 1-140`. [skill-authored]
- In a run over several codebases, the path takes the qualified form that [structure-elements](structure-elements.md) gives under "Runs over several codebases". [skill-authored]

## What was not read

- For each codebase, record one open assumption owned by `user` about what was not read. [skill-authored]
- It gives the commit and the counts of source files listed, read whole, read in part and not read. It names each file read in part, with the lines read. [skill-authored]
- It groups the files not read by folder, with counts and a reason. The reasons are: the budget, outside the boundary, generated or vendored, and not text. It says that a cause or a control may be in code not read. [skill-authored]
- In the final message, name that assumption and give its counts. [skill-authored]
