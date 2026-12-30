import { buildModule } from '@nomicfoundation/hardhat-ignition/modules';

/** Zama's confidential USDC on BSC testnet (cUSDCMock). */
const CUSDC = '0xbD875FBC6048461f703691793049Da082CeF9e78';

export default buildModule('ConfidentialCheckoutModule', (m) => {
  // For good: nobody can add a token later.
  const tokens = m.getParameter('tokens', [CUSDC]);
  const checkout = m.contract('ConfidentialCheckout', [tokens]);

  return { checkout };
});
