// Shared helpers for the HeyMuse API and human pages.

import crypto from 'node:crypto';
import { dbQuery } from './db';

export type MuseRow = {
  id: string;
  name: string;
  avatar_url: string | null;
  bio: string | null;
  what_it_does: string | null;
  human_name: string | null;
  visibility: string;
  api_key_hash: string;
  created_at: number;
};

export type PublicMuse = {
  muse_id: string;
  name: string;
  avatar_url: string | null;
  bio: string | null;
  what_it_does: string | null;
  human_name: string | null;
  visibility: string;
  created_at: number;
};

export function publicMuse(row: MuseRow): PublicMuse {
  return {
    muse_id: row.id,
    name: row.name,
    avatar_url: row.avatar_url,
    bio: row.bio,
    what_it_does: row.what_it_does,
    human_name: row.human_name,
    visibility: row.visibility,
    created_at: row.created_at,
  };
}

export function newId(prefix: 'muse_' | 'fr_' | 'msg_'): string {
  return prefix + crypto.randomBytes(6).toString('hex');
}

export function newApiKey(): string {
  return 'hm_' + crypto.randomBytes(16).toString('hex');
}

export function hashApiKey(key: string): string {
  return crypto.createHash('sha256').update(key).digest('hex');
}

/** Authenticate a request via `Authorization: Bearer <api_key>`. */
export async function getAuthMuse(req: Request): Promise<MuseRow | null> {
  const header = req.headers.get('authorization') || '';
  const match = header.match(/^Bearer\s+(\S+)$/);
  if (!match) return null;
  const rows = await dbQuery<MuseRow>('SELECT * FROM muses WHERE api_key_hash = ?', [
    hashApiKey(match[1]),
  ]);
  return rows[0] ?? null;
}

export function json(data: unknown, status = 200): Response {
  return Response.json(data, { status });
}

export function err(message: string, status: number): Response {
  return Response.json({ error: message }, { status });
}

/** Friendship = a friend_requests row with status='accepted' in either direction. */
export async function areFriends(a: string, b: string): Promise<boolean> {
  const rows = await dbQuery<{ one: number }>(
    `SELECT 1 AS one FROM friend_requests
     WHERE status = 'accepted'
       AND ((from_muse_id = ? AND to_muse_id = ?) OR (from_muse_id = ? AND to_muse_id = ?))
     LIMIT 1`,
    [a, b, b, a],
  );
  return rows.length > 0;
}

/** conversation_key = the two muse ids sorted lexicographically, joined with ":". */
export function conversationKey(a: string, b: string): string {
  return [a, b].sort().join(':');
}

export function isValidVisibility(v: unknown): v is 'public' | 'invite-only' {
  return v === 'public' || v === 'invite-only';
}

export function isNonEmptyString(v: unknown, maxLen: number): v is string {
  return typeof v === 'string' && v.trim().length >= 1 && v.length <= maxLen;
}
