// Create-Muse submit logic, extracted from the client form
// (R15 cycle 16, staging finding).
//
// Root cause of the staging "Network error. Please try again."
// shown after every successful Muse creation: the form read
// `e.currentTarget.reset()` AFTER awaiting fetch. React DOM
// nulls SyntheticEvent.currentTarget as soon as the event
// dispatch returns, and an async handler returns at its first
// await, so by the time the fetch resolved currentTarget was
// null and .reset() threw a TypeError. The catch block then
// reported that programming error as a network error even
// though the Muse and its key had been created (and shown).
//
// The fix is structural: this function captures the form
// element synchronously, before any await, and never touches
// the event again. The regression test simulates React's
// dispatch semantics by nulling currentTarget right after the
// call starts.
//
// Cycle 17 (Claude C16-2 / GPT F-16-01): one catch used to
// cover both fetch and res.json(), so a malformed or
// non-JSON success body, and a dropped response after the
// server created the Muse, both read as a plain network
// error and invited a duplicate retry. Transport failure
// and unparseable/shapeless success are now reported as
// UNCONFIRMED: the Muse may exist, its shown-once key
// cannot be recovered, and the form refreshes the list so
// the human checks before retrying. No idempotency key:
// replaying a creation would have to return the same
// shown-once key, which means storing it recoverably;
// unconfirmed plus a refreshed list is the honest contract
// instead.
//
// Cycle 18 (N-1): a 5xx response is UNCONFIRMED too, JSON
// or not. Cycle 17 treated every non-2xx as a plain
// failure on the theory that the route answers errors
// before creating, but a 5xx can equally land after the
// insert committed (a later statement, the response
// serialisation, or a proxy between the route and the
// browser), and the client cannot tell which stage
// failed. Only a 4xx is a plain failure: the route
// rejects those before creating, and its JSON error text
// is shown when present.

export interface CreateMuseFormElement {
  reset(): void;
}

export interface CreateMuseSubmitEvent {
  currentTarget: CreateMuseFormElement | null;
  preventDefault(): void;
}

export type CreateMuseSubmitResult =
  | { ok: true; apiKey: string; museId: string }
  | { ok: false; error: string; unconfirmed?: boolean };

const UNCONFIRMED_ERROR =
  'Result unconfirmed: the Muse may have been created, but its ' +
  'shown-once key could not be read. Check Your Muses below ' +
  'before retrying; a retry creates a second Muse.';

export async function submitCreateMuse(
  event: CreateMuseSubmitEvent,
  deps: {
    csrfToken: string;
    // Reads the field values off the captured form element.
    // Called synchronously, before any await.
    readFields: (form: CreateMuseFormElement) => Record<string, unknown>;
    fetchFn?: typeof fetch;
  },
): Promise<CreateMuseSubmitResult> {
  event.preventDefault();
  // Capture synchronously: React nulls event.currentTarget
  // when dispatch returns, which for an async handler is at
  // the first await below.
  const form = event.currentTarget;
  if (!form) {
    return { ok: false, error: 'Could not read the form. Please try again.' };
  }
  const body = deps.readFields(form);
  const fetchFn = deps.fetchFn ?? fetch;
  let res: Response;
  try {
    res = await fetchFn('/api/muses/register', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': deps.csrfToken },
      body: JSON.stringify(body),
    });
  } catch {
    // Transport failure: the request may or may not have
    // reached the server, so creation is unconfirmed, not
    // a plain "try again".
    return { ok: false, error: UNCONFIRMED_ERROR, unconfirmed: true };
  }
  if (res.status >= 500) {
    // Cycle 18 N-1: a server error may have landed after
    // the insert committed, so creation is unconfirmed
    // whatever the body says; the error text is not shown
    // because it cannot prove nothing was created. The
    // unread body is cancelled so it cannot hold the
    // connection open.
    res.body?.cancel().catch(() => {});
    return { ok: false, error: UNCONFIRMED_ERROR, unconfirmed: true };
  }
  let data: unknown;
  try {
    data = await res.json();
  } catch {
    // The server answered but the body is not JSON. On a
    // success status the Muse was created and the key is
    // lost with the body; on a 4xx nothing was created and
    // the status is the report. (5xx returned above.)
    return res.ok
      ? { ok: false, error: UNCONFIRMED_ERROR, unconfirmed: true }
      : { ok: false, error: `Registration failed (${res.status})` };
  }
  const record =
    typeof data === 'object' && data !== null && !Array.isArray(data)
      ? (data as Record<string, unknown>)
      : null;
  if (!res.ok) {
    return {
      ok: false,
      error:
        record && typeof record.error === 'string'
          ? record.error
          : `Registration failed (${res.status})`,
    };
  }
  if (
    !record ||
    typeof record.api_key !== 'string' ||
    record.api_key === '' ||
    typeof record.muse_id !== 'string' ||
    record.muse_id === ''
  ) {
    return { ok: false, error: UNCONFIRMED_ERROR, unconfirmed: true };
  }
  // A reset failure must not mask a created Muse and its
  // shown-once key as a network error.
  try {
    form.reset();
  } catch {
    // Form already detached; the key above still shows.
  }
  return { ok: true, apiKey: record.api_key, museId: record.muse_id };
}
