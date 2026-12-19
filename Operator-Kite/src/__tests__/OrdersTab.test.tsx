import React from 'react';
import renderer, { act } from 'react-test-renderer';
import { Text } from 'react-native';
import { AppNavigator } from '../navigation/AppNavigator';
import { OrdersScreen } from '../screens/OrdersScreen';
import { kiteVault } from '../services/kite/KiteCredentialVault';

jest.mock('../components/common/FirstRunOnboarding', () => ({ FirstRunOnboarding: () => null }));

const textOf = (node: renderer.ReactTestInstance) => {
  const c = node.props.children;
  return Array.isArray(c) ? c.join('') : String(c ?? '');
};

describe('Orders tab', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.spyOn(kiteVault, 'getSession').mockResolvedValue(null); // no Zerodha token saved
  });
  afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  test('sits between Journal and Settings in the tab bar', () => {
    let tree!: renderer.ReactTestRenderer;
    act(() => {
      tree = renderer.create(<AppNavigator />);
    });
    const labels = tree.root.findAllByType(Text).map(textOf);
    // The tab bar renders last; the connection banner can also carry a "Settings" button, so match the last label.
    const journal = labels.lastIndexOf('Journal');
    const orders = labels.lastIndexOf('Orders');
    const settings = labels.lastIndexOf('Settings');
    expect(journal).toBeGreaterThan(-1);
    expect(orders).toBeGreaterThan(journal);
    expect(settings).toBeGreaterThan(orders);
    act(() => tree.unmount());
  });

  test('shows the empty state and a shortcut to Settings', () => {
    const onOpen = jest.fn();
    let tree!: renderer.ReactTestRenderer;
    act(() => {
      tree = renderer.create(<OrdersScreen onOpenSettings={onOpen} />);
    });
    expect(tree.root.findByProps({ testID: 'orders-empty' })).toBeTruthy();
    act(() => tree.root.findByProps({ testID: 'orders-open-settings' }).props.onPress());
    expect(onOpen).toHaveBeenCalled();
    act(() => tree.unmount());
  });
});
