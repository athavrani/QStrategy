import React from 'react';
import renderer, { act } from 'react-test-renderer';
import { Text, TouchableOpacity } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import {
  FirstRunOnboarding,
  shouldShowOnboarding,
  ONBOARDING_DISMISSED_KEY,
} from '../components/common/FirstRunOnboarding';
import { kiteVault, type KiteSession } from '../services/kite/KiteCredentialVault';

// Mounting the modal is slow when the suite runs in parallel under coverage
jest.setTimeout(25000);

describe('shouldShowOnboarding', () => {
  test('shows only without credentials and without a prior dismissal', () => {
    expect(shouldShowOnboarding(false, false)).toBe(true);
    expect(shouldShowOnboarding(true, false)).toBe(false);
    expect(shouldShowOnboarding(false, true)).toBe(false);
    expect(shouldShowOnboarding(true, true)).toBe(false);
  });
});

describe('FirstRunOnboarding', () => {
  beforeEach(async () => {
    await AsyncStorage.clear();
    jest.restoreAllMocks();
  });

  const mount = async (onOpenSettings = jest.fn()) => {
    let tree!: renderer.ReactTestRenderer;
    await act(async () => {
      tree = renderer.create(<FirstRunOnboarding onOpenSettings={onOpenSettings} />);
    });
    return { tree, onOpenSettings };
  };
  const texts = (tree: renderer.ReactTestRenderer) => tree.root.findAllByType(Text).map((t) => String(t.props.children));
  const press = async (tree: renderer.ReactTestRenderer, index: number) => {
    await act(async () => {
      tree.root.findAllByType(TouchableOpacity)[index].props.onPress();
    });
  };

  test('prompts when no credentials are stored and opens Settings', async () => {
    jest.spyOn(kiteVault, 'getSession').mockResolvedValue(null);
    const { tree, onOpenSettings } = await mount();

    expect(texts(tree)).toContain('Connect your Zerodha account');
    await press(tree, 1);
    expect(onOpenSettings).toHaveBeenCalledTimes(1);
    expect(tree.toJSON()).toBeNull();
    expect(await AsyncStorage.getItem(ONBOARDING_DISMISSED_KEY)).toBeNull();
  });

  test('"Not now" hides the prompt and remembers the choice', async () => {
    jest.spyOn(kiteVault, 'getSession').mockResolvedValue(null);
    const { tree } = await mount();

    await press(tree, 0);
    expect(tree.toJSON()).toBeNull();
    expect(await AsyncStorage.getItem(ONBOARDING_DISMISSED_KEY)).toBe('true');

    const second = await mount();
    expect(second.tree.toJSON()).toBeNull();
  });

  test('stays hidden when credentials already exist', async () => {
    const session: KiteSession = { mode: 'ENCTOKEN', enctoken: 'fake-enctoken-for-tests', userId: 'AB1234', savedAt: Date.now() };
    jest.spyOn(kiteVault, 'getSession').mockResolvedValue(session);
    const { tree } = await mount();
    expect(tree.toJSON()).toBeNull();
  });
});
