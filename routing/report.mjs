// Makes the routing report's tables of what measure.mjs found on each route.
//
//   node report.mjs out/direct.json out/nym.json [--into=../ROUTING.md]
//
// Prints them and, with --into, puts them between that file's markers. Exits 1 when a check fails.
//
//   RUN_URL   optional: the run that measured, linked from the report
import { readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';

import { ROUTED, withKinds } from './hosts.mjs';

const EXPLORER = 'https://testnet.bscscan.com';
const START = '<!-- measured: routing/report.mjs writes from here -->';
const END = '<!-- to here -->';

/** What measure.mjs times, in the report's order and words. */
const FLOWS = {
  'tunnel, a page': 'Tunnel setup, a page: from opening it to the first answer through Nym',
  'tunnel, a program': 'Tunnel setup, the helper or the wallet node: from its start to the first answer through Nym',
  echo: 'Pay page: one small request, to the echo service',
  balances: 'Pay page: balance and approval, two chain reads',
  reveal: "Pay page: decrypting the customer's balance, chain and relayer",
  encryption: 'Pay page: encrypting the amount, its proof checked by the relayer',
  wallet: 'Wallet: nonce, gas and gas price, the signed payment and its block',
  receipt: "Pay page: the payment's receipt, from the chain",
  amount: 'Pay page: decrypting what was paid, relayer',
  payment: 'Pay page: the whole payment, from encrypting the amount to showing what was paid',
  delegation: 'Merchant page: checking the delegation, one chain read',
  listing: "Merchant page: a day's payments, twenty log reads or more",
  'list amounts': 'Merchant page: decrypting the list, chain and relayer',
  'newest block, the server': 'Server: the newest block',
  'payment logs, the server': 'Server: payment logs of 5,000 blocks',
  'amount, the server': "Server: decrypting a payment's amount, chain and relayer",
};

/** The helper and the wallet node: on the route through Nym both have to be looked at. */
const PROGRAMS = 2;

const [XHR, SOCKET] = ['XMLHttpRequest', 'WebSocket'];
/** From where in the browser, and by which ways, a request has to try to go around the mixnet. */
const PLACES = [
  { where: 'the pay page', ways: [XHR, SOCKET] },
  { where: "Zama's encryption worker", ways: [XHR, SOCKET] },
  { where: 'the merchant page', ways: [XHR, SOCKET] },
  // The direct route has no such frame. Its WebSockets may go to any host, since anyone can run a gateway of Nym's.
  { where: "the tunnel's frame", ways: [XHR], hasControl: false },
];

const row = (...cells) => `| ${cells.join(' | ')} |`;
const table = (head, rows) => [row(...head), row(...head.map(() => '---')), ...rows.map((cells) => row(...cells))];

/** "2.4 s (900 ms to 3.1 s)": the median, and the lowest and the highest when there are several. */
export function duration(times) {
  if (!times?.length) return '–';
  const sorted = times.toSorted((a, b) => a - b);
  const middle = (sorted.length - 1) / 2;
  const median = (sorted[Math.floor(middle)] + sorted[Math.ceil(middle)]) / 2;
  const text = (ms) => (ms < 1_000 ? `${Math.round(ms)} ms` : `${(ms / 1_000).toFixed(ms < 9_950 ? 1 : 0)} s`);
  return sorted.length === 1 ? text(median) : `${text(median)} (${text(sorted[0])} to ${text(sorted.at(-1))})`;
}

const count = (number, thing) => `${number} ${thing}${number === 1 ? '' : 's'}`;

/** Every check with what the direct route shows, which proves that the check can tell, and what the Nym route shows. */
export function checks(direct, nym) {
  const found = [];
  const check = (what, control, outcome, passed) => found.push({ what, control, outcome, passed: Boolean(passed) });

  for (const [place, label] of [
    ['page', 'Address that an echo service sees, asked from the pay page'],
    ['wallet', 'Address that it sees, asked by the wallet node'],
    ['server', "Address that it sees, asked by the store's helper"],
  ]) {
    const [own, exit] = [direct.addresses[place], nym.addresses[place]];
    check(label, `${own}, the machine's own`, `${exit}, Nym's exit`, own && exit && own !== exit);
  }

  for (const { where, ways, hasControl = true } of PLACES)
    for (const way of ways) {
      const [controls, tries] = [direct, nym].map(({ around = [] }) =>
        around.filter((one) => one.where === where && one.way === way),
      );
      const isRefused = ({ answer, refusedBy }) => !answer && refusedBy?.startsWith("the page's policy");
      const loose = tries.find((one) => !isRefused(one));
      check(
        `${way} from ${where} to the chain's node`,
        hasControl ? (controls[0]?.answer ?? 'no answer') : 'has no such place',
        tries.length === 0
          ? 'not tried'
          : loose
            ? `**not refused by the page's policy**: ${loose.answer ?? loose.refusedBy ?? loose.error}`
            : `refused by ${tries[0].refusedBy}`,
        tries.length > 0 && !loose && (controls[0]?.answer || !hasControl),
      );
    }

  // The helper runs on both routes; the wallet node has no direct one.
  const [control, tried] = [direct, nym].map(({ programs = [] }) =>
    programs.flatMap((program) => program.tried.map((one) => ({ program: program.name, ...one }))),
  );
  const reached = control.filter(({ answer }) => answer);
  const loose = tried.filter(({ error }) => !error?.startsWith('Refused a direct connection'));
  const ways = control.map(({ way }) => way).join('; ');
  const asked = new Set(tried.map(({ program }) => program));
  check(
    `From the ${[...asked].join(' and the ')} to the chain's node, around the route: ${ways}`,
    `${reached.length} of ${control.length} reached it`,
    loose.length === 0
      ? `the guard refused all ${tried.length}`
      : `**not refused by the guard**: ${loose.map((one) => `${one.program}, ${one.way}: ${one.answer ?? one.error}`).join('; ')}`,
    reached.length > 0 &&
      reached.length === control.length &&
      tried.length === asked.size * control.length &&
      asked.size === PROGRAMS &&
      loose.length === 0,
  );
  const [byItself, leaks] = [direct, nym].map(({ programs = [] }) => programs.flatMap(({ opened }) => opened));
  const places = (hosts) => `${hosts.length}, to ${[...new Set(hosts)].join(', ')}`;
  check(
    "Connections that these processes opened themselves (Node's net.client.socket)",
    byItself.length === 0 ? 'none' : places(byItself),
    leaks.length === 0 ? 'none' : `**${places(leaks)}**`,
    leaks.length === 0 && byItself.length > 0 && asked.size === PROGRAMS,
  );

  if (direct.names && nym.names) {
    const seen = ({ names }, ...kinds) => withKinds(names).filter(({ kind }) => kinds.includes(kind));
    const there = seen(direct, 'routed');
    // Behind a name that hides others, or to deaf ears, a leak would go unnoticed.
    const loose = seen(nym, 'routed', 'hiding').map(({ name }) => name);
    const heard = seen(nym, 'nym').length > 0;
    check(
      "Names of the chain's node, the relayer and the others, in DNS queries and TLS greetings of the whole machine",
      `seen ${total(there)} times`,
      loose.length > 0 ? `**${loose.join(', ')}**` : heard ? 'none' : "**not even Nym's own were heard**",
      loose.length === 0 && heard && there.length > 0,
    );
  } else {
    check('Names on the wire', '–', 'not listened to', false);
  }
  return found;
}

const total = (names) => names.reduce((sum, { times }) => sum + times, 0);

export function render(direct, nym, runUrl) {
  const found = checks(direct, nym);
  const passed = found.every((check) => check.passed);
  const failed = found.filter((check) => !check.passed).length;
  const payments = [direct, nym].map((route) =>
    route.payments.map((tx, index) => `[${index + 1}](${EXPLORER}/tx/${tx})`).join(', '),
  );
  const machine = nym.onActions ? 'on a GitHub Actions runner' : 'on a machine outside GitHub Actions';
  const where = runUrl ? `[${machine}](${runUrl})` : machine;
  const lines = [
    `Measured ${where} on ${nym.startedAt.slice(0, 10)}: ${count(direct.rounds, 'round')} on the direct route, then ${nym.rounds} through`,
    'Nym on the same machine. Each round is a real payment on BSC testnet, decrypted by the helper and listed by the',
    `merchant page. The payments, on BscScan: direct ${payments[0]}; through Nym ${payments[1]}.`,
    '',
    ...failures(direct, 'the direct route'),
    ...failures(nym, 'the route through Nym'),
    '### Does anything go around the mixnet?',
    '',
    passed ? `All ${found.length} checks passed.` : `**${failed} of ${found.length} checks failed.**`,
    '',
    ...table(
      ['Check', 'Direct route, the control', 'Through Nym', ''],
      found.map(({ what, control, outcome, passed }) => [what, control, outcome, passed ? 'PASS' : '**FAIL**']),
    ),
    '',
    ...wire(direct.names, nym.names),
    '### What does it cost in time?',
    '',
    'Median, with the lowest and the highest in brackets. On the direct route, encrypting the amount includes the download',
    "of Zama's key files, 4.4 MB from Zama's storage; through Nym they come with the page, from the store's server. A tunnel",
    'opens its connections to the node and the relayer while it is set up.',
    '',
    ...table(
      ['Flow', 'Direct', 'Through Nym'],
      Object.entries(FLOWS).map(([flow, label]) => [label, duration(direct.flows[flow]), duration(nym.flows[flow])]),
    ),
    '',
    ...tunnels(nym),
  ];
  return { text: lines.join('\n').trimEnd(), passed };
}

/** What was heard on the wire, name by name. */
function wire(...heard) {
  if (!heard.every(Boolean)) return [];
  const [direct, nym] = heard.map(withKinds);
  const times = (names, host) => total(names.filter(({ name }) => name.toLowerCase().includes(host)));
  const isListed = ({ name }) => Object.keys(ROUTED).some((host) => name.toLowerCase().includes(host));
  const unlisted = [...direct, ...nym].filter((one) => one.kind === 'routed' && !isListed(one));
  const hosts = [
    ...Object.entries(ROUTED),
    ...[...new Set(unlisted.map(({ name }) => name.toLowerCase()))].map((name) => [name, 'another name of theirs']),
  ];
  const others = (kind) =>
    [
      ...new Set(
        nym
          .filter((one) => one.kind === kind)
          .map(({ name, port }) => (port && port !== 443 ? `${name}:${port}` : name)),
      ),
    ]
      .toSorted()
      .map((name) => `\`${name}\``)
      .join(', ') || 'none';
  return [
    ...table(
      ['Name on the wire', '', 'Direct', 'Through Nym'],
      hosts.map(([host, label]) => [`\`${host}\``, label, times(direct, host), times(nym, host)]),
    ),
    '',
    '<details><summary>Every other name heard on the Nym route</summary>',
    '',
    `- Nym's directory and entry gateways: ${others('nym')}`,
    `- The machine's own and the browser's own: ${others('other')}`,
    '',
    '</details>',
    '',
  ];
}

/** How steady the tunnels were. */
function tunnels({ tunnels: pages, programs, held }) {
  const again = pages.filter(({ tunnels }) => tunnels > 1).length;
  const lines = [
    `${count(pages.length, 'page')} went through Nym: ${again === 0 ? 'one tunnel each' : `${pages.length - again} with one tunnel each; ${again} met an exit that gave no answer or gave out, and replaced it`}.`,
    ...(programs ?? []).map(
      ({ name, route }) =>
        `The ${name} used ${count(route.tunnels, 'tunnel')} in all: ${route.answered} requests answered, ${route.unanswered} not.`,
    ),
  ];
  if (held)
    lines.push(
      `At the end the helper was asked every 20 seconds for ${count(held.minutes, 'minute')}: ${held.asked - held.failed} of ${held.asked} questions were answered.`,
    );
  return lines;
}

/** The rounds that failed on a route, and whether others took their place. */
function failures({ wanted, rounds, failures }, route) {
  if (failures.length === 0) return [];
  const rest = rounds < wanted ? `, which left ${rounds} of ${wanted}` : ' and had to be done again';
  return [`On ${route}, ${count(failures.length, 'round')} failed${rest}: ${failures.join('; ')}.`, ''];
}

if (import.meta.main) {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { into: { type: 'string' } } });
  if (positionals.length !== 2) {
    console.error('usage: node report.mjs <direct.json> <nym.json> [--into=<file>]');
    process.exit(2);
  }
  const [direct, nym] = positionals.map((path) => JSON.parse(readFileSync(path, 'utf8')));
  const { text, passed } = render(direct, nym, process.env.RUN_URL);
  console.log(text);
  if (values.into) {
    const [before, rest] = readFileSync(values.into, 'utf8').split(START);
    const after = rest?.split(END)[1];
    if (after === undefined) throw new Error(`${values.into} has no place for the tables: ${START} … ${END}`);
    writeFileSync(values.into, `${before}${START}\n\n${text}\n\n${END}${after}`);
  }
  process.exit(passed ? 0 : 1);
}
