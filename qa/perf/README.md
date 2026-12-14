# Perf lab

`npm run perf:lab` measures the production build in a fresh browser context
after warming the static server. It records paint timing, resource transfer,
long tasks and the time to open Settings, History and Search, then writes
`qa/perf/latest.json` (gitignored).

`npm run perf:lab -- --check` compares the run with `budgets.json` and exits
non-zero on a breach. CI runs the lab as a warning first; flip it to blocking
once the baseline has held for a release.

The lab is deliberately not real-user telemetry: it is a deterministic,
privacy-safe regression gate. The first load it measures is a warm-server,
cold-browser run — a comparable lab number, not a field percentile.

Updating the baseline: run the lab three times on an idle machine, take the
median run, replace `baseline.json`, and only then tighten `budgets.json`.
Never raise a budget to hide a regression; fix the regression or record why
the budget was wrong.
