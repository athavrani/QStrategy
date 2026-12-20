import React from 'react';
import renderer, { act } from 'react-test-renderer';
import CookieManager from '@react-native-cookies/cookies';
import {
  KITE_WEB_LOGIN_URL,
  captureWebSession,
  isAllowedNavigation,
  isSignedInUrl,
  pickSession,
  readToken,
} from '../services/kite/KiteWebLogin';
import { KiteWebLoginModal, WEB_LOGIN_NOTICE } from '../components/settings/KiteWebLoginModal';
import { KiteConnectionCard } from '../components/settings/KiteConnectionCard';
import { kiteAuth } from '../services/kite/KiteAuthService';
import { kiteVault } from '../services/kite/KiteCredentialVault';
import * as gate from '../components/settings/biometricGate';

const textOf = (node: renderer.ReactTestInstance): string =>
  node.findAll((n) => (n.type as unknown) === 'Text').map((n) => n.children.join('')).join(' ');

// Obviously fake values only
const TOKEN = 'FAKE/enc+token==ABCDEFGHIJKLMNOP';

describe('navigation rules', () => {
  it('allows only https pages of kite.zerodha.com', () => {
    expect(isAllowedNavigation('https://kite.zerodha.com/')).toBe(true);
    expect(isAllowedNavigation('https://kite.zerodha.com/dashboard')).toBe(true);
    expect(isAllowedNavigation('https://kite.zerodha.com:443/connect/login?x=1')).toBe(true);
    expect(isAllowedNavigation('http://kite.zerodha.com/')).toBe(false);
    expect(isAllowedNavigation('https://zerodha.com/')).toBe(false);
    expect(isAllowedNavigation('https://evil.example/kite.zerodha.com')).toBe(false);
    expect(isAllowedNavigation('https://kite.zerodha.com.evil.example/')).toBe(false);
    expect(isAllowedNavigation('https://user@kite.zerodha.com@evil.example/')).toBe(false);
    expect(isAllowedNavigation('intent://scan#Intent;end')).toBe(false);
    expect(isAllowedNavigation('javascript:alert(1)')).toBe(false);
    expect(isAllowedNavigation('')).toBe(false);
  });

  it('recognises signed-in pages and not the login screen', () => {
    expect(isSignedInUrl('https://kite.zerodha.com/dashboard')).toBe(true);
    expect(isSignedInUrl('https://kite.zerodha.com/positions?tab=day')).toBe(true);
    expect(isSignedInUrl('https://kite.zerodha.com/')).toBe(false);
    expect(isSignedInUrl('https://kite.zerodha.com/?next=/dashboard')).toBe(false);
    expect(isSignedInUrl('https://kite.zerodha.com/dashboards')).toBe(false);
    expect(isSignedInUrl('https://evil.example/dashboard')).toBe(false);
  });
});

describe('reading the session from the cookie store', () => {
  it('accepts a token, decodes a percent-encoded one, and rejects anything else', () => {
    expect(readToken(TOKEN)).toBe(TOKEN);
    expect(readToken('FAKE%2Fenc%2Btoken%3D%3DABCDEFGHIJKLMNOP')).toBe(TOKEN);
    expect(readToken('short')).toBeNull();
    expect(readToken('has spaces in it 1234567890')).toBeNull();
    expect(readToken('<script>alert(1)</script>xxxxxxxx')).toBeNull();
    expect(readToken('%E0%A4%A')).toBeNull();
    expect(readToken(undefined)).toBeNull();
  });

  it('picks the token and a plausible user id', () => {
    expect(pickSession({ enctoken: { value: TOKEN }, user_id: { value: 'ab1234' } })).toEqual({ enctoken: TOKEN, userId: 'AB1234' });
    expect(pickSession({ enctoken: { value: TOKEN }, user_id: { value: 'not an id' } })).toEqual({ enctoken: TOKEN, userId: undefined });
    expect(pickSession({ user_id: { value: 'AB1234' } })).toBeNull();
    expect(pickSession(null)).toBeNull();
  });
});

describe('captureWebSession', () => {
  const make = (over: any = {}) => {
    const deps = {
      getCookies: jest.fn(async () => ({ enctoken: { value: TOKEN }, user_id: { value: 'AB1234' } })),
      clearCookies: jest.fn(async () => {}),
      connect: jest.fn(async () => ({ status: 'VALID' })),
      ...over,
    };
    return deps;
  };

  it('validates the session with Zerodha, saves it, then wipes the browser cookies', async () => {
    const deps = make();
    const r = await captureWebSession(deps);
    expect(r.ok).toBe(true);
    expect(deps.getCookies).toHaveBeenCalledWith('https://kite.zerodha.com');
    expect(deps.connect).toHaveBeenCalledWith(TOKEN, 'AB1234');
    expect(deps.clearCookies).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(r)).not.toContain(TOKEN);
  });

  it('does nothing until the user is signed in', async () => {
    const deps = make({ getCookies: jest.fn(async () => ({ kf_session: { value: 'x' } })) });
    expect(await captureWebSession(deps)).toMatchObject({ ok: false, notSignedIn: true });
    expect(deps.connect).not.toHaveBeenCalled();
    expect(deps.clearCookies).not.toHaveBeenCalled();
  });

  it('keeps the browser session when Zerodha does not accept the token, so the user can retry', async () => {
    const deps = make({ connect: jest.fn(async () => ({ status: 'EXPIRED', message: 'Invalid enctoken' })) });
    expect(await captureWebSession(deps)).toEqual({ ok: false, message: 'Invalid enctoken' });
    expect(deps.clearCookies).not.toHaveBeenCalled();
  });

  it('reports an unreadable cookie store, and survives a failing wipe', async () => {
    expect((await captureWebSession(make({ getCookies: jest.fn(async () => { throw new Error('native'); }) }))).ok).toBe(false);
    const deps = make({ clearCookies: jest.fn(async () => { throw new Error('native'); }) });
    expect((await captureWebSession(deps)).ok).toBe(true);
  });
});

describe('KiteWebLoginModal', () => {
  let tree!: renderer.ReactTestRenderer;
  const onClose = jest.fn();
  const onConnected = jest.fn();
  const web = () => tree.root.findByProps({ testID: 'kite-weblogin-webview' });
  const flush = () => act(async () => { await Promise.resolve(); await Promise.resolve(); });

  beforeEach(async () => {
    jest.clearAllMocks();
    (CookieManager.get as jest.Mock).mockResolvedValue({ enctoken: { value: TOKEN }, user_id: { value: 'AB1234' } });
    jest.spyOn(kiteAuth, 'connectWithEnctoken').mockResolvedValue({ status: 'VALID' } as any);
    await act(async () => {
      tree = renderer.create(<KiteWebLoginModal visible onClose={onClose} onConnected={onConnected} />);
    });
  });
  afterEach(async () => {
    await act(async () => { tree.unmount(); });
    jest.restoreAllMocks();
  });

  it('opens the Kite login in a private, restricted WebView with no injected script', () => {
    const p = web().props;
    expect(p.source).toEqual({ uri: KITE_WEB_LOGIN_URL });
    expect(p.incognito).toBe(true);
    expect(p.sharedCookiesEnabled).toBe(false);
    expect(p.thirdPartyCookiesEnabled).toBe(false);
    expect(p.setSupportMultipleWindows).toBe(false);
    expect(p.allowFileAccess).toBe(false);
    expect(p.mixedContentMode).toBe('never');
    expect(p.originWhitelist).toEqual(['https://kite.zerodha.com']);
    expect(p.injectedJavaScript).toBeUndefined();
    expect(p.injectedJavaScriptBeforeContentLoaded).toBeUndefined();
    expect(p.onMessage).toBeUndefined();
  });

  it('blocks navigation away from kite.zerodha.com', () => {
    expect(web().props.onShouldStartLoadWithRequest({ url: 'https://kite.zerodha.com/forgot' })).toBe(true);
    expect(web().props.onShouldStartLoadWithRequest({ url: 'https://evil.example/' })).toBe(false);
  });

  it('shows the unofficial notice', () => {
    expect(textOf(tree.root.findByProps({ testID: 'kite-weblogin-notice' }))).toBe(WEB_LOGIN_NOTICE);
  });

  it('does not read the cookies on the login screen, only once a signed-in page loads', async () => {
    await act(async () => { web().props.onNavigationStateChange({ url: 'https://kite.zerodha.com/' }); });
    await flush();
    expect(CookieManager.get).not.toHaveBeenCalled();

    await act(async () => { web().props.onNavigationStateChange({ url: 'https://kite.zerodha.com/dashboard' }); });
    await flush();
    expect(CookieManager.get).toHaveBeenCalledWith('https://kite.zerodha.com', false);
    expect(kiteAuth.connectWithEnctoken).toHaveBeenCalledWith(TOKEN, 'AB1234');
    expect(onConnected).toHaveBeenCalledTimes(1);
    expect(CookieManager.clearAll).toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('captures only once even if several signed-in pages load', async () => {
    await act(async () => {
      web().props.onNavigationStateChange({ url: 'https://kite.zerodha.com/dashboard' });
      web().props.onNavigationStateChange({ url: 'https://kite.zerodha.com/positions' });
    });
    await flush();
    expect(kiteAuth.connectWithEnctoken).toHaveBeenCalledTimes(1);
    expect(onConnected).toHaveBeenCalledTimes(1);
  });

  it('shows why a session was refused and stays open', async () => {
    (kiteAuth.connectWithEnctoken as jest.Mock).mockResolvedValue({ status: 'EXPIRED', message: 'Invalid enctoken' });
    await act(async () => { web().props.onNavigationStateChange({ url: 'https://kite.zerodha.com/dashboard' }); });
    await flush();
    expect(textOf(tree.root.findByProps({ testID: 'kite-weblogin-status' }))).toBe('Invalid enctoken');
    expect(onConnected).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('wipes the browser cookies when the user cancels', async () => {
    await act(async () => { await tree.root.findByProps({ testID: 'kite-weblogin-cancel' }).props.onPress(); });
    expect(CookieManager.clearAll).toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(kiteAuth.connectWithEnctoken).not.toHaveBeenCalled();
  });
});

describe('KiteConnectionCard: web login button', () => {
  let tree!: renderer.ReactTestRenderer;
  const byId = (id: string) => tree.root.findAllByProps({ testID: id });

  beforeEach(async () => {
    jest.spyOn(kiteVault, 'getSession').mockResolvedValue(null);
    jest.spyOn(kiteVault, 'getProvider').mockResolvedValue(null);
    jest.spyOn(kiteVault, 'getLoginConfig').mockResolvedValue(null);
    jest.spyOn(gate, 'confirmCredentialChange').mockResolvedValue(true);
    await act(async () => { tree = renderer.create(<KiteConnectionCard />); });
  });
  afterEach(async () => {
    await act(async () => { tree.unmount(); });
    jest.restoreAllMocks();
  });

  const modalVisible = () => tree.root.findByType(KiteWebLoginModal).props.visible;

  it('is offered in the unofficial mode only, behind the biometric gate', async () => {
    expect(byId('kite-weblogin-open').length).toBeGreaterThan(0);
    expect(modalVisible()).toBe(false);
    await act(async () => { await byId('kite-weblogin-open')[0].props.onPress(); });
    expect(gate.confirmCredentialChange).toHaveBeenCalledWith('Authenticate to log in to Zerodha');
    expect(modalVisible()).toBe(true);

    await act(async () => { tree.root.findByType(KiteWebLoginModal).props.onClose(); });
    await act(async () => { byId('kite-mode-ACCESS_TOKEN')[0].props.onPress(); });
    expect(byId('kite-weblogin-open')).toHaveLength(0);
  });

  it('does not open the browser when biometrics are refused', async () => {
    (gate.confirmCredentialChange as jest.Mock).mockResolvedValue(false);
    await act(async () => { await byId('kite-weblogin-open')[0].props.onPress(); });
    expect(modalVisible()).toBe(false);
    expect(byId('kite-message').length).toBeGreaterThan(0);
  });
});
