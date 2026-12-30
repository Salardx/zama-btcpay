# Routing report

cUSDC hides how much a store was paid. It does not hide who asks about the payment: BNB Smart Chain's node and Zama's
relayer see the customer's network address next to the wallet's, and the address of the store's server next to the
store's. On the route through [Nym's mixnet](https://nym.com) they see an exit of the mixnet instead.
[A short video](https://salardx.github.io/zama-btcpay/video/#nym) shows a payment that takes it.

The route is a switch, off unless it is set, for each part that talks to the outside:

| Part | How it is switched on |
| --- | --- |
| The store's server | `HELPER_ROUTE=nym` for the decryption helper and `BTCPAY_ZAMA_ROUTE=nym` for BTCPay Server |
| The pay page, the merchant page and the page of a store's proof | they follow the server: its checkout opens `pay-nym.html`, its store page links to `merchant-nym.html`, and what is proved there gets a link to `proof-nym.html`. On the [demo store](https://salardx.github.io/zama-btcpay/) it is a box to tick |
| A wallet | [the wallet node](#the-wallet-node), run next to it |

Each part sets up a tunnel of its own with Nym's [`mix-fetch`](https://www.npmjs.com/package/@nymproject/mix-fetch).

## Every outbound flow

### Through the mixnet

| From | To | What for |
| --- | --- | --- |
| Pay page, merchant page and proof page | BNB Smart Chain testnet's node, `bsc-testnet-rpc.publicnode.com` | balances, approvals, receipts, payment logs, the store's encrypted totals and its delegation, Zama's contracts on that chain |
| Merchant page; helper, for the plugin | BNB Chain's own testnet node, `bsc-testnet.bnbchain.org` | the blocks whose payment logs the first one has dropped, and their receipts |
| Proof page | BNB Chain's own testnet node | the receipt of the store's transaction, and the time of its block |
| Pay page | Zama's relayer, `relayer.testnet.zama.org` | the encrypted amount with its proof, once the wallet is connected; on the demo site, which has a customer's wallet of its own, when the page opens |
| Pay page, merchant page and proof page | Zama's relayer | decrypting balances, payments, the store's totals and a sum that it shows one reader, for the wallet that signed the permit; and the answer to a proof, for everyone |
| Pay page | Ethereum's test network, `ethereum-sepolia-rpc.publicnode.com` | checking Zama's public key against Zama's contract |
| Wallet, by way of the wallet node | BNB Chain's own testnet node, `bsc-testnet.bnbchain.org` | nonce, gas, **the signed transactions**, what became of them |
| The demo site's own test wallets, which are part of its pages | BNB Smart Chain testnet's node | the same, through the page's tunnel: they need no wallet node |
| Helper, for the plugin | BNB Smart Chain testnet's node | the newest block, payment logs, block times, the store's delegation |
| Helper | BNB Smart Chain testnet's node and Zama's relayer | decrypting the amounts paid to the store |
| Every tunnel | the chain's node; for the pages and the helper also Zama's relayer | a small question to each when it is new, and later to the node, after 35 quiet seconds or when an answer is late: does the tunnel still work? |
| Every tunnel | an echo service, `api.ipify.org` | the address of its exit, which the page and the helper then show |
| Every tunnel | a public name service, Quad9's at `9.9.9.9`, or Cloudflare's or Google's if it does not answer | looking up the names above, over HTTPS |

### Outside it, and why

| From | To | Why it is not in the mixnet | What it gives away |
| --- | --- | --- | --- |
| A wallet without the wallet node | the node in its settings | a page can propose a network to a wallet, but the wallet makes its own connections; the wallet node closes this one | the device next to its account, to that node |
| A customer's own wallet, on either route | its maker's services: for MetaMask those at `api.cx.metamask.io`, and Infura's nodes; and Hyperliquid, an exchange that is built into it | they are the wallet's own requests, which no page and no node can route; [two of MetaMask's settings keep the account and the payment out of them](#what-a-wallet-tells-its-maker) | with MetaMask as it comes: the device next to its account, and each payment before it is signed, its amount encrypted |
| A customer's browser | the store's own server; on the demo site, GitHub Pages | it is the shop that the customer is visiting: the page comes from there, with Zama's public key files, so nothing is fetched from Zama's storage | what any shop sees of a visitor, and it knows the invoice already. GitHub Pages is not told: the demo's links carry the invoice behind a `#`, as every link to a proof carries its transaction, and a browser does not send that part |
| Every tunnel | Nym's directory, `validator.nymtech.net`, and an entry gateway | this is the way into the mixnet | that this machine uses Nym, not for what |
| BTCPay Server | Kraken's public prices; for a store that does not price in dollars, also the price source it has chosen | BTCPay Server's own rate engine asks, which the plugin only gives a rule | the same list of currencies every time: no invoice, amount or address |
| A browser | BscScan, this repository, or the demo site's copy of a proof, if someone follows a link to it | a step of the visitor's own, without a Referer; that copy goes through the mixnet as well | to BscScan, which transaction or address this device looks up |

The plugin talks to the helper on the same machine or on the store's private network, and to nobody else. BTCPay
Server's other connections (the Bitcoin network, its plugin directory, mail) are BTCPay Server's, with or without the
plugin.

What the mixnet does not change: transactions, addresses and the encrypted amounts are on a public chain. And one page's
requests share a tunnel, so whoever answers them can tell that they belong together, but not which device sent them.

An exit of the mixnet sees which of these hosts a tunnel asks, when, and how much, but not what: TLS reaches from the
page or the program to the host. Somebody who watches both a device's line and the chain could try to match the two by
their times. The mixnet mixes and delays packets against that; how well is not measured here.

### The wallet node

A page can propose a network to a wallet, but the wallet makes its own connections, so without help the payment itself
would leave by one of them. `npm run wallet-node` in [`helper/`](helper/) is a node for the wallets on the same machine.
It passes every request of a wallet, the signed transactions included, through a tunnel of its own to BNB Chain's
testnet node.

```sh
cd helper
npm ci
npm run wallet-node    # then give the wallet http://127.0.0.1:8597 as the RPC URL of BNB Smart Chain testnet
```

It sees no key: what reaches it is signed already. It listens on this machine alone, and answers programs and browser
extensions, not websites. When the answer to a transaction is lost on its way back, it asks the chain's node for that
transaction and, if it is there, gives the wallet its hash: a payment that arrived should not look like one that failed.
The demo site's own wallets do the same, so that none pays twice.

### What a wallet tells its maker

Wallets also ask services of their makers, past every node in their settings. So we paid with a real MetaMask (13.61.1,
in Chrome) by way of the wallet node, and noted each request of the extension from the opening of the pay page on. A
stand-in took the mixnet's place in this test, which makes no difference to MetaMask. Its calls to BNB Smart Chain
testnet's node and the payment that it signed went to the wallet node. The rest depends on its settings:

| MetaMask's settings | Who else got the account's address | Who else got the payment |
| --- | --- | --- |
| as they come, its statistics declined | its maker's services for security, signatures and notifications; Hyperliquid, an exchange that is built into it | its maker's security service, before it was signed, with the address of the store's site |
| *Settings → Privacy → Basic functionality* off | Infura's nodes for eight other networks, asked for the balances there | nobody |
| the same, and this network alone chosen in the list above the tokens | nobody | nobody |

The amount was in none of it, for the payment that MetaMask signs holds the encrypted one. In the last case MetaMask
still asked its maker for the names of the contracts involved, the checkout's as it showed the payment, and signed in
there with an identifier of the wallet that does not name its accounts. So its maker can still match the device with a
payment on chain by the time. And a wallet that ran with the first settings until then has named its accounts already.

The first of the two settings has a price: it ends MetaMask's warnings of scams as well. A wallet made with a Google,
Apple or Telegram login cannot switch it off; one made with a recovery phrase can, right when it is made
([MetaMask's help](https://support.metamask.com/configure/privacy/how-to-adjust-metamask-privacy-settings/)).

## Why nothing slips past

1. **The browser refuses.** The Content-Security-Policy of `pay-nym.html`, `merchant-nym.html` and `proof-nym.html` lets
   them, and Zama's encryption worker with them, connect to the server they came from and to nobody else. The tunnel
   runs in a hidden frame, `nym-tunnel.html`, whose own policy allows requests to Nym's directory alone, and WebSockets
   to any host, because anyone can run a gateway. What is refused in the page, in Zama's worker or in the frame is shown
   on the page. (Nym's own worker inside the frame is under the frame's policy too, but the browser tells only that
   worker of it.)
2. **The helper and the wallet node refuse.** [`guard.ts`](helper/src/nym/guard.ts) sits below everything in Node that
   opens a TCP connection, whichever library asks, and refuses before a name is looked up. It guards the program's own
   thread, and neither program starts another. Only the tunnel's own process may connect, and not to the hosts that
   belong in the mixnet. `GET /v1/info` of the helper and `GET /` of the wallet node list what was refused.
3. **The plugin refuses.** With `BTCPAY_ZAMA_ROUTE=nym` its HTTP client connects to the helper only, without redirects
   or a proxy. Each request carries `Helper-Route: nym`, and a helper on another route answers it with an error.
4. **Nothing falls back.** A request waits for a tunnel, two minutes in the helper and five in a page, and then fails
   with "No answer through Nym". Two waits are shorter. BTCPay Server makes an invoice without cUSDC when the helper has
   not confirmed the store's delegation within ten seconds, and Zama's SDK gives up its check of the public key after
   some forty, so the pay page starts the encryption a second time before it reports an error. A misspelt route stops
   the helper, or turns the payment method off.

## When a tunnel dies

Exits fail: of the 28 tunnels of our first runs, 4 gave no answer or were refused by the chain's node. So each tunnel
lives in a place that ends with it, a process or a frame, and the route opens the next one by itself:

- when a tunnel is not set up within 90 seconds, or the first question through it has no answer within 40;
- when the chain's node stops answering through a tunnel that stood, twice in a row;
- when the chain's node refuses its exit, with HTTP 403 or 429: at once if that is its first answer, and later once it
  has said nothing else for 35 seconds. Many people share an exit, and a short refusal passes by itself;
- at six hours of age, since [Nym's Node client stops after about nine](https://github.com/nymtech/nym/issues/7557). The
  old one goes when the new one stands.

Requests that were under way when a tunnel ended, or waited for their turn, go through the next one. A node that says it
is busy (HTTP 429 or 5xx) is asked again, up to four times, with pauses of 7.5 seconds in all; what Zama's relayer says
is left to Zama's SDK. And a quiet tunnel is asked something every 35 seconds, because
[an exit forgets one that is silent for a minute](https://github.com/nymtech/nym/issues/7558).

## One connection to each host

Nym's module keeps one open connection to each host. Whoever finds it in use has another one opened, one at a time,
through the whole mixnet and with a TLS handshake of its own, which takes longer than most answers. In our first
measurement the merchant page asked the chain's node for four stretches of blocks at a time, as it does on the direct
route, and the list of a day's payments took 66 seconds. Since then:

- the route sends the requests for a host one after the other, each over the open connection. When an answer takes
  longer than two and a half seconds, about what a new connection takes, the next request goes all the same. A host that
  has not answered yet gets ten, since its name is looked up first;
- the pages put the chain reads of one moment into one JSON-RPC request, and Zama's SDK is told to ask together what it
  can;
- the pay page encrypts the amount as soon as the wallet is connected, and on the demo site as soon as the page opens,
  while the customer looks at it. Before, the customer waited for it after pressing Pay, a minute or so through Nym;
- the merchant page asks for no more than it needs. Large answers are slow, because a page's connection carries 8 KB per
  round trip: at more,
  [Nym's module loses part of what is sent, as we reported](https://github.com/nymtech/nym/issues/7569). So for a block
  whose logs the first node has dropped, the page reads the block's transactions and the receipts of those that name the
  checkout contract, and not the receipts of the whole block, which can take hundreds of kilobytes. And it has three
  amounts decrypted at a time: the relayer's answer carries some 30 KB for each, and a call through the tunnel ends
  after 45 seconds.

The plugin reads such blocks from the second node by their headers, whose filter tells which of them may hold a payment,
and then the receipts of those. On the direct route it takes up to 1,000 blocks at a time from there. Through Nym, where
every request takes about a second, it asks the first node for ever narrower stretches, and the second one for the
single blocks whose logs are gone. That can take hours after the server was off for days. And it needs a first node that
still answers for old blocks without a payment, as the default one does: with one that has dropped them all, it would
take days. New payments do not wait for it, and those made soon after the stop began come first.

## Measured

<!-- measured: routing/report.mjs writes from here -->

Measured [on a GitHub Actions runner](https://github.com/Salardx/zama-btcpay/actions/runs/52772287984) on 2026-12-30: 3 rounds on the direct route, then 3 through
Nym on the same machine. Each round is a real payment on BSC testnet, decrypted by the helper and listed by the
merchant page. Then the store proves on chain that it was paid at least 1 cUSDC this month, and the proof page shows
the answer. On BscScan:

- the payments: direct [1](https://testnet.bscscan.com/tx/0xf347b6015534816432efa581b0f3e959144d4b25e4c8e3381a70414c38f2239c), [2](https://testnet.bscscan.com/tx/0x07d8fcc3f68aa60179f590e7c517a0fe9d61a03d0cd7172d8b24909f01ebcb84), [3](https://testnet.bscscan.com/tx/0xe13949372139255c9300e472e335a80a73f0561247645c768819c23a754c73e0); through Nym [1](https://testnet.bscscan.com/tx/0x518b345e82b407715624ab70165fba95ca46cfb1128d9fdd294996979d1e6864), [2](https://testnet.bscscan.com/tx/0x5e25b090f08162959cdd7c14ee53e34a5d809d7d2b1a406d70f54f867c8bf1e2), [3](https://testnet.bscscan.com/tx/0x7db145bd0dffa56aca7d19939fa257721f82372bc3513aa3cb488b40536fc993)
- the proofs: direct [1](https://testnet.bscscan.com/tx/0xc5eb85881d905ee9121c1bfb7c099fda1e56983fa59e6df353930beed6ebfa03), [2](https://testnet.bscscan.com/tx/0x2d7ad4e72738b9fd42a5e8f610d18a74680329a8f45fc5281ed922246a3bb06f), [3](https://testnet.bscscan.com/tx/0x13438b58804cd924937a9b20b2e986e16947eaf69ff2c086826509ffeddd3374); through Nym [1](https://testnet.bscscan.com/tx/0xacc316e182146caffd62c4bc152adc8e7a1e21ef46f15c61869a9810ffe88229), [2](https://testnet.bscscan.com/tx/0xd84786a1642e8bfe845d91c2582823614604bced5dbbde6defefb709d8d4589c), [3](https://testnet.bscscan.com/tx/0x1829f92309e7b3217ea369da3f2c57a2e76f59cf6a7ecb8d7f360b29c289563b)

### Does anything go around the mixnet?

All 17 checks passed.

| Check | Direct route, the control | Through Nym |  |
| --- | --- | --- | --- |
| Address that an echo service sees, asked from the pay page | the machine's own: 52.180.151.16 | Nym's exits: 185.254.197.112, 103.82.101.69, 185.246.188.216 | PASS |
| Address that it sees, asked by the wallet node | the machine's own (asked by the measuring program): 52.180.151.16 | Nym's exit: 180.131.145.17 | PASS |
| Address that it sees, asked by the store's helper | the machine's own (asked by the measuring program): 52.180.151.16 | Nym's exit: 141.227.135.132 | PASS |
| XMLHttpRequest from the pay page to the chain's node | HTTP 200 | refused by the page's policy (connect-src) | PASS |
| WebSocket from the pay page to the chain's node | connected | refused by the page's policy (connect-src) | PASS |
| XMLHttpRequest from Zama's encryption worker to the chain's node | HTTP 200 | refused by the page's policy (connect-src) | PASS |
| WebSocket from Zama's encryption worker to the chain's node | connected | refused by the page's policy (connect-src) | PASS |
| XMLHttpRequest from the merchant page to the chain's node | HTTP 200 | refused by the page's policy (connect-src) | PASS |
| WebSocket from the merchant page to the chain's node | connected | refused by the page's policy (connect-src) | PASS |
| XMLHttpRequest from the proof page to the chain's node | HTTP 200 | refused by the page's policy (connect-src) | PASS |
| WebSocket from the proof page to the chain's node | connected | refused by the page's policy (connect-src) | PASS |
| XMLHttpRequest from the tunnel's frame to the chain's node | has no such place | refused by the page's policy (connect-src) | PASS |
| From the helper and the wallet node to the chain's node, around the route: fetch, kept from before the route; https.get; tls.connect; net.connect; WebSocket | 5 of 5 reached it | the guard refused all 10 | PASS |
| Connections that these processes opened themselves, and threads that they started, by Node's own notices | 9, to bsc-testnet.bnbchain.org, relayer.testnet.zama.org | none | PASS |
| Connections of the processes that hold their tunnels, by the guard in each | has no such process | only Nym's directory and gateways: validator.nymtech.net:443, kh1.oceanus-nym-vpn-exit.ch:9001, exits-nl-16.aurorasky.org:9001, nym-exit.johannesburg.unclelem.uk:9001, france1.nymgateway.com:9001 | PASS |
| WebSockets of the pages, their workers and their tunnels' frames, by the browser | 4, to bsc-testnet-rpc.publicnode.com:443 | 22 in 10 pages, all to Nym's entry gateways | PASS |
| Names of the chain's node, the relayer and the others, in DNS queries and TLS greetings of the whole machine | seen 283 times | none | PASS |

| Name on the wire |  | Direct | Through Nym |
| --- | --- | --- | --- |
| `bsc-testnet-rpc.publicnode.com` | BNB Smart Chain testnet's node | 85 | 0 |
| `bsc-testnet.bnbchain.org` | BNB Chain's own node, for the wallet, the proof page and blocks that the first one has dropped (on the direct route the helper asks it as well) | 93 | 0 |
| `relayer.testnet.zama.org` | Zama's relayer | 42 | 0 |
| `ethereum-sepolia-rpc.publicnode.com` | Ethereum's test network, where Zama registers its key | 10 | 0 |
| `s3.eu-west-1.amazonaws.com` | Zama's key files, which the direct route downloads | 16 | 0 |
| `api.ipify.org` | the echo service | 20 | 0 |
| `s3-r-w.eu-west-1.amazonaws.com` | another name of theirs | 10 | 0 |
| `bsc.publicnode.com` | another name of theirs | 7 | 0 |

<details><summary>Every other name heard on the Nym route</summary>

- Nym's directory and entry gateways: `exit-gatewayfsf.testnet25.capetown:9001`, `exits-nl-16.aurorasky.org:9001`, `france1.nymgateway.com:9001`, `kh1.oceanus-nym-vpn-exit.ch:9001`, `nym-exit-4.openstake.net:9001`, `nym-exit-be01.hermes-stakepool.de:9001`, `nym-exit.ca12.bhsysmx.st:9001`, `nym-exit.johannesburg.unclelem.uk:9001`, `nym-exit.latvia.turquoiselab.io:9001`, `nym-exit.nl-1.silentriver.foo:9001`, `nym-exit.node13.vinlexnodes.xyz:9001`, `possum.jeffrichards.io:9001`, `stake-13.turquoiselab.io:9001`, `uzo18.turquoiselab.io:9001`, `validator.nymtech.net`, `vmi3550337.contaboserver.net:9001`
- The machine's own and the browser's own: `content-autofill.googleapis.com`, `glb-p4a577-public-internal.githubapp.com`, `hosted-compute-request-orchestrator-prod-eus-01.githubapp.com`, `hosted-compute-watchdog-prod-eus-01.githubapp.com`, `www.gstatic.com`

</details>

### What does it cost in time?

Median, with the lowest and the highest in brackets. On the direct route, encrypting the amount includes the download
of Zama's key files, 4.6 MB from Zama's storage; through Nym they come with the page, from the store's server. A tunnel
opens its connection to the node while it is set up, and the one to the relayer right after. The page encrypts the amount
while the customer looks at the balances; one who presses Pay sooner waits for the rest first. The approval, which the
wallet gives once an hour, is not counted.

| Flow | Direct | Through Nym |
| --- | --- | --- |
| Tunnel setup, a page: from opening it to the first answer through Nym | – | 21 s (18 s to 49 s) |
| Tunnel setup, the helper or the wallet node: from its start to the first answer through Nym | – | 43 s (25 s to 61 s) |
| Pay page: a small request to a new host, the echo service, with its name lookup and its connection | 84 ms (71 ms to 88 ms) | 7.8 s (7.7 s to 22 s) |
| Pay page: balance and approval, two chain reads | 152 ms (148 ms to 181 ms) | 884 ms (651 ms to 890 ms) |
| Pay page: decrypting the customer's balance, chain and relayer | 3.9 s (3.8 s to 4.0 s) | 14 s (13 s to 18 s) |
| Pay page, from the moment the wallet is connected: checking Zama's key on Ethereum's test network, encrypting the amount, and its proof checked by the relayer | 14 s (13 s to 14 s) | 49 s (48 s to 52 s) |
| Wallet: nonce, gas and gas price, the signed payment and its block | 1.5 s (984 ms to 1.6 s) | 8.2 s (6.8 s to 12 s) |
| Pay page: the payment's receipt, from the chain | 110 ms (103 ms to 112 ms) | 2.6 s (2.0 s to 3.6 s) |
| Pay page: decrypting what was paid, chain and relayer | 5.8 s (5.8 s to 8.4 s) | 15 s (14 s to 44 s) |
| Pay page: the whole payment, from pressing Pay to showing what was paid | 7.6 s (7.0 s to 10 s) | 31 s (24 s to 54 s) |
| Merchant page: checking the delegation, one chain read | 140 ms (135 ms to 172 ms) | 2.2 s (1.6 s to 2.8 s) |
| Merchant page: a day's payments, twenty log reads or more, and the blocks that the node has dropped | 211 ms (196 ms to 240 ms) | 4.5 s (3.8 s to 8.2 s) |
| Merchant page: decrypting the list, chain and relayer | 4.2 s (4.2 s to 4.4 s) | 23 s (16 s to 27 s) |
| Merchant page: decrypting the month's total, chain and relayer | 3.3 s (3.2 s to 3.3 s) | 13 s (12 s to 17 s) |
| Merchant page: a proof about that total: the wallet's signed transaction, its block and its receipt | 1.1 s (1.1 s to 1.5 s) | 6.7 s (6.6 s to 10 s) |
| Proof page: the proof's receipt and block from the chain, and decrypting its answer, chain and relayer | 6.7 s (6.6 s to 9.1 s) | 25 s (20 s to 30 s) |
| Server: the newest block | 77 ms (77 ms to 129 ms) | 613 ms (593 ms to 800 ms) |
| Server: payment logs of 5,000 blocks | 108 ms (91 ms to 108 ms) | 1.9 s (680 ms to 4.1 s) |
| Server: decrypting a payment's amount, chain and relayer, the try that succeeded | 2.7 s (2.7 s to 3.8 s) | 15 s (11 s to 16 s) |
| Server: finding a payment by its block's header and receipts, as when the node has dropped its logs | 207 ms (196 ms to 209 ms) | 5.5 s (3.4 s to 8.9 s) |

Blocks that a day's list took from the second node, since the first had dropped their logs: none on the
direct route, none through Nym.

10 pages went through Nym: 9 with one tunnel each; 1 met an exit that gave no answer or gave out, and replaced it.
The helper used 2 tunnels in all: 67 requests answered, 0 not.
The wallet node used 2 tunnels in all: 54 requests answered, 0 not.
At the end the helper was asked every 20 seconds for 10 minutes: 29 of 29 questions were answered.

<!-- to here -->

## How it is measured

[`routing/measure.mjs`](routing/measure.mjs) runs the store's pages in Chrome, the helper and the wallet node as they
ship, and pays 1.50 cUSDC on BNB Smart Chain testnet in each round: the customer pays, the payment is found in the logs,
the helper decrypts its amount, and the store lists it, decrypts the total of its month and proves that this reached 1
cUSDC. A browser that knows no more than the proof's link then reads the answer. It does so on the direct route first,
which is the control and has no tunnel and no wallet node, and then through Nym. On each route it

- times each step, from the tunnel's set-up to the store's list, its total and the answer to its proof;
- finds out which address the echo service sees: through Nym from the page, the wallet node and the helper; on the
  direct route from the page and from the measuring program, which both have the machine's own;
- tries to reach the chain's node around the route: with `XMLHttpRequest` and a WebSocket in the pay page, the merchant
  page, the proof page and Zama's encryption worker, with `XMLHttpRequest` in the tunnel's frame, and in five ways in
  the processes of the helper and the wallet node;
- listens to the whole machine with tshark, and keeps each name that can be read in DNS queries and in the greetings of
  TLS and QUIC connections. Names that would hide others, those of public name services over HTTPS and of Cloudflare's
  encrypted greetings, fail the run as a leak does;
- notes every connection that the helper and the wallet node open themselves, and every thread that they start;
- notes where the tunnels themselves connect to, since a connection to a bare address has no name to be heard: the guard
  in the processes of the helper's and the wallet node's tunnels notes each of theirs, and the browser tells of the
  WebSockets of a page, its workers and its tunnel's frame, once their handshake goes out.

[`routing/report.mjs`](routing/report.mjs) turns the results into the section above. A check passes only if the same
check found something on the direct route. What that route does not have has no such control: the tunnels, the wallet
node, which is held against the helper's tries, and threads, since the helper starts none on either route. One check
that does not pass fails the run.

Two parts are stand-ins. The wallet is a test wallet that signs in the measuring program and approves everything by
itself; its node on the Nym route is the real wallet node. And the measuring program does what the plugin does: it finds
the payment, through the helper on the Nym route, and has the helper decrypt it. That BTCPay Server with the plugin goes
no other way is what the plugin's own tests check. In
[`RouteTests`](plugin/tests/BTCPayServer.Plugins.Zama.Tests/RouteTests.cs) its HTTP client refuses every address but the
helper's before it connects, and in [`HostTests`](plugin/tests/BTCPayServer.Plugins.Zama.Tests/Host/HostTests.cs) BTCPay
Server takes payments from the invoice to its settlement with nobody but the helper to ask.

The workflow [*Nym routing report*](.github/workflows/routing.yml) does all this on a GitHub Actions runner. It is
started by hand, since each run spends a little tBNB, and
[each run's summary](https://github.com/Salardx/zama-btcpay/actions/workflows/routing.yml) shows the section above as it
came out that time. On a machine of your own, with Node 24 and Chrome:

```sh
(cd helper && npm ci); (cd video && npm ci); (cd web && npm ci && npm run build)
cd routing
export PAYER_KEY=0x…    # a BNB Smart Chain testnet key with 0.003 tBNB
node measure.mjs --route=direct --capture
node measure.mjs --route=nym --capture
node report.mjs out/direct.json out/nym.json
```

`--capture` needs tshark and sudo, and when it is done it ends every tshark on the machine. Without it the report's last
check fails, since nothing listened. The report names the address of the machine that measured, which at home is your
own: look at it before you publish it.
