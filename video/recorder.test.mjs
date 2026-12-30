// The parts of the recorder that need no browser and no chain: the edit plan, and the test wallet's answers.
//   node --test
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';

import { clock, filterGraph, firstFrame, plan } from './assemble.mjs';
import { createTestWallet, demoKey } from './wallet.mjs';

const T0 = Date.UTC(2026, 11, 22, 18, 0, 0);
const s = (seconds) => T0 + seconds * 1000;

/** A run: 10 s of sign-in, a chapter, a cut, a scene, a 60 s wait, another chapter, the end at 130 s. */
const run = {
  marks: [
    { kind: 'cut-start', at: s(2) },
    { kind: 'cut-end', at: s(4) },
    { kind: 'chapter', name: 'One', at: s(10) },
    { kind: 'cut-start', at: s(10) },
    { kind: 'cut-end', at: s(11) },
    { kind: 'wait-start', name: 'Waiting for the block', at: s(20) },
    { kind: 'wait-end', name: 'Waiting for the block', at: s(80) },
    { kind: 'chapter', name: 'Two', at: s(100) },
    { kind: 'cut-start', at: s(100) },
    { kind: 'cut-end', at: s(101) },
    { kind: 'end', at: s(130) },
  ],
};

test('keeps the scenes, drops the cuts and what came before the first chapter, and speeds up the waits', () => {
  const edit = plan(run, 140, T0);
  assert.deepEqual(
    edit.parts.map((p) => [p.kind, p.from, p.to, p.speed]),
    [
      ['scene', 11, 20, 1],
      ['wait', 20, 80, 4],
      ['scene', 80, 100, 1],
      ['scene', 101, 130, 1],
    ],
  );
  assert.equal(edit.speedup, 4);
  assert.equal(edit.seconds, 9 + 15 + 20 + 29);
  assert.equal(edit.cut, 1 + 1);
  assert.deepEqual(edit.chapters, [
    { t: 0, title: 'One' },
    { t: 44, title: 'Two' },
  ]);
});

test('speeds the waits up further when the whole would run past the limit', () => {
  const edit = plan(run, 140, T0, { maxSeconds: 60 });
  assert.equal(edit.speedup, 30);
  assert.equal(edit.seconds, 60);
  assert.equal(edit.overrun, false);
});

test('says so when the scenes alone run past the limit', () => {
  const edit = plan(run, 140, T0, { maxSeconds: 50 });
  assert.equal(edit.overrun, true);
  assert.equal(edit.speedup, 60);
});

test('keeps a failed run up to the end of the recording, its last wait sped up', () => {
  const failed = { marks: [...run.marks.slice(0, 5), { kind: 'wait-start', at: s(30) }] };
  const edit = plan(failed, 90, T0);
  assert.deepEqual(
    edit.parts.map((p) => [p.kind, p.from, p.to]),
    [
      ['scene', 11, 30],
      ['wait', 30, 90],
    ],
  );
});

test('merges a chapter of less than ten seconds into the one before', () => {
  const short = {
    marks: [
      { kind: 'chapter', name: 'One', at: s(10) },
      { kind: 'chapter', name: 'Too short', at: s(15) },
      { kind: 'chapter', name: 'Two', at: s(30) },
      { kind: 'end', at: s(50) },
    ],
  };
  const edit = plan(short, 60, T0);
  assert.deepEqual(
    edit.chapters.map((c) => c.title),
    ['One', 'Two'],
  );
  assert.deepEqual(edit.tooShort, ['Too short']);
});

test('refuses a recording without a chapter', () => {
  assert.throws(() => plan({ marks: [{ kind: 'cut-start', at: s(1) }] }, 10, T0), /no chapter/);
});

test('writes one trim per part, sped up by its own factor', () => {
  const graph = filterGraph([
    { from: 1, to: 2.5, speed: 1 },
    { from: 2.5, to: 10, speed: 4.5 },
  ]);
  assert.equal(
    graph,
    '[0:v]split=2[v0][v1];' +
      '[v0]trim=start=1.000:end=2.500,setpts=(PTS-STARTPTS)/1[p0];' +
      '[v1]trim=start=2.500:end=10.000,setpts=(PTS-STARTPTS)/4.5[p1];' +
      '[p0][p1]concat=n=2:v=1:a=0,fps=25,format=yuv420p[out]',
  );
  assert.equal(clock(125.9), '2:05');
});

test("places the first frame by the context's close, less the recording's length", () => {
  // Created at T0, first frame 400 ms later, closed 60 s after that.
  assert.deepEqual(firstFrame({ stoppedAt: T0 + 60_400, pageCreatedAt: T0 }, 60, T0), { at: T0 + 400, from: 'stop' });
  assert.deepEqual(firstFrame({ stoppedAt: T0 + 60_400 }, 60, Number.NaN), { at: T0 + 400, from: 'stop' });
});

test('takes the creation time when the recording did not run to the close', () => {
  // Frames stopped 8 s before the close: the stop would put the first frame 8 s late.
  assert.deepEqual(firstFrame({ stoppedAt: T0 + 68_000 }, 60, T0), { at: T0, from: 'creation time' });
  assert.deepEqual(firstFrame({ stoppedAt: T0 + 59_000 }, 60, T0), { at: T0, from: 'creation time' });
  assert.deepEqual(firstFrame({ pageCreatedAt: T0 + 50 }, 60, T0), { at: T0, from: 'creation time' });
  assert.deepEqual(firstFrame({ pageCreatedAt: T0 + 50 }, 60, Number.NaN), { at: T0 + 50, from: 'page created' });
});

// The wallet's answers that need no node: a node that cannot be reached is named, and never asked.
const require = createRequire(new URL('../web/package.json', import.meta.url));
const { privateKeyToAccount } = require('viem/accounts');
const KEY_A = `0x${'11'.repeat(32)}`;
const KEY_B = `0x${'22'.repeat(32)}`;
const quietWallet = () =>
  createTestWallet({ rpcUrl: 'http://127.0.0.1:9', keys: { a: KEY_A, b: KEY_B }, log: () => {} });

test("the recorder's demo store is the demo site's", () => {
  const pages = readFileSync(new URL('../web/src/config.ts', import.meta.url), 'utf8');
  assert.ok(pages.includes(`DEMO_MERCHANT: Address = '${privateKeyToAccount(demoKey('store')).address}'`));
});

test('the wallet shares the account in use, on BSC testnet, and refuses other chains', async () => {
  const wallet = quietWallet();
  assert.deepEqual(await wallet.request('eth_requestAccounts', []), { value: [privateKeyToAccount(KEY_A).address] });
  wallet.use('b');
  assert.deepEqual(await wallet.request('eth_accounts', []), { value: [privateKeyToAccount(KEY_B).address] });
  assert.deepEqual(await wallet.request('eth_chainId', []), { value: '0x61' });
  assert.deepEqual(await wallet.request('wallet_switchEthereumChain', [{ chainId: '0x61' }]), { value: null });
  assert.equal((await wallet.request('wallet_switchEthereumChain', [{ chainId: '0x38' }])).error.code, 4902);
  assert.throws(() => wallet.use('c'), /no account named c/);
});

test('the wallet refuses what it lacks with 4200, and signing for another account with 4100', async () => {
  const wallet = quietWallet();
  assert.equal((await wallet.request('wallet_getCapabilities', [])).error.code, 4200);
  assert.equal((await wallet.request('wallet_sendCalls', [{}])).error.code, 4200);
  assert.equal((await wallet.request('eth_sign', [])).error.code, 4200);
  const other = privateKeyToAccount(KEY_B).address;
  assert.equal((await wallet.request('eth_sendTransaction', [{ from: other, to: other }])).error.code, 4100);
  assert.equal((await wallet.request('eth_signTypedData_v4', [other, '{}'])).error.code, 4100);
});

test('the wallet signs EIP-712 data sent as JSON, as viem signs the same data', async () => {
  const account = privateKeyToAccount(KEY_A);
  const typed = {
    domain: {
      name: 'Decryption',
      version: '1',
      chainId: 97,
      verifyingContract: '0x9Adac873Ae2f737AF011f0778305Cff0B220ac36',
    },
    types: {
      Request: [
        { name: 'publicKey', type: 'bytes' },
        { name: 'contracts', type: 'address[]' },
        { name: 'start', type: 'uint256' },
        { name: 'days', type: 'uint256' },
        { name: 'delegation', type: 'Delegation' },
      ],
      Delegation: [
        { name: 'delegator', type: 'address' },
        { name: 'expires', type: 'uint64' },
      ],
    },
    primaryType: 'Request',
    message: {
      publicKey: '0x1234',
      contracts: ['0xbD875FBC6048461f703691793049Da082CeF9e78'],
      start: 1_766_000_000n,
      days: 1n,
      delegation: { delegator: account.address, expires: 18_446_744_073_709_551_615n },
    },
  };
  // A page sends it as viem's JSON-RPC account does: numbers as strings, the domain's type listed.
  const json = JSON.stringify(
    {
      ...typed,
      types: {
        EIP712Domain: [
          { name: 'name', type: 'string' },
          { name: 'version', type: 'string' },
          { name: 'chainId', type: 'uint256' },
          { name: 'verifyingContract', type: 'address' },
        ],
        ...typed.types,
      },
    },
    (_, value) => (typeof value === 'bigint' ? value.toString() : value),
  );
  const answer = await quietWallet().request('eth_signTypedData_v4', [account.address.toLowerCase(), json]);
  assert.equal(answer.value, await account.signTypedData(typed));
});
