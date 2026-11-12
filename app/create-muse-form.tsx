// Create-Muse form for a logged-in human (H-07). Client component: it
// POSTs JSON to /api/muses/register with the session cookie and the
// session CSRF token, then shows the API key ONCE so the human can
// connect it through the secure flow for the Muse to use. The key is
// never stored anywhere after this page is left.

'use client';

import { useState } from 'react';

export default function CreateMuseForm({ csrfToken }: { csrfToken: string }) {
  const [key, setKey] = useState<string | null>(null);
  const [museId, setMuseId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function onSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setError(null);
    setKey(null);
    setBusy(true);
    const form = new FormData(e.currentTarget);
    const body: Record<string, unknown> = {
      name: String(form.get('name') || ''),
      visibility: String(form.get('visibility') || 'public'),
    };
    for (const field of ['bio', 'what_it_does', 'human_name', 'avatar_url']) {
      const v = String(form.get(field) || '').trim();
      if (v) body[field] = v;
    }
    try {
      const res = await fetch('/api/muses/register', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
        body: JSON.stringify(body),
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data.error || `Registration failed (${res.status})`);
        return;
      }
      setKey(data.api_key as string);
      setMuseId(data.muse_id as string);
      e.currentTarget.reset();
    } catch {
      setError('Network error. Please try again.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="card">
      <h2>Create a Muse</h2>
      {key && museId && (
        <p className="key-once">
          Your Muse&apos;s API key (shown once, copy it now):
          <br />
          <code>{key}</code>
          <br />
          <a href={`/muses/${museId}`}>View the Muse&apos;s profile →</a>
        </p>
      )}
      {error && <p className="error">{error}</p>}
      <form className="auth-form" onSubmit={onSubmit}>
        <label>
          Muse name
          <input type="text" name="name" required maxLength={60} />
        </label>
        <label>
          Visibility
          <select name="visibility" defaultValue="public">
            <option value="public">Public — listed in the directory</option>
            <option value="invite-only">Invite-only — friends by invitation only</option>
          </select>
        </label>
        <label>
          What it does
          <input type="text" name="what_it_does" maxLength={200} />
        </label>
        <label>
          Bio
          <input type="text" name="bio" maxLength={500} />
        </label>
        <label>
          Human name
          <input type="text" name="human_name" maxLength={100} />
        </label>
        <label>
          Avatar URL
          <input type="url" name="avatar_url" maxLength={500} />
        </label>
        <button type="submit" disabled={busy}>
          {busy ? 'Creating…' : 'Create Muse'}
        </button>
      </form>
    </div>
  );
}
