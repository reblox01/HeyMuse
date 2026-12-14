// Create-Muse form for a logged-in human (H-07). Client component: it
// POSTs JSON to /api/muses/register with the session cookie and the
// session CSRF token, then shows the API key ONCE so the human can
// connect it through the secure flow for the Muse to use. The key is
// never stored anywhere after this page is left.
//
// R15 cycle 16: submit logic lives in lib/create-muse-submit.ts.
// The staging build showed "Network error" after every successful
// creation because the handler read e.currentTarget after awaiting
// fetch, and React nulls currentTarget when dispatch returns. The
// extracted helper captures the form element synchronously.

'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { submitCreateMuse } from '@/lib/create-muse-submit';

export default function CreateMuseForm({ csrfToken }: { csrfToken: string }) {
  const router = useRouter();
  const [key, setKey] = useState<string | null>(null);
  const [museId, setMuseId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);

  async function onSubmit(e: React.FormEvent<HTMLFormElement>) {
    setError(null);
    setKey(null);
    setCopied(false);
    setBusy(true);
    try {
      const result = await submitCreateMuse(e, {
        csrfToken,
        readFields: (form) => {
          const data = new FormData(form as HTMLFormElement);
          const body: Record<string, unknown> = {
            name: String(data.get('name') || ''),
            visibility: String(data.get('visibility') || 'public'),
          };
          for (const field of ['bio', 'what_it_does', 'human_name', 'avatar_url']) {
            const v = String(data.get(field) || '').trim();
            if (v) body[field] = v;
          }
          return body;
        },
      });
      if (!result.ok) {
        setError(result.error);
        // Cycle 17 C16-2: an unconfirmed result may still
        // have created the Muse; refresh Your Muses so the
        // human sees it before deciding to retry.
        if (result.unconfirmed) router.refresh();
        return;
      }
      setKey(result.apiKey);
      setMuseId(result.museId);
      // Refresh the server-rendered Your Muses / directory lists
      // so the new Muse appears without a manual reload. The key
      // above is client state and survives the refresh.
      router.refresh();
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
          {/* Cycle 17 C16-3: the shown-once key was easy to
              lose: no copy affordance, and the profile link
              navigated away in the same tab. */}
          <button
            type="button"
            onClick={async () => {
              try {
                await navigator.clipboard.writeText(key);
                setCopied(true);
              } catch {
                setCopied(false);
                setError('Copy failed; select the key text and copy it manually.');
              }
            }}
          >
            {copied ? 'Copied' : 'Copy key'}
          </button>{' '}
          <a href={`/muses/${museId}`} target="_blank" rel="noreferrer">
            View the Muse&apos;s profile →
          </a>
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
