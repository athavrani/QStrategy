const { scan, scanText } = require('../../scripts/secret-scan');

// Obviously fake values, built at run time so the source itself holds nothing token-shaped.
const FAKE_LONG = 'FAKE'.repeat(12);

describe('secret scan gate', () => {
  test('no new secret-like values outside the tracked known issues', () => {
    const { unexpected } = scan();
    expect(unexpected).toEqual([]);
  });

  test('the repository has no secret-like values at all (strict)', () => {
    const { findings } = scan();
    expect(findings).toEqual([]);
  });

  test('detects JWTs, private keys and literal signing passwords', () => {
    const jwt = ['eyJ0eXAiOiJKV1QiLCJhbGciOiJIUzUxMiJ9', 'eyJ1c2VyUmVnaW9uIjoiUjEiLCJpc3MiOiJkaGFu', 'abcdefghijklmnopqrstuvwx'].join('.');
    expect(scanText('a.ts', `const t = '${jwt}';`)).toEqual([{ file: 'a.ts', line: 1, rule: 'jwt' }]);
    expect(scanText('k.ts', '-----BEGIN PRIVATE KEY-----')).toHaveLength(1);
    expect(scanText('b.gradle', "storePassword 'hunter2hunter2'")).toEqual([
      { file: 'b.gradle', line: 1, rule: 'gradle-signing-password' },
    ]);
  });

  test('detects Kite credentials assigned in source', () => {
    const rules = (line: string) => scanText('a.ts', line).map((f: { rule: string }) => f.rule);
    expect(rules(`const enctoken = '${FAKE_LONG}';`)).toContain('kite-credential-assignment');
    expect(rules(`access_token: "${FAKE_LONG}"`)).toContain('kite-credential-assignment');
    expect(rules(`const apiKey = '${FAKE_LONG}';`)).toContain('kite-credential-assignment');
    expect(rules(`api_secret = "${FAKE_LONG}"`)).toContain('kite-credential-assignment');
    expect(rules(`const url = 'wss://ws.zerodha.com/?user_id=AB1234&enctoken=${FAKE_LONG}';`)).toContain('kite-token-in-url');
    expect(rules(`headers: { Authorization: 'enctoken ${FAKE_LONG}' }`)).toContain('kite-authorization-header');
  });

  test('ignores Kite credentials that are only read from variables or are short placeholders', () => {
    expect(scanText('a.ts', 'const url = `wss://ws.zerodha.com/?enctoken=${enc(session.enctoken)}`;')).toEqual([]);
    expect(scanText('a.ts', 'Authorization: `enctoken ${session.enctoken ?? ""}`,')).toEqual([]);
    expect(scanText('a.ts', "api_key: 'kitefront',")).toEqual([]);
    expect(scanText('a.ts', "const [apiKey, setApiKey] = useState('');")).toEqual([]);
    expect(scanText('a.ts', 'placeholder="access_token"')).toEqual([]);
  });

  test('ignores the public debug keystore password and env-driven values', () => {
    expect(scanText('b.gradle', "storePassword 'android'")).toEqual([]);
    expect(scanText('b.gradle', 'storePassword System.getenv("KS_PASS")')).toEqual([]);
    expect(scanText('a.ts', 'const x = "not a token";')).toEqual([]);
  });
});
