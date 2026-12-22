// Makes the helper's key. It will hold nothing: it only signs Zama's decryption requests for the merchants
// that delegate to it. Put the first line in the helper's environment; give the address to the merchant.
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';

const key = generatePrivateKey();
console.log(`HELPER_DELEGATE_KEY=${key}`);
console.log(`# Merchants delegate decryption to ${privateKeyToAccount(key).address}`);
