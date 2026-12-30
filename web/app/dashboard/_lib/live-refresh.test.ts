import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { REFRESH_INTERVAL_MS, startLiveRefresh } from './live-refresh';

const REQUESTS_PER_REFRESH = 4;
const WINDOW_MS = 15 * 60 * 1000;

describe('startLiveRefresh', () => {
  let stream: ReadableStreamDefaultController<Uint8Array>;
  let refresh: ReturnType<typeof vi.fn<() => Promise<void>>>;
  let fetchMock: ReturnType<typeof vi.fn>;
  let stop: () => void;

  async function sendEvents(count: number) {
    const event = new TextEncoder().encode('event: biz\ndata: {}\n\n');
    for (let i = 0; i < count; i++) stream.enqueue(event);
    await vi.advanceTimersByTimeAsync(0);
  }

  beforeEach(async () => {
    vi.useFakeTimers();
    refresh = vi.fn(async () => {});
    fetchMock = vi.fn(async () => {
      return new Response(
        new ReadableStream({ start: (controller) => void (stream = controller) }),
      );
    });
    vi.stubGlobal('fetch', fetchMock);
    stop = startLiveRefresh(refresh);
    await vi.advanceTimersByTimeAsync(0);
  });

  afterEach(() => {
    stop();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('refreshes at once on the first event, then once more after a burst ends', async () => {
    await sendEvents(1);
    expect(refresh).toHaveBeenCalledTimes(1);

    await sendEvents(500);
    await vi.advanceTimersByTimeAsync(REFRESH_INTERVAL_MS - 1);
    expect(refresh).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(refresh).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(REFRESH_INTERVAL_MS);
    expect(refresh).toHaveBeenCalledTimes(2);
    await sendEvents(1);
    expect(refresh).toHaveBeenCalledTimes(3);
  });

  it('does not follow a single event with a second refresh', async () => {
    await sendEvents(1);
    await vi.advanceTimersByTimeAsync(REFRESH_INTERVAL_MS * 2);
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it('stays under a third of the backend limit however many events arrive', async () => {
    for (let elapsed = 0; elapsed < WINDOW_MS; elapsed += 1000) {
      await sendEvents(20);
      await vi.advanceTimersByTimeAsync(1000);
    }
    const requests = refresh.mock.calls.length * REQUESTS_PER_REFRESH + fetchMock.mock.calls.length;
    expect(requests).toBeLessThan(1000 / 3);
  });

  it('still refreshes every minute when no events arrive', async () => {
    await vi.advanceTimersByTimeAsync(3 * 60_000);
    expect(refresh).toHaveBeenCalledTimes(3);
  });

  it('reconnects after the stream drops', async () => {
    stream.close();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await sendEvents(1);
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it('cancels a pending refresh when stopped', async () => {
    await sendEvents(2);
    stop();
    await vi.advanceTimersByTimeAsync(WINDOW_MS);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
