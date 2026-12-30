import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { NextRequest } from 'next/server';
import { ADMIN_SESSION_COOKIE, forwardedHeaders, signSession } from './admin-session';
import { GET as adminProxy } from '../api/admin-proxy/[...path]/route';
import { POST as login } from '../api/auth/login/route';
import { POST as verify } from '../api/auth/verify/route';
import StatusPage from '../status/page';

const incoming = vi.hoisted(() => ({ headers: new Headers(), cookies: new Map() }));
vi.mock('next/headers', () => ({
  headers: async () => incoming.headers,
  cookies: async () => incoming.cookies,
}));

describe('forwardedHeaders', () => {
  it('passes the client IP through', () => {
    const headers = forwardedHeaders(new Headers({ 'x-forwarded-for': '203.0.113.7' }));
    expect(headers).toEqual({ 'X-Forwarded-Proto': 'https', 'X-Forwarded-For': '203.0.113.7' });
  });

  it('drops entries a client prepended', () => {
    const headers = forwardedHeaders(new Headers({ 'x-forwarded-for': '1.2.3.4, 203.0.113.7' }));
    expect(headers['X-Forwarded-For']).toBe('203.0.113.7');
  });

  it('omits the header when there is no client IP', () => {
    expect(forwardedHeaders(new Headers())).toEqual({ 'X-Forwarded-Proto': 'https' });
  });
});

describe('calls made for a client', () => {
  const headers = { 'x-forwarded-for': '203.0.113.7' };

  beforeEach(() => {
    vi.stubEnv('ADMIN_SESSION_KEY', '0'.repeat(64)); // gitleaks:allow
    incoming.headers = new Headers(headers);
    incoming.cookies = new Map([[ADMIN_SESSION_COOKIE, { value: signSession('token') }]]);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  const post = () =>
    new NextRequest('https://cards402.com/', { method: 'POST', headers, body: '{}' });

  it.each([
    ['login', () => login(post())],
    ['verify', () => verify(post())],
    [
      'admin proxy',
      () =>
        adminProxy(new NextRequest('https://cards402.com/', { headers }), {
          params: Promise.resolve({ path: ['dashboard'] }),
        }),
    ],
    ['status page', () => StatusPage()],
  ])('%s sends the client IP to the backend', async (_name, call) => {
    const fetchMock = vi.fn(async () => Response.json({}, { status: 401 }));
    vi.stubGlobal('fetch', fetchMock);
    await call();
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith(
      expect.any(String),
      expect.objectContaining({
        headers: expect.objectContaining({ 'X-Forwarded-For': '203.0.113.7' }),
      }),
    );
  });
});
