# Routing report

cUSDC hides how much a store was paid. It does not hide who asks about the payment: BNB Smart Chain's node and Zama's
relayer see the customer's network address next to the wallet's, and the address of the store's server next to the
store's. On the route through [Nym's mixnet](https://nym.com) they see an exit of the mixnet instead.
[A short video](https://salardx.github.io/zama-btcpay/video/#nym) shows a payment that takes it.

The route is a switch, off unless it is set, for each part that talks to the outside:

| Part | How it is switched on |
| --- | --- |
| The store's server | `HELPER_ROUTE=nym` for the decryption helper and `BTCPAY_ZAMA_ROUTE=nym` for BTCPay Server |
| The pay page and the merchant page | they follow the server: its checkout opens `pay-nym.html`, its store page links to `merchant-nym.html`. On the [demo store](https://salardx.github.io/zama-btcpay/) it is a box to tick |
| A wallet | [the wallet node](#the-wallet-node), run next to it |

Each part sets up a tunnel of its own with Nym's [`mix-fetch`](https://www.npmjs.com/package/@nymproject/mix-fetch).

## Every outbound flow

### Through the mixnet

| From | To | What for |
| --- | --- | --- |
| Pay page and merchant page | BNB Smart Chain testnet's node, `bsc-testnet-rpc.publicnode.com` | balances, approvals, receipts, payment logs, the store's delegation, Zama's contracts on that chain |
| Merchant page; helper, for the plugin | BNB Chain's own testnet node, `bsc-testnet.bnbchain.org` | the blocks whose payment logs the first one has dropped, and their receipts |
| Pay page | Zama's relayer, `relayer.testnet.zama.org` | the encrypted amount with its proof, once the wallet is connected |
| Pay page and merchant page | Zama's relayer | decrypting balances and payments for the wallet that signed the permit |
| Pay page | Ethereum's test network, `ethereum-sepolia-rpc.publicnode.com` | checking Zama's public key against Zama's contract |
| Wallet, by way of the wallet node | BNB Chain's own testnet node, `bsc-testnet.bnbchain.org` | nonce, gas, **the signed transactions**, what became of them |
| Helper, for the plugin | BNB Smart Chain testnet's node | the newest block, payment logs, block times, the store's delegation |
| Helper | BNB Smart Chain testnet's node and Zama's relayer | decrypting the amounts paid to the store |
| Every tunnel | the chain's node; for the pages and the helper also Zama's relayer | a small question to each when it is new, and later to the node, after 35 quiet seconds or when an answer is late: does the tunnel still work? |
| Every tunnel | an echo service, `api.ipify.org` | the address of its exit, which the page and the helper then show |
| Every tunnel | a public name service, Quad9's at `9.9.9.9`, or Cloudflare's or Google's if it does not answer | looking up the names above, over HTTPS |

### Outside it, and why

| From | To | Why it is not in the mixnet | What it gives away |
| --- | --- | --- | --- |
| A wallet without the wallet node | the node in its settings | a page can propose a network to a wallet, but the wallet makes its own connections; the wallet node closes this one | the device next to its account, to that node |
| A customer's browser | the store's own server; on the demo site, GitHub Pages | it is the shop that the customer is visiting: the page comes from there, with Zama's public key files, so nothing is fetched from Zama's storage | what any shop sees of a visitor, and it knows the invoice already. GitHub Pages is not told: the demo's links carry the invoice behind a `#`, and a browser does not send that part |
| Every tunnel | Nym's directory, `validator.nymtech.net`, and an entry gateway | this is the way into the mixnet | that this machine uses Nym, not for what |
| BTCPay Server | Kraken's public prices; for a store that does not price in dollars, also the price source it has chosen | BTCPay Server's own rate engine asks, which the plugin only gives a rule | the same list of currencies every time: no invoice, amount or address |
| A browser | BscScan or this repository, if someone follows a link to it | a step of the visitor's own, in a new tab and without a Referer | which transaction or address this device looks up |

The plugin talks to the helper on the same machine or on the store's private network, and to nobody else. BTCPay
Server's other connections (the Bitcoin network, its plugin directory, mail) are BTCPay Server's, with or without the
plugin. A wallet may also call its maker's services, for prices or token lists: its own settings say which.

What the mixnet does not change: transactions, addresses and the encrypted amounts are on a public chain. And one page's
requests share a tunnel, so whoever answers them can tell that they belong together, but not which device sent them.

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

## Why nothing slips past

1. **The browser refuses.** The Content-Security-Policy of `pay-nym.html` and `merchant-nym.html` lets them, and Zama's
   encryption worker with them, connect to the server they came from and to nobody else. The tunnel runs in a hidden
   frame, `nym-tunnel.html`, whose own policy allows requests to Nym's directory alone, and WebSockets to any host,
   because anyone can run a gateway. What is refused in the page, in Zama's worker or in the frame is shown on the page.
   (Nym's own worker inside the frame is under the frame's policy too, but the browser tells only that worker of it.)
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
- the pay page encrypts the amount as soon as the wallet is connected, while the customer looks at the balances. Before,
  the customer waited for it after pressing Pay, most of a minute through Nym;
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
<!-- to here -->

## How it is measured

[`routing/measure.mjs`](routing/measure.mjs) runs the store's pages in Chrome, the helper and the wallet node as they
ship, and pays 1.50 cUSDC on BNB Smart Chain testnet in each round: the customer pays, the payment is found in the logs,
the helper decrypts its amount, and the store lists it. It does so on the direct route first, which is the control and
has no tunnel and no wallet node, and then through Nym. On each route it

- times each step of a payment, from the tunnel's set-up to the store's list;
- finds out which address the echo service sees: through Nym from the page, the wallet node and the helper; on the
  direct route from the page and from the measuring program, which both have the machine's own;
- tries to reach the chain's node around the route: with `XMLHttpRequest` and a WebSocket in the pay page, in the
  merchant page and in Zama's encryption worker, with `XMLHttpRequest` in the tunnel's frame, and in five ways in the
  processes of the helper and the wallet node;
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
