import { buildModule } from '@nomicfoundation/hardhat-ignition/modules';

export default buildModule('ConfidentialCheckoutModule', (m) => {
  const checkout = m.contract('ConfidentialCheckout');

  return { checkout };
});
