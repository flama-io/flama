# Security model

What Flama protects against, what it trusts, what it sends over the network, what it stores and where
it may run code. To report a vulnerability, see the
[security policy](https://github.com/flama-io/flama/security/policy).

Claims are marked _Implemented_ when the code does it today, and _Not implemented yet_ when it is a
rule the code does not enforce. Do not rely on the second kind.

## Threat model

### Assets

| Asset                     | Why it matters                                                            | Where it lives                     |
| ------------------------- | ------------------------------------------------------------------------- | ---------------------------------- |
| Verdict correctness       | A false "safe" verdict gets a breaking change merged                      | stdout / exit code / JSON output   |
| Decision correctness      | A false `merge` decision lets an unreviewed upgrade reach the base branch | the status check Flama reports     |
| Policy integrity          | A policy the PR can rewrite is no policy at all                           | policy file read from the base ref |
| CI credentials            | A write token in the job that runs PR code can be stolen by that code     | GitHub Actions environment         |
| Cache integrity           | A poisoned cache replays stale or attacker-chosen API surfaces            | SQLite file under the cache dir    |
| User's application source | Never modified; uploaded only with `--review`                             | your repository                    |
| Registry credentials      | Flama does not use any; must never read or leak them                      | `~/.npmrc` (not ours to touch)     |
| Machine state             | No telemetry, no update checks, no config mutation                        | —                                  |
| Developer trust           | Misleading "security tool" framing                                        | docs, README, help text            |

### Adversaries

1. **A malicious package author.** Publishes a package whose name, metadata, tarball or JavaScript/
   TypeScript source is crafted to attack the analyzer (parser crashes, absurd sizes, path traversal
   inside the tarball, prototype-pollution payloads, deceptive export names).
2. **A malicious or compromised registry / MITM on the network.** Serves a different packument or
   tarball than the one users expect.
3. **A local attacker or a hostile repo.** Writes a pre-seeded cache file, sets `FLAMA_CACHE_DIR`
   to a symlink or a path outside the user's control, or places a `node_modules` with unexpected
   content in the scanned project.
4. **The lazy or confused developer.** Copy-pastes flags, assumes "Flama said safe = safe", or
   wires a non-zero exit code into the wrong CI condition.
5. **The scoundrel operator.** Someone with control of CI configuration or environment variables
   trying to disable checks. There is deliberately **no configuration knob that weakens the
   analysis** — see [Configuration](#configuration).
6. **A malicious new release.** A version that is API-compatible but not trustworthy, such as one from a
   compromised maintainer account. Flama asks for a person when a version adds or changes an install
   script, and never calls changed code that the project uses `proven`. It is not a malware scanner: it
   does not look at release age, signatures or provenance.
7. **The pull request itself.** The branch under test is untrusted input: it is written by
   the bot (or by whoever opened the PR) and it carries the files Flama is asked to judge. It can
   rewrite the policy file, add a script to `package.json`, add an ignore rule to `.snyk`, or change
   other files.
8. **Text that tries to talk its way through.** Package code and metadata can contain anything, such as
   text that looks like a verdict. A verdict must never be derived from what a package says about itself.

### Mitigations

- **Parse, never execute — `verify` only.** Candidate versions are fetched and read with a parser
  (ts-morph). Flama does not `require()`, `import()`, `eval()` or otherwise run dependency code,
  and does not execute package lifecycle scripts. _(Implemented: nothing in `src/` imports a package
  from the tree it analyzes; the only child processes in the repository are the test setup's own
  `npm run build`. This stays true of `verify` by design — which is exactly why `verify` cannot detect
  behavior changes.)_
- **`check` does not run code either.** Neither the project's nor a dependency's. It does install the
  project's dependencies in a temporary copy to check types. See _The `check` step_ below.
- **Never trust the cache.** The cache is keyed by package + resolved version and carries the
  registry metadata it was derived from; it is treated as untrusted input on read — structurally
  validated, and discarded (re-fetched) on any mismatch rather than half-applied. _(Partly
  implemented: a cached surface or verification result is only used after a runtime shape check
  (`isApiSurface`, `isVerificationResult` in `src/core/analyzer.ts`), a corrupt JSON column returns
  `null` and becomes a cache miss, and a tarball row whose file is gone is re-fetched
  (`src/core/resolver.ts`, `findCachedTarball`). **Not implemented yet:** there is no
  schema-version column to detect an old-format cache, and the cache is not authenticated ([Trust assumptions](#trust-assumptions) item
  6), so a cache that an attacker can write is only shape-checked, not provenance-checked.)_
- **No unsafe writes.** The cache lives in one directory the user controls, created with owner-only
  permissions, and extraction is contained to a per-run directory. _(Partly implemented.)_ Before
  Flama writes anything from an archive, it reads every entry (`assertTarballEntriesAreSafe` in
  `src/core/tarball-extract.ts`). It refuses the whole archive if an entry has an absolute path or a
  `..` segment, or is anything but a regular file or a directory, so links are never followed. The
  check that needed the archive then answers `unknown` and names the entry. The tests are under
  `hostile archives` in `src/core/resolver-registry.test.ts`. The extraction directory is temporary
  and removed afterwards. The cache directory itself is created owner-only (`0o700`,
  `ensureCacheDir` in `src/core/cache-dir.ts`); _(Implemented: `FLAMA_CACHE_DIR` is also validated
  at startup — see [Configuration](#configuration). Cached files still use the process umask.)_
- **Fail closed.** Any error — unparseable source, network failure, unknown version, corrupt cache —
  exits `2` with "unknown", never `0` with "safe". `0` means _verified safe_, not _we gave up_.
  _(Implemented: `main()` in `src/cli.ts` maps any uncaught error to `2`, every resolver failure
  throws, and breaking changes exit `1` rather than `0` (`EXIT_SAFE`/`EXIT_BREAKING`/`EXIT_ERROR` in
  `src/commands/verify.ts`, covered by `exitCodeForResults` in `src/commands/verify.test.ts`).)_
- **An install script needs a person.** A new or changed `preinstall`, `install` or `postinstall`, or one
  in an added package, forces a review, and there is no allowlist. A registry that cannot be read is
  `unknown`, which forces a review too (`src/core/check-install-scripts.ts`).
- **No security-relevant switches.** No flag or variable may mean "assume it's fine", "skip the
  diff", "ignore type errors" or "trust the cache even though it is stale", and there is no
  algorithm-selection flag. The secure path is the only path. _(Partly enforced: the CLI exposes
  `verify` with `--json`, `--skip-cache`, `--verbose`, `--candidate-dir` and `--registry <url>`
  (`src/cli.ts`) and the `cache` group with `status`, `list` and `clear --force`
  (`src/commands/cache.ts`). None of them changes what is compared or what counts as evidence —
  `--skip-cache` only forces a re-analysis, which costs time and reaches the same verdict.
  `--candidate-dir` does substitute the candidate source: it reads the candidate from a local
  directory instead of the registry, so the bytes analyzed need not be a published tarball and no
  integrity check applies to them. `--registry <url>` likewise redirects where the candidate bytes
  come from: the tarball is still hashed and checked, but against the `dist.integrity` that *that*
  registry publishes, so pointing it at a hostile mirror removes the trust the default URL provides
  without any check failing. Both are documented overrides and must not be used to decide a merge.
  The rule is what keeps a genuinely weakening flag from appearing.)_
- **Bounded inputs.** Package names are validated against the npm naming rules before use; download
  and parse steps are size- and time-bounded so a hostile package cannot hang or exhaust the machine.
  _(Implemented: `invalidPackageNameReason` in `src/core/package-name.ts` checks a name against the
  npm rules — length, allowed characters, scoped form — and the resolver refuses it with an
  `invalid-package-name` reason **before** building a request, so a name that could reach a URL
  path (`../`, a query, a control character) never leaves the process; `readBoundedBody` in
  `src/core/download-limits.ts` reads every registry body in chunks and stops at
  `DEFAULT_MAX_DOWNLOAD_BYTES` (256 MiB) counting what arrived rather than what `content-length`
  claims, and `createDownloadDeadline` gives one download — a packument followed by the archive that
  follows it — one `DEFAULT_DOWNLOAD_DEADLINE_MS` (30 s), created before the first request and shared
  by both, whose abort cuts the body stream underneath a pending read. The time bound is per
  *download*: a check that reads two versions, or the install-scripts check reading a packument of its own,
  spends one budget per download and can therefore run for several multiples of 30 s. The byte cap is
  per *body* for the same reason, so peak memory is a multiple of the cap rather than the cap itself.
  256 MiB rather than a tighter figure because the largest real registry responses already reach tens
  of megabytes — the record of `@prisma/client` is 68,714,943 bytes, `prisma` 42 MB, `next` 30 MB,
  and the archive of `@cloudflare/workerd-linux-64` is 51 MB — and these grow with every release: a
  cap that refuses today's real packages turns a bound into a bug. Both limits surface as
  `DownloadLimitError` kinds `size` and `deadline`, the size one carrying which half of the download
  overran (the package's `record` or its `archive`) so the report can name it, and
  neither is a pass nor retryable: `registryFailureReason` in `src/core/analyzer.ts` turns them into
  an `unknown` verification result that names the limit and its size in MB rather than in bytes.
  `VerifyOptions.maxDownloadBytes` and
  `VerifyOptions.downloadDeadlineMs` let a caller tighten either bound. Tests: `hostile registries`
  and the download-limit blocks in `src/core/download-limits.test.ts` and
  `src/core/analyzer-registry.test.ts`, which cover an endless response, a slow response, two slow
  responses under one shared budget, an oversized archive and an invalid package name against the
  local fake registry in `src/core/fake-registry.ts`.)_
- **Silent by default.** No telemetry, no analytics, no update checks, no "phone home" beacon.
  _(Implemented: the only outbound requests are the ones listed in [Network requests](#network-requests).)_
- **Policy is read from the base ref, never from the PR.** The policy that
  decides what may merge is read from the base branch. A pull request cannot change the rules it is judged by, and an invalid policy is an
  error rather than a permissive default.
- **The verdict comes from Flama's own inputs.** A verdict is computed by
  one pure function from check results that Flama produced. Nothing a package contains or prints can
  raise a verdict.
- **The job that runs PR code has no write access.** The GitHub Action's job
  that checks out and runs a pull request gets a read-only token, no secrets and no persisted git
  credentials; Flama itself runs from a pinned, trusted version rather than from the PR's
  `node_modules`.
- **Flama never merges.** It reports a status check. The merge is
  performed by GitHub's auto-merge, which is configured by a human per repository. There is no merge
  code path, no write token and no `--merge` flag in Flama.

### The `check` step

`check` reads packages as data, like `verify`. One part of it goes further: to check types, it installs
both sides of the pull request and compiles your project against each.

- **A disposable copy.** Base and PR are installed with `npm ci --ignore-scripts` into separate temporary
  directories. Your working tree is never the run directory, and Flama never writes to your repository.
- **No scripts.** No lifecycle script runs, and neither your build nor your tests.
- **Flama's own compiler.** The project is compiled with the TypeScript that Flama ships, not with the
  one in the pull request, and nothing is emitted.
- **No secrets.** Child processes receive an allowlisted environment. No registry token, no cloud
  credentials, no CI token and no `ANTHROPIC_API_KEY`.
- **No write token.** The Action's job that reads the pull request has read-only access to the
  repository. The job that reports results treats its output as untrusted.
- **No persisted git credentials** in that job, and actions pinned to commit hashes.
- **A static trace can be hidden from.** `reachability` reads JavaScript without running it. It answers
  `unknown` for the constructs that load code no import names (computed `require`, `eval`,
  `createRequire`, child processes, native addons and others, listed in `src/core/module-scan.ts`), but
  code written to deceive can disguise one.
- **Fail closed, as always.** A command that times out, crashes or was skipped is `inconclusive`.
  Never `merge`.

### Residual risk (accepted)

- We do **not** verify npm registry signatures, provenance (`npm audit signatures`), or attestations
  cryptographically. We rely on TLS to the registry and on the npm client's normal behaviour. Supply-
  chain attacks that defeat that are out of scope for Flama. Flama does not look at those fields.
- The tarball is downloaded from the URL the registry publishes, not from the pinned registry origin
  ([Network requests](#network-requests)), and the integrity hash it is checked against is one the same registry publishes.
- A version whose integrity hash is missing or unsupported fails the run, so this is not a way to
  smuggle an unchecked download through — but the hash still does not prove anything about the
  registry that published it.
- A determined package author can still make the analyzer slow or produce a large report. The
  download itself is bounded — 256 MiB per body, 30 s per download, and a name that fails the npm
  rules is refused before a request is made (_Bounded inputs_ above) — but the analysis of a
  well-formed, in-bounds response still costs whatever parsing it costs, so a hostile package can
  make the machine work hard inside those bounds. The 256 MiB cap is a cap on the wire: it says
  nothing about how far an archive expands once it is unpacked, and nothing bounds the expanded size.
  The bound is also per download rather than per check, so a run that reads several packages can be
  slow for several times 30 s.
- Static surface comparison cannot see behavior, so a verdict of "safe" is not a promise. See [What Flama does and does not protect against](#what-flama-does-and-does-not-protect-against).

---

## What Flama does and does not protect against

> The left column describes the _intended_ behavior of the analyzer. The comparison engine
> (`src/core/comparator.ts`), the `verify` command (`src/commands/verify.ts`) and the `check` command
> (`src/commands/check.ts`) are implemented; all the checks run today. The
> right column is accurate today and stays accurate except where a row says otherwise.

| Flama **does**                                                                                                      | Flama **does not**                                                                                                               |
| ------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| Compare the exported API surface (functions, classes, types, constants) between the installed and candidate version | Detect or block vulnerabilities, CVEs, or malicious packages                                                                     |
| Report removed exports, changed signatures, altered type constraints, renamed symbols                               | Decide whether the upgrade behaves correctly, or execute anything as part of `verify`                                            |
| Give a stable exit code for CI gating                                                                               | Detect behavior changes that keep the same types (`sort` becoming unstable, a default option flipping, a rate limit being added) |
| Cache metadata to keep repeat runs fast                                                                             | Replace SCA tools (Snyk, Dependabot, `npm audit`)                                                                                |
| Explain _why_ a change is breaking                                                                                  | Audit transitive dependencies you do not import                                                                                  |
| —                                                                                                                   | Modify `package.json`, install anything, or touch your source tree                                                               |
| —                                                                                                                   | Verify runtime compatibility of native addons, side-effectful modules, or environment-dependent code                             |

**Read the verdict as "the API contract you use is unchanged", not "this upgrade is safe to ship".**
A dependency can keep an identical API and change what it does. Run your test suite.

---

## Trust assumptions

1. **The registry is trusted for integrity.** Metadata and tarballs come from the registry over
   HTTPS. Flama checks a tarball against the integrity hash, and performs **no** other cryptographic
   verification. Use `npm audit signatures` or your supply-chain tooling for that.
2. **The registry's version resolution is trusted.** Flama asks the registry for the version you
   named and compares what it gets back. It does not independently reproduce a lockfile resolution.
3. **Installed code is read, never run — by `verify`.** The locally installed version is inspected as
   data (files and ASTs). Nothing in your `node_modules` is imported by Flama. The `check`
   step is the single exception and is fenced in by _The `check` step_ above.
4. **Your project directory is read-only territory, with one exception you name.** Flama writes
   only inside its cache directory and into per-run temp directories ([Local data stored on disk](#local-data-stored-on-disk)), and — in the
   `check` step — into a disposable copy of the repository in a temp directory. It never writes to
   your working tree on its own. The exception is `check --record <path>`: it appends one decision
   line to the log path you passed, which may be inside your repository (`.flama/decisions.jsonl` is
   the documented default) and is then created with parent directories if it is not there. That is
   the only write, it is an append, it never rewrites or truncates what is already in the file, and
   without the flag nothing is written at all. `audit` writes nothing — it reads two logs and
   reports.
5. **No secrets are involved.** The tool needs no credentials and makes unauthenticated requests to
   the public registry. It must not read `~/.npmrc`, environment tokens, or any credential store.
   _(Implemented: nothing in `src/` reads a credential store. Design rule: it must stay that way if a
   private-registry feature is ever added.)_
6. **The cache directory is yours.** If you point `FLAMA_CACHE_DIR` at a shared or attacker-
   writable path, you inherit the integrity of that path; Flama validates structurally but cannot
   authenticate it. _(Partly implemented: the value is validated at startup — absolute after `~`
   expansion, real or creatable directory, symlinks resolved, created `0700`; an invalid value is
   exit `2`, never a silent fallback (`src/core/cache-dir.ts`). An ownership/permission check on
   the directory is not implemented: a shared-but-valid path is still accepted.)_

---

## Network requests

Flama talks to the npm registry configured for your npm client (`https://registry.npmjs.org` by
default, overridable per call with `registryUrl`), and to nothing else unless you pass
`flama check --review`.

With `--review`, and only then, it sends the diff of a dependency and the parts of your files that use it
to Anthropic's API, authenticated with your key. [Asking a model](cli.md#asking-a-model) lists what is
sent. The model has no tools and runs nothing; all it can do is answer `safe`, `breaks` or `unsure`, and
only two `safe` answers change a decision. What it reads is untrusted, so a dependency could try to talk
it into one. Failed checks cannot be overruled.

The key is not passed to the commands Flama runs. They run as the same user though, so a build or test
that a new version tampered with could read it from the memory of the running job. Use a key with a low
spending limit that is good for nothing else.

| Request                                     | When                                                                                                                                                                      | Data sent              | Notes                                                                                                                                                                                                                                                                                                                                                                                       |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Packument (package metadata + version list) | Once per fetch per package per run — the resolver and the install-scripts check each fetch what they need. **Refetched every run today**; there is no packument cache yet | Package name           | Unauthenticated `GET` against `<registry>/<encoded name>` (`fetchPackument`). The install-scripts check reads `scripts` from the versions it compares; it is data from that one response, and nothing in it is executed ([Trust assumptions](#trust-assumptions) item 1)                                                                                                                    |
| Tarball                                     | Once per candidate version that must be analyzed                                                                                                                          | Package name + version | Unauthenticated `GET`; cached on disk (see [Local data stored on disk](#local-data-stored-on-disk)), parsed as data, never installed. Required: the download is verified against the registry-provided SRI integrity hash, or against the `package-lock.json` hash when it pins that version. A missing or unsupported hash is an error, never an unchecked download (see the caveat below) |

Two honesty caveats about the tarball row, both consequences of trusting the registry ([Trust assumptions](#trust-assumptions)):

- **The tarball URL is taken from the packument** (`versions[v].dist.tarball`) and fetched as given.
  It normally points back at the registry host, but Flama does **not** currently require that, so
  a compromised or hostile registry can redirect the download to another host. Pinning tarball
  downloads to the configured registry origin is tracked as follow-up work.
- **A registry that sends no `integrity` field fails the run.** The check is never skipped: a missing
  or unparseable hash (no algorithm, or an algorithm outside the supported set) is reported as an
  error rather than treated as "nothing to verify". What is _not_ pinned yet is the registry origin
  itself, as above.

Explicitly **not** performed, ever:

- No telemetry, analytics, crash reporting or usage beacons.
- No update checks ("is there a newer Flama?").
- No requests to hosts derived from package metadata for _reporting_ purposes: a package's
  `repository.url`, homepage or author URLs are treated as text and never fetched. (The tarball URL is
  the one exception — see the caveat above.)
- No webhook, badge or CI integration callbacks. The workflow `flama init` installs
  reports through its own job status.

Bounded, documented behaviour:

- Requests are made only for the packages named on the command line — Flama never resolves or
  fetches transitive dependencies on its own. _(Currently true by construction: the resolver exposes
  per-package fetches and nothing walks the dependency graph.)_
- The `check` command's type check runs `npm ci` in disposable copies, which
  fetches every locked tarball of the project — transitive dependencies included — from the
  configured registry. That is the application's own dependency install, run under the fences of
  this document; it is not Flama resolving anything on its own.
- Cached, fresh results are reused without a request. Implemented for tarballs (`findCachedTarball`);
  _Not implemented yet_ for packuments, which are refetched on every run today. There is no TTL
  configuration yet (see [Configuration](#configuration)).
- Failures surface as a message that names the package and the **redacted** registry host, and nothing
  else ([Error messages and logging](#error-messages-and-logging)).

---

## Configuration

Configuration is environment-variable only (see `exit-codes.md`).

> Every value _should_ be validated at startup, and an invalid value
> should be a hard error (exit `2`) — never a silent fallback to something more permissive.
> `FLAMA_CACHE_DIR` is validated there now (see the row below); `FLAMA_LOG_LEVEL` is still **not
> implemented**: it is not read at all. Do not treat the "Validation" column below as current
> behavior for variables whose row does not say _(Implemented)_ in it.

| Variable          | Purpose                        | Current behavior                                                                                                                                                                                                                                                                                                                                                                                                                                                           | Validation                                                                                                                              |
| ----------------- | ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `FLAMA_CACHE_DIR` | Directory for the SQLite cache | _(Implemented.)_ Validated at startup and at every read through the shared `cacheDirFromEnv`/`validateCacheDir` in `src/core/cache-dir.ts`: `~` expansion, absolute, real or creatable directory, symlinks resolved, created `0700`. Empty, whitespace-only, relative or file-valued is an error with exit `2`, never a fallback. The folder is created owner-only; cached files still use the process umask (see [Local data stored on disk](#local-data-stored-on-disk)) | Nothing more for the value itself; an ownership check on the directory (is it yours and not world-writable?) is the remaining follow-up |
| `FLAMA_LOG_LEVEL` | Verbosity of diagnostics       | **Not read by any code path yet.** `src/types.ts` only declares the `LogLevel` type (`silent`, `error`, `warn`, `info`, `debug`); nothing parses the variable, so today setting it does nothing                                                                                                                                                                                                                                                                            | Whitelisted enum matching `LogLevel`; anything else is rejected, not coerced                                                            |

Design rules for configuration (all **Pending** — none is enforced in code today):

- **No knob disables or weakens verification.** There is no flag or variable that means "assume it's
  fine", "skip the diff", "ignore type errors" or "use the cache even if it's stale". Caching can be
  disabled, never bypassed-unsafe. Today there is indeed no such flag; the guarantee is "the code
  does not implement one yet", not "the code rejects one".
  No variable turns a failed or unknown check into a pass.
- **No stringly-typed security choices.** No `algorithm`, `mode`, `strictness`, `ignore` or
  comma-separated override lists. Where a choice exists it is a closed enum parsed and rejected on
  unknown input.
- **Zero, empty and negative values are errors, not special semantics.** _Not implemented yet:_ a
  future `FLAMA_CACHE_TTL` (which does not exist today) must not treat `0` as "cache forever",
  `FLAMA_CACHE_DIR=""` must not mean "use a temp dir", and an unknown log level must not fall back
  to `debug`.
- **`debug` logging is never a security escape hatch.** It prints the same redacted facts as other
  levels, and it is off by default.
- Precedence is env-only; there is no config file, no `.flamarc`, and no package-metadata-driven
  configuration (a dependency cannot configure the tool that analyzes it). _(Currently read: the
  unrelated `XDG_CACHE_HOME`, plus `FLAMA_CACHE_DIR`, `FLAMA_OFFLINE`,
  `FLAMA_DISABLE_AUTO_MERGE` and `FLAMA_CHECK_MEMORY_MB`.)_

---

## Error messages and logging

Goal: an error tells you what to fix and leaks nothing.

Each rule below is marked _Implemented_ (code exists today, with the file named) or
_Not implemented yet_ (a requirement on the implementation that the code does not yet enforce).

- **No secrets, by construction.** Flama needs no credentials, never reads `~/.npmrc`, and must
  never acquire a token. _(Implemented: nothing in `src/` reads a credential store; the resolver
  sends unauthenticated requests.)_
- **Registry URLs are redacted in error messages.** _Implemented:_ `redactUrl()` in
  `src/core/resolver.ts` reduces any URL to `scheme://host` — dropping user info, path, query and
  fragment — before it is interpolated into a `NetworkError` or a retry `cause`. A misconfigured
  private registry (`https://user:token@host/…`) or a tarball URL injected by the registry therefore
  appears in output only as its host. Covered by misuse tests in `src/core/resolver.test.ts`. The
  CLI prints error messages verbatim (`src/cli.ts`), so **redaction happens at the source**: every new
  message that can contain a URL must redact it. _(Not implemented yet for anything that does not
  go through `redactUrl` yet: the analyzer (`src/core/analyzer.ts`) and the reporter and JSON output
  (`src/output/`) print paths and package names without passing them through `redactUrl`.)_
- **No environment dumps.** Errors never print `process.env`, config objects or resolved settings
  that could contain a value a user pasted in by mistake. _(Implemented: the only environment read is
  cache-directory resolution, and the value is never included in a message.)_
- **No full stack traces to end users.** Users see one line: what failed, which package/version, what
  to do next. _(Implemented: `main()` in `src/cli.ts` writes a single `flama: unexpected error:
<message>` line and no stack.)_ _Not implemented yet:_ stack traces under
  `FLAMA_LOG_LEVEL=debug` — there is no logger yet ([Configuration](#configuration)).
- **No user source code echoed.** Diagnostics reference file paths, symbols and line/column, not the
  contents of your files, and never the contents of a downloaded tarball. _(Partially applicable:
  today only resolver messages exist, and they contain no source text. Applies to the analyzer and
  reporter layers when they land.)_
- **Typed errors, uniform exit codes.** Internal failures use typed error classes caught at the top
  level: `0` = verified safe, `1` = breaking changes detected, `2` = could not verify. A crash, a
  timeout, a corrupt cache and a bad package name all map to `2`. _(Implemented: `ResolverError` and
  its subclasses in `src/core/resolver.ts`; `main()` in `src/cli.ts` maps any uncaught error and every
  usage error to `2`; `exitCodeForVerdict` and `exitCodeForResults` in `src/commands/verify.ts` map
  `safe`/`unsafe`/`error` to `0`/`1`/`2`.)_ `check` has its own four codes: `0` merge,
  `1` breaking, `2` inconclusive or error, `3` any other review. See [Exit codes](exit-codes.md).
- **JSON output has the same rules.** `--json` emits structured errors with the same redaction; it
  never gains fields that human output does not have. _(Partly implemented: `src/output/json.ts`
  serializes the `VerificationResult` verbatim for success runs; errors still go to the human path.
  There is no redaction layer yet, so the guarantee is **Not implemented yet** until one exists.)_
- **Never a silent success.** Empty results, unparsed files, unreadable caches and "package not
  found" are errors or explicit warnings, never a vacuous pass. _(Partially implemented: a missing
  package or version throws; a corrupt cache entry degrades to a re-fetch rather than to a verdict
  ([Local data stored on disk](#local-data-stored-on-disk)). The rest applies to the verifier when it lands.)_

---

## Local data stored on disk

Flama stores all of its persistent state inside one or two cache directories (see **Location**
below). `flama cache clear` empties only the analysis database; it leaves the tarball cache in
place. `flama cache clear --force` skips the confirmation prompt.

- **Location:** the cache directory is `FLAMA_CACHE_DIR` when set; a set-but-invalid value is an
  error, not a fallback ([Configuration](#configuration)). When it is not
  set, the two subsystems presently differ — the analysis database falls back to `~/.flama`
  (`src/storage/database.ts`) and the tarball cache follows the XDG convention
  (`$XDG_CACHE_HOME/flama` or `~/.cache/flama`, `src/core/resolver.ts`). Unifying these
  defaults is tracked as follow-up work; until then, expect both locations when only one is meant.
- **Files currently stored:**

| File             | Contents                                                                                                                                                                                                   |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `flama.db`       | Analysis cache: one row per (package, version) with the extracted API surface as JSON and an analysis timestamp; one row per (package, from-version, to-version) with a cached verdict JSON and timestamp  |
| `resolver.db`    | Index mapping (package, version) to a cached tarball path, its registry URL (**stored redacted to `scheme://host`, so a credentialed registry URL is not written to disk**), integrity hash and fetch time |
| `tarballs/*.tgz` | The full downloaded package tarballs, kept on disk so repeat runs do not re-download                                                                                                                       |

- **Sidecars:** SQLite's `-wal` / `-shm` files exist while a database is open and are removed on a
  clean close. They contain the same data, not extra data.
- **Permissions:** _Partly implemented._ The cache directory is created with owner-only permissions
  (`0700`) when Flama creates it (`ensureCacheDir` in `src/core/cache-dir.ts`); an existing directory
  keeps the permissions it has. The cached **files** still use the process default umask; do not rely
  on their permissions until the file side lands. The directory is created
  on first use, never inside your project.
- **Temporary files (currently leaked):** each tarball is extracted into a fresh
  `mkdtempSync(join(tmpdir(), "flama-tarball-"))` directory (mode `0700`, created by Node) and
  returned to the caller. `fetchPackageTarball` never removes it — there is no cleanup hook yet,
  because nothing owns the lifetime of the returned directory. Expect one directory per call in the
  OS temp dir; deleting it is safe (it holds only extracted copies of public tarballs).
  _Not implemented yet:_ the extraction directory must be removed when no longer needed, and temp
  paths must never be interpolated into messages or reports.

Stored per analyzed package version:

| Stored                                                                                                                     | Not stored                                         |
| -------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------- |
| Package name and the exact resolved version                                                                                | Your application source code                       |
| Registry metadata used to derive the surface (tarball host, integrity hash, fetch time; credentials in a URL are stripped) | Any credential, token or cookie                    |
| The extracted API surface (export names, signatures, types) as structured JSON                                             | The contents of your files, only paths and symbols |
| The analysis timestamp and a verdict cache keyed by (installed version, candidate version)                                 | Telemetry, session IDs or install UUIDs            |

Properties and operational notes:

- **Only public data.** Everything cached is derivable from publicly published package metadata, so
  the cache is not sensitive and is safe to delete at any time.
- **Deleting it is always safe, but the commands are not equivalent.** `flama cache clear`
  (or `--force` to skip the prompt) deletes the `packages` and `verifications` rows of
  `flama.db` and then runs `VACUUM` (`src/storage/cache.ts`, `src/commands/cache.ts`). It does
  **not** touch `resolver.db` and does **not** delete any `tarballs/*.tgz` — nothing in the
  currently implemented code deletes a tarball file. Deleting the cache directory by hand is the
  only way to reclaim tarball space today. Neither touches project files, and the next run
  re-fetches: a missing tarball file behind a stale index row is treated as a cache miss
  (`findCachedTarball`, `src/core/resolver.ts`).
- **Bounded growth.** _Not implemented yet:_ cache entries should expire by TTL and tarballs
  should not accumulate forever. The current implementation caches indefinitely with no background
  job, daemon or network activity to refresh anything. `flama cache clear` shrinks
  `flama.db`; deleting the cache directory is what reclaims tarball space.
- **Cache is untrusted on read.** Implemented for corrupt payloads: a malformed JSON column fails its
  shape check and degrades to a cache miss and a re-fetch, never to a verdict ([Threat model](#threat-model)). There is no
  schema-version check yet. The cache is not authenticated; see [Trust assumptions](#trust-assumptions) item 6.
- **No credentials file, no keychain, no browser storage.** Flama does not create any of these.
- **Not in any of these directories: the decision log.** `check --record <path>` appends to a file
  you named, wherever you put it, and `flama audit` reads that file plus an outcomes log. Neither
  contains package metadata from the registry; each line is the pull request number, repository name,
  security flag, changed package versions, the verdict and decision, the exit code and a timestamp
  (`DecisionRecord` in `src/types.ts`, `appendDecisionRecord` in `src/core/decision-log.ts`). It is
  about _your_ pull requests, is never sent anywhere, and is read back only by `audit`, which
  overwrites no line. Deleting it deletes the trial record; the next run simply starts appending.

---

## Out of scope

- Security auditing of your dependencies (use `npm audit`, Snyk, Socket, etc.).
- Penetration testing or red-team services.
- Formal proofs of correctness for the comparison algorithm.
- Supply-chain signature/provenance **verification** of downloaded packages. Flama relies on TLS
  to the registry ([Trust assumptions](#trust-assumptions)). Verifying a signature against a key, validating an attestation bundle against the
  transparency log, or scanning a tarball's contents for a payload is out of scope: use
  `npm audit signatures`, your registry's policy, or a dedicated supply-chain tool for that.
- Any claim that a "safe" verdict means the upgrade will not change behavior. See [What Flama does and does not protect against](#what-flama-does-and-does-not-protect-against).
