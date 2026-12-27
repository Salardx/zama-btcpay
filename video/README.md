# The demo video

`record.mjs` records the demo in a real browser (Chromium, driven by Playwright): BTCPay Server 2.4.7 with the cUSDC
plugin, the store delegating decryption to its server, a customer paying an invoice on BNB Smart Chain testnet, the
invoice settling, and what anyone sees of the store's payments against what the store sees. `assemble.mjs` turns the
recording into an MP4 of three minutes at most. Captions take the place of a voice; title cards (`cards.html`) open
and close it.

What is on screen is the real thing: the plugin's pages, served by BTCPay Server; transactions on BNB Smart Chain
testnet with Zama's mock USDC; the amount encrypted in the browser; decryptions through Zama's relayer. Two things
are there for the recording only:

- **A test wallet** (`wallet.mjs`). The pages find it like any browser wallet (EIP-6963, "Test wallet"). It signs in
  the recorder's Node process with testnet keys, so the keys never enter a page, and it approves every request where
  a person would click "Confirm".
- **The edit.** Page loads are cut. Waits for blocks, encryption and decryption play faster under a "sped up" badge:
  four times at least, more when the whole would run past three minutes.

## What a run does

1. Makes a key for the store, sends it 0.0005 tBNB from the customer's account for its delegation, and creates the
   store "Corner Coffee" over BTCPay's Greenfield API with that address. A new store address each run means the
   merchant view lists that run's payment alone. The key stays inside the recorder and is gone when it ends.
2. Records: the title cards; the store page before the delegation; the store's wallet delegating on the plugin's
   merchant page; the store page after it; an invoice of 12.50 cUSDC at checkout; the pay page as the customer
   (connect, mint test USDC, shield a round 100 into cUSDC, pay with the amount encrypted, the decrypted result); the
   checkout turning paid; the invoice in BTCPay Server; the merchant view, encrypted for anyone, then decrypted by the
   store's wallet; the closing cards.
3. `assemble.mjs` cuts, speeds up and encodes.

A run spends about 0.0006 tBNB at BNB Smart Chain testnet's 0.1 gwei, most of it the 0.0005 left at the store's
throwaway address; the recorder wants 0.002 tBNB in the customer's account before it starts.

## Where it runs

In GitHub Actions. The workflow builds the pages and BTCPay Server with the plugin, starts PostgreSQL, the decryption
helper (with a key and a token made for the run) and BTCPay Server inside the runner, records, assembles, and keeps
the video, its chapters, the screenshots and the logs as an artifact. It needs one secret: the customer's testnet
key.

On the demo site, `page/index.html` shows the video of the latest successful recording on main: when one succeeds,
`pages.yml` copies the page there with the video, its poster and its chapters; the logs and screenshots stay in the
artifact.

To run it elsewhere, start each part as the workflow does:

```sh
# The decryption helper (see ../helper): a key that holds nothing, and a shared token.
cd helper && npm ci
HELPER_DELEGATE_KEY=0x… HELPER_TOKEN=… npm start

# BTCPay Server with the plugin, on a PostgreSQL user that may create databases (BTCPayServerDir: a BTCPay Server
# 2.4.7 checkout, as in ../plugin). It writes its admin login to demo-host.json in the folder it starts in.
cd plugin && dotnet build demo/DemoHost -m:1 -p:StaticWebAssetsEnabled=false
cd video && DEMO_POSTGRES='Host=127.0.0.1;Port=5432;Username=postgres' \
  ZAMA_HELPER_URL=http://127.0.0.1:8790 ZAMA_HELPER_TOKEN=… \
  dotnet run --project ../plugin/demo/DemoHost --no-build

# The recording (the pages must be built: ../web, npm ci && npm run build), then the video. Needs ffmpeg.
cd video && npm ci && npx playwright install chromium
PAYER_KEY=0x… node record.mjs
node assemble.mjs
```

`record.mjs` also takes `BTCPAY_URL`, `BTCPAY_EMAIL` and `BTCPAY_PASSWORD` in place of `demo-host.json`, `RPC_URL`
for another BNB Smart Chain testnet node, and `CARD_REPO_URL` and `CARD_DEMO_URL`, https links shown on the closing
card. `assemble.mjs` takes `MAX_SECONDS` (default 178) and `MIN_SPEEDUP` (default 4).

## What comes out

In `out/`:

| File                                      | What it is                                                                              |
| ----------------------------------------- | --------------------------------------------------------------------------------------- |
| `zama-btcpay-demo.mp4`                    | The video: H.264, 1280×720, 25 fps, no sound                                            |
| `chapters.txt`                            | Chapters for a YouTube description                                                      |
| `thumbnail.png`                           | The title card                                                                          |
| `shots/`                                  | A screenshot of each step                                                               |
| `raw.webm`, `timeline.json`               | The recording before the edit, and where its chapters, cuts and waits are               |
| `assembled.json`                          | The edit: length, speed-up, what was cut                                                |
| `record.log`, `wallet.log`, `browser.log` | The recorder's steps, the test wallet's transactions and signatures, the pages' console |
| `failure.html`                            | The page as it was, when a step failed                                                  |
