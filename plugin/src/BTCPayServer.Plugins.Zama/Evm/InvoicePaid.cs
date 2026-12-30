namespace BTCPayServer.Plugins.Zama.Evm;

/// <summary>
/// One payment through the ConfidentialCheckout contract, from its log:
/// <c>InvoicePaid(bytes32 indexed invoiceRef, address indexed merchant, address indexed payer, IERC7984 token, euint64 amount)</c>.
/// The amount is a handle to an encrypted value, not a number: only the payer, the merchant and whoever the merchant
/// delegated to can decrypt it. <c>BlockTime</c> is there when the node named it with the log.
/// </summary>
public sealed record InvoicePaid(
    string InvoiceRef,
    string Merchant,
    string Payer,
    string Token,
    string AmountHandle,
    long BlockNumber,
    string TransactionHash,
    long LogIndex,
    DateTimeOffset? BlockTime = null)
{
    public const string Signature = "InvoicePaid(bytes32,address,address,address,bytes32)";

    /// <summary>The first topic of every InvoicePaid log.</summary>
    public static readonly string Topic = EvmFormat.EventTopic(Signature);

    /// <summary>
    /// The payment in <paramref name="log"/>, or null when the log is not a whole InvoicePaid event of
    /// <paramref name="checkout"/>, or was removed by a reorganisation. Every field comes back lowercase.
    /// </summary>
    public static InvoicePaid? TryDecode(RpcLog log, string checkout)
    {
        if (log.Removed || !string.Equals(log.Address, checkout, StringComparison.OrdinalIgnoreCase) || log.Topics.Length != 4
            || !string.Equals(log.Topics[0], Topic, StringComparison.OrdinalIgnoreCase))
            return null;
        if (!EvmFormat.TryNormalizeWord(log.Topics[1], out var invoiceRef)
            || !EvmFormat.TryNormalizeWord(log.Topics[2], out var merchantWord)
            || !EvmFormat.TryNormalizeWord(log.Topics[3], out var payerWord)
            || !EvmFormat.TryNormalizeWord(log.TransactionHash, out var transactionHash))
            return null;
        // Two words of data: the token, as an ABI-encoded address, and the amount's handle.
        var data = log.Data.StartsWith("0x", StringComparison.OrdinalIgnoreCase) ? log.Data[2..] : log.Data;
        if (data.Length != 128 || !data.All(char.IsAsciiHexDigit))
            return null;
        var tokenWord = "0x" + data[..64].ToLowerInvariant();
        var amountHandle = "0x" + data[64..].ToLowerInvariant();
        return new InvoicePaid(invoiceRef, EvmFormat.AddressFromWord(merchantWord), EvmFormat.AddressFromWord(payerWord),
            EvmFormat.AddressFromWord(tokenWord), amountHandle, log.BlockNumber, transactionHash, log.LogIndex, log.BlockTime);
    }
}
