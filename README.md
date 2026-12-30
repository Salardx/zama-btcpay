# Confidential cUSDC payments for BTCPay Server

[![Build and test](https://github.com/Salardx/zama-btcpay/actions/workflows/build.yml/badge.svg)](https://github.com/Salardx/zama-btcpay/actions/workflows/build.yml)

A BTCPay Server plugin, a checkout contract and a small decryption helper that let a store take Zama's confidential
USDC (cUSDC) on BNB Smart Chain. The customer's browser encrypts the amount before it pays. The chain shows that an
invoice was paid, by whom and to whom, but not how much. The store's server reads the amount with a key that can
decrypt and cannot spend, and settles the invoice on its own. With a switch, the pay page and the store's server reach
the chain and Zama through [Nym's mixnet](#the-route-through-nyms-mixnet), which hides their network addresses as well.
The customer's wallet can join them, through a small node on its own machine.

Built for the BNB Privacy Hackathon, Zama and Nym tracks. It runs on BNB Smart Chain testnet, with test money.

| | |
| --- | --- |
| Live demo | [salardx.github.io/zama-btcpay](https://salardx.github.io/zama-btcpay/): a demo store, the pay page and the merchant page, on BSC testnet ([how to try it](#try-the-live-demo)) |
| Videos | [the plugin at work in BTCPay Server](https://salardx.github.io/zama-btcpay/video/), and [the same payment through Nym's mixnet](https://salardx.github.io/zama-btcpay/video/#nym): each under three minutes, with captions and no voice, recorded in GitHub Actions by [`video.yml`](.github/workflows/video.yml) |
| Routing report | [ROUTING.md](ROUTING.md): every outbound flow, in Nym's mixnet or outside it and why, what stops a bypass, and what real payments measured on both routes |
| Checkout contract | ConfidentialCheckout [`0x64893fc6404B9ca5c9878b9D23eB9eAbAD4AaDAE`](https://testnet.bscscan.com/address/0x64893fc6404B9ca5c9878b9D23eB9eAbAD4AaDAE), BNB Smart Chain testnet (chain 97), [verified on Sourcify](https://repo.sourcify.dev/97/0x64893fc6404B9ca5c9878b9D23eB9eAbAD4AaDAE) |
| Token | Zama's confidential USDC on BSC testnet (cUSDCMock) [`0xbD875FBC6048461f703691793049Da082CeF9e78`](https://testnet.bscscan.com/address/0xbD875FBC6048461f703691793049Da082CeF9e78), 6 decimals |

## Why a store needs this

Stablecoins on a public chain make a poor till. Every payment tells the world what a customer paid, and a store's
address adds up its revenue for anyone who looks: competitors, suppliers, anyone who learns which address is the
store's. A customer's payments show what they buy and where.

BTCPay Server is the open-source, self-hosted payment processor: no company in the middle, payments straight to the
store's own wallet. This plugin keeps that and adds confidentiality. The amount travels and stays encrypted with
Zama's fully homomorphic encryption (FHE). The payment still goes straight from the customer to the store's address,
and the store's own server still settles the invoice, without anyone holding its funds or its keys.

## What stays encrypted, and who can decrypt it

| | On chain, for everyone | Who can read it |
| --- | --- | --- |
| The amount paid | an encrypted handle (`euint64`), in the checkout's `InvoicePaid` event and in the token's own transfer event | the customer, the store, and the key the store delegates to |
| cUSDC balances | encrypted handles | each holder, and the keys it delegates to |
| Customer, store, token, block and time | in the clear | everyone |
| The invoice reference | 32 random bytes, in the clear | everyone, but only the store's BTCPay Server knows which invoice it names |

- **The right to decrypt.** Zama's access control list (ACL) records who may decrypt each encrypted value. The token
  grants the customer and the store access to the amount that moved. The checkout contract keeps nothing.
- **The store's server.** The store delegates decryption of its cUSDC to the key of the decryption helper, a small
  service next to its BTCPay Server (Zama's delegated user decryption: one transaction from the store's wallet, with
  an end date). A delegation lets that key read. It gives no right to move the store's funds, and the key holds none
  of its own.
- **How the number reaches the server.** The helper signs a decryption request with that key. Zama's relayer and key
  management service answer with the amount encrypted to a transport key that only the helper holds, in memory, and
  the helper decrypts it there. It hands the number to the plugin over an API that needs a shared secret, and its log
  carries no amount and no handle.
- **What the store keeps.** The plugin records the clear amount as the invoice's payment in BTCPay Server's database,
  as any payment method does: the store's books, on the store's server. Its log names invoices and transactions, not
  amounts, except to note a payment that moved nothing.
- **Shielding is public, so the pay page shields round sums.** Turning USDC into cUSDC shows the amount going in.
  Shielding an invoice's exact amount just before paying would give the amount away, so the page only ever shields
  100, 1,000, 10,000… cUSDC, and on testnet mints test USDC first when the public balance holds less. A round sum
  shielded just before a payment still shows its order of magnitude; a customer who holds enough cUSDC already shows
  nothing, and can reveal the balance on the page, or just pay.
- **A short balance moves an encrypted zero.** A confidential token does not revert on a short balance, which would
  tell everyone the balance was short; it moves an encrypted zero instead. So the plugin decrypts every payment before
  it counts it, and an encrypted zero settles nothing.

## The route through Nym's mixnet

Encrypted amounts leave one trace: network addresses. The chain's node and Zama's relayer see the customer's next to the
wallet's, and the server's next to the store's. With the route switched on they see an exit of
[Nym's mixnet](https://nym.com) instead:

- **The pay page and the merchant page** have a second version. Its Content-Security-Policy lets the page reach its own
  server and nobody else, and a hidden frame holds the tunnel.
- **The store's server.** The helper asks the chain and the relayer through its tunnel, for BTCPay Server too, whose
  plugin then talks to the helper alone. The helper's process refuses every connection around the tunnel.
- **The customer's wallet** makes its own connections, which no page can route. The
  [wallet node](ROUTING.md#the-wallet-node) is a local RPC address for it, and sends the signed payment through a tunnel
  as well. Without it, the payment leaves by the wallet's own connection.

Nothing falls back to a direct connection: without a tunnel a request waits, and then fails. It is slower, and
[ROUTING.md](ROUTING.md) says by how much, next to every flow, the few that stay outside and why, and the checks.

To switch it on, start the helper with `HELPER_ROUTE=nym` and BTCPay Server with `BTCPAY_ZAMA_ROUTE=nym`. On the demo
store it is a box to tick.

## How a payment works

1. BTCPay Server makes the invoice: the amount due in cUSDC (priced as USDC), the store's address and a random
   32-byte reference. The checkout's QR code and button open the plugin's pay page.
2. The customer connects a wallet, and the browser encrypts the amount with Zama's SDK while the customer looks at the
   balances.
3. The customer presses Pay. Unless it did so in the last hour, the wallet first makes the checkout contract an operator
   of the customer's cUSDC, for an hour (ERC-7984's version of an allowance). Then it sends
   `pay(token, reference, store, encrypted amount, proof)`. The contract moves the customer's own cUSDC to the store
   and emits `InvoicePaid(reference, store, customer, token, encrypted amount)`.
4. The plugin reads `InvoicePaid` logs six blocks behind the newest block, finds the invoice by its reference, and
   checks the store's address, the token and the invoice's deadline.
5. The helper decrypts the amount under the store's delegation, and the plugin records it. BTCPay Server settles the
   invoice, or waits for the rest of a part payment.

```mermaid
sequenceDiagram
    participant B as BTCPay Server + plugin
    participant C as Customer's browser
    participant K as ConfidentialCheckout
    participant T as cUSDC (ERC-7984)
    participant H as Decryption helper
    B->>C: pay page: store address, amount, reference
    C->>C: encrypt the amount (Zama SDK)
    C->>K: pay(cUSDC, reference, store, encrypted amount, proof)
    K->>T: confidentialTransferFrom(customer, store, amount)
    Note over K: emits InvoicePaid with the encrypted amount
    B->>K: read InvoicePaid logs, six blocks deep
    B->>H: decrypt the handle for the store
    H-->>B: the amount
    Note over B: records the payment, settles the invoice
```

## What the customer and the store see

**The customer.** At BTCPay's checkout cUSDC is a payment method like the others. Its QR code and button open the pay
page, in three steps: connect a wallet, have enough cUSDC (on testnet: free test USDC, shielded in round sums), pay.
Once the payment is on chain, the page shows what everyone else sees there (the transaction, the reference, the
addresses, and the amount as an encrypted handle) and offers no second payment. Once the customer's wallet signs a
decryption permit, it also shows the amount that moved; if that was nothing, because the balance was short, the customer
can pay again.

**The store**, in BTCPay Server under *Wallets → cUSDC, confidential*:

- one receiving address of the store's own wallet, and a switch to offer cUSDC at checkout;
- decryption: the helper's key, whether the store's address has delegated to it and until when, and a link to the
  merchant page to delegate or renew (one transaction from the store's wallet). cUSDC is offered at checkout only
  while the delegation has at least an hour left; a payment that comes after it ends waits, for up to 30 days, until
  the store renews it;
- the chain: the newest block and how far the plugin has read, payments waiting for decryption, or the node's problem.

**The merchant page** (on the demo site, and served by the plugin) lists the payments to any address from public logs,
decrypts them once the store's wallet signs a permit (nothing goes on chain), and checks or sets the delegation.

## Try the live demo

The demo pages run in the browser and talk to BNB Smart Chain testnet and Zama's relayer; no server of ours stands
behind them.

1. Use a browser wallet that pages can find (MetaMask, Rabby or any EIP-6963 wallet) on BNB Smart Chain testnet,
   with a little tBNB for gas: BNB Chain's Telegram faucet,
   [`@bnbchain_official_bot`](https://t.me/bnbchain_official_bot), or its
   [web faucet](https://www.bnbchain.org/en/testnet-faucet), which asks for a little BNB on mainnet.
2. Open the [demo store](https://salardx.github.io/zama-btcpay/). To play the store as well, put your own address
   under *Paid to*.
3. Buy something. The pay page connects the wallet. Your cUSDC balance stays hidden until you reveal it, so the page
   offers to shield a round sum (100 cUSDC for a 12.50 purchase), with a button for free test USDC first when the
   wallet holds too little; a wallet that already holds enough cUSDC can reveal it, or just pay. The payment goes
   with the amount encrypted in your browser. The page then shows what the chain shows, and the amount once your
   wallet signs a decryption permit.
4. Open the merchant view, linked from the store, and list the store's payments: the amounts are encrypted for
   anyone. With your own address as the store, connect the same wallet and decrypt them.
5. For the route through Nym, tick *Check out through Nym's mixnet* on the demo store. The pay page then sets up its
   tunnel, which takes some twenty seconds, or up to a minute when an exit gives no answer. It shows the exit's
   address, and lists what goes through the tunnel and what does not.

The other half, the store's own server reading the amount and settling the invoice, needs a BTCPay Server with the
plugin: the video shows it, and [the plugin's section](#btcpay-server-plugin) says how to run it.

## Mainnet readiness

What is in place:

- **No funds within reach.** The contract holds no funds, no keys and no state, and it pulls only from the caller, who
  must have made it an operator. The helper's key can read the amounts of the stores that delegate to it and cannot
  spend; it is a secret of the server all the same. The plugin holds no key.
- **Tests on every part**, run on every push in GitHub Actions, with type checks, lint, dead-code checks and builds:
  - the contract, on Zama's mock: a payment both parties can decrypt and a stranger cannot; a short balance; a missing
    operator; the zero address as the store; proofs made for another contract or another sender; events filtered by
    store; decryption by a delegated key that cannot spend; and that the web pages' ABI matches the compiled contract;
  - the helper: its configuration, its API (the secret, the limits, malformed requests) and how Zama's errors map to
    what the plugin should do; its route through Nym (tunnels that die, stay silent, are refused or grow old, and the
    guard against connections around them); the wallet node; and that its container starts on each route, answers, and
    stops when told;
  - the web pages: amounts, invoice links, what the pay page mints or shields before paying (always a round sum), the
    wait for a payment to end (the wallet may speed it up or cancel it), reading decrypted values, and the list of
    payments, which takes from a second node the blocks that the first has dropped;
  - the plugin: the EVM encodings against viem's, from the deployed ABI; the log decoder; the helper and node clients
    against malformed, refused and silent answers; the settings; the rate rules through BTCPay's own engine; the pay
    link; the pay page's security headers; the listener on a fake node and clock (restarts, rests and wakes, a node
    that lags or has dropped blocks, a second one that is silent, an amount that is slow to come, a payment that cannot
    be matched to its invoice yet); the route through Nym; and a host test that runs BTCPay Server itself with the
    plugin, on PostgreSQL, against a fake node and a fake helper, on each route: invoices from creation to settlement, a
    part payment and then the rest, payments that must not count, a late payment, a restart while a payment waits for
    decryption, payments that a stop or a refused write left half recorded, and the store's and the customer's pages.
- **A listener that does not lose payments.** It picks up after a restart where it stopped. It rests while no cUSDC
  invoice is open, and when one opens reads on from some fifteen minutes before. The newest blocks come first: after a
  stop of more than 40 minutes or so, the plugin reads the older ones beside them, the oldest and the newest in turn.
  The public testnet node that it reads logs from drops a payment's logs after little more than an hour. What is gone
  there comes from BNB Chain's own node, which keeps every block but serves no logs: the filter in a block's header
  tells whether it may hold a payment, and then its receipts are read. The plugin does the same with whatever the first
  node refuses, as long as that one gives the newest block. What no node gives is asked for again for a month, after a
  minute at first and at last every hour, or every five minutes while a node does not answer, and the store's page says
  so. A node named in `BTCPAY_ZAMA_JSONRPC_URI` is the only one asked, so it should keep its receipts for longer than
  the server may be off. The amounts are decrypted beside the reading, in up to eight requests at a time, so one that is
  slow to come holds up neither new payments nor those of other stores. One that cannot be decrypted yet waits in BTCPay
  Server's database and is tried again and again, for up to 30 days; so is a payment that BTCPay failed to match to its
  invoice, or to store. A payment after the invoice's monitoring deadline is not counted.
- **Test money stays test money.** On a BTCPay Server that runs on Bitcoin's mainnet, the plugin takes no cUSDC.

What mainnet needs:

- Zama's protocol and a confidential stablecoin on BNB Smart Chain mainnet. The plugin then takes their addresses
  (chain, token, ACL) as a second network, and the checkout contract is deployed there. Today the chain, the token and
  the ACL are fixed to BSC testnet; the node, the checkout contract, the confirmations and the helper are set in BTCPay
  Server's configuration.
- A security review of the contract and of the settlement path before real money.
- The helper on a private network or behind TLS, next to BTCPay Server.

Limits today: one token on one chain; refunds go from the store's own wallet, outside the plugin; a top-up invoice
(one with no amount) cannot be paid in cUSDC, since the page needs an amount to encrypt; and a plain cUSDC transfer
to the store's address, made without the checkout, carries no reference, so no invoice sees it (the checkout does not
show the address for that reason).

## Repository

| Folder | |
| --- | --- |
| [`contracts/`](contracts/) | ConfidentialCheckout (Solidity 0.8.27, Hardhat 3 with Zama's plugin), its tests and the BSC testnet deployment record |
| [`helper/`](helper/) | the decryption helper: Node 24 and Zama's SDK, with a Dockerfile; the wallet node; and in `src/nym/` the tunnels through Nym's mixnet, for the pages too |
| [`web/`](web/) | the demo store, and the pay page and the merchant page on each route (TypeScript, Vite) |
| [`plugin/`](plugin/) | the BTCPay Server plugin (C#, .NET 10, BTCPay Server 2.4.7), its tests, and a host that runs BTCPay Server with it for the demo |
| [`video/`](video/) | the recorder of the demo videos: the plugin at work in a browser, on BSC testnet; `video/page/` is the videos' page on the demo site |
| [`routing/`](routing/) | what measures the two routes with real payments, and writes the numbers into [ROUTING.md](ROUTING.md) |
| `submodules/btcpayserver` | BTCPay Server 2.4.7, the source the plugin builds against (a git submodule) |
| [`.github/workflows/`](.github/workflows/) | `build.yml`: every test, check and build below on each push, and the plugin's package; `pages.yml`: the live demo, with the videos' page; `video.yml`: the demo videos, on demand; `routing.yml`: the routing report, on demand |

Each Node project (Node 24) runs `npm ci`, then `npm test`, `npm run typecheck`, `npm run lint` and `npm run knip`;
the contracts need `npm run compile` first. The video recorder is plain JavaScript with its own tests (`npm test`), and
so is `routing/` (`node --test`).

### Contract

```sh
cd contracts
npm ci
npm run compile
npm test
```

The tests run on Zama's mock, without a chain. To deploy to BSC testnet, put `BSC_TESTNET_RPC_URL` and
`BSC_TESTNET_PRIVATE_KEY` (a funded testnet key) in the environment and run `npm run deploy:bsc-testnet`. Hardhat
Ignition records the address in `ignition/deployments/chain-97/`, where the web build reads it.

### Decryption helper

```sh
cd helper
npm ci
npm run keygen    # prints HELPER_DELEGATE_KEY=0x… and the address stores delegate to
HELPER_DELEGATE_KEY=0x… HELPER_TOKEN=<a secret of 32 characters or more> npm start
```

| Variable | |
| --- | --- |
| `HELPER_DELEGATE_KEY` | the key stores delegate decryption to; it holds nothing |
| `HELPER_TOKEN` | the shared secret the plugin sends as a bearer token, 32 characters or more |
| `HELPER_HOST`, `HELPER_PORT` | where it listens: 127.0.0.1 and 8790 by default (0.0.0.0 in the container) |
| `HELPER_ROUTE` | `direct` by default; `nym` sends everything through [Nym's mixnet](ROUTING.md) |
| `HELPER_RPC_URL` | a BSC testnet node, then the only one asked. By default it is the Zama SDK's, and through Nym `https://bsc-testnet-rpc.publicnode.com`, which also answers the plugin's log reads, with the SDK's for the blocks whose logs that one has dropped |

The `Dockerfile` builds the same service as a container, to run next to BTCPay Server (in its docker-compose network,
for instance). Its API: `GET /health`; `GET /v1/info`, the key's address, the chain and the state of the route;
`POST /v1/decrypt` with `{ delegator, contract, handles }`, up to 50 handles; and, through Nym only, `POST /v1/rpc` with
one of the plugin's reads of the chain, or `POST /v1/rpc/blocks` when it is for the node that keeps every block.
Everything but `/health` needs the secret. A request with the header `Helper-Route: nym` is refused by a helper on
another route.

`npm run wallet-node` starts the wallet node, which a customer runs next to their own wallet:
[ROUTING.md](ROUTING.md#the-wallet-node) says how. It listens on `http://127.0.0.1:8597`; `WALLET_NODE_PORT` changes the
port, and `WALLET_NODE_RPC_URL` the node at the other end (BNB Chain's own by default).

### Web pages

```sh
cd web
npm ci
npm run build
```

`dist/` then holds the demo store (`index.html`), the pay page and the merchant page, each on both routes, with relative
links, for any static host. The build takes the checkout's address from the contract's deployment record. The pages on
the route through Nym bring Zama's public key files along, since 4.6 MB take minutes through a mixnet; Zama's SDK
compares them with Zama's contract before it uses them, and `npm run zama-key` fetches them anew when Zama changes its
key.

### BTCPay Server plugin

It needs the .NET 10 SDK, BTCPay Server 2.4.7's source (the `submodules/btcpayserver` submodule, or any checkout of
it, named with `-p:BTCPayServerDir=<path>/`) and the web build, which the plugin embeds.

```sh
git submodule update --init
(cd web && npm ci && npm run build)
cd plugin
dotnet test tests/BTCPayServer.Plugins.Zama.Tests -m:1 -p:StaticWebAssetsEnabled=false
```

The host test runs when `ZAMA_TEST_POSTGRES` holds a PostgreSQL connection string, as in CI, and is skipped otherwise.

To install it, build the package:

```sh
dotnet publish src/BTCPayServer.Plugins.Zama -c Release -m:1 -p:StaticWebAssetsEnabled=false -o artifacts/publish
dotnet run --project ../submodules/btcpayserver/BTCPayServer.PluginPacker -c Release -- artifacts/publish BTCPayServer.Plugins.Zama artifacts/packed
```

Upload the `.btcpay` file from `artifacts/packed/BTCPayServer.Plugins.Zama/<version>/` (`0.1.0.0` today) under
*Plugins → Installed Plugins → Upload Plugin*, then restart. Each green run of the *Build and test* workflow also
keeps the package, as its `BTCPayServer.Plugins.Zama` artifact. The server must not run on Bitcoin's mainnet, and its
clock must be right to within ten minutes, for the plugin compares it with the times in the blocks. The plugin's
settings, in BTCPay Server's environment:

| Variable | Default |
| --- | --- |
| `BTCPAY_ZAMA_HELPER_URL` | `http://127.0.0.1:8790/` |
| `BTCPAY_ZAMA_HELPER_TOKEN` | none: set it to the helper's `HELPER_TOKEN` |
| `BTCPAY_ZAMA_ROUTE` | `direct`; with `nym`, BTCPay Server asks the chain through the helper, which needs `HELPER_ROUTE=nym`, and its checkout opens the pay page's version for Nym |
| `BTCPAY_ZAMA_JSONRPC_URI` | `https://bsc-testnet-rpc.publicnode.com`, and `https://bsc-testnet.bnbchain.org` for the blocks whose logs that one has dropped; a node named here is the only one asked. Leave it unset with `nym`, where `HELPER_RPC_URL` names the node |
| `BTCPAY_ZAMA_CHECKOUT_CONTRACT` | the deployed checkout above |
| `BTCPAY_ZAMA_CONFIRMATIONS` | 6 (1 to 100) |

Then, in the store, under *Wallets → cUSDC, confidential*: set the receiving address, offer cUSDC at checkout, and
delegate decryption from the store's wallet through the link on that page.

### Demo videos

[`video/`](video/) records the demo in a real browser: BTCPay Server 2.4.7 with the plugin, started in-process on a
PostgreSQL database by `plugin/demo/DemoHost`, next to the decryption helper; the store's delegation; a customer's
payment on BSC testnet; the invoice settling; the merchant view. A second recording has the server, the pay page and the
wallet on the route through Nym's mixnet. Its README says how they run and what they need. When a run on main succeeds,
`pages.yml` republishes the demo site with that run's videos on the page in `video/page/`; the run's logs and
screenshots stay in its artifacts.

## License

MIT. The built pages carry other people's code, Zama's SDK and Nym's client among it; `licenses.md` next to them names
each package and its licence.
