jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock')
);


jest.mock('react-native-background-actions', () => {
  let running = false;
  return {
    __esModule: true,
    default: {
      isRunning: () => running,
      start: jest.fn(async () => {
        running = true;
      }),
      stop: jest.fn(async () => {
        running = false;
      }),
    },
  };
});

// Native pieces of the in-app Zerodha login; the real modules need a device
jest.mock('@react-native-cookies/cookies', () => ({
  __esModule: true,
  default: { get: jest.fn(async () => ({})), clearAll: jest.fn(async () => true) },
}));
jest.mock('react-native-webview', () => {
  const React = require('react');
  const { View } = require('react-native');
  return { __esModule: true, WebView: (props) => React.createElement(View, { testID: props.testID, ...props }) };
});
