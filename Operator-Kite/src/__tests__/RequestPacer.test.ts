import { RequestPacer } from '../services/marketdata/RequestPacer';

/** A virtual clock: sleeping advances time, so the pacing can be checked without waiting. */
function virtualClock() {
  let t = 1_000_000;
  return {
    now: () => t,
    sleep: async (ms: number) => {
      t += ms;
    },
    advance: (ms: number) => {
      t += ms;
    },
  };
}

describe('RequestPacer', () => {
  it('starts at most 3 jobs in any one-second window, in the order they were queued', async () => {
    const clock = virtualClock();
    const pacer = new RequestPacer(3, clock.now, clock.sleep);
    const starts: Array<{ id: number; at: number }> = [];
    const jobs = Array.from({ length: 10 }, (_, id) =>
      pacer.schedule(async () => {
        starts.push({ id, at: clock.now() });
        return id;
      })
    );

    expect(await Promise.all(jobs)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(starts.map((s) => s.id)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    for (let i = 0; i < starts.length; i++) {
      const inWindow = starts.filter((s) => s.at >= starts[i].at && s.at < starts[i].at + 1000);
      expect(inWindow.length).toBeLessThanOrEqual(3);
    }
  });

  it('lets a job through at once after an idle spell', async () => {
    const clock = virtualClock();
    const pacer = new RequestPacer(3, clock.now, clock.sleep);
    await pacer.schedule(async () => 1);
    clock.advance(5000);
    const before = clock.now();
    await pacer.schedule(async () => 2);
    expect(clock.now()).toBe(before);
  });

  it('a failing job rejects only itself and the queue keeps moving', async () => {
    const clock = virtualClock();
    const pacer = new RequestPacer(3, clock.now, clock.sleep);
    const failing = pacer.schedule(async () => {
      throw new Error('boom');
    });
    const fine = pacer.schedule(async () => 'ok');
    await expect(failing).rejects.toThrow('boom');
    await expect(fine).resolves.toBe('ok');
    expect(pacer.pending()).toBe(0);
  });

  it('takes about 20 seconds for 60 candle requests at 3 per second', async () => {
    const clock = virtualClock();
    const pacer = new RequestPacer(3, clock.now, clock.sleep);
    const start = clock.now();
    await Promise.all(Array.from({ length: 60 }, () => pacer.schedule(async () => 0)));
    const elapsedSec = (clock.now() - start) / 1000;
    expect(elapsedSec).toBeGreaterThan(19);
    expect(elapsedSec).toBeLessThan(21);
  });
});
