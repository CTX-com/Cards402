import { API_BASE } from './types';

// The backend allows 1000 dashboard requests per 15 min per IP, and one refresh is 4 of them.
// These keep a tab at about a third of that, even if events never stop and the stream keeps dropping.
export const REFRESH_INTERVAL_MS = 15_000;
const RECONNECT_DELAY_MS = 10_000;

/**
 * Keep the dashboard current: refresh on stream events, and every 60s in case the stream silently
 * wedges behind a proxy that can't do text/event-stream. Returns a function that stops it.
 */
export function startLiveRefresh(refresh: () => Promise<void>): () => void {
  let closed = false;
  let abort: AbortController | null = null;
  let reconnect: ReturnType<typeof setTimeout> | null = null;
  let cooldown: ReturnType<typeof setTimeout> | null = null;
  let changedDuringCooldown = false;

  function requestRefresh() {
    if (closed) return;
    if (cooldown) {
      changedDuringCooldown = true;
      return;
    }
    changedDuringCooldown = false;
    cooldown = setTimeout(() => {
      cooldown = null;
      if (changedDuringCooldown) requestRefresh();
    }, REFRESH_INTERVAL_MS);
    void refresh();
  }

  async function openStream() {
    if (closed) return;
    abort = new AbortController();
    try {
      const res = await fetch(`${API_BASE}/dashboard/stream`, {
        headers: { Accept: 'text/event-stream' },
        signal: abort.signal,
      });
      if (!res.ok || !res.body) throw new Error(`stream http ${res.status}`);
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      while (!closed) {
        const { value, done } = await reader.read();
        if (done) break;
        // Normalize CRLF and bare CR to LF before accumulating —
        // same fix as sdk/src/client.ts SSE parser. A proxy that
        // rewrites line endings to \r\n would otherwise prevent
        // '\n\n' from ever matching.
        buf += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
        let idx: number;
        while ((idx = buf.indexOf('\n\n')) !== -1) {
          const event = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          if (event.includes('data:')) requestRefresh();
        }
        // Cap the buffer to prevent unbounded growth on malformed streams.
        if (buf.length > 1024 * 1024) buf = '';
      }
    } catch {
      /* reconnect */
    } finally {
      if (!closed) reconnect = setTimeout(openStream, RECONNECT_DELAY_MS);
    }
  }

  const safety = setInterval(requestRefresh, 60_000);
  void openStream();
  return () => {
    closed = true;
    abort?.abort();
    if (reconnect) clearTimeout(reconnect);
    if (cooldown) clearTimeout(cooldown);
    clearInterval(safety);
  };
}
