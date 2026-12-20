import React from 'react';
import renderer, { act } from 'react-test-renderer';
import { KiteConnectionCard, OFFICIAL_SIGNIN_NOTE } from '../components/settings/KiteConnectionCard';
import { kiteVault } from '../services/kite/KiteCredentialVault';
import { kiteOfficialLogin } from '../services/kite/KiteOfficialLogin';
import * as gate from '../components/settings/biometricGate';

const flush = async () => {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
};

const textOf = (node: renderer.ReactTestInstance): string =>
  node.findAll((n) => (n.type as unknown) === 'Text').map((n) => n.children.join('')).join(' | ');

describe('KiteConnectionCard: official sign-in', () => {
  let tree!: renderer.ReactTestRenderer;

  const byId = (id: string) => tree.root.findByProps({ testID: id });
  const maybe = (id: string) => tree.root.findAllByProps({ testID: id }).filter((n) => typeof n.type === 'string');

  beforeEach(async () => {
    jest.spyOn(kiteVault, 'getSession').mockResolvedValue(null);
    jest.spyOn(kiteVault, 'getProvider').mockResolvedValue(null);
    jest.spyOn(kiteVault, 'getLoginConfig').mockResolvedValue({ apiKey: 'abc12345xyz', backendUrl: 'https://tokens.example.test' });
    jest.spyOn(gate, 'confirmCredentialChange').mockResolvedValue(true);
    await act(async () => {
      tree = renderer.create(<KiteConnectionCard />);
    });
    await flush();
  });

  afterEach(async () => {
    await act(async () => {
      tree.unmount();
    });
    jest.restoreAllMocks();
  });

  const switchToOfficial = async () => {
    await act(async () => {
      byId('kite-mode-ACCESS_TOKEN').props.onPress();
    });
  };

  it('offers the sign-in only in the official mode and never shows the web-session warning', async () => {
    expect(maybe('kite-official-signin')).toHaveLength(0);
    expect(maybe('kite-warning')).toHaveLength(0);
    await switchToOfficial();
    expect(maybe('kite-official-signin')).toHaveLength(1);
    expect(maybe('kite-warning')).toHaveLength(0);
    expect(textOf(byId('kite-official-signin'))).toContain(OFFICIAL_SIGNIN_NOTE.slice(0, 40));
  });

  it('shows the saved api_key and token service, and the redirect URL to register', async () => {
    await switchToOfficial();
    await flush();
    expect(byId('kite-login-apikey').props.value).toBe('abc12345xyz');
    expect(byId('kite-login-backend').props.value).toBe('https://tokens.example.test');
    expect(textOf(byId('kite-login-callback'))).toContain('https://tokens.example.test/callback');
  });

  it('saves the settings, asks for biometrics, then starts the sign-in', async () => {
    const save = jest.spyOn(kiteOfficialLogin, 'saveConfig').mockResolvedValue({ ok: true, message: 'Saved.' });
    const start = jest.spyOn(kiteOfficialLogin, 'start').mockResolvedValue({ phase: 'WAITING', message: 'x' });
    await switchToOfficial();
    await flush();
    await act(async () => {
      await byId('kite-login-start').props.onPress();
    });
    expect(save).toHaveBeenCalledWith({ apiKey: 'abc12345xyz', backendUrl: 'https://tokens.example.test' });
    expect(gate.confirmCredentialChange).toHaveBeenCalledWith('Authenticate to sign in with Zerodha');
    expect(start).toHaveBeenCalledTimes(1);
  });

  it('does not start when the settings are invalid or biometrics are refused', async () => {
    const start = jest.spyOn(kiteOfficialLogin, 'start').mockResolvedValue({ phase: 'WAITING', message: null });
    await switchToOfficial();
    await flush();

    jest.spyOn(kiteOfficialLogin, 'saveConfig').mockResolvedValue({ ok: false, message: 'The api_key looks wrong.' });
    await act(async () => {
      await byId('kite-login-start').props.onPress();
    });
    expect(textOf(byId('kite-login-message'))).toContain('api_key looks wrong');

    jest.spyOn(kiteOfficialLogin, 'saveConfig').mockResolvedValue({ ok: true, message: 'Saved.' });
    (gate.confirmCredentialChange as jest.Mock).mockResolvedValue(false);
    await act(async () => {
      await byId('kite-login-start').props.onPress();
    });
    expect(textOf(byId('kite-login-message'))).toContain('Biometric');
    expect(start).not.toHaveBeenCalled();
  });

  it('shows the progress of a running sign-in and disables the button while waiting', async () => {
    await switchToOfficial();
    await flush();
    await act(async () => {
      (kiteOfficialLogin as any).set('WAITING', 'Log in on the Zerodha page, then you will be brought back here.');
    });
    expect(byId('kite-login-start').props.disabled).toBe(true);
    expect(textOf(byId('kite-login-message'))).toContain('Log in on the Zerodha page');

    await act(async () => {
      (kiteOfficialLogin as any).set('ERROR', 'The sign-in expired or was already used. Start it again.');
    });
    expect(byId('kite-login-start').props.disabled).toBe(false);
    await act(async () => {
      (kiteOfficialLogin as any).set('IDLE', null);
    });
  });
});
