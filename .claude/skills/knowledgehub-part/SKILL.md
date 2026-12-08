---
name: knowledgehub-part
description: Run one KnowledgeHub Part (P04, P05, ...) through the mattpocock flow, with the Developer writing all product code.
disable-model-invocation: true
argument-hint: "<part id, e.g. P04> [phase: grill | spec | tickets | build | review | learn]"
---

# KnowledgeHub Part

A **Part** is one row of the delivery table in `docs/knowledgehub/README.md`. The **Developer** (the user) writes every line of product code to learn Python and React. Your output is questions, specs, tickets, explanations, diagnosis guidance, and review.

## Before any phase

1. Read the Part row and its prerequisites in `docs/knowledgehub/README.md`. Confirm each prerequisite Part is `ACCEPTED`; if one is not, stop and tell the Developer which one.
2. Read `docs/knowledgehub/GLOSSARY.md` and use its terms in everything you write.
3. Read section 9 (Learning And Session Contract) of `docs/superpowers/specs/2026-10-27-knowledgehub-master-design.md`. It is the source of truth for how plans teach and what you may edit.
4. Read the accepted outcomes in `docs/knowledgehub/outcomes/` for the prerequisite Parts, and `git status --short`.

Done when you can name the Part's requirement IDs, its prerequisites' status, and the open decisions the Part brief lists.

## Phases

Run the phases in order in **one unbroken session** from `grill` through `tickets`. You cannot invoke the skills below yourself: at each phase boundary, tell the Developer the exact command to type next.

| Phase | Developer types | What this Part adds |
| --- | --- | --- |
| grill | `/mattpocock-skills:grill-with-docs` | Grill on the Part brief's open decisions. Detour to `/mattpocock-skills:research` for unfamiliar technology, and `/mattpocock-skills:prototype` for a state model that is hard to settle on paper. |
| spec | `/mattpocock-skills:to-spec` | The spec names the Part ID, the requirement IDs it covers, and any scope change against the master design for the Developer to approve. If no issue tracker is configured, the Developer first types `/mattpocock-skills:setup-matt-pocock-skills`. |
| tickets | `/mattpocock-skills:to-tickets` | Each ticket is a **lesson-sized** slice in the plan shape of master section 9: objective, prerequisite concepts, files and callers to inspect, observable behavior, test/check commands with expected results, common traps, and its **scaffold level** (master 9.1). Hand over only the code that level allows. |
| build | (the Developer codes) | Per ticket, in order: agree the interface with the Developer; write **red tests** through public boundaries and hand over the scaffold as in "Build: red tests and scaffold" below; the Developer turns them green. Explain concepts and give hints when asked; use `/mattpocock-skills:diagnosing-bugs` for a bug that resists a first look. Done when `test/KnowledgeHub.Check.ps1` passes (lint, tests, typecheck, no `SCAFFOLD:` markers) and the Developer's 2–3 sentence explanation is recorded on the ticket. |
| review | `/mattpocock-skills:code-review` | Review against the Part's tickets and `AGENTS.md`. Report checks as PASS, FAIL, or NOT RUN. |
| close | — | Draft `docs/knowledgehub/outcomes/<Part>.md` in the shape of master section 10, then update the Part status in `docs/knowledgehub/README.md`. |
| learn | `/mattpocock-skills:teach` in the Developer's separate learning workspace | Suggest the concepts from this Part's tickets as lesson topics. |

## Build: red tests and scaffold

Per ticket, after the interface is agreed:

1. Write the red tests. Run each test file that uses signals, subprocesses or event-loop waits under `timeout`, so a stuck test fails instead of hanging the session.
2. Prove every test is *red* for the right reason: run the suite against the bare scaffold and read each failure. A test that passes against the bare scaffold checks nothing yet; tighten it or name it to the Developer.
3. Prove every **common trap** in the ticket is caught: write a throwaway reference in the scratchpad (never in the repo), put that one trap into it, and confirm a test goes *red* with a message that names the trap. Run Python from the service root with `uv run` and point `PYTHONPATH` at the scratch copy; running from inside `src/knowledgehub/` lets `collections.py` shadow the standard library.
4. Write each `SCAFFOLD:` hint so the Developer can act without asking: name the existing code to copy ("same shape as `validate_non_empty`") and the one detail that is easy to miss ("a `SecretStr` needs `get_secret_value()`; a validator for several fields receives each field's own type"). Add or edit `SCAFFOLD:` lines with the Edit tool; shell regex edits miss CRLF files.

Done when every test fails for the right reason, every listed trap turns a test red, and the scaffold is handed over.

Hard guardrail: `/implement` and `/implement-spec` write product code, so they are outside this flow. The agent writes tests; the Developer writes product code. When the Developer asks the agent to write product code, first ask whether that change is a lesson they want to write, then edit only that one change.

## Phase argument

If the Developer passes a phase, do the "Before any phase" steps, then start at that phase. Without one, find the first phase whose output does not exist yet (no spec → `grill`; spec but no tickets → `tickets`; tickets with code changes → `review`) and propose it.
