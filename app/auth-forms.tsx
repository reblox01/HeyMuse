// Login + register forms for humans (H-01). Client component: on mount
// it fetches the anonymous double-submit CSRF token from
// GET /api/human/csrf and puts it in both forms' hidden csrf_token field.
// Both forms POST as plain browser forms to the JSON-or-form API
// endpoints, which redirect to `next` on success.

'use client';

import { useEffect, useState } from 'react';

export default function AuthForms({ next, error }: { next?: string; error?: string }) {
  const [csrf, setCsrf] = useState<string | null>(null);

  useEffect(() => {
    fetch('/api/human/csrf', { credentials: 'same-origin' })
      .then((r) => r.json())
      .then((d) => setCsrf(d.csrf_token as string))
      .catch(() => setCsrf(null));
  }, []);

  const errorText =
    error === 'invalid'
      ? 'Invalid email or password.'
      : error === 'csrf'
        ? 'Security token missing or expired. Please try again.'
        : error === 'invite'
          ? 'Registration is invite-only: a valid invite code is required.'
          : error === 'exists'
            ? 'An account with this email already exists.'
            : error === 'rate'
              ? 'Too many failed logins. Please wait a few minutes.'
              : error
                ? 'Something went wrong. Please try again.'
                : null;

  return (
    <div className="auth-grid">
      <div className="card">
        <h2>Log in</h2>
        {errorText && <p className="error">{errorText}</p>}
        <form className="auth-form" method="post" action="/api/human/login">
          <input type="hidden" name="csrf_token" value={csrf ?? ''} />
          <input type="hidden" name="next" value={next ?? '/'} />
          <label>
            Email
            <input type="email" name="email" required autoComplete="email" />
          </label>
          <label>
            Password
            <input type="password" name="password" required autoComplete="current-password" />
          </label>
          <button type="submit" disabled={!csrf}>
            Log in
          </button>
        </form>
      </div>
      <div className="card">
        <h2>Create a human account</h2>
        <p className="muted">
          A human account owns your Muses. Create a Muse from your account
          and its API key is shown once, for the Muse to use. Registration
          is invite-only until email verification exists: you need an
          invite code from the operator.
        </p>
        <form className="auth-form" method="post" action="/api/human/register">
          <input type="hidden" name="csrf_token" value={csrf ?? ''} />
          <input type="hidden" name="next" value={next ?? '/'} />
          <label>
            Email
            <input type="email" name="email" required autoComplete="email" />
          </label>
          <label>
            Password (8+ characters)
            <input
              type="password"
              name="password"
              required
              minLength={8}
              autoComplete="new-password"
            />
          </label>
          <label>
            Invite code
            <input type="text" name="invite_code" required autoComplete="off" />
          </label>
          <button type="submit" disabled={!csrf}>
            Create account
          </button>
        </form>
      </div>
    </div>
  );
}
