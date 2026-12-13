const fs = require('fs');
const path = require('path');

const RPC = process.env.RPC || 'https://rpc.mainnet.chain.robinhood.com';
const MIN_USD = Number(process.env.MIN_USD || 5);
const BATCH = 40;
const PARALLEL = 4;
const OUT = 'output';

function findCsv(dir, list = []) {
  for (const name of fs.readdirSync(dir)) {
    if (name === '.git' || name === OUT || name === 'node_modules' || name === '.github') continue;
    const p = path.join(dir, name);
    if (fs.statSync(p).isDirectory()) findCsv(p, list);
    else if (name.toLowerCase().endsWith('.csv')) list.push(p);
  }
  return list;
}

function parseCsv(text) {
  const rows = []; let row = [], cell = '', q = false;
  text = text.replace(/^﻿/, '');
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) {
      if (ch === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else q = false; }
      else cell += ch;
    } else if (ch === '"') q = true;
    else if (ch === ',') { row.push(cell); cell = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(cell); cell = '';
      if (row.some((c) => c.trim() !== '')) rows.push(row);
      row = [];
    } else cell += ch;
  }
  row.push(cell);
  if (row.some((c) => c.trim() !== '')) rows.push(row);
  return rows;
}

const esc = (v) => { v = String(v ?? ''); return /[",\n\r]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v; };
const toCsv = (rows) => rows.map((r) => r.map(esc).join(',')).join('\n') + '\n';
const ADDR = /^0x[0-9a-fA-F]{40}$/;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function getJson(url, opts) {
  const r = await fetch(url, opts);
  if (!r.ok) throw new Error('HTTP ' + r.status);
  return r.json();
}

async function ethPrice() {
  if (process.env.ETH_PRICE) return Number(process.env.ETH_PRICE);
  const tries = [
    async () => (await getJson('https://api.coingecko.com/api/v3/simple/price?ids=ethereum&vs_currencies=usd')).ethereum.usd,
    async () => Number((await getJson('https://api.coinbase.com/v2/prices/ETH-USD/spot')).data.amount),
    async () => Number((await getJson('https://api.kraken.com/0/public/Ticker?pair=ETHUSD')).result.XETHZUSD.c[0])
  ];
  for (const t of tries) {
    try { const p = await t(); if (p > 0) return p; } catch (e) {}
  }
  throw new Error('Could not get the ETH price');
}

async function balances(addrs) {
  const out = new Map();
  const chunks = [];
  for (let i = 0; i < addrs.length; i += BATCH) chunks.push(addrs.slice(i, i + BATCH));
  let done = 0;
  async function runChunk(chunk) {
    for (let attempt = 0; attempt < 8; attempt++) {
      try {
        const body = chunk.map((a, i) => ({ jsonrpc: '2.0', id: i, method: 'eth_getBalance', params: [a, 'latest'] }));
        const res = await getJson(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
        if (!Array.isArray(res)) throw new Error('bad reply');
        const byId = new Map(res.map((x) => [x.id, x]));
        const missing = chunk.filter((a, i) => !byId.get(i) || byId.get(i).error || typeof byId.get(i).result !== 'string');
        if (missing.length) throw new Error(missing.length + ' missing');
        chunk.forEach((a, i) => out.set(a, BigInt(byId.get(i).result)));
        done += chunk.length;
        return;
      } catch (e) {
        await sleep(1000 * (attempt + 1));
      }
    }
    for (const a of chunk) {
      for (let attempt = 0; attempt < 5; attempt++) {
        try {
          const res = await getJson(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_getBalance', params: [a, 'latest'] }) });
          out.set(a, BigInt(res.result)); break;
        } catch (e) { await sleep(800 * (attempt + 1)); }
      }
      done++;
    }
  }
  let next = 0;
  async function worker() { while (next < chunks.length) { const c = chunks[next++]; await runChunk(c); } }
  const timer = setInterval(() => console.log('Checked ' + done + ' of ' + addrs.length), 10000);
  await Promise.all(Array.from({ length: PARALLEL }, worker));
  clearInterval(timer);
  return out;
}

(async () => {
  const files = findCsv('.');
  if (!files.length) { console.log('No CSV file found. Upload your whitelist CSV first.'); process.exit(1); }
  let header = null, walletCol = -1;
  const keep = new Map(), invalid = [], dupes = [];
  let total = 0;
  for (const f of files) {
    const rows = parseCsv(fs.readFileSync(f, 'utf8'));
    if (!rows.length) continue;
    let h = rows[0], start = 1;
    let col = h.findIndex((c) => /wallet|address/i.test(c));
    if (col < 0) {
      const counts = h.map((_, i) => rows.filter((r) => ADDR.test(String(r[i] || '').trim())).length);
      col = counts.indexOf(Math.max(...counts));
      if (ADDR.test(String(h[col] || '').trim())) { h = h.map((_, i) => i === col ? 'Wallet' : 'Column ' + (i + 1)); start = 0; }
    }
    if (!header) { header = h; walletCol = col; }
    for (const r of rows.slice(start)) {
      total++;
      const w = String(r[col] || '').trim();
      if (!ADDR.test(w) || /^0x0{40}$/i.test(w)) { invalid.push(r); continue; }
      const k = w.toLowerCase();
      if (keep.has(k)) { dupes.push(r); continue; }
      keep.set(k, r);
    }
    console.log('Read ' + f + ' (' + (rows.length - start) + ' rows)');
  }
  const price = await ethPrice();
  const minEth = MIN_USD / price;
  console.log('ETH price $' + price + ', need at least ' + minEth.toFixed(6) + ' ETH ($' + MIN_USD + ')');
  const addrs = [...keep.keys()];
  const bal = await balances(addrs);
  const head = [...header, 'ETH Balance', 'USD Value'];
  const yes = [], no = [], failed = [];
  for (const a of addrs) {
    const r = keep.get(a);
    if (!bal.has(a)) { failed.push([...r, '', '']); continue; }
    const eth = Number(bal.get(a)) / 1e18, usd = eth * price;
    const line = [...r, eth.toFixed(6), usd.toFixed(2)];
    (usd >= MIN_USD ? yes : no).push([line, usd]);
  }
  yes.sort((a, b) => b[1] - a[1]); no.sort((a, b) => b[1] - a[1]);
  fs.mkdirSync(OUT, { recursive: true });
  fs.writeFileSync(path.join(OUT, 'eligible.csv'), toCsv([head, ...yes.map((x) => x[0])]));
  fs.writeFileSync(path.join(OUT, 'not_eligible.csv'), toCsv([head, ...no.map((x) => x[0])]));
  fs.writeFileSync(path.join(OUT, 'eligible_wallets.csv'), yes.map((x) => x[0][walletCol].trim()).join('\n') + '\n');
  fs.writeFileSync(path.join(OUT, 'invalid_or_duplicate.csv'), toCsv([header, ...invalid, ...dupes]));
  if (failed.length) fs.writeFileSync(path.join(OUT, 'could_not_check.csv'), toCsv([head, ...failed]));
  const summary = [
    'Checked at: ' + new Date().toISOString().replace('T', ' ').slice(0, 19) + ' UTC',
    'Network: Robinhood Chain',
    'ETH price: $' + price,
    'Minimum: $' + MIN_USD + ' (' + minEth.toFixed(6) + ' ETH)',
    '',
    'Rows in CSV: ' + total,
    'Unique wallets: ' + addrs.length,
    'Invalid wallets: ' + invalid.length,
    'Duplicate wallets: ' + dupes.length,
    'Could not check: ' + failed.length,
    '',
    'ELIGIBLE: ' + yes.length,
    'Not eligible: ' + no.length
  ].join('\n') + '\n';
  fs.writeFileSync(path.join(OUT, 'summary.txt'), summary);
  console.log('\n' + summary);
})().catch((e) => { console.error(e.message); process.exit(1); });
