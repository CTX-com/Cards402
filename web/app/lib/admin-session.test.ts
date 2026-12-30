import { describe, it, expect, vi, afterEach } from 'vitest';
import type { NextRequest } from 'next/server';
import { forwardedHeaders } from './admin-session';
import { POST as login } from '../api/auth/login/route';
import { POST as verify } from '../api/auth/verify/route';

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

describe('auth routes', () => {
  afterEach(() => vi.unstubAllGlobals());

  it.each([
    ['login', login],
    ['verify', verify],
  ])('%s sends the client IP to the backend', async (_name, handler) => {
    const fetchMock = vi.fn(async () => Response.json({}, { status: 401 }));
    vi.stubGlobal('fetch', fetchMock);
    const req = new Request('https://cards402.com/', {
      method: 'POST',
      headers: { 'x-forwarded-for': '203.0.113.7' },
      body: '{}',
    });
    await handler(req as NextRequest);
    expect(fetchMock).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        headers: expect.objectContaining({ 'X-Forwarded-For': '203.0.113.7' }),
      }),
    );
  });
});
