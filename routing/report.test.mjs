// What the routing report says of a run, and above all when a check must not pass.
//   node --test
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { kindOf, withKinds } from './hosts.mjs';
import { checks, duration, render } from './report.mjs';

const NODE = 'bsc-testnet-rpc.publicnode.com';
const REFUSED = `Refused a direct connection to ${NODE}: this process goes through Nym or nowhere.`;

const [XHR, SOCKET] = ['XMLHttpRequest', 'WebSocket'];
const everywhere = (outcome) =>
  ['the pay page', "Zama's encryption worker", 'the merchant page', 'the proof page'].flatMap((where) =>
    [XHR, SOCKET].map((way) => ({ where, way, ...outcome })),
  );
const refused = { refusedBy: "the page's policy (connect-src)" };

const direct = {
  route: 'direct',
  startedAt: '2026-12-30T08:00:00.000Z',
  onActions: true,
  wanted: 2,
  rounds: 2,
  payments: ['0xaa', '0xbb'],
  proofs: ['0xa1', '0xb1'],
  failures: [],
  flows: { encryption: [14_000, 12_000] },
  dropped: [0, 0],
  addresses: { pages: ['192.0.2.1', '192.0.2.1'], machine: '192.0.2.1' },
  pages: [
    { page: 'merchant', tunnels: 0, isReady: false, sockets: [] },
    { page: 'pay', tunnels: 0, isReady: false, sockets: [`${NODE}:443`, `${NODE}:443`] },
  ],
  around: everywhere({ answer: 'HTTP 200' }),
  programs: [
    {
      name: 'helper',
      opened: [NODE, NODE],
      tried: [
        { way: 'https.get', answer: 'HTTP 200' },
        { way: 'net.connect', answer: 'connected' },
      ],
      route: { name: 'direct' },
    },
  ],
  names: [
    { name: NODE, times: 3 },
    { name: NODE, port: 443, times: 2 },
  ],
};
const ENTRANCES = ['validator.nymtech.net:443', 'gateway.example:9001'];
const guarded = (name) => ({
  name,
  opened: [],
  tried: [
    { way: 'https.get', error: REFUSED },
    { way: 'net.connect', error: REFUSED },
  ],
  route: { name: 'nym', tunnels: 2, answered: 40, unanswered: 0, connections: ENTRANCES },
});
const nym = {
  ...direct,
  route: 'nym',
  startedAt: '2026-12-30T08:10:00.000Z',
  payments: ['0xcc', '0xdd'],
  proofs: ['0xc1', '0xd1'],
  flows: { 'tunnel, a page': [27_000, 41_000, 29_000], encryption: [31_000, 28_000] },
  dropped: [2, 4],
  addresses: { pages: ['203.0.113.7', '203.0.113.6'], wallet: '203.0.113.8', server: '203.0.113.9' },
  around: [...everywhere(refused), { where: "the tunnel's frame", way: XHR, ...refused }],
  programs: [guarded('helper'), guarded('wallet node')],
  pages: [
    { page: 'merchant', tunnels: 1, isReady: true, sockets: ['gateway.example:9001'] },
    { page: 'pay', tunnels: 2, isReady: true, sockets: ['other-gateway.example:9001', '198.51.100.4:9001'] },
    // Its tunnel never came to stand, and the round was done again.
    { page: 'merchant', tunnels: 1, isReady: false, sockets: [] },
  ],
  names: [
    { name: 'validator.nymtech.net', times: 2 },
    { name: 'validator.nymtech.net', port: 443, times: 1 },
    // The query for a gateway's address, and the connection to it.
    { name: 'gateway.example', times: 2 },
    { name: 'gateway.example', port: 9001, times: 1 },
    { name: '_9001._https.gateway.example', times: 1 },
    { name: '_9001._https.Gateway.example.a1b2c3.gx.internal.cloudapp.net', times: 1 },
    { name: 'github.com', times: 1 },
    { name: 'github.com.a1b2c3.gx.internal.cloudapp.net', times: 1 },
  ],
};
/** The pages of the Nym route, with the one at `index` changed. */
const pagesWith = (index, changes) => ({ pages: nym.pages.with(index, { ...nym.pages[index], ...changes }) });
const failing = (changes, control = direct) =>
  checks(control, { ...nym, ...changes })
    .filter(({ passed }) => !passed)
    .map(({ what }) => what);

test('passes a run in which everything went through Nym', () => {
  assert.deepEqual(failing({}), []);
  const { text, passed } = render(direct, nym, 'https://github.com/o/r/actions/runs/1');
  assert.equal(passed, true);
  assert.match(text, /All 17 checks passed\./);
  assert.match(
    text,
    /\n- the payments: direct \[1\]\([^)]+0xaa\), \[2\]\([^)]+0xbb\); through Nym \[1\]\([^)]+0xcc\), /,
  );
  assert.match(text, /\n- the proofs: direct \[1\]\([^)]+0xa1\), \[2\]\([^)]+0xb1\); through Nym \[1\]\([^)]+0xc1\), /);
  assert.match(
    text,
    /from the pay page \| the machine's own: 192\.0\.2\.1 \| Nym's exits: 203\.0\.113\.7, 203\.0\.113\.6 \| PASS/,
  );
  assert.match(
    text,
    /the wallet node \| the machine's own \(asked by the measuring program\): [\d.]+ \| Nym's exit: 203\.0\.113\.8 \|/,
  );
  assert.match(
    text,
    /From the helper and the wallet node to [^|]+ \| 2 of 2 reached it \| the guard refused all 4 \| PASS/,
  );
  assert.match(
    text,
    /Measured \[on a GitHub Actions runner\]\(https:\/\/github\.com\/o\/r\/actions\/runs\/1\) on 2026-12-30/,
  );
  assert.match(text, /\| 13 s \(12 s to 14 s\) \| 30 s \(28 s to 31 s\) \|/);
  assert.match(text, /\| `bsc-testnet-rpc\.publicnode\.com` \| [^|]+ \| 5 \| 0 \|/);
  assert.match(text, /entry gateways: `gateway\.example:9001`, `validator\.nymtech\.net`\n/);
  assert.match(text, /the browser's own: `github\.com`\n/);
  // The page whose tunnel never stood is not one of them.
  assert.match(text, /\n2 pages went through Nym: 1 with one tunnel each; 1 met an exit that gave no answer/);
  assert.match(
    text,
    /\| only Nym's directory and gateways: validator\.nymtech\.net:443, gateway\.example:9001 \| PASS/,
  );
  assert.match(
    text,
    /by the browser \| 2, to bsc-testnet-rpc\.publicnode\.com:443 \| 3 in 3 pages, all to Nym's entry gateways \| PASS/,
  );
  assert.match(text, /had dropped their logs: none on the\ndirect route, 2 to 4 through Nym\./);
  assert.doesNotMatch(text, /failed/);
  assert.doesNotMatch(text, /undefined|NaN/);
});

test('fails when anything went around the mixnet', () => {
  const leaks = [
    `${NODE}.internal.example`,
    `_443._https.${NODE}.a1b2c3.gx.internal.cloudapp.net`,
    'bsc-testnet.bnbchain.org',
    'relayer.mainnet.zama.org',
  ];
  for (const name of leaks) {
    const names = [...nym.names, { name, times: 1 }];
    assert.equal(failing({ names }).length, 1);
    const { text } = render(direct, { ...nym, names });
    assert.match(text, /\*\*1 of 17 checks failed\.\*\*[^]+\*\*FAIL\*\*/);
    assert.match(text, /\| `[^`|]+` \| [^|]+ \| \d+ \| 1 \|/, name);
  }
  const { machine } = direct.addresses;
  // One page that shows the machine's address is one too many.
  for (const own of [{ pages: ['203.0.113.7', machine] }, { wallet: machine }, { server: machine }])
    assert.equal(failing({ addresses: { ...nym.addresses, ...own } }).length, 1);
  // Or one whose answer had none.
  assert.equal(failing({ addresses: { ...nym.addresses, pages: ['203.0.113.7', null] } }).length, 1);
  // Nor may one show any other address that the machine was seen with.
  const twoWays = { ...direct, addresses: { pages: [machine, '192.0.2.2'], machine } };
  assert.equal(failing({ addresses: { ...nym.addresses, wallet: '192.0.2.2' } }, twoWays).length, 1);
  // Nothing on the wire would name these: the first has no name, and the second is the node's own.
  for (const to of ['9.9.9.9:443', `${NODE}:443`, '2001:db8::1:443', NODE]) {
    const helper = guarded('helper');
    helper.route = { ...helper.route, connections: [...ENTRANCES, to] };
    assert.equal(failing({ programs: [helper, guarded('wallet node')] }).length, 1, to);
    for (const [index, { sockets }] of nym.pages.entries())
      assert.equal(failing(pagesWith(index, { sockets: [...sockets, to] })).length, 1, to);
  }
  // Behind the port of Nym's gateways the node would be no gateway either, and a gateway takes no other port.
  for (const to of [`${NODE}:9001`, 'gateway.example:443'])
    assert.equal(failing(pagesWith(0, { sockets: ['gateway.example:9001', to] })).length, 1, to);
  for (const outcome of [
    { answer: 'HTTP 200' },
    // A connection that failed for another reason is not one that the policy refused.
    { error: 'failed, and no policy refused it' },
    { refusedBy: 'the browser' },
  ]) {
    assert.equal(
      failing({ around: nym.around.with(3, { ...nym.around[3], refusedBy: undefined, ...outcome }) }).length,
      1,
    );
    // The tunnel's frame is tried in more than one page: each has to refuse.
    assert.equal(
      failing({ around: [...nym.around, { ...nym.around.at(-1), refusedBy: undefined, ...outcome }] }).length,
      1,
    );
  }
  assert.equal(failing({ programs: [guarded('helper'), { ...guarded('wallet node'), opened: [NODE] }] }).length, 1);
  const [first, second] = guarded('wallet node').tried;
  for (const one of [
    { ...first, answer: 'HTTP 200', error: undefined },
    // Refused by a network that is down is not refused by the guard.
    { ...first, error: 'getaddrinfo ENOTFOUND' },
  ])
    assert.equal(
      failing({ programs: [guarded('helper'), { ...guarded('wallet node'), tried: [one, second] }] }).length,
      1,
    );
});

test('fails a check that could not have found anything', () => {
  assert.equal(failing({ around: undefined }).length, nym.around.length);
  for (const [index] of nym.around.entries())
    assert.equal(failing({ around: nym.around.toSpliced(index, 1) }).length, 1);
  assert.equal(failing({ programs: undefined }).length, 3);
  assert.equal(failing({ programs: [guarded('helper')] }).length, 3);
  assert.equal(failing({ programs: [guarded('helper'), { ...guarded('wallet node'), tried: [] }] }).length, 2);
  // A tunnel has a gateway: a guard that saw only the directory did not see it all.
  for (const connections of [undefined, [], ENTRANCES.slice(0, 1)]) {
    const node = guarded('wallet node');
    node.route = { ...node.route, connections };
    assert.equal(failing({ programs: [guarded('helper'), node] }).length, 1);
  }
  // Every page that worked has a gateway: a browser that told of none for one of them did not tell all.
  for (const changes of [pagesWith(0, { sockets: [] }), { pages: nym.pages.slice(2) }, { pages: [] }])
    assert.equal(failing(changes).length, 1);
  assert.equal(failing({}, { ...direct, pages: direct.pages.slice(0, 1) }).length, 1);
  assert.equal(failing({ names: null }).length, 1);
  // A capture that heard nothing of Nym was deaf, and names that hide others could hide a leak.
  assert.equal(failing({ names: [{ name: 'github.com', times: 1 }] }).length, 1);
  for (const name of ['cloudflare-ech.com', 'chrome.cloudflare-dns.com', 'dns.google'])
    assert.equal(failing({ names: [...nym.names, { name, port: 443, times: 1 }] }).length, 1);
  assert.equal(failing({ addresses: {} }).length, 3);
  // Nor does a check count whose control on the direct route found nothing.
  assert.equal(failing({}, { ...direct, names: [] }).length, 1);
  assert.equal(failing({}, { ...direct, addresses: { pages: ['192.0.2.1'] } }).length, 2);
  for (const pages of [[], ['192.0.2.1', null]])
    assert.equal(failing({}, { ...direct, addresses: { ...direct.addresses, pages } }).length, 1);
  assert.equal(failing({}, { ...direct, around: direct.around.slice(1) }).length, 1);
  assert.equal(
    failing({}, { ...direct, around: direct.around.with(0, { where: 'the pay page', way: XHR }) }).length,
    1,
  );
  assert.equal(failing({}, { ...direct, programs: undefined }).length, 2);
  assert.equal(failing({}, { ...direct, programs: [{ ...direct.programs[0], opened: [] }] }).length, 1);
});

test('tells of the rounds that failed on either route', () => {
  const again = render({ ...direct, failures: ['the payment: nothing after 600 s'] }, nym).text;
  assert.match(
    again,
    /On the direct route, 1 round failed and had to be done again: the payment: nothing after 600 s\. The times below/,
  );
  const left = render(direct, { ...nym, rounds: 1, failures: ['one', 'two', 'three'] }).text;
  assert.match(left, /On the route through Nym, 3 rounds failed, which left 1 of 2: one; two; three\./);
});

test('says when a list was never measured', () => {
  const { text } = render({ ...direct, dropped: [] }, { ...nym, dropped: [3] });
  assert.match(text, /had dropped their logs: not measured on the\ndirect route, 3 through Nym\./);
});

test('gives medians, with the range when there is one', () => {
  assert.equal(duration(undefined), '–');
  assert.equal(duration([440]), '440 ms');
  assert.equal(duration([3_000, 950]), '2.0 s (950 ms to 3.0 s)');
  assert.equal(duration([31_499, 28_100, 9_960]), '28 s (10 s to 31 s)');
});

test('knows the names on the wire', () => {
  assert.equal(kindOf('Relayer.testnet.zama.org'), 'routed');
  assert.equal(kindOf('api.ipify.org', 443), 'routed');
  assert.equal(kindOf('gateway.example', 9001), 'nym');
  assert.equal(kindOf('validator.nymtech.net', 443), 'nym');
  assert.equal(kindOf('nym-frontdoor.global.ssl.fastly.net', 443), 'nym');
  assert.equal(kindOf('relayer.testnet.zama.org', 9001), 'routed');
  assert.equal(kindOf('bsc-testnet.bnbchain.org', 443), 'routed');
  assert.equal(kindOf('api.github.com', 443), 'other');
  assert.equal(kindOf('notzama.org', 443), 'other');
  assert.equal(kindOf('mozilla.cloudflare-dns.com', 443), 'hiding');
  // Whatever a resolver appends, and whatever of it is cut off again: a name of theirs is one.
  for (const suffix of ['', '.internal.example', '.gx.internal.cloudapp.net', '.a1b2c3.gx.internal.cloudapp.net'])
    for (const name of [`relayer.testnet.zama.org${suffix}`, `_443._https.${NODE}${suffix}`])
      assert.equal(withKinds([{ name, times: 1 }])[0].kind, 'routed', name);
});
