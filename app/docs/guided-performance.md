# Guided Overview: browser and render measurements

## P4 repeat · December 16, 2026 UTC

Production-mode client, isolated Chromium 147, 1280×720. Five cold navigations
per size and delay combination (45 total). Median milliseconds from navigation
to the first frame after the enabled review button passes a hit test. In order:
local with no injected delay, 40 ms per network response, then the same network
plus 120 ms per SQL response. Last figure: final response to usable frame in
that third condition.

- 1 group: **411.0 / 519.6 / 949.0**; final frame **14.0**.
- 30 groups: **355.7 / 497.2 / 885.7**; final frame **14.0**.
- 300 groups: **413.6 / 569.0 / 927.8**; final frame **14.3**.

The local baseline includes interception, parsing, layout and rendering, not just
React. Requests overlap. Nine SQL reads at the median, no member, preflight or
trigger requests at the measurement point. The local times were higher than in
earlier runs. To check for a regression, a separate run alternated the previous
and current builds six times per size without injected delay (36 more contexts).
Previous → final medians: **323.2 → 379.7**, **337.0 → 357.1** and
**346.3 → 344.4** ms respectively. The small fixture was 56.5 ms slower in
this comparison. An earlier paired run before the two specialist caption fixes
measured **221.5 → 206.5**, **207.4 → 207.4** and **212.7 → 220.2** ms. Even
the unchanged reference varied substantially. No speedup or stable regression
estimate is established. These mocks cannot measure the new inventory scans, a warehouse cold
start, or real cloud latency. Compare query plans and costs separately on each
authorized platform before accepting performance.

## Isolated Chromium, December 16, 2026 UTC

The real production-mode Vite client ran in Chromium 147.0.7727.15 at 1280×720, a new offline context per navigation. Five cold navigations per group count and delay setting, both before and after the layout change. The browser clock runs from navigation start through the next frame after an enabled **Review conversion** button passes a center-point hit test. Median times in milliseconds:

- **1 group:** no injected delay **228.2 → 228.2**; with 40 ms per API response **382.2 → 373.3**; with another 120 ms per SQL response **757.4 → 756.7**. Final response to usable frame in the last condition: **13.5**.
- **30 groups:** **224.5 → 218.9**; **375.8 → 377.1**; **743.9 → 750.9**. Last response to frame: **12.4**.
- **300 groups:** **244.2 → 226.1**; **400.8 → 385.7**; **767.4 → 761.7**. Last response to frame: **16.4**.

The no-delay baseline includes bundle loading, local interception, parsing, React and layout. The last-frame interval uses Resource Timing and is not total render CPU. In the final series, the synthetic network added about 145–160 ms and simulated warehouse wait another 374–383 ms **to the medians**. Requests overlap; do not sum individual delays. Medians at the usable frame were 11–12 completed API reads including 9–10 AppKit SQL responses. No wave-member, preflight or trigger requests. The shell can still be reading. Real network, warehouse startup, cache behavior and assistive-technology latency remain unknown.

The review button's lower edge moved from **725 to 613 CSS pixels** without removing warnings. The baseline hit test allowed a partially visible button. These short runs support a visibility improvement, not a speedup claim. The synthetic timing fixtures are for the landing view only. Local evidence: `perf.py`, `perf-before.json`, `perf-after.json` in the qualification packet. The later form-border and copy-catalog changes do not affect this layout.

## Earlier Node render check

On 2026-12-15 the Task 8 working tree made **10 calls / 10 distinct query-and-parameter pairs** per initial Overview render. After the Task 9 disclosure change it made **9 / 9** at every size. `workstream_counts` now waits for **Workstreams** under **Review related work**. The shared-job warning stays visible. Charts and technical evidence were already deferred. Neither version made per-group detail reads, conversion preflight calls or job submissions.

Median time to return markup containing the enabled review action, **Task 8 → Task 9**:

- 1 group: **3.520 → 3.050 ms**
- 30 groups: **5.755 → 4.638 ms**
- 300 groups: **4.945 → 4.750 ms**

Warehouse wait: **0 ms by construction** in both runs; actual wait unknown. These are local render samples, not a release comparison, HTTP request counts or a prediction of user-visible speed.

## Reproduce

From `app/`, run `MTM_MEASURE_OVERVIEW=1 npm test -- overviewQualification --reporter=verbose --silent=false`. The [test](../client/src/pages/overview/overviewQualification.test.tsx) prints raw samples, median, total calls, distinct pairs and full parameters. Normal tests assert the post-change read set and action, never elapsed time. The pre-change run failed the new nine-read assertion as expected.

Node 25.9.0, Vitest 5.0.5. Same harness before and after: synthetic estate at `/overview`, one ready table per schema/group, one scoped row per group, `demo.s0` selected as the pilot, no active runs or holds. Two warm-ups then 11 fresh renders per size, in ascending size order. `performance.now()` brackets React `renderToStaticMarkup` of `OverviewPage` in `MemoryRouter`, excluding fixture setup and assertions. Each render must show the selected scope, VACUUM and rollback warnings and exactly one enabled **Review conversion of 1 table** button before the first disclosure.

The real evidence checks, `useMigrationQuery` and SQL marker builders run. The synchronous `useAnalyticsQuery` stub records calls after parameter injection. Both runs read `migration_next_actions`, `estate_discovery`, `coverage_report`, `current_plan`, `wave_plan_status`, `blocked_and_review`, `freeze_ledger_open`, `migration_next_actions_by_scope` and `team_pins` once each; Task 8 also read `workstream_counts` once. All use STRING markers `catalog=control`, `schema=test`, `refresh_token=initial`; only `wave_plan_status` and `blocked_and_review` add `scope_catalog=""`, `scope_schema=""`.

Raw samples (ms, in collection order):

```text
groups  pre Task 9
     1  6.484 5.405 4.865 3.520 2.927 2.971 3.659 3.365 3.771 2.994 3.364
    30  5.839 5.890 5.757 5.626 5.828 5.755 5.335 6.040 5.435 4.953 5.383
   300  5.346 5.677 5.235 4.723 4.945 4.749 4.765 5.234 4.465 5.218 4.382
groups  post Task 9
     1  4.425 4.837 4.458 3.589 2.474 2.715 3.483 3.050 2.874 2.468 2.594
    30  4.638 5.635 5.005 4.528 4.895 4.441 4.718 4.512 4.623 4.906 4.385
   300  4.581 5.303 5.874 5.144 5.057 4.750 4.586 5.020 4.376 4.489 3.990
```

AppKit primitives, provider state, preflight, fetch and triggers are mocked in the Node check. No shell polling, effects, network, query cache, browser layout or interaction is measured there. Warm-up and scheduling noise can outweigh small differences. Neither measurement qualifies rollout.
