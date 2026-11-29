# Next steps

_Updated 2026-11-29 — `main` = 2.41 / b141 (FIX_PLAN_4 stage 1, user-verified in Expo, merged bbb33ca). `Work` = 2.42 / b143 (FIX_PLAN_4 stage 2 confirmed in Expo 2026-11-29, plus corrective b143: conveyor motion on the HUB 6-month chart) waiting for the user's Expo check of b143; two date-dependent tests (`fix2 stage 3` 215 px, `FP4 stack easing`) fail on b142 as well — to look at; merge `Work` → `main` only after the user confirms, then the user checks the new icon on the PWA (remove and re-add the Home Screen app)._

## Next
- ACTIVE (2026-11-24): `.claude/docs/FIX_PLAN_4.md` — stage 1 (2.41, b139: R3, R10, R11, R14, R15, 215 px truncation, today ring in the Done morph, one stack easing) and stage 2 (2.42, b142: HUB spacing B, fuller titles, year card follows the HUB month, year sheet motion, scroll hint, new black-and-white glass icon "HUB bars"). Stage 1 + correctives b140–b141 USER-VERIFIED in Expo and merged into `main` 2026-11-26 (bbb33ca); stage 2 (2.42, b142) implemented on `Work` 2026-11-26, waiting for the user's Expo check; merge after confirmation. VoiceOver (I8, M13) still deferred.
- Redesign stages 0–7 (2.13–2.32) are done and user-verified in Expo. Build plan `.claude/docs/REDESIGN_BUILD_PLAN.md` is closed; mockups: https://claude.ai/artifact/TfH1wL3s8buHiNF82bA3nE; `.claude/docs/REDESIGN_MOCKUP_SPEC.md` kept for reference.
- 2.11 (b102) Expo hardening user-verified in Expo (2026-11-12), incl. a real reminder (on time, once). The 2026-11 audit is done for the web/Expo build. App Store items belong to the future native Swift app (user, 2026-11-11).
- Before the Swift app (MacBook expected Christmas 2026), user wants: an Apple-style redesign, a more interactive onboarding that teaches the app (concept not decided yet), sick leave (RO first: day 1 unpaid). Proposed: decide design/onboarding via mockups, build them in SwiftUI rather than twice; then a Swift handoff spec (engine rules, backup format, screens). Pay engine stays net-based (DECISIONS 2026-11-16). Nothing approved yet.

## Deferred (not chosen 2026-11-11 — not done)
- Onboarding stagger/aurora (G3): kept as is (user, 2026-11-11). Reduced-motion fades and `theme-color`/manifest per theme: not chosen. Proposal text: `archive/POLISH_PROPOSAL.md`.
- Sick leave (see "Not planned").

## Closed without work (reopen only if a problem is reported)
- Cleanup candidates kept in 2.3 as uncertain (dark tokens written once, shared icon-tile class, per-declaration pruning under Soft UI `!important`, `.bgwash`, `body.pwa` rules): see Stage 2.3 in `archive/stage-history-2026-09-to-11.md`.
- Reorder/swipe follow-ups (variable-height pitch, re-grab during settle, SW_STALE/SW_V tuning).

## Not planned (decided — see DECISIONS.md)
- No further `index.html` extractions.
- PWA status-bar style stays as it is.
- Standalone build (EAS/TestFlight) until the user buys an Apple Developer account. A native Xcode/Swift app is intended later (no stage yet).
- Sick leave (medical days), worldwide: user marks sick days, pay computed per each country's law (all 34 presets, not only RO). Needs a research pass per country first. Open points: the app is net-based while most laws use gross averages (RO: gross average of last 6 months, rate by duration, employer vs. fund days); some countries have no national rule (US, CA, CH, AE) → mark-only or clearly labelled estimate. Not started.

## Handoff facts
- `ONLY=<substring> node test.mjs` filters tests; the full suite takes ~15 min; date-dependent tests use `s8open`; Chromium touch emulation snaps taps to nearby clickables (test hit areas with `elementFromPoint`, see `t9zone`). Delegates must not commit or push; the coordinator reviews, verifies and delivers.
- Expo: `npm install`, then `npm run tunnel` in `mobile/` (ngrok; Expo CLI login needed while Expo Go is signed in — see ISSUES); if ngrok fails in a Codespace, `npm run codespace` (port 8081 Public).
- Delivery: app work to `Work`, docs/memory/rules to `Work` and `main`; stop after each stage for the user's Expo check from `Work`; merge `Work` → `main` only after the user confirms (CLAUDE.md, "Work first, then main").