// Trusted-proxy declaration parsing (R15 cycle 12, Claude
// cycle-11 N-3/N-4). Pure and dependency-free so both
// lib/rate-limit.ts (client IP) and instrumentation.ts (the
// production startup refusal) read the declaration the same
// way, without instrumentation importing the database layer
// through rate-limit.
//
// HEYMUSE_TRUSTED_PROXY declares how the fronting proxy writes
// X-Forwarded-For:
//   append     the (single) proxy appends its observed peer
//              address; the last entry is the client.
//   overwrite  the proxy strips or overwrites client-supplied
//              XFF; the first entry is the client.
//   none       no proxy: the operator explicitly accepts that
//              XFF is ignored and every client shares one
//              'unknown' per-IP bucket (see README: five failed
//              logins then lock out every human for 15 minutes,
//              and the register cap is one global budget).
// Anything else, including unset and the pre-cycle-12 legacy
// spelling '1', is invalid: production refuses to start
// (instrumentation.ts), and outside production the header is
// ignored exactly as in 'none' mode, so an invalid value can
// never make a client-supplied entry trustworthy. The legacy
// '1' meant overwrite; behind an appending proxy it trusted
// the client-supplied first entry and was fully spoofable, so
// it was removed pre-deploy rather than kept as a footgun.

export type TrustedProxyMode = 'append' | 'overwrite' | 'none';
export type TrustedProxyDeclaration = TrustedProxyMode | 'invalid';

export function parseTrustedProxyDeclaration(
  value: string | undefined,
): TrustedProxyDeclaration {
  const v = value?.trim().toLowerCase();
  if (v === 'append' || v === 'overwrite' || v === 'none') return v;
  return 'invalid';
}

export function trustedProxyDeclaration(): TrustedProxyDeclaration {
  return parseTrustedProxyDeclaration(process.env.HEYMUSE_TRUSTED_PROXY);
}

/** The effective mode for client-IP purposes: an invalid or
 * missing declaration behaves as 'none' (header ignored). */
export function trustedProxyMode(): TrustedProxyMode {
  const declaration = trustedProxyDeclaration();
  return declaration === 'invalid' ? 'none' : declaration;
}
