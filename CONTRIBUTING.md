# Contributing

Thanks for taking the time to contribute to Githead.

## Development Setup

Prerequisites:

- Node.js with npm
- Vite+ `vp` CLI
- Git available on your `PATH`
- Windows for packaging and full desktop validation

Install dependencies:

```sh
vp install
```

If `vp` is not installed globally yet, run `npm install` once to bootstrap the local Vite+ CLI.
When using the local CLI, prefix commands with `npm exec --`, for example `npm exec -- vp run dev`.

Run the app in development:

```sh
vp run dev
```

## Verification

Run these checks before opening a pull request:

```sh
vp check
vp run typecheck
vp test
vp run build
```

Test files run in parallel workers, on half the cores when the machine has more
than 8. Tests also start Git processes, so more workers make the run slower and
cause timeouts. `test-setup.ts` points Git at a test-only
global configuration, so tests that run real Git do not use your hooks, signing
or identity settings. It also gives every repository a test creates a committer
identity, so tests do not need to set one.

CI runs checks, typecheck, build and all tests on Linux. It also runs every test
except the component tests (`*.test.tsx`) on Windows. `test-sequencer.vite.ts`
balances the shards with measured times for the slowest files on Windows; update a
number there when a file gets much slower or faster. The Release workflow runs all tests on Windows.

A comment that starts with `Good test:` marks a test that has caught a real
mistake. Do not delete or weaken it without replacing what it protects.

Tests reuse transformed modules between runs. The test build date stays fixed so
the cache remains useful. Development and production builds use the current date.
To investigate a cache issue, bypass it with `vp test --fsModuleCache=false --run`
or clear it with `vp test --clearCache`. Clear the cache after changing transform
plugins if results appear stale.

## Performance comparisons

Run benchmarks separately from tests and builds to avoid CPU contention. These
commands disable the test module cache to keep measurements independent of earlier
test runs. Record a baseline before changing an implementation, then compare the
changed code:

```sh
vp run bench:perf:baseline
# Make the implementation change.
vp run bench:perf:compare
```

The first command saves `artifacts/benchmarks/performance-baseline.json`. The
second prints a comparison for each workload and saves
`artifacts/benchmarks/performance-current.json`. A comparison never replaces the
baseline. Run the baseline command again only when you want a new reference.
Both files are ignored by Git. `vp run bench:perf` still runs without saved data.

Keep the same machine, runtime, and workload definitions for both runs. The
commands reject missing or invalid results, changed benchmark fixtures or
options, and different Node.js, V8, Vitest, OS, CPU model, or architecture values.
Changes to the implementation under test remain comparable. A failed run does
not replace a complete saved result.

The comparison table shows mean latency in milliseconds, the percentage change,
and the relative margin of error for each run. A positive change means slower.
Use the timings and margin of error to assess a change. Repeat a measurement
when the result is close or the machine was busy. These benchmarks have no timing
threshold that passes or fails CI. The saved comparisons use Vitest's
[benchmark result APIs](https://vitest.dev/guide/benchmarking#storing-and-replaying-results).

## Pull Requests

- Keep changes focused and predictable.
- Prefer shared helpers over duplicating logic across files.
- Add or update targeted tests for behavior changes.
- Include user-facing documentation updates when changing setup, release, configuration, security, or data-flow behavior.
