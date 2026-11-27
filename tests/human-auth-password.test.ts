// Unit tests for the human-password strength bar (lib/human-auth.ts):
// isStrongPassword() (keyboard walks, AZERTY, zigzags, single-column
// mashing, R8 two-column oscillation and two-key alternation) plus
// the scrypt-slot abort-listener cleanup (R7-L) and the R8 scrypt
// orphan / flood proofs (NEW-R7-01: a disconnected scrypt cannot be
// cancelled, it holds its slot until it settles, and maxActive never
// exceeds 2 under flood).
//
// The repo has no test runner, so this file is a self-running harness
// in the same style as tests/to-postgres.test.ts: it imports the real
// functions from lib/human-auth.ts, prints a per-case PASS/FAIL line
// and a summary, and exits non-zero if any case fails.
//
// How to run (offline, from the repo root, after `npm install`):
// compile with the TypeScript in node_modules, then run the
// emitted JS:
//   ./node_modules/.bin/tsc -p tests/tsconfig.json
//   node .test-out/tests/human-auth-password.test.js
// The committed tests/tsconfig.json compiles lib/db.ts,
// lib/helpers.ts, lib/human-auth.ts and tests/*.ts into
// .test-out, using the real @neondatabase/serverless from
// node_modules (no symlink or stub needed: outDir is inside the
// repo). It replaces the old /tmp/heymuse-r7-test harness, which
// compiled the same file set into /tmp with node_modules
// symlinked so the driver resolved. Importing
// lib/human-auth.ts is side-effect free for the DB (SQLite only
// opens lazily inside getSqlite()); it does run one scryptSync at
// module load for DUMMY_PASSWORD_HASH.

import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { hashPassword, isStrongPassword, ScryptBusyError, scryptSlotStats } from '../lib/human-auth.js';

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

// [password, expected isStrongPassword, why]
const cases: Array<[string, boolean, string]> = [
  // R7-C: q1w2a3z4-style zigzags: strict alternation digit-row /
  // letter keys, digits stepping one column at a time, letter rows
  // monotonic, letters inside the digits' column range.
  ['q1w2a3z4', false, 'zigzag q1w2a3z4 rejected'],
  ['4z3a2w1q', false, 'reversed zigzag rejected'],
  // Already caught pre-fix as a QWERTY column walk (down columns 9
  // to 6); kept as a regression case for the zigzag family.
  ['p0o9i8u7', false, 'right-side zigzag rejected'],
  // R7-C: AZERTY rows (Morocco uses AZERTY): 'azerty' is the AZERTY
  // 'qwerty', 'wxcvbn' the AZERTY bottom row.
  ['azerty12', false, 'AZERTY row azerty rejected'],
  ['wxcvbn12', false, 'AZERTY row wxcvbn rejected'],
  // Already caught pre-fix through QWERTY row substrings ('rtyuio',
  // 'sdfghj'); kept as regression cases now the AZERTY rows exist.
  ['azertyuiop', false, 'AZERTY top row rejected'],
  ['qsdfghjklm', false, 'AZERTY home row rejected'],
  // R7-C: AZERTY column walk: down AZERTY column 0 (1/a/q/w), up
  // column 1 (2/z/s/x).
  ['1aqw2zsx', false, 'AZERTY column walk rejected'],
  // R7-C: single-column mashing: a 6-key run in one column needs
  // repeats, so it is mashing, not a password.
  ['1qaz1qaz', false, 'single-column repeat 1qaz1qaz rejected'],
  ['1111qqqq', false, 'single-column repeat 1111qqqq rejected'],
  // The five column walks already caught in round 6 (regression).
  ['1qazxsw2', false, 'column walk 1qazxsw2 still rejected'],
  ['qazwsxedc', false, 'column walk qazwsxedc still rejected'],
  ['zaq1xsw2', false, 'column walk zaq1xsw2 still rejected'],
  ['!qaz2wsx', false, 'column walk !qaz2wsx still rejected'],
  ['3edcvfr4', false, 'column walk 3edcvfr4 still rejected'],
  // R8 item 1: two-column oscillation walks. Both the column walk
  // (monotonic columns) and the zigzag (monotonic digit columns)
  // miss these because the columns bounce between two adjacent
  // columns; the repetition / single-reversal rule catches them.
  ['q1w2q1w2q1w2', false, 'oscillation q1w2q1w2q1w2 rejected'],
  ['q2w3e2w3e2w3', false, 'oscillation q2w3e2w3e2w3 rejected'],
  ['1q2w1q2w1q2w', false, 'oscillation 1q2w1q2w1q2w rejected'],
  ['qw12qw12qw12', false, 'oscillation qw12qw12qw12 rejected'],
  ['a1z2a1z2a1z2', false, 'AZERTY oscillation a1z2a1z2a1z2 rejected'],
  ['az12az12az12', false, 'AZERTY oscillation az12az12az12 rejected'],
  // R8 item 3: 'deeded' is an ordinary word spelled entirely from
  // QWERTY/AZERTY column 2 ({e, d, c}), so a letter-only,
  // non-repetitive single-column window is no longer a walk. The
  // single-column mashing cases below must still fail: they touch
  // the digit row, repeat exactly, or run one key 3+ times.
  ['deeded12', true, 'ordinary word deeded12 now accepted'],
  ['deeded99', true, 'ordinary word deeded99 now accepted'],
  ['qazqaz12', false, 'single-column periodic mashing qazqaz still rejected'],
  ['zzzzqqqq', false, 'single-column run mashing zzzzqqqq still rejected'],
  // R8 item 4: '1b1b1b'-style two-key alternation. The digit key
  // never moves and the letter key never moves, so the column and
  // zigzag matchers both miss it; the period-2 repetition check
  // (and the zigzag digitDir === 0 case) catch it.
  ['1b1b1b1b', false, 'two-key alternation 1b1b1b1b rejected'],
  ['3k3k3k3k', false, 'two-key alternation 3k3k3k3k rejected'],
  ['ababab12', false, 'two-key alternation ababab12 rejected'],
  // R10-F2: a period-2 run inside a longer mixed password is not
  // mashing; only a password that IS the alternation is rejected.
  // 'K7$xyxyxy9!' was falsely rejected for its 'xyxyxy' window.
  ['K7$xyxyxy9!', true, 'R10-F2 strong password with xyxyxy run accepted'],
  ['K7$1b1b1b9!', true, 'R10-F2 strong password with embedded 1b1b1b accepted'],
  ['1b1b1b', false, 'R10-F2 two-key alternation 1b1b1b still rejected'],
  ['ababab', false, 'R10-F2 two-key alternation ababab still rejected'],
  // R11-A: digit-led alternation plus a short digit/symbol affix.
  // stripEdges() eats the leading digit, so the stripped form
  // collapses to 5 chars and the whole-form period-2 check misses
  // these; the affix check trims the suffix/prefix instead.
  ['1b1b1b9!', false, 'R11-A digit-led alternation + suffix 1b1b1b9! rejected'],
  ['1b1b1b12', false, 'R11-A digit-led alternation + suffix 1b1b1b12 rejected'],
  ['2b2b2b9!', false, 'R11-A digit-led alternation + suffix 2b2b2b9! rejected'],
  ['1b1b1b123', false, 'R11-A digit-led alternation + 3-digit suffix 1b1b1b123 rejected'],
  ['12ababab', false, 'R11-A digit-prefix alternation 12ababab rejected'],
  // R10-F4: doubling a strong password is not a keyboard walk.
  // No fix was needed: the walk checks are 6-window checks with
  // periods 2/3/4 only, and doubling adds no new walk window, so
  // the doubled password already passes. Locked in by these cases.
  ['K7$mQ2!vX9pL4#zK7$mQ2!vX9pL4#z', true, 'R10-F4 doubled strong password accepted'],
  ['BlueSky$42FalconBlueSky$42Falcon', true, 'R10-F4 doubled mixed password accepted'],
  ['Treasure9!Treasure9!', true, 'R10-F4 doubled ordinary password accepted'],
  // R11-F4: doubling a COMMON password is still that common
  // password, twice. The exact-match check used to see only the
  // doubled whole, which is not in the list.
  ['password1password1', false, 'R11-F4 doubled common password1password1 rejected'],
  ['welcome1welcome1', false, 'R11-F4 doubled common welcome1welcome1 rejected'],
  ['abc12345abc12345', false, 'R11-F4 doubled common abc12345abc12345 rejected'],
  ['letmein123letmein123', false, 'R11-F4 doubled common letmein123letmein123 rejected'],
  ['p@ssw0rdp@ssw0rd', false, 'R11-F4 leet-doubled common p@ssw0rdp@ssw0rd rejected'],
  ['password1password1!', false, 'R11-F4 doubled common + suffix password1password1! rejected'],
  // R11-F4: doubled walks are still walks, not a doubling exemption.
  ['qwerty12qwerty12', false, 'R11-F4 doubled row walk qwerty12qwerty12 rejected'],
  ['qw12er34qw12er34', false, 'R11-F4 doubled row-pair mash qw12er34qw12er34 rejected'],
  // R8 guards against overreach: ordinary words that sit in two
  // adjacent columns, or repeat with period 3, must still pass.
  // A blanket two-column rule would reject 'seeded', 'deferred'
  // and 'excess'; a blanket period-3 rule would reject 'murmur'.
  ['seeded12', true, 'ordinary word seeded12 still accepted'],
  ['deferred1', true, 'ordinary word deferred1 still accepted'],
  ['excess99', true, 'ordinary word excess99 still accepted'],
  ['murmur99', true, 'ordinary word murmur99 still accepted'],
  // R10-B1/B2/F3/A: walk-matcher gaps. Each of these passed
  // registration before round 10 and must now be rejected.
  ['1qaz99!!', false, 'R10-A short column walk + suffix 1qaz99!! rejected'],
  ['poiuy99!', false, 'R10-A short row walk + suffix poiuy99! rejected'],
  ['zaq199!!', false, 'R10-A reversed short column walk + suffix zaq199!! rejected'],
  ['a1s2a1s2a1s2', false, 'R10-B1 home-row oscillation a1s2a1s2a1s2 rejected'],
  ['s2d3s2d3s2d3', false, 'R10-B1 home-row oscillation s2d3s2d3s2d3 rejected'],
  ['qaz123wsx', false, 'R10-F3 bridged column walk qaz123wsx rejected'],
  ['xsw321zaq', false, 'R10-F3 reversed bridged walk xsw321zaq rejected'],
  ['qw12er34', false, 'R10-NEW-B2 row-pair mash qw12er34 rejected'],
  ['43re21wq', false, 'R10-NEW-B2 reversed row-pair mash 43re21wq rejected'],
  // R11-F3: shifted/long bridges. The bridge no longer has to sit
  // within one column of the runs it joins.
  ['qaz456wsx', false, 'R11-F3 shifted bridge qaz456wsx rejected'],
  ['qaz1234wsx', false, 'R11-F3 long bridge qaz1234wsx rejected'],
  ['zaq987xsw', false, 'R11-F3 reversed shifted bridge zaq987xsw rejected'],
  ['qaz123456wsx', false, 'R11-F3 6-key bridge qaz123456wsx rejected'],
  // R11-NEW-B2: 3-row mashes and the direction-flip mash.
  ['qw12as34', false, 'R11-NEW-B2 3-row mash qw12as34 rejected'],
  ['qw12zx34', false, 'R11-NEW-B2 3-row mash qw12zx34 rejected'],
  ['er12df34', false, 'R11-NEW-B2 3-row mash er12df34 rejected'],
  ['qw34er12', false, 'R11-NEW-B2 direction-flip mash qw34er12 rejected'],
  // R11-NEW-3 (Claude NEW-3): 9-char row-pair mash probes.
  // isRowPairMash is 8-window only, but the sliding 8-windows cover
  // a 9-char mash (each variant contains the 8-char mash), so no
  // hole exists; these lock that in.
  ['qw12er34x', false, 'R11-NEW-3 9-char mash qw12er34x rejected'],
  ['qw12er345', false, 'R11-NEW-3 9-char mash qw12er345 rejected'],
  ['xqw12er34', false, 'R11-NEW-3 9-char mash xqw12er34 rejected'],
  // R12: generalized repetition (tripling, doubled-plus-junk,
  // edge-then-symbol). RedMuse live-proved these still returned
  // 201 in round 11; Claude NEW-R11-2 is the edge-then-symbol
  // form, caught through the separator-wildcard.
  ['passwordpasswordpassword', false, 'R12 tripled common passwordpasswordpassword rejected'],
  ['welcomewelcomewelcome', false, 'R12 tripled common welcomewelcomewelcome rejected'],
  ['letmeinletmeinletmein', false, 'R12 tripled common letmeinletmeinletmein rejected'],
  ['password1password12', false, 'R12 doubled common + junk digit password1password12 rejected'],
  ['password1password123', false, 'R12 doubled common + junk digits password1password123 rejected'],
  ['welcome1welcome12', false, 'R12 doubled common + junk digit welcome1welcome12 rejected'],
  ['!p.ssword1!p.ssword1!', false, 'R12 edge-then-symbol doubled !p.ssword1!p.ssword1! rejected'],
  ['p.ssword1p.ssword1', false, 'R12 separator-doubled p.ssword1p.ssword1 rejected'],
  ['K7$mQ2!vX9pL4#zK7$mQ2!vX9pL4#zK7$mQ2!vX9pL4#z', true, 'R12 tripled strong password still accepted'],
  // R12: 1-key bridge and middle-insertion mash. RedMuse
  // live-proved these still returned 201 in round 11.
  ['qaz1wsx9', false, 'R12 1-key bridge qaz1wsx9 rejected'],
  ['zaq9xsw1', false, 'R12 reversed 1-key bridge zaq9xsw1 rejected'],
  ['qaz2wsx', false, 'R12 1-key bridge qaz2wsx rejected'],
  ['qw12xer34', false, 'R12 middle-insertion mash qw12xer34 rejected'],
  ['qw1x2er34', false, 'R12 mash with junk inside a block qw1x2er34 rejected'],
  ['qw12erx34', false, 'R12 mash with junk inside a block qw12erx34 rejected'],
  // R13: one general repetition rule (hasRepeatedCommonWord)
  // replaces the R11/R12 enumerated rules. RedMuse and Claude
  // live-proved / traced these escapes in round 12: every one of
  // them steps past a parameter of the old rules (trim cap 3, one
  // junk char, exact units, separator-only wildcard, EDGE class).
  ['password1password12345', false, 'R13 R12-NEW-1 repeated common + 5-char tail rejected'],
  ['welcome1welcome12345', false, 'R13 R12-NEW-1 repeated common + 5-char tail rejected'],
  ['password1password!!!!!', false, 'R13 repeated common + trailing symbols rejected'],
  ['12345password1password1', false, 'R13 repeated common + leading digits rejected'],
  ['password1password2', false, 'R13 R12-NEW-4 near-repetition rejected'],
  ['password1passw0rd1', false, 'R13 R12-NEW-4 near-repetition with leet rejected'],
  ['password1password', false, 'R13 asymmetric junk between copies rejected'],
  ['password123password', false, 'R13 asymmetric junk between copies rejected'],
  ['passwordxpassword', false, 'R13 letter junk between copies rejected'],
  ['password!password', false, 'R13 non-separator glue ! rejected'],
  ['password@password', false, 'R13 non-separator glue @ rejected'],
  ['password#password', false, 'R13 non-separator glue # rejected'],
  ['p*ssword1p*ssword1', false, 'R13 symbol-for-letter * rejected'],
  ['p#ssword1p#ssword1', false, 'R13 symbol-for-letter # rejected'],
  ['xpasswordpassword', false, 'R13 letter junk at edge rejected'],
  ['password1password1?', false, 'R13 EDGE-class gap ? rejected'],
  ['password1password1 ', false, 'R13 EDGE-class gap space rejected'],
  ['abc123abc123', false, 'R13 R12-NEW-3 abc123 repeated rejected'],
  ['abc123abc123abc123', false, 'R13 R12-NEW-3 abc123 tripled rejected'],
  // R13: the general rule must not over-reach. A listed word once,
  // with junk around it, is still a password (single occurrence is
  // allowed by design); repeated words that are NOT listed are
  // still passwords.
  ['password99Xy!', true, 'R13 single common word with junk still accepted'],
  ['Sunshine!Rain42', true, 'R13 single common word, mixed, still accepted'],
  ['HorseBattery99HorseBattery', true, 'R13 repeated non-listed words still accepted'],
  // R13: mash with up to 3 junk chars (generalized from the R12
  // one-junk-char rule). RedMuse live-proved qw12xxer34 and
  // qw12xxxer34 in round 12.
  ['qw12xxer34', false, 'R13 R12-NEW-2 mash with two junk chars rejected'],
  ['qw12xxxer34', false, 'R13 mash with three junk chars rejected'],
  ['qw1x2xer34', false, 'R13 mash with junk at different positions rejected'],
  // R13: near-miss accepts for the 1-key bridge. The bridge rule
  // needs two 3+ key monotonic single-column runs in ADJACENT
  // columns joined by digit-row keys; these miss it on purpose
  // (non-adjacent columns, a 2-key run, a non-column first run)
  // and must still pass, so the narrowed threshold does not
  // over-reject. (Note 'qa1wsx99' is NOT here: it is a plain
  // column walk, rejected for that reason, not a bridge
  // near-miss.)
  ['qaz1edc9!', true, 'R13 bridge near-miss: runs in non-adjacent cols still accepted'],
  ['qa1edc99', true, 'R13 bridge near-miss: first run 2 keys still accepted'],
  ['qaz9ed99', true, 'R13 bridge near-miss: second run 2 keys still accepted'],
  ['qza1wsx99', true, 'R13 bridge near-miss: first run not single-column still accepted'],
  ['qaz1ws99', true, 'R13 bridge near-miss: second run 2 keys still accepted'],
  // R14: the two R13 regressions (RedMuse R13-NEW-1, R13-NEW-2).
  // Both were rejected on fix/round-12 and accepted on
  // fix/round-13; the per-character matcher plus the three
  // repetition forms close them again. The r12-vs-r14 live
  // comparison in the round-14 report is the proof, these cases
  // lock it into the suite.
  ['pass-word1pass-word1', false, 'R14 R13-NEW-1 separator inside a copy rejected'],
  ['pass_word_pass_word', false, 'R14 R13-NEW-1 separator _ inside a copy rejected'],
  ['pass.word.pass.word', false, 'R14 R13-NEW-1 separator . inside a copy rejected'],
  ['let-meinlet-mein', false, 'R14 R13-NEW-1 separator inside letmein rejected'],
  ['1etme1n1etme1n', false, 'R14 R13-NEW-2 mixed 1-as-l and 1-as-i rejected'],
  ['m1chae1m1chae1', false, 'R14 R13-NEW-2 mixed 1 in michael rejected'],
  ['p@ss-w0rd1p@ss-w0rd1', false, 'R14 leet + separator inside a copy rejected'],
  ['pass word1pass word1', false, 'R14 space inside a copy rejected'],
  // R14: coverage clause (R13-NEW-4). Two different listed words
  // glued together are still those words.
  ['passwordletmein', false, 'R14 R13-NEW-4 password+letmein coverage rejected'],
  ['welcomeadmin1', false, 'R14 R13-NEW-4 welcome+admin coverage rejected'],
  ['dragonmonkey1', false, 'R14 R13-NEW-4 dragon+monkey coverage rejected'],
  ['sunshinesuperman', false, 'R14 R13-NEW-4 sunshine+superman coverage rejected'],
  ['letmeinwelcome', false, 'R14 letmein+welcome coverage rejected'],
  ['adminwelcome', false, 'R14 admin+welcome coverage rejected'],
  ['passxwordletmein', false, 'R14 1-edit password + letmein coverage rejected'],
  // R14: mash cap 3 -> 4 (R13-NEW-5). Walk-neutral junk no longer
  // steps past the cap. 'qw12xxxxer34' stays rejected (column
  // walk on the '12xxxx' run, not the mash rule).
  ['qw12abcder34', false, 'R14 R13-NEW-5 mash + abcd junk rejected'],
  ['qw12aXbXer34', false, 'R14 R13-NEW-5 mash + aXbX junk rejected'],
  ['qw12a1b2er34', false, 'R14 R13-NEW-5 mash + a1b2 junk rejected'],
  ['qw12xxxxer34', false, 'R14 mash + xxxx junk still rejected'],
  // R14: 5-junk mash is the documented residual risk (cap 4): the
  // mash is under 2/3 of a 13-char window there. Locked in as
  // accepted so a future round sees the boundary, not a gap. Note
  // the boundary is about the MASH rule: other rules still catch
  // some 5-junk shapes ('qw12abcdeer34' is rejected, via the
  // AZERTY column walk on its 'cdeer3' window, not the mash rule).
  ['qw12aXbXqer34', true, 'R14 5-junk mash accepted (residual risk, cap 4)'],
  // R14: affix cap removed (R13-NEW-8). Any length of digit/symbol
  // affix around a two-key alternation is still mashing.
  ['1b1b1b9!!!!', false, 'R14 R13-NEW-8 alternation + 5-char affix rejected'],
  ['1b1b1b9!!!!!!', false, 'R14 alternation + 6-char affix rejected'],
  ['1b1b1b123456', false, 'R14 alternation + 6-digit affix rejected'],
  // R14: inside-copy letter junk (R13-NEW-9). One edit per copy:
  // an inserted letter, a substituted letter, a dropped letter.
  ['passxword1passxword1', false, 'R14 R13-NEW-9 inserted letter in copy rejected'],
  ['passworf1passworf1', false, 'R14 substituted letter in copy rejected'],
  ['passwrd1passwrd1', false, 'R14 dropped letter in copy rejected'],
  // R14: wildcard over-reach fixed (R13-NEW-7). A run of pure junk
  // is not a second occurrence of a word: these were 400 in r13
  // and are accepted now. 'Xpassword!!!!!!!!' stays rejected,
  // but by the 6-'!' single-column walk, not the repetition rule.
  ['Xsunshine        ', true, 'R14 R13-NEW-7 single sunshine + 8 spaces accepted'],
  ['        password', true, 'R14 R13-NEW-7 8 leading spaces + password accepted'],
  ['Xsunshine       ', true, 'R14 single sunshine + 7 spaces accepted'],
  ['Xpassword!!!!!!!!', false, 'R14 8 ! after password still rejected (walk)'],
  ['correct horse battery staple', true, 'R14 diceware passphrase still accepted'],
  ['sunshine falls softly down', true, 'R14 single sunshine in a phrase still accepted'],
  // R14: word-list parameter (R13-NEW-11). These are NOT listed,
  // so they pass by construction; the explicit product decision is
  // documented on COMMON_PASSWORDS. Locked in as accepted so the
  // decision is visible in the suite.
  ['iloveyou1iloveyou1', true, 'R14 unlisted iloveyou repeated still accepted (list decision)'],
  ['princessprincess', true, 'R14 unlisted princess repeated still accepted (list decision)'],
  ['baseball1baseball1', true, 'R14 unlisted baseball repeated still accepted (list decision)'],
  ['trustno1trustno1', true, 'R14 unlisted trustno1 repeated still accepted (list decision)'],
  ['motdepasse1motdepasse1', true, 'R14 unlisted motdepasse repeated still accepted (list decision)'],
  // R14: more repetition coverage (probe-a hunting cases).
  ['123456123456', false, 'R14 digit run 123456 repeated rejected'],
  ['qwertyqwerty', false, 'R14 qwerty doubled rejected'],
  ['qwerty123qwerty123', false, 'R14 qwerty123 doubled rejected'],
  ['passvvord1passvvord1', false, 'R14 vv->w fold doubled rejected'],
  ['qa2wsxqazw2x', false, 'R14 mixed-fold column walk rejected'],
  ['lq2w3e4riq2w3e4r', false, 'R14 mixed-fold zigzag rejected'],
  ['qazw2xqa2wsx', false, 'R14 mixed-fold walk rejected'],
  // R10 guards: near-misses that must still pass. 'treehouse99'
  // starts with 'tree', which is neither a row run nor a strict
  // column run; 'freedom12' steps between two columns like the
  // other guard words.
  ['treehouse99', true, 'R10-A guard: ordinary word treehouse99 still accepted'],
  ['freedom12', true, 'R10 guard: ordinary word freedom12 still accepted'],
  // QWERTY row walk (regression).
  ['qwerty12', false, 'row walk qwerty rejected'],
  // Ordinary / strong passwords must still pass: columns jump back
  // and forth, so they fail the monotonic-column test; no 6-window
  // is a row, column, zigzag, or single-column run.
  ['K7$mQ2!vX9pL4#z', true, 'strong password still accepted'],
  ['M0nkeyBusiness!', true, 'strong password containing a common word still accepted'],
  ['Treasure9!', true, 'ordinary word with digits still accepted'],
  ['BlueSky$42Falcon', true, 'ordinary mixed password still accepted'],
];

async function main(): Promise<void> {
  let passed = 0;
  let failed = 0;
  for (const [password, expected, name] of cases) {
    try {
      assert.strictEqual(isStrongPassword(password), expected);
      passed++;
      console.log(`PASS ${name}`);
    } catch (e) {
      failed++;
      console.log(`FAIL ${name}`);
      console.log(`  password: ${JSON.stringify(password)}`);
      console.log(`  expected isStrongPassword: ${expected}`);
      console.log(`  actual:   ${isStrongPassword(password)}`);
      console.log(`  ${(e as Error).message.split('\n')[0]}`);
    }
  }

  // R11-NEW-1 (GPT NEW-1 Medium): the six guard words as explicit
  // NEW assertions, separate from the pre-existing cases above, so a
  // future matcher change that re-rejects any of them fails loudly
  // here under its own name.
  for (const guard of ['seeded12', 'deferred1', 'excess99', 'murmur99', 'deeded12', 'deeded99']) {
    try {
      assert.strictEqual(isStrongPassword(guard), true);
      passed++;
      console.log(`PASS R11-NEW-1 guard ${guard} still accepted`);
    } catch (e) {
      failed++;
      console.log(`FAIL R11-NEW-1 guard ${guard} still accepted`);
      console.log(`  actual: ${isStrongPassword(guard)}`);
      console.log(`  ${(e as Error).message.split('\n')[0]}`);
    }
  }

  // R11-F4 email-local doubling: the cases array cannot pass an
  // email, so the doubled-local check lives here. 'sohailtest' is
  // the local part of sohailtest@example.com; the doubled form must
  // be rejected, the single form stays rejected, and an unrelated
  // strong password still passes.
  for (const [pw, email, expected, name] of [
    ['sohailtestsohailtest', 'sohailtest@example.com', false, 'R11-F4 doubled email-local sohailtestsohailtest rejected'],
    ['sohailtestsohailtestsohailtest', 'sohailtest@example.com', false, 'R12 tripled email-local sohailtestsohailtestsohailtest rejected'],
    // R13: the local-part check now tolerates junk and separators
    // the same way the common-word rule does.
    ['sohailtest1sohailtest1', 'sohailtest@example.com', false, 'R13 email-local with junk digits sohailtest1sohailtest1 rejected'],
    ['sohailtest-sohailtest', 'sohailtest@example.com', false, 'R13 email-local with separator sohailtest-sohailtest rejected'],
    ['sohailtest1sohailtest', 'sohailtest@example.com', false, 'R13 email-local with asymmetric junk rejected'],
    // R14 (R13-NEW-3): dotted and digit locals. The local's
    // non-letters are wildcards and its letters-only form is
    // counted too, so the junk-tolerant rule no longer skips them.
    ['john.smith1john.smith1', 'john.smith@example.com', false, 'R14 dotted email-local john.smith1john.smith1 rejected'],
    ['john.smith1john.smith', 'john.smith@example.com', false, 'R14 dotted email-local asymmetric junk rejected'],
    ['johnsmith1johnsmith1', 'john.smith@example.com', false, 'R14 letters-only local johnsmith repeated rejected'],
    ['user99!user99!', 'user99@example.com', false, 'R14 digit email-local user99!user99! rejected'],
    ['user99user99', 'user99@example.com', false, 'R14 digit email-local exact repeat rejected'],
    // R14 (R13-NEW-10): single-occurrence consistency. A password
    // that normalizes to the local part is rejected, the same rule
    // the listed-word path applies; a single local part plus
    // unrelated junk still passes.
    ['sohailtest7!', 'sohailtest@example.com', false, 'R14 single local + junk sohailtest7! rejected'],
    ['sohailtest!', 'sohailtest@example.com', false, 'R14 single local + symbol rejected'],
    ['1sohailtest', 'sohailtest@example.com', false, 'R14 single local + leading digit rejected'],
    ['s0hailtest', 'sohailtest@example.com', false, 'R14 single local leet s0hailtest rejected'],
    ['sohailtest99Xy!', 'sohailtest@example.com', true, 'R13 single local part with junk still accepted'],
    ['sohailtest', 'sohailtest@example.com', false, 'R11-F4 single email-local sohailtest still rejected'],
    ['K7$mQ2!vX9pL4#z', 'sohailtest@example.com', true, 'R11-F4 strong password with unrelated email still accepted'],
  ] as Array<[string, string, boolean, string]>) {
    try {
      assert.strictEqual(isStrongPassword(pw, email), expected);
      passed++;
      console.log(`PASS ${name}`);
    } catch (e) {
      failed++;
      console.log(`FAIL ${name}`);
      console.log(`  password: ${JSON.stringify(pw)}, email: ${email}`);
      console.log(`  expected: ${expected}, actual: ${isStrongPassword(pw, email)}`);
      console.log(`  ${(e as Error).message.split('\n')[0]}`);
    }
  }

  // R7-L: withScryptSlot's abort listener must not outlive the
  // scrypt. hashPassword() with a shared AbortSignal exercises it:
  // 12 sequential calls on ONE signal must leave zero 'abort'
  // listeners behind. Before the fix each call left one (12
  // listeners after 12 calls, silently: Node 24 emits no
  // MaxListenersExceededWarning for an EventTarget AbortSignal, so
  // the count below is the proof, not a warning).
  {
    const ac = new AbortController();
    for (let i = 0; i < 12; i++) {
      await hashPassword('K7$mQ2!vX9pL4#z', ac.signal);
    }
    const left = getEventListeners(ac.signal, 'abort').length;
    try {
      assert.strictEqual(left, 0);
      passed++;
      console.log('PASS no abort listener left on shared signal after 12 scrypts');
    } catch (e) {
      failed++;
      console.log('FAIL no abort listener left on shared signal after 12 scrypts');
      console.log(`  abort listeners left: ${left}`);
      console.log(`  ${(e as Error).message.split('\n')[0]}`);
    }
  }

  // R8 item 2 (NEW-R7-01), proof 1: a disconnected scrypt cannot
  // be cancelled. Abort a hashPassword mid-run: the caller must be
  // rejected promptly (well before a full scrypt finishes), but the
  // orphaned scrypt must still hold its slot right after the abort
  // and release it only once the work settles.
  {
    const fullStart = Date.now();
    await hashPassword('K7$mQ2!vX9pL4#z');
    const fullMs = Date.now() - fullStart;
    const beforeActive = scryptSlotStats().active;
    const ac = new AbortController();
    const start = Date.now();
    const p = hashPassword('K7$mQ2!vX9pL4#z', ac.signal);
    await sleep(50);
    ac.abort();
    let err: unknown;
    try {
      await p;
    } catch (e) {
      err = e;
    }
    const elapsedMs = Date.now() - start;
    const activeAfterAbort = scryptSlotStats().active;
    let waitedMs = 0;
    while (scryptSlotStats().active > beforeActive && waitedMs < 10_000) {
      await sleep(50);
      waitedMs += 50;
    }
    const activeAfterSettle = scryptSlotStats().active;
    try {
      assert.ok(err instanceof ScryptBusyError, `expected ScryptBusyError, got ${String(err)}`);
      assert.ok(
        elapsedMs < fullMs,
        `caller rejected in ${elapsedMs}ms, full scrypt took ${fullMs}ms`,
      );
      assert.strictEqual(
        activeAfterAbort,
        beforeActive + 1,
        `orphan must still hold its slot right after abort (active ${activeAfterAbort}, before ${beforeActive})`,
      );
      assert.strictEqual(
        activeAfterSettle,
        beforeActive,
        `slot must be released once the orphan settles (active ${activeAfterSettle})`,
      );
      passed++;
      console.log(
        `PASS disconnected scrypt rejects in ${elapsedMs}ms (full scrypt ${fullMs}ms) but holds its slot until it settles`,
      );
    } catch (e) {
      failed++;
      console.log('FAIL disconnected scrypt rejects promptly but holds its slot until it settles');
      console.log(`  elapsed: ${elapsedMs}ms, full scrypt: ${fullMs}ms`);
      console.log(`  active after abort: ${activeAfterAbort}, after settle: ${activeAfterSettle}`);
      console.log(`  ${(e as Error).message.split('\n')[0]}`);
    }
  }

  // R8 item 2 (NEW-R7-01), proof 2: maxActive stays bounded at 2
  // under flood. 12 concurrent hashPassword calls: 2 run, 8 queue,
  // the last 2 get a cheap ScryptBusyError 429 without burning a
  // scrypt, and maxActiveObserved never exceeds 2.
  {
    const before = scryptSlotStats();
    const results = await Promise.allSettled(
      Array.from({ length: 12 }, () => hashPassword('K7$mQ2!vX9pL4#z')),
    );
    const ok = results.filter((r) => r.status === 'fulfilled').length;
    const busy = results.filter(
      (r) => r.status === 'rejected' && r.reason instanceof ScryptBusyError,
    ).length;
    const other = results.length - ok - busy;
    const after = scryptSlotStats();
    try {
      assert.strictEqual(ok, 10, `expected 10 scrypts to run, got ${ok}`);
      assert.strictEqual(busy, 2, `expected 2 cheap 429s, got ${busy}`);
      assert.strictEqual(other, 0, `expected no other failures, got ${other}`);
      assert.ok(after.maxActiveObserved <= 2, `maxActiveObserved ${after.maxActiveObserved} exceeds 2`);
      assert.strictEqual(after.active, 0, `active ${after.active} after flood`);
      assert.strictEqual(after.queued, 0, `queued ${after.queued} after flood`);
      passed++;
      console.log(
        `PASS flood of 12 concurrent scrypts: ${ok} ran, ${busy} cheap 429, maxActiveObserved ${after.maxActiveObserved} (was ${before.maxActiveObserved})`,
      );
    } catch (e) {
      failed++;
      console.log('FAIL flood of 12 concurrent scrypts stays bounded at 2');
      console.log(`  ran: ${ok}, cheap 429: ${busy}, other failures: ${other}`);
      console.log(`  maxActiveObserved: ${after.maxActiveObserved}, active: ${after.active}, queued: ${after.queued}`);
      console.log(`  ${(e as Error).message.split('\n')[0]}`);
    }
  }

  const total = passed + failed;
  console.log(`\n${passed} passed, ${failed} failed, ${total} total`);
  process.exitCode = failed === 0 ? 0 : 1;
}

main().catch((e: unknown) => {
  console.error(e);
  process.exitCode = 1;
});
