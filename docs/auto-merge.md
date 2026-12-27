# Auto-merge: the bar, the switch, and the way off

Flama never merges. A `merge` decision means "nothing in the checks asks for a
review", and what happens to it next is a separate question with its own switch.
This document is that switch: how a repository earns it, who turns it on, how it
is turned off in a hurry, and what turns it off on its own.

Everything here is a policy decision made by a human. Nothing in Flama turns
auto-merge on for anybody, and no run of the checks can turn it on either.

## The two switches

`reportOnly` and `autoMerge` both cap a `merge` decision, and they are not the
same thing:

| switch                     | says                                                         | effect on a `merge` decision                                       |
| -------------------------- | ------------------------------------------------------------ | ------------------------------------------------------------------ |
| `reportOnly: true`         | "we are trialling this repository; do not act yet"           | reported for review, exit code 0 is a merge that is not acted on   |
| `autoMerge.enabled: true`  | "this repository has earned the checks acting by themselves" | a `merge` decision may be acted on by whatever reads the exit code |
| `autoMerge.enabled: false` | "this repository has not earned it, or lost it"              | reported for review                                                |

Both only ever take a merge away. A refusal — `breaking`, a failed gate, an
unreadable pull request — keeps its exit code whichever switch is set, because a
switch that could turn `breaking` into `merge` would be a switch for merging
broken code.

`reportOnly` is not a permission. It is a launch mode: the repository is watched,
the decisions are recorded, nothing is acted on.

## Setting the bar before the trial

The bar is the number of security pull requests the repository has to get through
before a human will believe it, and how many wrong `merge` decisions it allows.
It is written down **before** the trial starts, in the policy file on the base
branch, so that it cannot be adjusted afterwards to fit whatever came out:

```json
{
  "reportOnly": true,
  "autoMerge": {
    "enabled": false,
    "minSecurityPrs": 30,
    "maxWrongMergeDecisions": 0
  }
}
```

The keys are flat: `.flama.json` holds no `merge` wrapper, and a file that
wraps the policy in one is not a policy the tool reads — it exits `2` with
`unknown key "merge"` rather than quietly using the defaults. Every JSON example in
this file is read back through the real parsers by `src/core/docs-examples.test.ts`,
so an example nobody can copy fails the suite rather than a first run.

- `minSecurityPrs: 30` — thirty security pull requests with a `merge` decision and
  a known outcome afterwards. A suggested figure, not a measured one.
- `maxWrongMergeDecisions: 0` — no wrong `merge` decision at all. Anything else
  has to be argued for, in the pull request that raises it.
- `enabled: false` — the trial starts with the switch off, because a switch that
  starts on is not a trial.

An unstated `minSecurityPrs` is **not** a bar of zero. `flama audit` reports
"no bar has been set" rather than calling three security pull requests enough.

### Who the bar belongs to

The bar is read from `.flama.json` **at the ref `--base` names**, the same
file and the same ref `check` reads its policy from:

```sh
flama audit --base origin/main
```

A branch being judged cannot set its own bar by editing the file, and a number
typed on a command line is one person's number rather than the repository's. So:

- `--min-security-prs` and `--max-wrong-merge-decisions` **override** what the
  policy states, and only when they are stated;
- without `--base`, the audit judges on the command line alone and says out loud
  that the base-branch policy was not read;
- a policy that is there but cannot be read is exit `2`: an audit that could not
  read the bar has not judged against anything.

Every run prints one line saying where its numbers came from, because "the bar is
met" means something different depending on whose bar it was.

## The trial

Run the checks as usual, recording what they decided:

```sh
flama check --base origin/main --record .flama/decisions.jsonl --pr 1482 --security
```

Each run appends one line to the decision log — the decision, the exit code, which
packages it was about, whether the run was report-only, and when. The log is
appended to, never edited afterwards: a decision that changes with the
investigation that follows it is not a decision, it is a rumour.

A report-only run records **both** decisions:

```json
{
  "pr": 1482,
  "repository": "acme/web",
  "security": true,
  "packages": [{ "name": "express", "fromVersion": "4.21.2", "toVersion": "5.0.1" }],
  "verdict": "proven",
  "decision": "review",
  "decisionBeforeSwitches": "merge",
  "reportOnly": true,
  "exitCode": 3,
  "checkedAt": "2026-02-11T09:00:00.000Z"
}
```

`decision` is what the run reported: `review`, because the switch took the merge
away and the report must not read as permission to merge. `decisionBeforeSwitches`
is what the checks decided before the switch — and it is the field the audit
counts on. Reading `decision` instead would make a report-only trial a log of
nothing but reviews, and no trial run under the mode it was designed for could
ever earn the bar.

While `reportOnly` is on, or `autoMerge.enabled` is false, or
`FLAMA_DISABLE_AUTO_MERGE` is set, the report says so out loud. A report-only
trial of a repository whose policy states `"autoMerge": { "enabled": false }` ends
like this:

```text
report-only: this repository never merges, whatever the checks say.

auto-merge: off

capped by report-only: the checks asked for `merge`, so the decision is `review` and nothing merges on it

PR verdict: proven — review (exit 3)
```

The verdict line is the reported one: `review`, exit `3`. A repository that states
nothing about `autoMerge` at all reads `auto-merge: on (no minimum
security-pull-request trial is set)`, because an unstated repository is undecided
rather than refused — which is another reason a trial states `enabled: false`.

The mode lines are a limitation, not a claim of safety. A maintainer skimming a
report should see whether this repository would merge anything today without
opening the policy file.

## What happened afterwards

The other half is the outcome log: one JSON line per pull request, written by
whatever watched it afterwards.

```json
{"pr": 1482, "outcome": "merged", "at": "2026-02-11T09:00:00.000Z", "source": "gh pr view 1482"}
{"pr": 1490, "outcome": "fixed-by-hand", "at": "2026-02-12T14:30:00.000Z"}
{"pr": 1503, "outcome": "reverted", "at": "2026-02-14T08:05:00.000Z"}
{"pr": 1511, "outcome": "rolled-back", "at": "2026-02-15T11:00:00.000Z"}
{"pr": 1520, "outcome": "not-merged", "at": "2026-02-16T10:00:00.000Z"}
{"pr": 1533, "outcome": "unknown", "at": "2026-02-17T10:00:00.000Z"}
```

`pr` is optional, but an outcome with no pull request number must have `name` and
`toVersion` instead, which is enough for a log written from a lockfile diff rather
than from a forge. `at` and `source` are for whoever reads the log later; the audit
reads them and never changes what it counts on their account. An unknown key is an
error, not an ignored field.

Then:

```sh
flama audit --decisions .flama/decisions.jsonl --outcomes .flama/outcomes.jsonl --base origin/main
```

```text
3 recorded decisions, 2 of them merge, 1 right, 1 wrong
- tests/real/cases.json: 1 cases line
- .flama/decisions.jsonl: 3 decisions lines
- .flama/outcomes.jsonl: 2 outcomes lines

  right  line 1: pull request #1482
      - the decision was merge (reported as `review` because the repository is report-only) and pull request #1482 merged and stayed merged
  WRONG  line 2: pull request #1490
      - the decision was merge (reported as `review` because the repository is report-only) and pull request #1490 was reverted afterwards: the decision was wrong
  review  line 3: pull request #1501
      - the decision was a review: a human looked, so what happened afterwards is not a verdict on the decision

bar met: 2 security pull requests, 0 blocking wrong decisions
- 2 security pull requests with a merge decision and a known outcome (the bar needs 2); 1 wrong, 0 of them not in the regression suite yet

auto-merge may be turned on for this repository
- the bar was read from .flama.json at origin/main
- the bar is met and nothing is outstanding, so this repository may set autoMerge.enabled to true in .flama.json on the base branch
- 1 decision line does not say whether the pull request was a security one, so it cannot count toward the bar
- line 2 pull request #1490 is already covered by case case-1, so it no longer holds auto-merge off
```

No `--min-security-prs` there: the `2` came from the policy at `origin/main`, and
the first reason says so.

The two report-only lines above are counted as merge decisions: they said `merge`
before the switch capped them, and what happened afterwards is a verdict on that.
Line 3 stated no security label, so it counts toward nothing — a decision log that
does not say what a pull request was is a log that has to be read, not counted.

The regression suite is read from `tests/real/cases.json` unless `--cases` says
otherwise. A cases file that cannot be read means no wrong decision can be called
covered, so every wrong decision blocks; that is the safe direction, and the
reasons say which file could not be read.

A merge decision is **wrong** only when what happened afterwards undid it:
`fixed-by-hand`, `reverted` or `rolled-back`. Where two outcome lines match one
decision, the worse one decides — by rank, not by position in the file — so a
later `merged` cannot hide an earlier `reverted`.

A decision is not counted as wrong, and not counted as right, in these cases:

- **`not-merged`.** A human read a correct decision and disagreed. Calling that a
  failure would punish the checks for a human's judgement, and a bar built on it
  would reward never merging anything.
- **`unknown`.** Nobody has said what happened. An outcome that might have been a
  revert has earned nothing, so it is not counted as right either; the audit
  reports it as unresolved and keeps going.
- **a review decision.** The decision was not a merge, so what happened
  afterwards is not a verdict on a merge decision.

A corrupt line in either log makes the whole file unreadable, not that line
skipped: a log the audit reads as "four decisions" when the fifth is broken would
report a bar it has not earned. Unknown keys in a line are an error for the same
reason — a key the audit ignores is a key it silently mis-reads.

`flama audit` is read-only. It never merges, never turns the switch on, never
turns it off, and never writes to either log.

## Turning it on

A human, per repository, in the policy file on the base branch — and only when
`flama audit` says the bar is met:

```json
{ "autoMerge": { "enabled": true, "minSecurityPrs": 30, "maxWrongMergeDecisions": 0 } }
```

```text
bar met: 31 security pull requests, 0 blocking wrong decisions
- the bar was read from .flama.json at origin/main
auto-merge may be turned on for this repository
```

Exit codes for `audit`: `0` nothing blocks auto-merge (the bar may still be unmet,
and the reasons say so), `1` a wrong `merge` decision is not in the regression
suite yet, `2` a log could not be read or the command line was wrong.

## The way off

Two ways, both of them quick:

1. **`FLAMA_DISABLE_AUTO_MERGE=1`** — set in the repository settings, the
   runner, or a `FLAMA_DISABLE_AUTO_MERGE=1` line in the workflow. It needs no
   commit, which is the whole point: it is the switch you reach for at 3am. It
   outvotes a policy that says `enabled: true`.
2. **`"enabled": false`** in the policy file, committed. Slower, and it is the one
   that survives the next person's checkout.

Both cap a `merge` decision to a review. Neither removes a refusal, and neither
rewrites history. In the decision log the cap is visible rather than overwritten:
`decision` is the reported `review` and `decisionBeforeSwitches` is still the
`merge` the checks reached, next to it.

## A wrong decision turns it off

A wrong `merge` decision holds auto-merge off for that repository **until a case
for it is in the regression suite** (`tests/real/cases.json`). Not until the
investigation is finished, not until someone says it is fine now: until the case
exists, so the same mistake is caught the next time.

`flama audit` reports the split:

```text
bar not met
- 2 security pull requests with a merge decision and a known outcome (the bar needs 30); 1 wrong, 0 of them not in the regression suite yet

auto-merge stays off for this repository
- the bar was read from .flama.json at origin/main
- 2 of the 30 security pull requests the bar needs have a merge decision with a known outcome
- 1 decision line does not say whether the pull request was a security one, so it cannot count toward the bar
- line 2 pull request #1490 is already covered by case case-1, so it no longer holds auto-merge off
```

The switch is off for a repository that has not earned it whether or not the audit
has run: these reasons say which of the two is holding it off.

With a wrong decision the suite does **not** cover, the exit code is `1` and the
reasons say what to do about it:

```text
- 1 merge decision had to be undone, which the regression suite does not cover, and the bar allows 0: auto-merge stays off until each case is in the suite
- auto-merge is off for this repository: add a case for each decision above to tests/real/cases.json, or set autoMerge.enabled to false in .flama.json on the base branch
```

A wrong decision the suite already covers does not hold auto-merge off on its own
— the case is the guard, and the guard is running — but the total still has to fit
under `maxWrongMergeDecisions`, and it is still printed.

## What is not claimed here

- The audit does not verify outcomes. It reads a log somebody wrote. A log that
  says `merged` for a pull request that was not merged will report `merged`, and
  the bar built on it is a bar about the log.
- A met bar is not a prediction. Thirty right security pull requests say the
  checks were right thirty times on security pull requests, which is the closest
  thing to evidence that exists here and still not a guarantee.
- Auto-merge does not change the exit codes. A repository with auto-merge on
  still answers `1` for `breaking` and `2` for anything the checks could not
  settle.
