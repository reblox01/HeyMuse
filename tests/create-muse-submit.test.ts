// R15 cycle 16 regression test for the staging finding:
// Muse creation showed "Network error. Please try again."
// even though the Muse and key were created.
//
// Root cause: the submit handler read e.currentTarget.reset()
// after awaiting fetch. React DOM nulls
// SyntheticEvent.currentTarget when event dispatch returns,
// and an async handler returns at its first await, so the
// reset threw a TypeError that the catch block misreported
// as a network error.
//
// This test drives the extracted submitCreateMuse with a fake
// event and simulates React dispatch semantics: currentTarget
// is nulled immediately after the call starts (before the
// fetch resolves). A version that touches event.currentTarget
// after the await fails here exactly as staging did.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import { submitCreateMuse } from '../lib/create-muse-submit.js';

let passed = 0;
let failed = 0;
async function check(name: string, fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
    passed++;
    console.log(`PASS ${name}`);
  } catch (e) {
    failed++;
    console.log(`FAIL ${name}`);
    console.log(`  ${(e as Error).message.split('\n')[0]}`);
  }
}

function fakeEvent() {
  const form = {
    resetCalls: 0,
    reset() {
      this.resetCalls++;
    },
  };
  const event: {
    currentTarget: typeof form | null;
    preventDefault(): void;
  } = {
    currentTarget: form,
    preventDefault() {},
  };
  return { form, event };
}

async function main(): Promise<void> {
  await check('successful creation survives React nulling currentTarget', async () => {
    const { form, event } = fakeEvent();
    let seenUrl: unknown;
    let seenInit: RequestInit | undefined;
    let readFrom: unknown;
    const pending = submitCreateMuse(event, {
      csrfToken: 'csrf-test',
      readFields: (f) => {
        readFrom = f;
        return { name: 'Probe Muse', visibility: 'public' };
      },
      fetchFn: async (url, init) => {
        seenUrl = url;
        seenInit = init;
        return new Response(
          JSON.stringify({ muse_id: 'muse_probe', api_key: 'hm_probe' }),
          { status: 201, headers: { 'content-type': 'application/json' } },
        );
      },
    });
    // React dispatch returns here and nulls currentTarget,
    // before the fetch above resolves.
    event.currentTarget = null;
    const result = await pending;
    assert.deepEqual(result, { ok: true, apiKey: 'hm_probe', museId: 'muse_probe' });
    assert.equal(form.resetCalls, 1, 'form reset once on success');
    assert.equal(readFrom, form, 'fields read off the captured form element');
    assert.equal(seenUrl, '/api/muses/register');
    assert.equal(seenInit?.method, 'POST');
    assert.equal(seenInit?.credentials, 'same-origin');
    assert.deepEqual(seenInit?.headers, {
      'Content-Type': 'application/json',
      'X-CSRF-Token': 'csrf-test',
    });
    assert.deepEqual(JSON.parse(String(seenInit?.body)), {
      name: 'Probe Muse',
      visibility: 'public',
    });
  });

  await check('server error is reported, form not reset', async () => {
    const { form, event } = fakeEvent();
    const pending = submitCreateMuse(event, {
      csrfToken: 'csrf-test',
      readFields: () => ({ name: '', visibility: 'public' }),
      fetchFn: async () =>
        new Response(JSON.stringify({ error: 'name is required (1-60 chars)' }), {
          status: 400,
          headers: { 'content-type': 'application/json' },
        }),
    });
    event.currentTarget = null;
    const result = await pending;
    assert.deepEqual(result, { ok: false, error: 'name is required (1-60 chars)' });
    assert.equal(form.resetCalls, 0);
  });

  await check('transport failure is unconfirmed, not a plain retry', async () => {
    const { form, event } = fakeEvent();
    const pending = submitCreateMuse(event, {
      csrfToken: 'csrf-test',
      readFields: () => ({ name: 'Probe Muse', visibility: 'public' }),
      fetchFn: async () => {
        throw new TypeError('fetch failed');
      },
    });
    event.currentTarget = null;
    const result = await pending;
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.unconfirmed, true);
      assert.match(result.error, /Result unconfirmed/);
      assert.match(result.error, /Check Your Muses/);
    }
    assert.equal(form.resetCalls, 0);
  });

  // Cycle 17 C16-2 / GPT F-16-01: malformed success bodies
  // are unconfirmed (the Muse may exist, key unreadable),
  // never "Network error"; a non-JSON 4xx body is a plain
  // failure with the status (5xx is unconfirmed, cycle 18).
  for (const [name, response] of [
    ['non-JSON 201 body', new Response('<html>proxy</html>', { status: 201 })],
    ['JSON null 201 body', new Response('null', { status: 201, headers: { 'content-type': 'application/json' } })],
    ['shapeless 201 body', new Response(JSON.stringify({ muse_id: 'muse_x' }), { status: 201, headers: { 'content-type': 'application/json' } })],
    ['empty-key 201 body', new Response(JSON.stringify({ muse_id: 'muse_x', api_key: '' }), { status: 201, headers: { 'content-type': 'application/json' } })],
  ] as const) {
    await check(`${name} is unconfirmed`, async () => {
      const { form, event } = fakeEvent();
      const pending = submitCreateMuse(event, {
        csrfToken: 'csrf-test',
        readFields: () => ({ name: 'Probe Muse', visibility: 'public' }),
        fetchFn: async () => response,
      });
      event.currentTarget = null;
      const result = await pending;
      assert.equal(result.ok, false);
      if (!result.ok) {
        assert.equal(result.unconfirmed, true);
        assert.match(result.error, /Result unconfirmed/);
      }
      assert.equal(form.resetCalls, 0);
    });
  }

  await check('non-JSON 4xx body is a plain failure with status', async () => {
    const { event } = fakeEvent();
    const result = await submitCreateMuse(event, {
      csrfToken: 'csrf-test',
      readFields: () => ({ name: 'Probe Muse', visibility: 'public' }),
      fetchFn: async () => new Response('too many requests', { status: 429 }),
    });
    assert.deepEqual(result, { ok: false, error: 'Registration failed (429)' });
  });

  // Cycle 18 N-1: a 5xx may land after the insert
  // committed, so it is unconfirmed like a transport
  // failure, JSON body or not; the server error text must
  // not turn it back into a plain retry. A 4xx with JSON
  // error text stays a plain failure (covered above).
  for (const [name, response] of [
    ['JSON 500 with error text', new Response(JSON.stringify({ error: 'Internal server error' }), { status: 500, headers: { 'content-type': 'application/json' } })],
    ['JSON 503 busy', new Response(JSON.stringify({ error: 'Database is busy, retry shortly' }), { status: 503, headers: { 'content-type': 'application/json' } })],
    ['non-JSON 502 body', new Response('bad gateway', { status: 502 })],
  ] as const) {
    await check(`${name} is unconfirmed, not a plain retry`, async () => {
      const { form, event } = fakeEvent();
      const pending = submitCreateMuse(event, {
        csrfToken: 'csrf-test',
        readFields: () => ({ name: 'Probe Muse', visibility: 'public' }),
        fetchFn: async () => response,
      });
      event.currentTarget = null;
      const result = await pending;
      assert.equal(result.ok, false);
      if (!result.ok) {
        assert.equal(result.unconfirmed, true);
        assert.match(result.error, /Result unconfirmed/);
        assert.match(result.error, /Check Your Muses/);
      }
      assert.equal(form.resetCalls, 0);
    });
  }

  // Cycle 17 C16-5: component-level wiring. The helper test
  // alone let e.currentTarget.reset() creep back into the
  // component (Claude cycle-16 mutation). Pin the component:
  // it delegates to submitCreateMuse, never touches
  // currentTarget, refreshes on unconfirmed, and the
  // shown-once key has a copy button plus a new-tab profile
  // link (C16-3).
  await check('component wiring: delegates, no currentTarget, copy + new tab', async () => {
    const src = fs.readFileSync('app/create-muse-form.tsx', 'utf8');
    assert.ok(src.includes('submitCreateMuse(e,'), 'component delegates to submitCreateMuse');
    assert.ok(!/[.\w]currentTarget\s*[.)]/.test(src.replace(/\/\/[^\n]*/g, '')), 'component never reads currentTarget');
    assert.ok(src.includes('result.unconfirmed'), 'component refreshes on unconfirmed');
    assert.ok(src.includes('navigator.clipboard.writeText(key)'), 'copy button writes the key');
    assert.ok(src.includes('target="_blank"'), 'profile link opens a new tab');
    assert.ok(src.includes('rel="noreferrer"'), 'new-tab link carries rel=noreferrer');
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exitCode = failed === 0 ? 0 : 1;
}

main().catch((e: unknown) => {
  console.error(e);
  process.exitCode = 1;
});
