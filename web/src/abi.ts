/** The parts of ConfidentialCheckout the pages use (contracts/contracts/ConfidentialCheckout.sol). */
export const checkoutAbi = [
  {
    type: 'function',
    name: 'pay',
    stateMutability: 'nonpayable',
    inputs: [
      { name: 'token', type: 'address', internalType: 'contract IERC7984' },
      { name: 'invoiceRef', type: 'bytes32', internalType: 'bytes32' },
      { name: 'merchant', type: 'address', internalType: 'address' },
      { name: 'encryptedAmount', type: 'bytes32', internalType: 'externalEuint64' },
      { name: 'inputProof', type: 'bytes', internalType: 'bytes' },
    ],
    outputs: [{ name: 'moved', type: 'bytes32', internalType: 'euint64' }],
  },
  {
    type: 'function',
    name: 'totals',
    stateMutability: 'view',
    inputs: [
      { name: 'merchant', type: 'address', internalType: 'address' },
      { name: 'token', type: 'address', internalType: 'contract IERC7984' },
      { name: 'first', type: 'uint32', internalType: 'uint32' },
      { name: 'last', type: 'uint32', internalType: 'uint32' },
    ],
    outputs: [{ name: '', type: 'bytes32[]', internalType: 'euint64[]' }],
  },
  {
    type: 'function',
    name: 'share',
    stateMutability: 'nonpayable',
    inputs: [
      { name: 'token', type: 'address', internalType: 'contract IERC7984' },
      { name: 'first', type: 'uint32', internalType: 'uint32' },
      { name: 'last', type: 'uint32', internalType: 'uint32' },
      { name: 'reader', type: 'address', internalType: 'address' },
    ],
    outputs: [{ name: 'sum', type: 'bytes32', internalType: 'euint64' }],
  },
  {
    type: 'function',
    name: 'prove',
    stateMutability: 'nonpayable',
    inputs: [
      { name: 'token', type: 'address', internalType: 'contract IERC7984' },
      { name: 'first', type: 'uint32', internalType: 'uint32' },
      { name: 'last', type: 'uint32', internalType: 'uint32' },
      { name: 'atLeast', type: 'uint64', internalType: 'uint64' },
    ],
    outputs: [{ name: 'answer', type: 'bytes32', internalType: 'ebool' }],
  },
  {
    type: 'event',
    name: 'InvoicePaid',
    anonymous: false,
    inputs: [
      { name: 'invoiceRef', type: 'bytes32', indexed: true, internalType: 'bytes32' },
      { name: 'merchant', type: 'address', indexed: true, internalType: 'address' },
      { name: 'payer', type: 'address', indexed: true, internalType: 'address' },
      { name: 'token', type: 'address', indexed: false, internalType: 'contract IERC7984' },
      { name: 'amount', type: 'bytes32', indexed: false, internalType: 'euint64' },
    ],
  },
  {
    type: 'event',
    name: 'TotalShared',
    anonymous: false,
    inputs: [
      { name: 'merchant', type: 'address', indexed: true, internalType: 'address' },
      { name: 'reader', type: 'address', indexed: true, internalType: 'address' },
      { name: 'token', type: 'address', indexed: false, internalType: 'contract IERC7984' },
      { name: 'first', type: 'uint32', indexed: false, internalType: 'uint32' },
      { name: 'last', type: 'uint32', indexed: false, internalType: 'uint32' },
      { name: 'sum', type: 'bytes32', indexed: false, internalType: 'euint64' },
    ],
  },
  {
    type: 'event',
    name: 'TotalProved',
    anonymous: false,
    inputs: [
      { name: 'merchant', type: 'address', indexed: true, internalType: 'address' },
      { name: 'token', type: 'address', indexed: false, internalType: 'contract IERC7984' },
      { name: 'first', type: 'uint32', indexed: false, internalType: 'uint32' },
      { name: 'last', type: 'uint32', indexed: false, internalType: 'uint32' },
      { name: 'atLeast', type: 'uint64', indexed: false, internalType: 'uint64' },
      { name: 'answer', type: 'bytes32', indexed: false, internalType: 'ebool' },
    ],
  },
  { type: 'error', name: 'UnknownToken', inputs: [] },
  { type: 'error', name: 'BadMerchant', inputs: [] },
  { type: 'error', name: 'ZeroReader', inputs: [] },
  { type: 'error', name: 'BadMonths', inputs: [] },
] as const;

/** USDCMock's open mint, on testnet only. */
export const mintAbi = [
  {
    type: 'function',
    name: 'mint',
    stateMutability: 'nonpayable',
    inputs: [
      { name: 'to', type: 'address' },
      { name: 'amount', type: 'uint256' },
    ],
    outputs: [],
  },
] as const;
