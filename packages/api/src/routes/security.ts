/**
 * GET /v1/security/checks — read-only instance security self-check (admin only).
 */
import { Hono } from 'hono';
import type { Context } from 'hono';
import { getAuth } from '../lib/auth.ts';
import { runSecurityChecks } from '../lib/security-checks.ts';

function requireAdmin(c: Context) {
  if (getAuth(c).kind !== 'admin') {
    return c.json({ error: 'forbidden: admin key required' }, 403);
  }
  return null;
}

export const securityRoute = new Hono();

securityRoute.get('/checks', (c) => {
  const denied = requireAdmin(c);
  if (denied) return denied;
  return c.json(runSecurityChecks());
});
