namespace BTCPayServer.Plugins.Zama.Payments;

/// <summary>A store's settings for cUSDC, kept in the store's payment method config.</summary>
public class ZamaPaymentMethodConfig
{
    /// <summary>
    /// The address that receives the store's payments, in EIP-55 form. One address serves every invoice: each
    /// payment carries its invoice's reference on chain.
    /// </summary>
    public string MerchantAddress { get; set; } = "";
}

/// <summary>What an invoice's cUSDC prompt remembers.</summary>
public class ZamaPromptDetails
{
    /// <summary>A random 32-byte reference, made for this invoice alone, that the payment carries into its InvoicePaid log.</summary>
    public string InvoiceRef { get; set; } = "";
    /// <summary>The checkout contract the customer pays through.</summary>
    public string Checkout { get; set; } = "";
    /// <summary>The confidential token the customer pays in.</summary>
    public string Token { get; set; } = "";
}

/// <summary>What a recorded payment remembers: where it is on chain, and the handle of its encrypted amount.</summary>
public class ZamaPaymentData
{
    public required string TransactionHash { get; init; }
    public long LogIndex { get; init; }
    public long BlockNumber { get; init; }
    public required string Payer { get; init; }
    public required string Merchant { get; init; }
    public required string InvoiceRef { get; init; }
    /// <summary>The amount as the chain holds it: a handle to an encrypted value. The recorded amount is its decryption.</summary>
    public required string AmountHandle { get; init; }
}
