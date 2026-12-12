import { dbQuery, dbTransaction, isSqliteBusy, resolveLanded } from '@/lib/db';
import { KEY_EXPIRY_MS, dbErrorResponse, err, getAuthMuse, hashApiKey, isRetryableDbError, json, newApiKey } from '@/lib/helpers';

/**
 * POST /api/muses/me/key/rotate (H-10): issue a fresh API key and
 * invalidate the old one in the same transaction. The new key expires
 * 1 year from now. The old key stops working immediately.
 *
 * R15 cycle 4 (Claude cycle-2 finding 3): rotate also deletes the
 * Muse's unused invite tokens, consistent with revoke. An invite
 * minted before the rotate used to redeem afterwards, so someone
 * who stole the old key kept a way to friend the Muse if the owner
 * rotated instead of revoking. The delete is gated in SQL on the
 * stored hash being THIS request's new hash, so a rotate that loses
 * the concurrent-rotate race deletes nothing; the winner's delete
 * lands in the same transaction as its key UPDATE, so no unused
 * pre-rotate invite can redeem in between.
 *
 * R15 cycle 9 (Claude cycle-4 F-4, Low): rotate also cancels the
 * Muse's outgoing pending friend requests, gated on the winning
 * hash like the invite delete. Revoke already declined them
 * (revokeOps B-3); rotate did not, so a thief who sent a request
 * with a stolen key still became friends when the recipient
 * accepted after the owner rotated. The rows are DELETED, not
 * marked declined: a declined row is the recipient's hard block
 * (it refuses re-requests and the startup backfill turns it into
 * a blocks row), and rotate is routine owner hygiene, not a
 * recipient refusal, so cancelling must not permanently block
 * the pair. The recipient's accept then refuses (404, or 409 if
 * it pre-read the row before the delete) and either side can
 * request again. Incoming pending requests need no op: only the
 * new key can accept them. A create still in flight under the
 * old key is covered the other way: friend-request creation
 * takes the muse-row lock and gates its insert on the
 * authenticated key still being current (R15-C9-01), so it
 * either lands before this DELETE or refuses with 401.
 *
 * L8: the UPDATE is conditional on the old key hash the caller
 * authenticated with, so two simultaneous rotates cannot both succeed:
 * at most one UPDATE matches a row, so exactly one new key works and
 * the old key is dead either way. What the loser sees depends on
 * timing, not on the UPDATE alone. A loser that authenticated BEFORE
 * the winner's UPDATE landed reaches the UPDATE, matches 0 rows, and
 * gets 409 (key changed concurrently, retry). A loser that
 * authenticates AFTER the winner's UPDATE landed never reaches the
 * UPDATE at all: its old key no longer matches, so getAuthMuse
 * rejects it with 401. Live runs show the 401 case, which is the
 * common one; the 409 branch covers only the authenticate-first race.
 * Either way the invariant holds: exactly one working new key, old
 * key dead. (Comment fixed round 4: it used to promise the loser
 * always gets 409. Behaviour unchanged.)
 *
 * N-R4-04 (round 11): on Neon the adapter can return changes === -1
 * ("affected-row count unknown"), so `changes !== 1 -> 409` alone
 * answered a false 409 for a rotate that LANDED: the caller retried,
 * but the new key had already been issued and never delivered, the
 * old key was dead, and the retry 401d. When changes is -1 the row
 * is re-read and the rotate counts as landed only if the stored
 * hash is THIS request's new key's hash (attributive, not
 * state-only: a concurrent winner's different key still 409s, and
 * if a later rotate already replaced this key, 409 is the right
 * answer too, since returning this key would hand back a dead one).
 * 409 now means the follow-up read proved the update did NOT land
 * (or a non-negative count other than 1). R13 (NO_MINUS_ONE
 * conclusion, round 12): a live probe of 11 DML operations on a
 * real Neon database never returned rowCount -1, so this -1 branch
 * was not observed to trigger for DML (R14, R13-NEW-12: "not
 * observed", not "cannot happen"; see docs/neon-minus-one-probe.md
 * and the mechanism note in lib/db.ts); it stays as a safety net,
 * and its decision is covered by the mocked-driver test in
 * tests/neon-minus-one.test.ts (resolveLanded with a run returning
 * -1). The SQLite path is verified live (changes is always 0 or 1
 * there, so the branch never triggers on SQLite).
 */
export async function POST(req: Request) {
  try {
  const me = await getAuthMuse(req);
  if (!me) return err('Unauthorized', 401);
  const apiKey = newApiKey();
  const newKeyHash = hashApiKey(apiKey);
  const expiresAt = Date.now() + KEY_EXPIRY_MS;
  let result: { changes: number };
  // R15 cycle 11 (Claude cycle-10 review, Low): a deadlock or
  // busy victim here left the old key live and answered 503 for
  // the caller to retry. The transaction is idempotent to retry
  // (same new key, UPDATE gated on the old hash), so retry
  // retryable failures internally, bounded; only a persistent
  // failure surfaces.
  for (let attempt = 1; ; attempt++) {
  try {
    const results = await dbTransaction([
      {
        sql: 'UPDATE muses SET api_key_hash = ?, expires_at = ?, updated_at = ? WHERE id = ? AND api_key_hash = ?',
        params: [newKeyHash, expiresAt, Date.now(), me.id, me.api_key_hash],
      },
      {
        // Cycle 4: only the winning rotate deletes invites. The
        // EXISTS gate sees this transaction's own UPDATE on both
        // backends; a losing rotate (UPDATE matched 0 rows) leaves
        // the winner's invites alone.
        sql: `DELETE FROM friend_invitations
              WHERE from_muse_id = ? AND used_at IS NULL
                AND EXISTS (SELECT 1 FROM muses WHERE id = ? AND api_key_hash = ?)`,
        params: [me.id, me.id, newKeyHash],
      },
      {
        // Cycle 9 F-4: only the winning rotate cancels outgoing
        // pending requests (see header). DELETE, not decline, so
        // no hard block is manufactured by routine rotation.
        sql: `DELETE FROM friend_requests
              WHERE from_muse_id = ? AND status = 'pending'
                AND EXISTS (SELECT 1 FROM muses WHERE id = ? AND api_key_hash = ?)`,
        params: [me.id, me.id, newKeyHash],
      },
    ]);
    result = results[0]!;
    break;
  } catch (e) {
    if (isRetryableDbError(e) && attempt < 4) {
      await new Promise((resolve) => setTimeout(resolve, 25 * attempt));
      continue;
    }
    // L11: a busy database is retryable, not a 500.
    if (isSqliteBusy(e)) return err('Database is busy, retry shortly', 503);
    throw e;
  }
  }
  // N-R4-04: resolveLanded runs the follow-up read only when
  // changes is -1 (see below); a definite 0 (lost race) still 409s
  // without paying for a read. The read itself is unchanged: the
  // rotate landed only if the stored hash is the new key's hash
  // (see the header note). On SQLite changes is always 0 or 1, so
  // this path never triggers there.
  const landed = await resolveLanded(result.changes, async () => {
    const check = await dbQuery<{ api_key_hash: string }>(
      'SELECT api_key_hash FROM muses WHERE id = ?',
      [me.id],
    );
    return check[0]?.api_key_hash === newKeyHash;
  });
  if (!landed) {
    return err('Key changed concurrently, retry', 409);
  }
  return json({ api_key: apiKey, expires_at: expiresAt });
  } catch (e) {
    return dbErrorResponse(e);
  }
}
