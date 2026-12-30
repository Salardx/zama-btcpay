import { getAddress, type Address, type Hash } from 'viem';

// Filled in at build time from contracts/ignition/deployments/chain-97 (see vite.config.ts).
declare const __CHECKOUT_ADDRESS__: string | null;
declare const __CHECKOUT_BLOCK__: string | null;

/** BNB Smart Chain testnet. */
export const CHAIN_ID = 97;
/** For reads and logs. BNB Chain's own public nodes refuse eth_getLogs; this one answers up to 10,000 blocks. */
export const RPC_URL = 'https://bsc-testnet-rpc.publicnode.com';
export const EXPLORER = 'https://testnet.bscscan.com';

/** Zama's confidential USDC on BSC testnet (cUSDCMock): 6 decimals, wraps USDCMock one to one. */
export const TOKEN: Address = '0xbD875FBC6048461f703691793049Da082CeF9e78';
/** Zama's mock USDC on BSC testnet: anyone may mint up to 1,000,000 per call. */
export const UNDERLYING: Address = '0xF468c93b4F9c5Fc72698d0674B7C5c61ceD124DC';

/** The ConfidentialCheckout contract on BSC testnet, once deployed. */
export const CHECKOUT: Address | undefined =
  __CHECKOUT_ADDRESS__ === null ? undefined : getAddress(__CHECKOUT_ADDRESS__);
/** The block it was deployed in: the merchant page reads payments from there. */
export const CHECKOUT_BLOCK: bigint | undefined = __CHECKOUT_BLOCK__ === null ? undefined : BigInt(__CHECKOUT_BLOCK__);

/** The demo store's receiving address. Its key is public: demo-wallets.ts makes it. */
export const DEMO_MERCHANT: Address = '0x174506eb85F75BEf489cD080DB89E325766Be570';

/** The transaction in which the demo store proved something about its sales, for the store page to link to. */
export const DEMO_PROOF: Hash = '0xe3a643bca4e4a1a8e1994d19035d3beefd9e9be2da5631efcf46918b0b0dd826';

/** Blocks per eth_getLogs request (0.45 s blocks: 75 minutes): the most that node answers. */
export const LOG_CHUNK = 10_000n;
/**
 * Asked for the blocks with payments whose receipts that node has dropped: it keeps only those of the last hour or two.
 * BNB Chain's own nodes refuse eth_getLogs, but have every block and receipt.
 */
export const BLOCKS_RPC_URL = 'https://bsc-testnet.bnbchain.org';
/** About a day of blocks: the merchant page reads back this many per day chosen. */
export const BLOCKS_PER_DAY = 192_000n;
