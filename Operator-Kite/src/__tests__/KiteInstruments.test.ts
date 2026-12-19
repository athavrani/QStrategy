import {
  KiteInstrumentService,
  parseInstrumentsCsv,
  selectCore,
  splitCsvLine,
} from '../services/kite/KiteInstrumentService';

const HEADER =
  'instrument_token,exchange_token,tradingsymbol,name,last_price,expiry,strike,tick_size,lot_size,instrument_type,segment,exchange';

// Rows follow the format of the live list: quoted names, weekly expiries, index rows with segment INDICES.
const ROWS = [
  '256265,1001,NIFTY 50,,0,,0,0,0,EQ,INDICES,NSE',
  '260105,1016,NIFTY BANK,,0,,0,0,0,EQ,INDICES,NSE',
  '257801,1007,NIFTY FIN SERVICE,,0,,0,0,0,EQ,INDICES,NSE',
  '265,1,SENSEX,,0,,0,0,0,EQ,INDICES,BSE',
  '408065,1594,INFY,"INFOSYS",0,,,0.05,1,EQ,NSE,NSE',
  '738561,2885,RELIANCE,"RELIANCE INDUSTRIES",0,,,0.05,1,EQ,NSE,NSE',
  '15018498,58666,NIFTY26D2225750CE,"NIFTY",0,2026-12-22,25750,0.05,65,CE,NFO-OPT,NFO',
  '15018754,58667,NIFTY26D2225750PE,"NIFTY",0,2026-12-22,25750,0.05,65,PE,NFO-OPT,NFO',
  '15019010,58668,NIFTY26D2225800CE,"NIFTY",0,2026-12-22,25800,0.05,65,CE,NFO-OPT,NFO',
  '15020000,58700,NIFTY26D2925750CE,"NIFTY",0,2026-12-29,25750,0.05,65,CE,NFO-OPT,NFO',
  '15021000,58800,NIFTY26JAN25750CE,"NIFTY",0,2027-01-05,25750,0.05,65,CE,NFO-OPT,NFO',
  '15022000,58900,NIFTY26JAN12FUT,"NIFTY",0,2027-01-12,,0.05,65,FUT,NFO-FUT,NFO',
  '15023000,58950,NIFTY26FEB25750CE,"NIFTY",0,2027-02-02,25750,0.05,65,CE,NFO-OPT,NFO',
  '15024000,58960,NIFTY26OLD25750CE,"NIFTY",0,2026-12-01,25750,0.05,65,CE,NFO-OPT,NFO',
  '211381509,825709,SENSEX26D2483700CE,"SENSEX",0,2026-12-24,83700,0.05,20,CE,BFO-OPT,BFO',
  '211381765,825710,SENSEX26D2483700PE,"SENSEX",0,2026-12-24,83700,0.05,20,PE,BFO-OPT,BFO',
  '999,1,CRUDEOIL26DECFUT,"CRUDEOIL",0,2026-12-18,,1,100,FUT,MCX-FUT,MCX',
  '888,1,USDINR26DECFUT,"USDINR",0,2026-12-29,,0.0025,1000,FUT,CDS-FUT,CDS',
  'abc,1,BROKEN,"X",0,,,0.05,1,EQ,NSE,NSE',
  '77,2',
];
const CSV = [HEADER, ...ROWS].join('\n');

// Sunday 20 Dec 2026, 01:06 IST
const NOW = Date.UTC(2026, 11, 19, 19, 36, 0);

const mem = () => {
  const store = new Map<string, string>();
  return {
    store,
    getItem: async (k: string) => store.get(k) ?? null,
    setItem: async (k: string, v: string) => {
      store.set(k, v);
    },
  };
};

const csvFetch = (text = CSV, ok = true) => jest.fn(async () => ({ ok, status: ok ? 200 : 500, text: async () => text }));

describe('CSV parsing', () => {
  it('splits quoted fields, commas inside quotes and escaped quotes', () => {
    expect(splitCsvLine('1,"A, B",x')).toEqual(['1', 'A, B', 'x']);
    expect(splitCsvLine('1,"say ""hi""",")"')).toEqual(['1', 'say "hi"', ')']);
    expect(splitCsvLine('a,,b')).toEqual(['a', '', 'b']);
  });

  it('parses instruments, keeps the supported exchanges and counts damaged rows', () => {
    const { instruments, skipped } = parseInstrumentsCsv(CSV);
    expect(skipped).toBe(2); // BROKEN (non-numeric token) and the short row
    expect(instruments.some((i) => i.exchange === 'MCX' || i.exchange === 'CDS')).toBe(false);
    const opt = instruments.find((i) => i.tradingSymbol === 'NIFTY26D2225750CE')!;
    expect(opt).toEqual({
      token: 15018498,
      exchangeToken: 58666,
      tradingSymbol: 'NIFTY26D2225750CE',
      name: 'NIFTY',
      lastPrice: 0,
      expiry: '2026-12-22',
      strike: 25750,
      tickSize: 0.05,
      lotSize: 65,
      type: 'CE',
      segment: 'NFO-OPT',
      exchange: 'NFO',
    });
    expect(instruments.find((i) => i.tradingSymbol === 'INFY')).toMatchObject({ strike: null, expiry: null, name: 'INFOSYS' });
  });

  it('returns nothing for an empty file or one with the wrong header', () => {
    expect(parseInstrumentsCsv('').instruments).toEqual([]);
    expect(parseInstrumentsCsv('a,b,c\n1,2,3').instruments).toEqual([]);
  });

  it('applies a keep filter', () => {
    expect(parseInstrumentsCsv(CSV, { keep: (i) => i.type === 'FUT' }).instruments.map((i) => i.tradingSymbol)).toEqual(['NIFTY26JAN12FUT']);
  });
});

describe('core selection', () => {
  it('keeps indices, cash equities and the three nearest option expiries per underlying', () => {
    const core = selectCore(parseInstrumentsCsv(CSV).instruments, '2026-12-20', new Set(['INFY', 'RELIANCE'])).map((i) => i.tradingSymbol);
    expect(core).toEqual(expect.arrayContaining(['NIFTY 50', 'SENSEX', 'INFY', 'RELIANCE', 'NIFTY26D2225750CE', 'NIFTY26D2925750CE', 'NIFTY26JAN25750CE', 'SENSEX26D2483700CE']));
    expect(core).not.toContain('NIFTY26OLD25750CE'); // already expired
    expect(core).not.toContain('NIFTY26FEB25750CE'); // fourth upcoming expiry
    expect(core).not.toContain('NIFTY26JAN12FUT'); // futures only for the nearest expiries
  });
});

describe('KiteInstrumentService', () => {
  const make = (fetchImpl = csvFetch(), storage = mem()) => ({ svc: new KiteInstrumentService({ fetchImpl, storage, now: () => NOW, equityUniverse: ['INFY', 'RELIANCE'] }), fetchImpl, storage });

  it('downloads without credentials, then serves the core set and caches it for the day', async () => {
    const { svc, fetchImpl, storage } = make();
    expect(await svc.ensureLoaded()).toBe(true);
    const [url, init] = fetchImpl.mock.calls[0] as any[];
    expect(url).toBe('https://api.kite.trade/instruments');
    expect(init.headers.Authorization).toBeUndefined();
    expect(svc.isLoaded()).toBe(true);
    expect(svc.isFullListLoaded()).toBe(false);
    expect(storage.store.has('kite_instruments_core_v2')).toBe(true);

    const second = new KiteInstrumentService({ fetchImpl: csvFetch(), storage, now: () => NOW, equityUniverse: ['INFY', 'RELIANCE'] });
    expect(await second.ensureLoaded()).toBe(true);
    expect(second.getByToken(408065)?.tradingSymbol).toBe('INFY');
  });

  it('shares one download between concurrent callers', async () => {
    const { svc, fetchImpl } = make();
    await Promise.all([svc.ensureLoaded(), svc.ensureLoaded()]);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('ignores a cache from an earlier day and fails cleanly when the download fails', async () => {
    const storage = mem();
    storage.store.set('kite_instruments_core_v2', JSON.stringify({ date: '2026-12-18', rows: [[1, 1, 'OLD', '', 0, null, null, 0.05, 1, 'EQ', 'NSE', 'NSE']] }));
    const fail = new KiteInstrumentService({ fetchImpl: csvFetch('', false), storage, now: () => NOW });
    expect(await fail.ensureLoaded()).toBe(false);
    expect(fail.getByToken(1)).toBeUndefined();

    const net = new KiteInstrumentService({ fetchImpl: jest.fn(async () => { throw new Error('offline'); }), storage: mem(), now: () => NOW });
    expect(await net.ensureLoaded()).toBe(false);
  });

  it('survives a damaged cache by downloading again', async () => {
    const storage = mem();
    storage.store.set('kite_instruments_core_v2', '{not json');
    const { svc } = make(csvFetch(), storage);
    expect(await svc.ensureLoaded()).toBe(true);
  });

  it('maps tokens to symbols and back', async () => {
    const { svc } = make();
    await svc.ensureLoaded();
    expect(svc.getByToken(738561)?.tradingSymbol).toBe('RELIANCE');
    expect(svc.getBySymbol('NSE', 'INFY')?.token).toBe(408065);
    expect(svc.symbolKeyOf(15018498)).toBe('NFO:NIFTY26D2225750CE');
    expect(svc.symbolKeyOf(1)).toBeUndefined();
    expect(svc.equityToken('reliance')).toBe(738561);
    expect(svc.equityToken('NIFTY 50')).toBe(256265); // type EQ in the list, as the live data shows
    expect(svc.equityToken('NOPE')).toBeUndefined();
  });

  it('resolves index tokens from the list and falls back to the documented ones before it loads', async () => {
    const { svc } = make();
    expect(svc.indexToken('NIFTY')).toBe(256265);
    expect(svc.indexToken('BANKNIFTY')).toBe(260105);
    expect(svc.indexToken('FINNIFTY')).toBeUndefined(); // no documented fallback; needs the list
    await svc.ensureLoaded();
    expect(svc.indexToken('FINNIFTY')).toBe(257801);
    expect(svc.indexToken('SENSEX')).toBe(265);
    expect(svc.indexToken('UNKNOWN')).toBeUndefined();
  });

  it('searches by symbol and name, best match first, and needs two characters', async () => {
    const { svc } = make();
    await svc.ensureLoaded();
    expect(svc.search('INFY')[0].tradingSymbol).toBe('INFY');
    expect(svc.search('infosys')[0].tradingSymbol).toBe('INFY');
    expect(svc.search('reli').map((i) => i.tradingSymbol)).toContain('RELIANCE');
    expect(svc.search('NIFTY26D22')[0].tradingSymbol.startsWith('NIFTY26D22')).toBe(true);
    expect(svc.search('N')).toEqual([]);
    expect(svc.search('zzzzzz')).toEqual([]);
  });

  it('lists upcoming expiries only and builds a chain sorted by strike', async () => {
    const { svc } = make();
    await svc.ensureLoaded();
    expect(svc.getExpiries('NIFTY')).toEqual(['2026-12-22', '2026-12-29', '2027-01-05']);
    expect(svc.getExpiries('SENSEX')).toEqual(['2026-12-24']);
    expect(svc.getExpiries('NOPE')).toEqual([]);

    const chain = svc.getChain('NIFTY', '2026-12-22');
    expect(chain.map((r) => r.strike)).toEqual([25750, 25800]);
    expect(chain[0].ce?.tradingSymbol).toBe('NIFTY26D2225750CE');
    expect(chain[0].pe?.tradingSymbol).toBe('NIFTY26D2225750PE');
    expect(chain[1].pe).toBeUndefined();
    expect(svc.lotSizeOf('NIFTY', '2026-12-22')).toBe(65);
    expect(svc.lotSizeOf('SENSEX', '2026-12-24')).toBe(20);
    expect(svc.getChain('NIFTY', '2099-01-01')).toEqual([]);
  });

  it('loads the full list for lookup beyond the core set', async () => {
    const { svc } = make();
    await svc.ensureLoaded();
    expect(svc.getBySymbol('NFO', 'NIFTY26FEB25750CE')).toBeUndefined();
    expect(await svc.loadFullList()).toBe(true);
    expect(svc.isFullListLoaded()).toBe(true);
    expect(svc.getBySymbol('NFO', 'NIFTY26FEB25750CE')?.token).toBe(15023000);
    expect(svc.getBySymbol('MCX', 'CRUDEOIL26DECFUT')).toBeUndefined(); // unsupported exchange
  });

  it('builds the subscription shape the feed expects, with an optional mode', async () => {
    const { svc } = make();
    expect(svc.toSubscription(256265)).toEqual({ exchangeSegment: 'IDX_I', securityId: '256265' });
    expect(svc.toSubscription(15018498, 'full')).toEqual({ exchangeSegment: 'NSE_FNO', securityId: '15018498', mode: 'full' });
  });
});

describe('option chain service with an unknown underlying', () => {
  it('answers nothing instead of another index', async () => {
    const { KiteOptionChainService } = require('../services/kite/KiteOptionChainService');
    const direct = { fetchExpiryList: jest.fn(async () => ['2026-12-22']), fetchOptionChain: jest.fn(async () => null) };
    const svc = new KiteOptionChainService(direct);
    expect(await svc.getExpiryList(424242)).toEqual([]);
    expect(await svc.getOptionChain(424242, 'IDX_I', '2026-12-22')).toBeNull();
    expect(direct.fetchExpiryList).not.toHaveBeenCalled();
    expect(direct.fetchOptionChain).not.toHaveBeenCalled();
    expect(await svc.getExpiryList('BANKNIFTY')).toEqual(['2026-12-22']);
    expect(direct.fetchExpiryList).toHaveBeenCalledWith('BANKNIFTY');
  });
});

describe('core set size', () => {
  it('keeps only the named equities, so the cached set stays small', () => {
    const all = parseInstrumentsCsv(CSV).instruments;
    const some = selectCore(all, '2026-12-20', new Set(['INFY'])).map((i) => i.tradingSymbol);
    expect(some).toContain('INFY');
    expect(some).not.toContain('RELIANCE');
    expect(selectCore(all, '2026-12-20').some((i) => i.type === 'EQ' && i.segment === 'NSE')).toBe(false);
    // indices and option chains are unaffected by the equity list
    expect(some).toEqual(expect.arrayContaining(['NIFTY 50', 'NIFTY26D2225750CE']));
  });

  it('refreshes the cache when the stock list changes', async () => {
    const storage = mem();
    const first = new KiteInstrumentService({ fetchImpl: csvFetch(), storage, now: () => NOW, equityUniverse: ['INFY'] });
    await first.ensureLoaded();
    expect(first.getBySymbol('NSE', 'RELIANCE')).toBeUndefined();

    const fetchAgain = csvFetch();
    const second = new KiteInstrumentService({ fetchImpl: fetchAgain, storage, now: () => NOW, equityUniverse: ['INFY', 'RELIANCE'] });
    await second.ensureLoaded();
    expect(fetchAgain).toHaveBeenCalledTimes(1); // different universe: not served from the old cache
    expect(second.equityToken('RELIANCE')).toBe(738561);
  });
});
