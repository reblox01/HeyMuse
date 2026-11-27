# HeyMuse fix round 14 report (27 Nov 2026)

Branch `fix/round-14`, HEAD `56a0932`. Four commits, clean tree.
Nothing pushed or deployed. No Neon project created, $0 spent. RedMuse
untouched. Base: fix/round-13 HEAD `b11344b`.

## What changed, per item

### 1. The two regressions are closed (R13-NEW-1, R13-NEW-2, Medium)
- (a) Junk inside a copy: `hasRepeatedCommonWord` now runs over three
  forms of the password: as typed, `stripSeparators(lower)`, and a
  fold-then-delete-non-letters form, in addition to the wildcard form.
  `pass-word1pass-word1`, `pass_word_pass_word`,
  `pass.word.pass.word`, `let-meinlet-mein` are all 400 live again.
- (b) Global leet fold replaced by a per-character compatibility
  matcher (`textCharLetters`, `wordSlots`, `tryAlign`,
  `matchPatternAt`, `countPatternOccurrences`): `1` matches `l` or
  `i` per position, `2` matches `z` or `s`, other non-letters are
  wildcards. `1etme1n1etme1n` and `m1chae1m1chae1` are 400 live
  again. The `2` analogue is moot for listed words (see the r13
  report) but the same per-character rule applies to `2`.
- A match needs at least half its positions constrained (both sides
  specific and agreeing). Words of 5+ letters allow 1 edit per
  occurrence (one substitution, one inserted text char, one dropped
  slot); 4-letter words allow 0 edits, because at 4 letters the
  1-edit neighbourhood holds common words (`join` for `john`).

### 2. Email-local (R13-NEW-3 Medium, R13-NEW-10 Low)
- The local part is now counted the same way as a listed word: its
  non-letters are wildcards and its letters-only form is counted too
  (`repeatedLocalCount`). `john.smith1john.smith1` (local
  `john.smith`) and `user99!user99!` (local `user99`) are 400 live.
- R13-NEW-10 decision: the single-occurrence inconsistency is
  resolved by making the rule consistent. A password that normalizes
  to the email local part is now rejected the same way a listed-word
  password is (`normalizesToWord`): `sohailtest7!` with
  `sohailtest@example.com` is 400 live. `sohailtest99Xy!` is still
  accepted (201 live): the local is embedded in a password that is
  otherwise strong, the same rule that accepts `password99Xy!`.

### 3. Coverage clause (R13-NEW-4 Low)
- Implemented, not removed. `hasCommonWordCoverage` runs a greedy
  scan over each form, longest-match pass AND shortest-match pass
  (longest swallows the next word's first letter, e.g. `password1`
  eats the `l` of `letmein` in `passxwordletmein`; shortest is
  needed for `adminadministrator`). At least 2 distinct listed
  words covering >= 80% of a form reject. `passwordletmein`,
  `welcomeadmin1`, `dragonmonkey1`, `sunshinesuperman` are 400 live.
- No new false positives on the near-miss accept corpus: all 22
  r13 claimed accepts are still 201 live, plus the diceware
  passphrases `correct horse battery staple` and
  `correcthorsebatterystaple` (201 live).

### 4. Mash / affix / letter-junk caps (R13-NEW-5 Medium, R13-NEW-8 Low, R13-NEW-9 Low)
- Mash cap raised 3 -> 4 deletions, windows 9..12.
  `qw12abcder34`, `qw12aXbXer34`, `qw12a1b2er34` are 400 live.
  `qw12xxxxer34` is still 400 (caught by the `12xxxx` 6-window
  column walk, not the mash rule).
- Affix cap removed: `isPeriodicWithShortAffix` no longer caps the
  trimmed affix at 3 chars. Any digit/symbol affix around a 6+ char
  period-2 core is mashing. `1b1b1b9!!!!` is 400 live.
- Inside-copy letter junk: the 1-edit matcher (item 1) closes it.
  `passxword1passxword1` is 400 live.
- Performance: the mash deletion check was rewritten from a
  combination enumerator (C(12,4) = 495 per 12-char window, 87% of
  the whole strength check's time, ~29ms per random password) to a
  left-to-right pruning search that takes or skips each character
  once. Semantically identical: differential test, 40,032
  (window, layout) pairs, 0 mismatches. The check now costs ~1.6ms
  per random password.
- Accepted residual risk: 5+ junk chars inside a mash are accepted
  (`qw12aXbXqer34`, `qw12a1b2cer34`, `qw12XaXbXer34` are 201 live).
  Reason: beyond 4 deletions the mash is under 2/3 of the window
  and the shape stops meaning "typed a mash with junk in it"; each
  extra deletion also widens the net over ordinary passwords that
  happen to contain a mash subsequence. The Monte Carlo (below)
  shows the cap costs little on random passwords.

### 5. INTERVAL (R13-NEW-6 Low)
- Decision: emit `$1::interval` without the keyword. `toPostgres`
  in `lib/db.ts` now rewrites `INTERVAL? UNIT`, `INTERVAL? UNIT TO
  UNIT`, and `INTERVAL?::interval` to `$n::interval` (keyword
  dropped) via new `readIntervalPlaceholder` + `skipWsComments`
  helpers. `INTERVAL $1 DAY` is invalid Postgres (42601, Tom Lane),
  so the r13 comment/test name calling `INTERVAL $1::interval` "the
  correct parameterized form" was wrong; the comment and test name
  are fixed.
- Unchanged by design: a column named `interval`, `INTERVAL? + 1`,
  and `INTERVAL? DAY TO? SECOND` (two placeholders for one interval,
  no valid `$n::interval` form). Plural units, WEEK, MILLISECOND,
  MICROSECOND stay the JSONB `?` operator; newline and comment
  lookahead works.

### 6. Neon wording (R13-NEW-12 Low)
- "Untriggerable live" reworded to "not observed in the R12 probe
  (11 DML ops, HTTP driver, 26 Nov 2026)" with the Postgres
  command-tag mechanism as the real argument, in `lib/db.ts`, both
  rotate/claim route headers, `tests/n-r4-04.test.ts`, and
  `tests/neon-minus-one.test.ts`. The unsupported "same SELECT the
  0/1 paths already run elsewhere" comment is removed. The
  throwing-read-500 consequence is documented (write landed, caller
  loses the new key). The same wording fix was applied to the
  friends accept/decline route notes (they had the same overclaim).
- Committed record: `docs/neon-minus-one-probe.md` (probe 26 Nov
  2026, project `heymuse-r12-verify`, created, verified, deleted,
  $0; script never committed and per-op list not preserved, stated
  honestly in the doc; DDL never probed, the 11 ops were DML).

### 7. Word list (R13-NEW-11 Low, product decision)
- Accepted explicitly and documented. The 32-word list is the
  parameter: `iloveyou1iloveyou1`, `princessprincess`,
  `baseball1baseball1`, `trustno1trustno1`, `motdepasse1motdepasse1`
  all pass by construction (201 live). Rationale, in the
  `COMMON_PASSWORDS` comment: no breach corpus is bundled or fetched
  here, so vendoring a top-N list with a pinned hash was not
  possible. The comment documents this as an explicit product
  decision, not an oversight.

### 8. Wildcard over-reach (R13-NEW-7 Low)
- Fixed. A match needs at least half its positions constrained
  (item 1), so a run of unmapped non-letters no longer counts as a
  second occurrence on its own. `Xsunshine` + 8 spaces and 8 leading
  spaces + `password` are 201 live again (were 400 on r13); 7 spaces
  is 201. Diceware-style single-space passphrases stay accepted.

## Verification (all run for real)

Suites (compiled with `./node_modules/.bin/tsc -p tests/tsconfig.json`,
each test file a self-running harness):
- password: **194/194** (was 141, +53 cases)
- to-postgres: **185/185** (was 181, +4 cases)
- n-r4-04: **8/8**
- neon-minus-one: **6/6**
- human-auth-abort (live server, CWD at server root): **9/9**

Live probe (POST /api/human/register, scratch server port 5312,
fresh SQLite): **79/79**. Every escape in items 1-4 and the full
r13 claimed corpora (25 escapes, 22 accepts) verified live. Full
per-string table in `docs/round-14-probe-r14-results.json` (and the
r12 run in `docs/round-14-probe-r12-results.json`); probe script at
`~/workspace/heymuse-r14-verify/probe-r14.mjs`.

Live-probe results per escape (all HTTP status from the r14 server):
- Regressions closed: `pass-word1pass-word1` 400, `pass_word_pass_word`
  400, `pass.word.pass.word` 400, `let-meinlet-mein` 400,
  `1etme1n1etme1n` 400, `m1chae1m1chae1` 400.
- Email-local: `john.smith1john.smith1` 400, `user99!user99!` 400,
  `sohailtest7!` 400, `sohailtest99Xy!` 201.
- Coverage: `passwordletmein` 400, `welcomeadmin1` 400,
  `dragonmonkey1` 400, `sunshinesuperman` 400.
- Mash/affix/letter-junk: `qw12abcder34` 400, `qw12aXbXer34` 400,
  `qw12a1b2er34` 400, `qw12xxxxer34` 400, `1b1b1b9!!!!` 400,
  `passxword1passxword1` 400.
- Wildcard fixed: `Xsunshine` + 8 spaces 201, 8 leading spaces +
  `password` 201, `Xsunshine` + 7 spaces 201.
- Word list (by design): `iloveyou1iloveyou1` 201,
  `princessprincess` 201, `baseball1baseball1` 201,
  `trustno1trustno1` 201, `motdepasse1motdepasse1` 201.
- Residual risk (accepted): `qw12aXbXqer34` 201, `qw12a1b2cer34` 201,
  `qw12XaXbXer34` 201.
- All 25 r13 claimed escapes: 400. All 22 r13 claimed accepts: 201.

### r12-vs-r14 regression comparison
Same 79 probe strings run live against a scratch build of
fix/round-12 (port 5313) and the fix/round-14 build (port 5312):
- 42 strings identical on both.
- 37 strings that escaped r12 (201) are rejected on r14 (400): the
  r13 fixes plus r14's new fixes (email-local dotted/digit/single,
  coverage, mash-4, affix, letter junk).
- **0 regressions**: zero strings rejected on r12 (400) are accepted
  on r14 (201). The 6 regression strings are 400 on both builds.

### Monte Carlo
100,000 random lowercase+digit passwords, 16-32 chars, through
`isStrongPassword`: **1,292 rejected (1.292%)**, up from the r13
baseline of 0.929%. All 1,292 are keyboard-walk family (mash
included); 0 sequential-run(6+), 0 listed-word-twice, so the new
repetition/coverage rule contributes 0 false positives on random
passwords. The +0.36pp is the expected cost of the mash cap 4
(and the unbounded affix trim): more random passwords happen to
contain a mash subsequence. Script:
`~/workspace/heymuse-r14-verify/probe-montecarlo-r14.mjs`.

### Rotate/claim smoke
11/11 live on the scratch server: human register 201, muse register
201, rotate 200, old key 401, new key 200, claim 200, claim again
409, second muse register 201, second muse rotate 200, revoke 200,
revoked key 401.

## Accepted residual risks
- 5+ junk chars inside a mash (`qw12aXbXqer34` and family): accepted,
  reason in item 4 above.
- The 32-word list is the parameter (item 7): five named strings pass
  by construction, documented as an explicit product decision.
- `sohailtest99Xy!` (local embedded in an otherwise strong password)
  is accepted, by the same rule that accepts `password99Xy!`.

## Left open
- Nothing from the must-fix list is left open. All 8 items are done.
- The r13 `INTERVAL $1 DAY` validity finding is resolved by the
  emit-`$1::interval` decision (item 5).
- The Neon DDL-yields-null-rowCount claim remains unprobed (stated
  honestly in `docs/neon-minus-one-probe.md`); no Neon project was
  provisioned for this round, per the task.
