# Bring every test in line with the test-audit guidelines
Status: done

## Goal
Each test goes through the same door the app uses, proves one thing no other test proves, and fails for
the reason in its name. No change in what a reader sees on a page.

## Audit findings
Checked by breaking the code on purpose in a scratch copy of `8d3d9ce` and running the JS suite ("mutation").

| # | Finding | Evidence |
|---|---|---|
| 1 | Background tests call `handleLookup` and `handleGloss` directly; the harness drops the message listener | Renaming the `lookup` or the `gloss` message breaks the extension fully, and **0 of 97 tests fail** |
| 2 | Swift tests call `makeJobs`, `apply`, `clean`: `public` only for tests, since `Glosser` is their one caller | No call outside the package; `splitIntoSentences` is public with no outside caller either |
| 3 | The build-script tests import 8 functions that are exported only for them | Only `main()` calls them; `main()`'s own wiring is untested |
| 4 | Controls that pass for an unrelated reason: `pask`, `nesu`, `gaisrą` in the lookup tests | Removing the short-stem guard or the negation-length guard: 0 fail |
| 5 | Tests read internals although the effect is visible: `memCache`, `keyOf`, `dbPromise`, `meanings` | A dropped word is asked for again, which a test can see |
| 6 | Duplicate proof | See "Removed or merged" |
| 7 | Names that promise something else | "saved as typed" checks that spaces are trimmed; "an inflected form…" gets its inflection from the mock |
| 8 | Leftovers: a `firsts()` whose result is unused, checks on the fixture itself, an invisible BOM in an expected string | Read in the files |

### Removed or merged (what still proves it)
| Test | Stronger proof that stays |
|---|---|
| a repeated block comes from the cache | the same sentence in another paragraph comes from the cache (both fail when the cache never hits) |
| with the AI off, a word with several meanings keeps its first meaning | the word-card test: same dictionary shape, AI off, first meaning shown. Making `needsPick` ignore the AI switch: 0 fail, so this test catches nothing itself |
| a word whose lookup failed is asked again with the next batch | merged into "a batch whose lookup failed waits…", which also gets the paragraph that arrives during the wait |
| a lookup gives the frequency rank of a word | merged into "a lookup gives every meaning of a word and its lemma", with a rank in its line |
| `blocksWithNoWordsMakeNoJobs` | `noBlocksNeedNoSession`, renamed to what it does |
| 5 of the 16 `clean` rows (`doors`, `light`, `fixed`, `rules`, `first`) | the `street` and `roads` rows: same rule, same shape |

### Kept on purpose
- `AIStatusTests`: a small table, but it guards which advice the app shows for each Apple status.
- The prompt tests with exact text: the prompt is a contract with the model.
- One internal read, `dirty.size` with storage blocked: unsaved answers piling up have no visible effect,
  and removing that eviction makes only this test fail.

## Approach
- **Test at the real door.** Background: messages through `runtime.onMessage`. Swift: `Glosser.gloss` with the
  existing fake session, which sees every job and prompt. Build script: one `buildDictionary(sources)` that
  `main()` calls.
- **Then close the side doors.** `makeJobs`, `apply`, `clean`, `splitIntoSentences` stop being `public`; the
  eight script exports become one.
- **Rejected: `@testable import`.** Smaller diff, but the tests would still pass with a broken `Glosser`, and
  break on any refactor.
- **Rejected: leaving production code alone.** The tests would then need the side doors open.

## Steps
1. **Background through messages.** The harness keeps the `onMessage` listener; `gloss()` and `lookup()` send
   real messages. The harness closes the cache through the connection it opened, not `dbPromise`.
   Done when: `npm test` passes, and renaming either message in `background.js` makes tests fail.
2. **Background tests.** Fix the empty controls so each guard has a real one; replace internal reads with
   visible effects (except `dirty.size`); do the merges.
   Done when: `npm test` passes, and removing each guard in finding 4 makes a test fail.
3. **Page, popup and Saved words tests.** Merges, honest names, long-page test through a repeated lookup,
   `state()` removed from the page harness, hover on the fake clock.
   Done when: `npm test` passes, and removing the 20,000-word limit makes a test fail.
4. **Build script.** Add `buildDictionary({ wiktionary, dic, aff, frequency, translations })`, used by `main()`;
   tests read its output lines; other exports go.
   Done when: `npm test` passes, and `node scripts/build-dictionary.mjs` leaves `git diff --quiet -- "Shared (Extension)/Resources/dictionary"` clean.
5. **Swift.** Move the job, apply and clean tests to `Glosser.gloss`; make the four functions non-public.
   Done when: `swift test --package-path Packages/LithuanifyCore` passes, and both app targets still build.
6. **Whole gate.** Rerun every mutation; no fault caught today may slip through.
   Done when: `./scripts/check` passes.

## Tests
Each step is proved by the mutations it names: the test must fail on the broken code and pass on the real code.
Production behavior stays the same, so there is no new UI check.

## Risks & unknowns
- Step 4's identical-file check needs the source downloads in `build/dictionary`. The English dump is about
  0.5 GB; if it isn't on this Mac, I ask before downloading, or compare old and new code on the files that are.
- Closing the cache without the harness's 50 ms wait could make tests flaky; I run the suite 10 times.
- Not covered by any test, and left out of this plan: the popup's on/off, mode and hide-common controls, the
  `modelStatus` message, and the Swift handler (`SafariWebExtensionHandler`), which needs Safari.

## Progress
- [x] 1. Background through messages
- [x] 2. Background tests
- [x] 3. Page, popup and Saved words tests
- [x] 4. Build script
- [x] 5. Swift
- [x] 6. Whole gate

## Result (2026-12-22)
- `./scripts/check` passes: 18 Swift tests, 93 JS tests (97 before), both app builds. JS suite 10 of 10 runs clean.
- 34 mutations: 33 caught. The other one removes a redundant line in `makeJobs`, so nothing changes.
- Step 4 was checked without the English dump, which is not on this Mac: old and new code give the same bytes
  (5,625,162) on the real Wiktionary, Hunspell and frequency files plus 3,000 stand-in English entries.
- `promptNumbersTheWordsInOrder` also went: the three other prompt tests check the same numbering.
