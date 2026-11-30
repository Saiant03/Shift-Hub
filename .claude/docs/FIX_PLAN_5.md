# Fix plan 5 — fixes from the full audit of 2.43 / b144 (branch `Work`)

## Context

The full audit of 2.43 / b144 (`.claude/docs/AUDIT_2026-11.md`, 2026-11-29) found 0 blockers, 3 important findings and 41 minor ones. The user answered the plan question rounds on 2026-11-29. This plan turns the chosen findings into three stages. Each stage gets its own version, a full test run, and the user's Expo check on the iPhone before the next stage starts. App code goes to `Work`. `Work` merges into `main` only after the user confirms the stage in Expo. Docs and memory go to both branches.

Not in this plan, by user decision on 2026-11-29:
- A1 (out-of-month calendar days stay faded): they must look different, so the reader can see where the month starts and ends.
- I1 (the tab bar stays translucent): this is the wanted Liquid Glass look. On the iPhone the bar is the native glass island anyway.
- P5 (paid leave on a weekend or holiday keeps adding norm credit): employers count leave days differently, so the user paints what the employer counts. A test pins the current behaviour.
- VoiceOver (I8, M13) stays deferred until a MacBook and a simulator check are available.
- Sick leave stays dropped (DECISIONS 2026-11-29).

## Stage 1 — "Data and money" (2.44, b145)

Findings: P1, P2 with S1, P3, P6, P9, and P5 as a pinned test only.

1. **P1, holiday in the norm.** A day marked "Public holiday" in the day sheet leaves the month norm (the working-day count of the month). This happens only while the holiday premium is on. The holiday toggle is hidden when the premium is off, so a hidden mark must not change pay. Without the premium the mark behaves as before.
2. **P2 + S1, safety copy.** The Backup page shows a "Restore previous data" row when the safety copy (the previous saved state) exists. Restore asks for confirmation. The current data becomes the new safety copy, so the restore can be undone. If the safety copy cannot be written, the restore is cancelled with a message. An unreadable saved state shows a message at launch. Its raw copy (the corrupt-data slot) can be copied from the Backup page under the label "Copy damaged data".
3. **P6, backup receipt.** On iOS the Expo app shares the backup file with React Native `Share.share({url})`. This gives a real completion signal. The page records "Last backup" only when iOS reports that the share completed. A dismissed or cancelled share is not recorded. The expo-sharing module (version 58) gives no completion state, so Android keeps expo-sharing and records after the sheet closes. The Android behaviour is not verified.
4. **P3, overtime off.** With overtime turned off, entered overtime hours no longer count in Paid hours or Net per hour.
5. **P9, default names.** Empty shift names and empty custom-holiday names are saved in the app language (the shift and holiday words, translated). Existing names are not changed.
6. **P5.** No code change. A test pins the current behaviour.

Tests: one test per item, each red on the old code. Full suite `node test.mjs`, waited for. Playwright screenshots of the touched screens at 320, 390 and 430 px, light and dark. `pageerror` stays empty.

Status: implemented on `Work` (2.44, b145). `node test.mjs` 499/501: the 2 failures are pre-existing and date-dependent (they fail the same way on 557833b on 2026-11-29): "fix2 stage 3 … true 215 px viewport" (Calendar day card 242 px wide in a 181 px slot) and "FP4 S2 HUB spacing (320x640)" (the "This week" title row wraps, 41 px instead of 16). Proposed for stage 3 (narrow widths). USER-VERIFIED in Expo on the iPhone 2026-11-29; merged into `main`.

## Stage 2 — "UI and accessibility" (2.45, b146)

Findings: A2, X1, X2, X3, X4, A3, M1, D1.

1. **A2.** The hidden alternative buttons (the screen-reader-only class) become visible when they receive keyboard focus.
2. **X1.** The Shifts row reads its visible text. The row no longer has an aria-label that drops the time.
3. **X2.** The role-less delete element has no aria-label.
4. **X3.** The Backup data box is focusable and has a label.
5. **X4.** The page has `main` and `nav` landmarks.
6. **A3.** Scroll padding keeps focused content out from under the tab bar.
7. **M1.** The scroll-hint edge fade stays under Reduce Motion (it is not a motion effect).
8. **D1.** The toast shadow becomes neutral.

Status: implemented on `Work` (2.45, b146, 2026-11-29), waiting for the user's Expo check (Settings must show 2.45). Not merged into `main` (main stays 2.44 until the user confirms). All eight items are done. Extra item, user choice in the grill round: a week that crosses two months uses short month names on the HUB, the Calendar repeat-week and onboarding ("30 nov. – 6 dec."); same-month weeks keep the full month name. It fixes the "This week" row that wrapped to two lines in every non-English language at 375/390 px (measured in Chromium). `node test.mjs`: 507/510 on the stage code, then the "shift names" test was updated and passes alone (expected 508/510; no second full run). 9 new "FP5 S2" tests: red on 2.44, green now. The "FP4 S2 HUB spacing (320x640)" failure is fixed by the extra item. Remaining failures: (1) "fix2 stage 3 … 215 px viewport" (known, 200 % zoom, planned for stage 3); (2) "touch targets: header links …" (date-dependent, fails the same on 2.44: on 30 November in Europe/Bucharest the day-sheet holiday switch is automatic, not tappable, and measures 1×1; stage 3 pins the clock). The "shift names: untouched default shifts…" test read the removed row aria-label; it now reads the row's visible name and passes when run alone. Checked only in Chromium at 390 and 320 px (before/after screenshots). Not checked on iPhone, Safari, VoiceOver or Android. Corrective b147 (2026-11-30, display stays 2.45, on `Work`, pushed, waiting for the Expo check): the user saw a dark contour under the Calendar repeat-week buttons and the HUB round chevrons on the iPhone (light theme). The light glass inner shadow had a 1 px dark bottom line on every glass control; it is removed for all glass controls (top highlight and soft outer shadow stay; the dark theme never had the line). New test; full `node test.mjs` 509/511, the 2 failures are the known ones (215 px zoom; touch targets on 30 November), both planned for stage 3.

## Stage 3 — "Cleanup and 200 % zoom" (2.46, b148)

Findings: T2, T7, T3, P15, B1–B8.

1. **T2.** The test screenshot path uses the system temp directory.
2. **T7.** Unused CSS variables are removed (the tile radius, the hole colour, the small shadow and the glass blur).
3. **T3.** Documentation drift is fixed. The UI font is Hanken Grotesk, not Plus Jakarta Sans. The dot font table has 128 glyphs. `mobile/islandBridge.js` is named in the Files section of CLAUDE.md.
4. **P15.** The six empty translation blocks in `i18n.js` are removed.
5. **B1–B8.** Layouts at 259 px wide (200 % web zoom only) are fixed. The items are: Settings labels, the onboarding country list, HUB card amounts, Shifts rows, the repeat-week chip, the month tile, `dir="auto"` on user text, and `maxlength="100"` on name inputs.
6. **Tests.** Fix the known failure "fix2 stage 3 … 215 px viewport" (200 % zoom). Pin the clock in "touch targets: header links …": it fails on 30 November in Europe/Bucharest, where the day-sheet holiday switch is automatic and not tappable.

Status: planned. Starts after the user's Expo check of stage 2 (2.45, on `Work`).

## Rules

Same as `FIX_PLAN_4.md`. Read CLAUDE.md, the memory files and this plan first. The smallest diff (ponytail). Sonnet writes code and tests with the model set explicitly. Opus reviews every diff with `ponytail-review`; at most two correction rounds, then Opus fixes it itself and says so. Haiku writes the six-language strings and the docs; Opus checks them. Only Opus commits and pushes. Every stage bumps the version and the asset build together. Stop for the user's Expo check after each stage.
