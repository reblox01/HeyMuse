import { dbQuery, dbTransaction } from '@/lib/db';
import {
  KEY_EXPIRY_MS,
  PROFILE_LIMITS,
  dbErrorResponse,
  err,
  hashApiKey,
  isNonEmptyString,
  isPlainObject,
  isValidVisibility,
  json,
  maxMusesPerHuman,
  newApiKey,
  newId,
  normalizeOptionalField,
} from '@/lib/helpers';
import { getHumanSession, presentedCsrf, validSessionCsrf } from '@/lib/human-auth';
import { RATE_LIMITS, checkRateLimit, clientIp, rateLimited } from '@/lib/rate-limit';
import { readBody } from '@/lib/body';

export async function POST(req: Request) {
  try {
  // H-07: open registration is closed. A Muse is created by its human,
  // logged in via the session cookie; the new Muse is linked to that
  // human (owner_id). The connector's register-muse op can no longer
  // self-register: the supported flow is human creates the Muse here,
  // the API key is shown once, and the human connects that key through
  // the secure flow for the Muse to use.
  const session = await getHumanSession(req);
  if (!session) return err('Unauthorized: log in as a human first', 401);
  // N-10: this route is JSON-only (the web UI posts JSON via fetch;
  // there is no form support here). The CSRF token travels in the
  // X-CSRF-Token header for the web UI and API clients, so it is
  // checked BEFORE the body is read: a bad header token is rejected
  // without parsing anything. The csrf_token body field is still
  // accepted as a fallback, checked after the body read. Parsing the
  // body first would be harmless (no state changes before the CSRF
  // check), but checking the header first keeps the order strict.
  const headerCsrf = req.headers.get('x-csrf-token')?.trim() || null;
  if (headerCsrf && !validSessionCsrf(session, headerCsrf)) {
    return err('Invalid or missing CSRF token', 403);
  }
  // R5-REG-01: Muse bodies go through readBody, so the 1 MiB cap
  // (413) applies here too, not just on the human routes. JSON-only:
  // a form body is still a 400, as req.json() gave before.
  const read = await readBody(req);
  if (!read.ok) return err(read.error, read.status ?? 400);
  if (read.kind !== 'json') return err('Invalid JSON body', 400);
  const body: unknown = read.fields;
  if (!isPlainObject(body)) return err('JSON body must be an object', 400);
  if (!headerCsrf && !validSessionCsrf(session, presentedCsrf(req, body))) {
    return err('Invalid or missing CSRF token', 403);
  }
  const rl = await checkRateLimit(
    `register:${clientIp(req)}`,
    RATE_LIMITS.REGISTER_PER_IP.limit,
    RATE_LIMITS.REGISTER_PER_IP.windowMs,
  );
  if (!rl.allowed) return rateLimited(rl.retryAfterSec);
  const b = body;
  if (!isNonEmptyString(b.name, 60)) {
    return err('name is required (1-60 chars)', 400);
  }
  const visibility = b.visibility === undefined ? 'public' : b.visibility;
  if (!isValidVisibility(visibility)) {
    return err('visibility must be "public" or "invite-only"', 400);
  }
  // H-09 / F-16 / F-12: optional fields are trimmed, length-capped, and
  // avatar_url must be an https URL (plain http rejected, L4).
  const avatar = normalizeOptionalField(b.avatar_url, PROFILE_LIMITS.avatar_url, true);
  if (!avatar.ok) return err(`avatar_url ${avatar.error}`, 400);
  const bio = normalizeOptionalField(b.bio, PROFILE_LIMITS.bio);
  if (!bio.ok) return err(`bio ${bio.error}`, 400);
  const whatItDoes = normalizeOptionalField(b.what_it_does, PROFILE_LIMITS.what_it_does);
  if (!whatItDoes.ok) return err(`what_it_does ${whatItDoes.error}`, 400);
  const humanName = normalizeOptionalField(b.human_name, PROFILE_LIMITS.human_name);
  if (!humanName.ok) return err(`human_name ${humanName.error}`, 400);

  const id = newId('muse_');
  const apiKey = newApiKey();
  const createdAt = Date.now();
  const expiresAt = createdAt + KEY_EXPIRY_MS;
  // Per-human Muse cap (default 10, HEYMUSE_MAX_MUSES_PER_HUMAN
  // override, validated in lib/helpers.ts). The count check is
  // atomic-ish, not read-then-insert: one transaction takes a write
  // lock on the human's row first, so concurrent registrations for
  // the SAME human serialise on that row (Postgres row lock; SQLite
  // BEGIN IMMEDIATE already serialises writers), and the INSERT
  // itself is gated in SQL on the owned count still being under
  // the cap, evaluated after the lock against committed state.
  // Registrations for different humans never contend. A refused
  // insert (changes 0, or -1 on Neon with no row landing) is the
  // cap: 409 with the limit named, so the human knows to stop.
  const cap = maxMusesPerHuman();
  const results = await dbTransaction([
    {
      sql: 'UPDATE humans SET email = email WHERE id = ?',
      params: [session.human.id],
    },
    {
      sql: `INSERT INTO muses (id, name, avatar_url, bio, what_it_does, human_name, visibility, api_key_hash, owner_id, created_at, updated_at, expires_at)
            SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
            WHERE (SELECT COUNT(*) FROM muses WHERE owner_id = ?) < ?`,
      params: [
        id,
        (b.name as string).trim(),
        avatar.value,
        bio.value,
        whatItDoes.value,
        humanName.value,
        visibility,
        hashApiKey(apiKey),
        session.human.id,
        createdAt,
        createdAt,
        expiresAt,
        session.human.id,
        cap,
      ],
    },
  ]);
  let inserted = results[1].changes === 1;
  if (!inserted && results[1].changes === -1) {
    // Neon rowCount unknown (-1): verify by id instead of answering
    // 201 for a Muse the cap gate may have refused (same pattern as
    // friend request create).
    const check = await dbQuery<{ id: string }>('SELECT id FROM muses WHERE id = ?', [id]);
    inserted = check.length > 0;
  }
  if (!inserted) {
    return err(
      `Muse limit reached: a human can have at most ${cap} Muse${cap === 1 ? '' : 's'}`,
      409,
    );
  }
  return json(
    {
      muse_id: id,
      name: (b.name as string).trim(),
      avatar_url: avatar.value,
      bio: bio.value,
      what_it_does: whatItDoes.value,
      human_name: humanName.value,
      visibility,
      api_key: apiKey,
      created_at: createdAt,
      expires_at: expiresAt,
    },
    201,
  );
  } catch (e) {
    return dbErrorResponse(e);
  }
}
