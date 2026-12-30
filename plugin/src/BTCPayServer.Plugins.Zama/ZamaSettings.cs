using System.Globalization;
using BTCPayServer.Configuration;
using BTCPayServer.Payments;
using BTCPayServer.Plugins.Zama.Evm;
using Microsoft.Extensions.Configuration;

namespace BTCPayServer.Plugins.Zama;

/// <summary>
/// Where the plugin takes payments: one confidential token through one checkout contract on one chain, read with a
/// public node, and the helper that decrypts amounts for the merchants who delegated to its key. Read once at
/// startup from BTCPay Server's configuration; as environment variables the keys carry BTCPay's prefix
/// (BTCPAY_ZAMA_HELPER_URL). Today the chain is BNB Smart Chain testnet, where Zama's protocol runs on BNB Chain.
/// </summary>
public sealed record ZamaSettings
{
    public const string PluginNavKey = "ZamaPlugin";
    public const string Currency = "CUSDC";
    public const string CurrencyName = "Confidential USDC (Zama)";
    public const string DisplayName = "cUSDC, confidential";
    /// <summary>Where the plugin serves the checkout and merchant pages.</summary>
    public const string PagesPath = "plugins/zama/pay";

    public static readonly PaymentMethodId PaymentMethodId = new("CUSDC-BSC");

    public required long ChainId { get; init; }
    public required string NetworkName { get; init; }
    public required Uri RpcUri { get; init; }
    /// <summary>
    /// Asked for the blocks whose logs that node has dropped: one that keeps every block, or the same one when the
    /// server's owner named it.
    /// </summary>
    public required Uri BlocksRpcUri { get; init; }
    /// <summary>The ConfidentialCheckout contract, lowercase.</summary>
    public required string Checkout { get; init; }
    /// <summary>The ERC-7984 token taken, lowercase: Zama's confidential USDC.</summary>
    public required string Token { get; init; }
    public required int TokenDecimals { get; init; }
    /// <summary>Zama's access control list on the chain, which records who may decrypt what, delegations included.</summary>
    public required string Acl { get; init; }
    /// <summary>How many blocks the listener stays behind the newest, so that what it records is final.</summary>
    public required int Confirmations { get; init; }
    public Uri? HelperUri { get; init; }
    public string? HelperToken { get; init; }
    /// <summary>
    /// Whether all that this server and its customers' browsers ask about cUSDC goes through Nym's mixnet. The helper
    /// holds the server's tunnel, so the chain's node is asked by way of it, and the checkout opens the page that sets up
    /// a tunnel in the customer's browser.
    /// </summary>
    public bool ThroughNym { get; init; }
    /// <summary>Explorer link with <c>{0}</c> for a transaction hash.</summary>
    public required string ExplorerTransaction { get; init; }
    /// <summary>Explorer link with <c>{0}</c> for an address.</summary>
    public required string ExplorerAddress { get; init; }
    /// <summary>Why the plugin takes no payments on this server, or null when it does.</summary>
    public string? Problem { get; init; }

    /// <summary>The chain's node, as messages and the store's page name it.</summary>
    public string NodeName => ThroughNym ? "the helper's, through Nym's mixnet" : RpcUri.Host;
    /// <summary>The page the checkout opens for a customer.</summary>
    public string PayPage => ThroughNym ? "pay-nym.html" : "pay.html";
    /// <summary>The page where a merchant delegates decryption.</summary>
    public string MerchantPage => ThroughNym ? "merchant-nym.html" : "merchant.html";

    /// <summary>BNB Smart Chain testnet, chain 97, with the ConfidentialCheckout deployed on 22 Dec 2026 and Zama's cUSDC.</summary>
    public static ZamaSettings BscTestnet() => new()
    {
        ChainId = 97,
        NetworkName = "BNB Smart Chain testnet",
        RpcUri = new Uri("https://bsc-testnet-rpc.publicnode.com"),
        // It refuses eth_getLogs.
        BlocksRpcUri = new Uri("https://bsc-testnet.bnbchain.org"),
        Checkout = "0x64893fc6404b9ca5c9878b9d23eb9eabad4aadae",
        Token = "0xbd875fbc6048461f703691793049da082cef9e78",
        TokenDecimals = 6,
        Acl = "0x9adac873ae2f737af011f0778305cff0b220ac36",
        Confirmations = 6,
        HelperUri = new Uri("http://127.0.0.1:8790/"),
        ExplorerTransaction = "https://testnet.bscscan.com/tx/{0}",
        ExplorerAddress = "https://testnet.bscscan.com/address/{0}",
    };

    /// <summary>
    /// The settings for a server on <paramref name="network"/>. cUSDC on BNB Smart Chain testnet is test money, so a
    /// server on Bitcoin's mainnet, where every other payment method is real, takes none of it.
    /// </summary>
    public static ZamaSettings Read(IConfiguration configuration, NBitcoin.ChainName network)
    {
        var settings = BscTestnet();
        var problems = new List<string>();
        if (network == NBitcoin.ChainName.Mainnet)
            problems.Add("cUSDC on BNB Smart Chain testnet is test money, and this server runs on mainnet; the plugin takes no payments here.");

        string? Setting(string key) => configuration.GetOrDefault<string?>(key, null) is { } value && !string.IsNullOrWhiteSpace(value) ? value.Trim() : null;

        if (Setting("ZAMA_JSONRPC_URI") is { } rpc)
        {
            if (Uri.TryCreate(rpc, UriKind.Absolute, out var uri) && uri.Scheme is "https" or "http")
                settings = settings with { RpcUri = uri, BlocksRpcUri = uri };
            else
                problems.Add("ZAMA_JSONRPC_URI is not an http(s) URL.");
        }
        if (Setting("ZAMA_CHECKOUT_CONTRACT") is { } checkout)
        {
            if (EvmFormat.TryNormalizeAddress(checkout, out var address))
                settings = settings with { Checkout = address };
            else
                problems.Add("ZAMA_CHECKOUT_CONTRACT is not an address.");
        }
        if (Setting("ZAMA_CONFIRMATIONS") is { } confirmations)
        {
            if (int.TryParse(confirmations, NumberStyles.None, CultureInfo.InvariantCulture, out var blocks) && blocks is >= 1 and <= 100)
                settings = settings with { Confirmations = blocks };
            else
                problems.Add("ZAMA_CONFIRMATIONS must be a number of blocks from 1 to 100.");
        }
        if (Setting("ZAMA_HELPER_URL") is { } helper)
        {
            if (Uri.TryCreate(helper.EndsWith('/') ? helper : helper + "/", UriKind.Absolute, out var uri) && uri.Scheme is "https" or "http")
                settings = settings with { HelperUri = uri };
            else
                problems.Add("ZAMA_HELPER_URL is not an http(s) URL.");
        }
        settings = settings with { HelperToken = Setting("ZAMA_HELPER_TOKEN") };
        // Whatever is not plainly "direct" keeps this server from asking anyone directly, a misspelt "nym" included.
        if (Setting("ZAMA_ROUTE") is { } route && route != "direct")
        {
            settings = settings with
            {
                ThroughNym = true,
                RpcUri = new Uri(settings.HelperUri!, "v1/rpc"),
                BlocksRpcUri = new Uri(settings.HelperUri!, "v1/rpc/blocks"),
            };
            if (route != "nym")
                problems.Add("ZAMA_ROUTE must be direct or nym.");
            if (Setting("ZAMA_JSONRPC_URI") is not null)
                problems.Add("ZAMA_JSONRPC_URI names a node for this server to ask directly. With ZAMA_ROUTE=nym the helper asks the node: name it in the helper's HELPER_RPC_URL instead.");
            if (settings.HelperToken is null)
                problems.Add("ZAMA_ROUTE=nym needs ZAMA_HELPER_TOKEN: the helper holds the tunnel.");
        }
        return problems.Count == 0 ? settings : settings with { Problem = string.Join(" ", problems) };
    }

    public string TransactionLink(string hash) => string.Format(CultureInfo.InvariantCulture, ExplorerTransaction, hash);

    public string AddressLink(string address) => string.Format(CultureInfo.InvariantCulture, ExplorerAddress, address);
}
