# Next steps

_Updated 2026-11-30 — `main` = 2.45 / b147 (stages 1 and 2 user-verified in Expo and merged); `Work` = 2.46 / b148 (stage 3 implemented, waiting for the user's Expo check). Active plan: `.claude/docs/FIX_PLAN_5.md`. Audit: `.claude/docs/AUDIT_2026-11.md`._

## Next
- ACTIVE PLAN: `.claude/docs/FIX_PLAN_5.md` — fixes from the full audit (`AUDIT_2026-11.md`, 2.43 / b144), approved by the user 2026-11-29 in 3 stages, each with its own version, full test run and the user's Expo check before the next. Stage 1 "Data and money" (2.44, b145) is USER-VERIFIED in Expo 2026-11-29 and merged into `main`. Stage 2 "UI and accessibility" (2.45, b147 = stage 2 + light-theme glass corrective) is USER-VERIFIED in Expo 2026-11-30 and merged into `main` (c59c5d2); stage 3 "Cleanup and 200 % zoom" (2.46, b148) is implemented on `Work` (pushed 52e0800), waiting for the user's Expo check (Settings must show 2.46); after the check: merge `Work` into `main` and close FIX_PLAN_5 like FIX_PLAN_4. Not done by user decision: A1, I1, P5 (see DECISIONS 2026-11-29). Audit pointer: `.claude/docs/AUDIT_2026-11.md`.
- CLOSED (2026-11-29): `.claude/docs/FIX_PLAN_4.md` — stage 1 (2.41, b139: R3, R10, R11, R14, R15, 215 px truncation, today ring in the Done morph, one stack easing) and stage 2 (2.42, b142: HUB spacing B, fuller titles, year card follows the HUB month, year sheet motion, scroll hint, new black-and-white glass icon "HUB bars"). Stage 1 + correctives b140–b141 USER-VERIFIED in Expo and merged into `main` 2026-11-26 (bbb33ca); stage 2 (2.42, b142) + corrective b143 (conveyor motion on the HUB 6-month chart) USER-VERIFIED in Expo and merged into `main` 2026-11-29. VoiceOver (I8, M13) still deferred.
- Redesign stages 0–7 (2.13–2.32) are done and user-verified in Expo. Build plan `.claude/docs/REDESIGN_BUILD_PLAN.md` is closed; mockups: https://claude.ai/artifact/TfH1wL3s8buHiNF82bA3nE; `.claude/docs/REDESIGN_MOCKUP_SPEC.md` kept for reference.
- 2.11 (b102) Expo hardening user-verified in Expo (2026-11-12), incl. a real reminder (on time, once). The 2026-11 audit is done for the web/Expo build. App Store items belong to the future native Swift app (user, 2026-11-11).
- Before the Swift app (MacBook expected Christmas 2026), still open: a Swift handoff spec (engine rules, backup format, screens). VoiceOver: once the user has a MacBook, Claude checks it on a simulated iPhone in Xcode (user, 2026-11-29). Pay engine stays net-based (DECISIONS 2026-11-16). Nothing approved yet.

## Deferred (not chosen 2026-11-11 — not done)
- Onboarding stagger/aurora (G3): kept as is (user, 2026-11-11). Reduced-motion fades and `theme-color`/manifest per theme: not chosen. Proposal text: `archive/POLISH_PROPOSAL.md`.

## Closed without work (reopen only if a problem is reported)
- Cleanup candidates kept in 2.3 as uncertain (dark tokens written once, shared icon-tile class, per-declaration pruning under Soft UI `!important`, `.bgwash`, `body.pwa` rules): see Stage 2.3 in `archive/stage-history-2026-09-to-11.md`.
- Reorder/swipe follow-ups (variable-height pitch, re-grab during settle, SW_STALE/SW_V tuning).

## Not planned (decided — see DECISIONS.md)
- No further `index.html` extractions.
- PWA status-bar style stays as it is.
- Standalone build (EAS/TestFlight) until the user buys an Apple Developer account. A native Xcode/Swift app is intended later (no stage yet).
- Sick leave: dropped (user, 2026-11-29: not feasible).

## Handoff facts
- `ONLY=<substring> node test.mjs` filters tests; the full suite takes ~15 min; date-dependent tests use `s8open`; Chromium touch emulation snaps taps to nearby clickables (test hit areas with `elementFromPoint`, see `t9zone`). Delegates must not commit or push; the coordinator reviews, verifies and delivers.
- Expo: `npm install`, then `npm run tunnel` in `mobile/` (ngrok; Expo CLI login needed while Expo Go is signed in — see ISSUES); if ngrok fails in a Codespace, `npm run codespace` (port 8081 Public).
- Delivery: app work to `Work`, docs/memory/rules to `Work` and `main`; stop after each stage for the user's Expo check from `Work`; merge `Work` → `main` only after the user confirms (CLAUDE.md, "Work first, then main").