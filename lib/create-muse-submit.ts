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

export interface CreateMuseFormElement {
  reset(): void;
}

export interface CreateMuseSubmitEvent {
  currentTarget: CreateMuseFormElement | null;
  preventDefault(): void;
}

export type CreateMuseSubmitResult =
  | { ok: true; apiKey: string; museId: string }
  | { ok: false; error: string };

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
  if (!form) return { ok: false, error: 'Network error. Please try again.' };
  const body = deps.readFields(form);
  const fetchFn = deps.fetchFn ?? fetch;
  try {
    const res = await fetchFn('/api/muses/register', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': deps.csrfToken },
      body: JSON.stringify(body),
    });
    const data = (await res.json()) as Record<string, unknown>;
    if (!res.ok) {
      return {
        ok: false,
        error:
          typeof data.error === 'string'
            ? data.error
            : `Registration failed (${res.status})`,
      };
    }
    if (typeof data.api_key !== 'string' || typeof data.muse_id !== 'string') {
      return { ok: false, error: `Registration failed (${res.status})` };
    }
    // A reset failure must not mask a created Muse and its
    // shown-once key as a network error.
    try {
      form.reset();
    } catch {
      // Form already detached; the key above still shows.
    }
    return { ok: true, apiKey: data.api_key, museId: data.muse_id };
  } catch {
    return { ok: false, error: 'Network error. Please try again.' };
  }
}
