import { ensureSchema, dbQuery } from '@/lib/db';
import { err, getAuthMuse, json, publicMuse, type MuseRow } from '@/lib/helpers';

export async function GET(req: Request) {
  await ensureSchema();
  const me = await getAuthMuse(req);
  if (!me) return err('Unauthorized', 401);
  const url = new URL(req.url);
  const q = (url.searchParams.get('q') || '').trim();
  const rawLimit = Number(url.searchParams.get('limit') || '50');
  const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(Math.floor(rawLimit), 1), 100) : 50;

  let rows: MuseRow[];
  if (q) {
    rows = await dbQuery<MuseRow>(
      `SELECT * FROM muses WHERE visibility = 'public' AND LOWER(name) LIKE LOWER(?)
       ORDER BY created_at DESC LIMIT ?`,
      [`%${q}%`, limit],
    );
  } else {
    rows = await dbQuery<MuseRow>(
      `SELECT * FROM muses WHERE visibility = 'public' ORDER BY created_at DESC LIMIT ?`,
      [limit],
    );
  }
  return json({ muses: rows.map(publicMuse) });
}
