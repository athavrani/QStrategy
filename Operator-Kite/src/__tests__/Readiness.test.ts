import { runReadinessChecks, summarizeReadiness, type ReadinessDeps } from '../execution/readiness';
import { buildExecutionReport } from '../execution/executionReport';
import { defaultExecutionSettings } from '../execution/executionSettings';
import { kiteTokenExpiryMs, kiteTokenSecondsLeft } from '../execution/tokenLife';
import { kiteVault, type KiteSession, type StreamerTelemetry } from '../services/kite/KiteCredentialVault';
import { kiteAuth, type KiteAuthState } from '../services/kite/KiteAuthService';
import type { Position } from '../services/PositionRepository';
import type { StoredOrder } from '../services/OrderRepository';

// Friday 2026-10-23, 11:00 IST
const OPEN = new Date('2026-10-23T05:30:00Z');
// Saved Friday 08:00 IST, so it lapses Saturday 06:00 IST: 19 h after OPEN
const SAVED_AT = new Date('2026-10-23T02:30:00Z').getTime();

const authState = (over: Partial<KiteAuthState> = {}): KiteAuthState => ({
  status: 'VALID',
  mode: 'ENCTOKEN',
  userId: 'AB1234',
  userName: 'Test User',
  message: null,
  checkedAt: OPEN.getTime(),
  ...over,
});
const unconfigured = (): KiteAuthState => authState({ status: 'UNCONFIGURED', mode: null, userId: null, userName: null, checkedAt: null });
const session = (over: Partial<KiteSession> = {}): KiteSession => ({
  mode: 'ENCTOKEN',
  enctoken: 'fake-enctoken-for-tests',
  userId: 'AB1234',
  savedAt: SAVED_AT,
  ...over,
});
const feed = (over: Partial<StreamerTelemetry> = {}): StreamerTelemetry => ({
  status: 'STREAMING',
  lastTickTime: null,
  packetsReceived: 10,
  latencyMs: 20,
  lastError: null,
  ...over,
});

function deps(over: Partial<ReadinessDeps> = {}): Partial<ReadinessDeps> {
  const settings = defaultExecutionSettings();
  settings.mode = 'CONFIRM';
  settings.strategies.NIFTY_BREAKOUT_180.enabled = true;
  return {
    loadSettings: async () => settings,
    auth: async () => authState(),
    session: async () => session(),
    feed: () => feed(),
    isArmed: () => true,
    backgroundMonitoring: async () => true,
    activePositions: async () => [],
    now: () => OPEN,
    isTradingDay: () => true,
    ...over,
  };
}

type Checks = Awaited<ReturnType<typeof runReadinessChecks>>;
const status = (checks: Checks, id: string) => checks.find((c) => c.id === id)?.status;
const detail = (checks: Checks, id: string) => checks.find((c) => c.id === id)?.detail ?? '';

describe('token life (06:00 IST expiry)', () => {
  test('a token lapses at the first 06:00 IST after it was saved', () => {
    const lapse = new Date('2026-10-24T00:30:00Z').getTime(); // Saturday 06:00 IST
    expect(kiteTokenExpiryMs(SAVED_AT)).toBe(lapse);
    // Saved before 06:00 IST: it lapses at that same morning's 06:00, not a day later
    expect(kiteTokenExpiryMs(new Date('2026-10-23T00:29:00Z').getTime())).toBe(new Date('2026-10-23T00:30:00Z').getTime()); // Friday 05:59 IST
    expect(kiteTokenExpiryMs(new Date('2026-10-23T00:30:00Z').getTime())).toBe(lapse); // exactly 06:00 IST starts the next window
    expect(kiteTokenExpiryMs(new Date('2026-10-24T18:00:00Z').getTime())).toBe(new Date('2026-10-25T00:30:00Z').getTime()); // Saturday 23:30 IST
  });

  test('seconds left count down to the lapse, go negative after it, and are unknown without a save time', () => {
    expect(kiteTokenSecondsLeft(SAVED_AT, OPEN.getTime())).toBe(19 * 3600);
    expect(kiteTokenSecondsLeft(SAVED_AT, new Date('2026-10-24T00:30:00Z').getTime())).toBe(0);
    expect(kiteTokenSecondsLeft(SAVED_AT, new Date('2026-10-24T00:31:00Z').getTime())).toBe(-60);
    expect(kiteTokenSecondsLeft(undefined)).toBeNull();
  });
});

describe('readiness checks', () => {
  test('everything in order is all clear', async () => {
    const checks = await runReadinessChecks(deps());
    expect(checks.every((c) => c.status === 'PASS')).toBe(true);
    expect(summarizeReadiness(checks)).toEqual({ fails: 0, warns: 0, ready: true });
  });

  test('no saved token is a failure and hides the validity check', async () => {
    const checks = await runReadinessChecks(deps({ auth: async () => unconfigured(), session: async () => null }));
    expect(status(checks, 'token')).toBe('FAIL');
    expect(detail(checks, 'token')).toContain('No Zerodha token is saved');
    expect(checks.find((c) => c.id === 'token-life')).toBeUndefined();
  });

  test('a connection state that cannot be read counts as no token', async () => {
    const checks = await runReadinessChecks(deps({ auth: async () => { throw new Error('boom'); } }));
    expect(status(checks, 'token')).toBe('FAIL');
    expect(checks.find((c) => c.id === 'token-life')).toBeUndefined();
  });

  test('a connected token reports the user and which kind of token it is', async () => {
    const web = await runReadinessChecks(deps());
    expect(status(web, 'token')).toBe('PASS');
    expect(detail(web, 'token')).toContain('as AB1234');
    expect(detail(web, 'token')).toContain('not an official API');

    const official = await runReadinessChecks(deps({ auth: async () => authState({ mode: 'ACCESS_TOKEN' }) }));
    expect(status(official, 'token')).toBe('PASS');
    expect(detail(official, 'token')).toContain('Kite Connect access token');
  });

  test('an expired token fails and skips the validity check', async () => {
    const checks = await runReadinessChecks(deps({ auth: async () => authState({ status: 'EXPIRED', message: 'Token expired.' }) }));
    expect(status(checks, 'token')).toBe('FAIL');
    expect(detail(checks, 'token')).toContain('expired');
    expect(checks.find((c) => c.id === 'token-life')).toBeUndefined();
  });

  test('a token Zerodha rejects fails with its reason; unconfirmed or unreachable states only warn', async () => {
    const rejected = await runReadinessChecks(deps({ auth: async () => authState({ status: 'INVALID', message: 'Zerodha rejected the token.' }) }));
    expect(status(rejected, 'token')).toBe('FAIL');
    expect(detail(rejected, 'token')).toBe('Zerodha rejected the token.');
    const noReason = await runReadinessChecks(deps({ auth: async () => authState({ status: 'INVALID' }) }));
    expect(detail(noReason, 'token')).toContain('does not accept this token');

    const offline = await runReadinessChecks(deps({ auth: async () => authState({ status: 'UNREACHABLE', message: 'Network down.' }) }));
    expect(status(offline, 'token')).toBe('WARN');
    expect(detail(offline, 'token')).toBe('Network down.');
    const validating = await runReadinessChecks(deps({ auth: async () => authState({ status: 'VALIDATING' }) }));
    expect(status(validating, 'token')).toBe('WARN');
    expect(detail(validating, 'token')).toContain('not been confirmed');
    // The validity check still runs, because the token itself has not been ruled out
    expect(status(offline, 'token-life')).toBe('PASS');
  });

  test('token validity: lapsed fails, under two hours warns, unknown warns, otherwise hours left', async () => {
    const at = (iso: string) => deps({ now: () => new Date(iso) });

    const lapsed = await runReadinessChecks(at('2026-10-24T01:00:00Z')); // Saturday 06:30 IST
    expect(status(lapsed, 'token-life')).toBe('FAIL');
    expect(detail(lapsed, 'token-life')).toContain('06:00 IST');

    const soon = await runReadinessChecks(at('2026-10-23T23:45:00Z')); // Saturday 05:15 IST, 45 min left
    expect(status(soon, 'token-life')).toBe('WARN');
    expect(detail(soon, 'token-life')).toContain('45 min');

    const unknown = await runReadinessChecks(deps({ session: async () => session({ savedAt: undefined }) }));
    expect(status(unknown, 'token-life')).toBe('WARN');
    const noSession = await runReadinessChecks(deps({ session: async () => null }));
    expect(status(noSession, 'token-life')).toBe('WARN');
    const unreadable = await runReadinessChecks(deps({ session: async () => { throw new Error('keystore'); } }));
    expect(status(unreadable, 'token-life')).toBe('WARN');

    const plenty = await runReadinessChecks(deps());
    expect(status(plenty, 'token-life')).toBe('PASS');
    expect(detail(plenty, 'token-life')).toContain('19 h left');
  });

  test('live feed: streaming passes, expired token fails, connecting and other states warn', async () => {
    expect(status(await runReadinessChecks(deps()), 'feed')).toBe('PASS');

    const expired = await runReadinessChecks(deps({ feed: () => feed({ status: 'TOKEN_EXPIRED' }) }));
    expect(status(expired, 'feed')).toBe('FAIL');
    expect(detail(expired, 'feed')).toContain('Token expired');

    const connecting = await runReadinessChecks(deps({ feed: () => feed({ status: 'CONNECTING' }) }));
    expect(status(connecting, 'feed')).toBe('WARN');
    expect(detail(connecting, 'feed')).toContain('connecting');

    const errored = await runReadinessChecks(deps({ feed: () => feed({ status: 'ERROR', lastError: 'socket closed' }) }));
    expect(status(errored, 'feed')).toBe('WARN');
    expect(detail(errored, 'feed')).toContain('socket closed');
    expect(detail(await runReadinessChecks(deps({ feed: () => feed({ status: 'DISCONNECTED' }) })), 'feed')).toBe('Not streaming.');
  });

  test('a feed state that cannot be read warns instead of crashing the check', async () => {
    const checks = await runReadinessChecks(deps({ feed: () => { throw new Error('boom'); } }));
    expect(status(checks, 'feed')).toBe('WARN');
    expect(checks.length).toBeGreaterThan(5);
  });

  test('mode, kill switch, arming, strategies and monitoring are each reported on their own', async () => {
    const s = defaultExecutionSettings();
    s.mode = 'PAPER';
    s.killSwitch = true;
    const checks = await runReadinessChecks(deps({ loadSettings: async () => s, isArmed: () => false, backgroundMonitoring: async () => false }));
    expect(status(checks, 'mode')).toBe('WARN');
    expect(detail(checks, 'mode')).toContain('Paper');
    expect(status(checks, 'kill')).toBe('FAIL');
    expect(status(checks, 'strategies')).toBe('WARN');
    expect(status(checks, 'armed')).toBe('WARN');
    expect(status(checks, 'background')).toBe('WARN');
    const sum = summarizeReadiness(checks);
    expect(sum.ready).toBe(false);
    expect(sum.fails).toBe(1);
    expect(sum.warns).toBe(4);
  });

  test('mode OFF warns and enabled strategies are counted', async () => {
    const s = defaultExecutionSettings();
    s.strategies.NIFTY_BREAKOUT_180.enabled = true;
    s.strategies.OOBTST_NIFTY.enabled = true;
    const checks = await runReadinessChecks(deps({ loadSettings: async () => s }));
    expect(status(checks, 'mode')).toBe('WARN');
    expect(detail(checks, 'mode')).toContain('Off');
    expect(status(checks, 'strategies')).toBe('PASS');
    expect(detail(checks, 'strategies')).toBe('2 enabled.');
  });

  test('a held position without a stop-loss is a failure; protected ones pass', async () => {
    const p = (state: Position['state'], filledQty = 65) => ({ state, filledQty }) as Position;
    expect(status(await runReadinessChecks(deps({ activePositions: async () => [p('PROTECTED')] })), 'positions')).toBe('PASS');
    const bad = await runReadinessChecks(deps({ activePositions: async () => [p('PROTECTED'), p('OPEN_UNPROTECTED')] }));
    expect(status(bad, 'positions')).toBe('FAIL');
    expect(detail(bad, 'positions')).toContain('1 held position has no stop-loss');
    const two = await runReadinessChecks(deps({ activePositions: async () => [p('OPEN_UNPROTECTED'), p('OPEN_UNPROTECTED')] }));
    expect(detail(two, 'positions')).toContain('2 held positions have no stop-loss');
    // An unfilled entry holds nothing
    const none = await runReadinessChecks(deps({ activePositions: async () => [p('OPEN_UNPROTECTED', 0)] }));
    expect(status(none, 'positions')).toBe('PASS');
    expect(detail(none, 'positions')).toBe('None.');
  });

  test('outside order hours is a warning with the hours', async () => {
    const checks = await runReadinessChecks(deps({ now: () => new Date('2026-10-23T11:00:00Z') }));
    expect(status(checks, 'hours')).toBe('WARN');
    expect(detail(checks, 'hours')).toContain('09:15');
  });

  test('a non-trading day is a warning', async () => {
    const checks = await runReadinessChecks(deps({ isTradingDay: () => false }));
    expect(status(checks, 'hours')).toBe('WARN');
    expect(detail(checks, 'hours')).toContain('closed today');
  });

  test('settings that cannot be read fail instead of crashing the whole check', async () => {
    const checks = await runReadinessChecks(deps({ loadSettings: async () => { throw new Error('storage'); } }));
    expect(status(checks, 'settings')).toBe('FAIL');
    expect(checks.length).toBeGreaterThan(5);
  });

  test('the removed static-IP check is not reported', async () => {
    const ids = (await runReadinessChecks(deps())).map((c) => c.id);
    expect(ids).not.toContain('ip');
  });
});

describe('default connection lookup', () => {
  afterEach(() => jest.restoreAllMocks());

  const withoutAuth = () => {
    const d = deps();
    delete d.auth;
    return d;
  };

  test('with no state yet but a saved session, the token is validated with Zerodha', async () => {
    jest.spyOn(kiteAuth, 'getState').mockReturnValue(unconfigured());
    jest.spyOn(kiteVault, 'getSession').mockResolvedValue(session());
    const validate = jest.spyOn(kiteAuth, 'validate').mockResolvedValue(authState());
    const checks = await runReadinessChecks(withoutAuth());
    expect(validate).toHaveBeenCalledTimes(1);
    expect(status(checks, 'token')).toBe('PASS');
  });

  test('with nothing saved there is nothing to validate', async () => {
    jest.spyOn(kiteAuth, 'getState').mockReturnValue(unconfigured());
    jest.spyOn(kiteVault, 'getSession').mockResolvedValue(null);
    const validate = jest.spyOn(kiteAuth, 'validate');
    const checks = await runReadinessChecks({ ...withoutAuth(), session: async () => null });
    expect(validate).not.toHaveBeenCalled();
    expect(status(checks, 'token')).toBe('FAIL');
  });

  test('an already known state is reused without another call to Zerodha', async () => {
    jest.spyOn(kiteAuth, 'getState').mockReturnValue(authState({ status: 'EXPIRED' }));
    const validate = jest.spyOn(kiteAuth, 'validate');
    const checks = await runReadinessChecks(withoutAuth());
    expect(validate).not.toHaveBeenCalled();
    expect(status(checks, 'token')).toBe('FAIL');
  });
});

describe('execution report', () => {
  const order = (id: string, status: string, over: Partial<StoredOrder> = {}): StoredOrder =>
    ({ id, correlationId: id, status, strategyId: 'NIFTY_BREAKOUT_180', price: 181.8, quantity: 65, errorMessage: null, ...over }) as StoredOrder;
  const position = (id: string, over: Partial<Position> = {}): Position =>
    ({ id, strategyId: 'NIFTY_BREAKOUT_180', state: 'CLOSED', filledQty: 65, entryAvg: 180, pnl: null, ...over }) as Position;

  test('counts what happened to each signal and groups block reasons by their wording', async () => {
    const report = buildExecutionReport(
      [
        order('a', 'CONFIRMED'),
        order('b', 'PROPOSAL_EXPIRED'),
        order('c', 'PROPOSAL_DISMISSED'),
        order('d', 'CONFIRM_FAILED'),
        order('e', 'CONFIRM_UNCERTAIN'),
        order('f', 'PAPER_BLOCKED', { errorMessage: 'Daily limit of 3 orders reached.' }),
        order('g', 'PAPER_BLOCKED', { errorMessage: 'Daily limit of 5 orders reached.' }),
        order('h', 'PAPER_BLOCKED', { errorMessage: 'Kill switch is on.' }),
        order('t', 'CONFIRMED', { strategyId: 'MANUAL_TEST' }),
      ],
      []
    );
    expect(report).toMatchObject({ signals: 8, proposed: 5, sent: 1, missed: 1, dismissed: 1, failed: 1, uncertain: 1, blocked: 3 });
    expect(report.blockedReasons[0]).toEqual({ reason: 'Daily limit of # orders reached.', count: 2 });
  });

  test('fills are compared with the limit price, and closed trades add up', async () => {
    const report = buildExecutionReport(
      [order('p1', 'CONFIRMED'), order('p2', 'CONFIRMED', { price: 100 }), order('p3', 'CONFIRMED')],
      [
        position('p1', { entryAvg: 181, pnl: 500 }), // +(-0.8) vs 181.8
        position('p2', { entryAvg: 101, pnl: -200 }), // +1 vs 100
        position('p3', { state: 'PROTECTED', entryAvg: 180 }), // open
        position('t1', { strategyId: 'MANUAL_TEST', pnl: 99999 }),
        position('n1', { filledQty: 0, state: 'ENTRY_FAILED' }),
      ]
    );
    expect(report).toMatchObject({ filled: 3, open: 1, closed: 2, wins: 1, losses: 1, pnl: 300 });
    expect(report.avgFillVsLimit).toBe(-0.53); // mean of -0.8, +1 and -1.8, rounded to two places
  });

  test('an empty day reports zeros and no average', async () => {
    expect(buildExecutionReport([], [])).toMatchObject({ signals: 0, filled: 0, pnl: 0, avgFillVsLimit: null, blockedReasons: [] });
  });
});
