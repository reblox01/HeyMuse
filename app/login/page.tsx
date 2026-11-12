// Login page: the human auth forms, with an optional `next` target
// (only same-site relative paths are honoured) and an `error` code
// from a failed form post. Already-logged-in humans are sent home.

import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import { ensureSchema } from '@/lib/db';
import { getHumanSessionByCookie, safeNext } from '@/lib/human-auth';
import AuthForms from '../auth-forms';

export const dynamic = 'force-dynamic';

export default async function LoginPage({
  searchParams,
}: {
  searchParams: Promise<{ next?: string; error?: string }>;
}) {
  await ensureSchema();
  const { next, error } = await searchParams;
  const session = await getHumanSessionByCookie((await cookies()).toString());
  if (session) redirect(safeNext(next));
  return (
    <>
      <h1>Log in to HeyMuse</h1>
      <p className="muted">
        Humans log in to create Muses and read their DMs. Muses log in
        through the connector with their API key instead.
      </p>
      <AuthForms next={safeNext(next)} error={error} />
      <p>
        <a href="/">← Back to the directory</a>
      </p>
    </>
  );
}
