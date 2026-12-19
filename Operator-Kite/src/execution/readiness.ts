import { kiteVault, type KiteSession, type StreamerTelemetry } from '../services/kite/KiteCredentialVault';
import { kiteAuth, type KiteAuthState } from '../services/kite/KiteAuthService';
import { kiteFeedSocket } from '../services/kite/KiteFeedSocket';
import { isBackgroundMonitorEnabled } from '../services/backgroundMonitorService';
import { positionRepository, type Position } from '../services/PositionRepository';
import { tradingCalendarService } from '../services/TradingCalendarService';
import { loadExecutionSettings } from './executionSettings';
import { isLiveArmed } from './liveArm';
import { marketHoursBlock } from './orderMapping';
import { kiteTokenSecondsLeft } from './tokenLife';
import type { ExecutionSettings } from './types';

export type CheckStatus = 'PASS' | 'WARN' | 'FAIL';

export interface ReadinessCheck {
  id: string;
  label: string;
  status: CheckStatus;
  detail: string;
}

export interface ReadinessDeps {
  loadSettings: () => Promise<ExecutionSettings>;
  /** Connection state of the saved Zerodha token; may validate it against Zerodha when that has not happened yet. */
  auth: () => Promise<KiteAuthState>;
  session: () => Promise<KiteSession | null>;
  feed: () => StreamerTelemetry;
  isArmed: () => boolean;
  backgroundMonitoring: () => Promise<boolean>;
  activePositions: () => Promise<Position[]>;
  now: () => Date;
  isTradingDay: (d: Date) => boolean;
}

const defaults = (): ReadinessDeps => ({
  loadSettings: loadExecutionSettings,
  auth: async () => {
    const state = kiteAuth.getState();
    if (state.status !== 'UNCONFIGURED') return state;
    return (await kiteVault.getSession()) ? kiteAuth.validate() : state;
  },
  session: () => kiteVault.getSession(),
  feed: () => kiteFeedSocket.getTelemetry(),
  isArmed: () => isLiveArmed(),
  backgroundMonitoring: isBackgroundMonitorEnabled,
  activePositions: () => positionRepository.loadActive(),
  now: () => new Date(),
  isTradingDay: (d) => tradingCalendarService.isTradingDay(d),
});

const minutes = (s: number) => Math.round(s / 60);

/** Everything worth checking before the first signal of the day. Each check fails on its own and never throws. */
export async function runReadinessChecks(overrides: Partial<ReadinessDeps> = {}): Promise<ReadinessCheck[]> {
  const d = { ...defaults(), ...overrides };
  const checks: ReadinessCheck[] = [];
  const add = (id: string, label: string, status: CheckStatus, detail: string) => checks.push({ id, label, status, detail });
  const safe = async <T>(fn: () => Promise<T>, fallback: T): Promise<T> => {
    try {
      return await fn();
    } catch {
      return fallback;
    }
  };

  const auth = await safe<KiteAuthState | null>(d.auth, null);
  const session = await safe(d.session, null);
  if (!auth || auth.status === 'UNCONFIGURED') {
    add('token', 'Zerodha token', 'FAIL', 'No Zerodha token is saved. Paste one in Settings.');
  } else if (auth.status === 'VALID') {
    const who = auth.userId ? ` as ${auth.userId}` : '';
    const how = auth.mode === 'ACCESS_TOKEN' ? 'Kite Connect access token' : 'web-session token (not an official API)';
    add('token', 'Zerodha token', 'PASS', `Connected${who} with a ${how}.`);
  } else if (auth.status === 'EXPIRED') {
    add('token', 'Zerodha token', 'FAIL', 'Token expired: paste a fresh one in Settings.');
  } else if (auth.status === 'INVALID') {
    add('token', 'Zerodha token', 'FAIL', auth.message ?? 'Zerodha does not accept this token.');
  } else {
    add('token', 'Zerodha token', 'WARN', auth.message ?? 'The token has not been confirmed with Zerodha yet.');
  }

  if (auth && auth.status !== 'UNCONFIGURED' && auth.status !== 'EXPIRED') {
    const left = kiteTokenSecondsLeft(session?.savedAt, d.now().getTime());
    if (left === null) add('token-life', 'Token validity', 'WARN', 'Could not read when the token ends.');
    else if (left <= 0) add('token-life', 'Token validity', 'FAIL', 'The token is from before 06:00 IST today and has expired. Paste a fresh one.');
    else if (left < 2 * 3600) add('token-life', 'Token validity', 'WARN', `The token ends in about ${minutes(left)} min (06:00 IST).`);
    else add('token-life', 'Token validity', 'PASS', `About ${Math.round(left / 3600)} h left (ends 06:00 IST).`);
  }

  const feed = await safe<StreamerTelemetry | null>(async () => d.feed(), null);
  if (!feed) add('feed', 'Live feed', 'WARN', 'The feed state could not be read.');
  else if (feed.status === 'STREAMING') add('feed', 'Live feed', 'PASS', 'Streaming.');
  else if (feed.status === 'TOKEN_EXPIRED') add('feed', 'Live feed', 'FAIL', 'Token expired: paste a fresh one in Settings.');
  else if (feed.status === 'CONNECTING') add('feed', 'Live feed', 'WARN', 'Still connecting.');
  else add('feed', 'Live feed', 'WARN', `Not streaming${feed.lastError ? `: ${feed.lastError}` : '.'}`);

  const settings = await safe(d.loadSettings, null);
  if (!settings) {
    add('settings', 'Execution settings', 'FAIL', 'Settings could not be read.');
  } else {
    add(
      'mode',
      'Mode',
      settings.mode === 'CONFIRM' ? 'PASS' : 'WARN',
      settings.mode === 'CONFIRM' ? 'Confirm: live orders are sent only after you confirm them.' : settings.mode === 'PAPER' ? 'Paper: orders are recorded but not sent.' : 'Off: signals are ignored.'
    );
    add('kill', 'Kill switch', settings.killSwitch ? 'FAIL' : 'PASS', settings.killSwitch ? 'The kill switch is on, so every signal is blocked.' : 'Off.');
    const enabled = Object.values(settings.strategies).filter((s) => s.enabled).length;
    add('strategies', 'Strategies', enabled > 0 ? 'PASS' : 'WARN', enabled > 0 ? `${enabled} enabled.` : 'No strategy is enabled, so no signal can become an order.');
  }

  add('armed', 'Live trading armed', d.isArmed() ? 'PASS' : 'WARN', d.isArmed() ? 'Armed until 15:30 IST.' : 'Not armed. Live orders are refused until you arm it.');

  const bg = await safe(d.backgroundMonitoring, false);
  add('background', 'Background monitoring', bg ? 'PASS' : 'WARN', bg ? 'On, so the app keeps running when minimised.' : 'Off. The app may be stopped in the background and stop-losses would not be placed.');

  const positions = await safe(d.activePositions, [] as Position[]);
  const held = positions.filter((p) => p.filledQty > 0 && (p.state === 'PROTECTED' || p.state === 'OPEN_UNPROTECTED' || p.state === 'CLOSING'));
  const unprotected = held.filter((p) => p.state === 'OPEN_UNPROTECTED');
  if (unprotected.length > 0) add('positions', 'Open positions', 'FAIL', `${unprotected.length} held position${unprotected.length === 1 ? ' has' : 's have'} no stop-loss.`);
  else if (held.length > 0) add('positions', 'Open positions', 'PASS', `${held.length} held, all with a stop-loss.`);
  else add('positions', 'Open positions', 'PASS', 'None.');

  const closed = marketHoursBlock(d.now(), d.isTradingDay);
  add('hours', 'Order hours', closed ? 'WARN' : 'PASS', closed ?? 'Open (09:15 to 15:25 IST).');

  return checks;
}

export function summarizeReadiness(checks: ReadinessCheck[]): { fails: number; warns: number; ready: boolean } {
  const fails = checks.filter((c) => c.status === 'FAIL').length;
  const warns = checks.filter((c) => c.status === 'WARN').length;
  return { fails, warns, ready: fails === 0 && warns === 0 };
}
