# Routing report

cUSDC hides how much a store was paid. It does not hide who asks about the payment: BNB Smart Chain's node and Zama's
relayer see the customer's network address next to the wallet's, and the address of the store's server next to the
store's. On the route through [Nym's mixnet](https://nym.com) they see an exit of the mixnet instead.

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
| Pay page and merchant page | BNB Smart Chain testnet's node, `bsc-testnet-rpc.publicnode.com` | balances, approvals, receipts, payment logs, the store's delegation |
| Merchant page | a second node, `bsc-testnet.drpc.org` | the few old payment logs that the first one has dropped |
| Pay page | Zama's relayer, `relayer.testnet.zama.org` | the encrypted amount with its proof |
| Pay page and merchant page | Zama's relayer | decrypting balances and payments for the wallet that signed the permit |
| Pay page | Ethereum's test network, `ethereum-sepolia-rpc.publicnode.com` | checking Zama's public key against Zama's contract |
| Wallet, by way of the wallet node | BNB Chain's own testnet node, `bsc-testnet.bnbchain.org` | nonce, gas, **the signed transactions**, what became of them |
| Helper, for the plugin | BNB Smart Chain testnet's node | the newest block, payment logs, block times, the store's delegation |
| Helper | BNB Smart Chain testnet's node and Zama's relayer | decrypting the amounts paid to the store |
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

Exits fail: in our first runs 2 of 14 gave no answer. So each tunnel lives in a place that ends with it, a process or a
frame, and the route opens the next one by itself:

- when a tunnel does not stand within two and a half minutes;
- when the chain's node does not answer through it, twice in a row;
- when the chain's node refuses its exit, with HTTP 403 or 429: at once if that is its first answer, and later once it
  has said nothing else for 35 seconds. Many people share an exit, and a short refusal passes by itself;
- at six hours of age, since [Nym's Node client stops after about nine](https://github.com/nymtech/nym/issues/7557). The
  old one goes when the new one stands.

Requests that were under way when a tunnel ended go through the next one. A node that says it is busy (HTTP 429 or 5xx)
is asked again, up to four times in eight seconds. And a quiet tunnel is asked something every 35 seconds, because
[an exit forgets one that is silent for a minute](https://github.com/nymtech/nym/issues/7558).

## Measured

<!-- measured: routing/report.mjs writes from here -->
<!-- to here -->

## How it is measured

[`routing/measure.mjs`](routing/measure.mjs) runs the store's pages in Chrome, the helper and the wallet node as they
ship, and pays 1.50 cUSDC on BNB Smart Chain testnet in each round: the customer pays, the payment is found in the logs,
the helper decrypts its amount, and the store lists it. It does so on the direct route first, which is the control, and
then through Nym. On both routes it

- times every flow;
- finds out which address the echo service sees, from the page, the wallet node and the helper. On the direct route all
  three have the machine's own;
- tries to reach the chain's node around the route: with `XMLHttpRequest` and a WebSocket in the pay page, in the
  merchant page and in Zama's encryption worker, with `XMLHttpRequest` in the tunnel's frame, and in five ways in the
  processes of the helper and the wallet node;
- listens to the whole machine with tshark, and keeps each name that can be read in DNS queries and in the greetings of
  TLS and QUIC connections. Names that would hide others, those of public name services over HTTPS and of Cloudflare's
  encrypted greetings, fail the run as a leak does.

[`routing/report.mjs`](routing/report.mjs) turns the results into the section above. A check passes only if the same
check found something on the direct route, except in the tunnel's frame, which that route does not have. One that does
not pass fails the run.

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

`--capture` needs tshark and sudo. Without it the report's last check fails, since nothing listened.
