using BTCPayServer.Hosting;
using BTCPayServer.Rating;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using NBitcoin;

namespace BTCPayServer.Plugins.Zama.Tests;

/// <summary>The plugin's configuration, and its rate rules run through BTCPay Server's own rule engine.</summary>
public class SettingsTests
{
    static ZamaSettings Read(ChainName network, params (string Key, string Value)[] values) =>
        ZamaSettings.Read(new ConfigurationBuilder().AddInMemoryCollection(values.Select(v => KeyValuePair.Create(v.Key, (string?)v.Value))).Build(), network);

    [Fact]
    public void Defaults_to_the_deployed_checkout_on_BSC_testnet()
    {
        var settings = Read(ChainName.Testnet);
        Assert.Null(settings.Problem);
        Assert.Equal(97, settings.ChainId);
        Assert.Equal("0x64893fc6404b9ca5c9878b9d23eb9eabad4aadae", settings.Checkout);
        Assert.Equal("0xbd875fbc6048461f703691793049da082cef9e78", settings.Token);
        Assert.Equal(new Uri("http://127.0.0.1:8790/"), settings.HelperUri);
        Assert.Null(settings.HelperToken);
        Assert.Null(Read(ChainName.Regtest).Problem);
    }

    [Fact]
    public void Takes_no_test_money_on_a_mainnet_server()
    {
        Assert.Contains("mainnet", Read(ChainName.Mainnet).Problem);
    }

    [Fact]
    public void Reads_its_keys()
    {
        var settings = Read(ChainName.Testnet,
            ("ZAMA_JSONRPC_URI", "https://node.example/rpc"),
            ("ZAMA_CHECKOUT_CONTRACT", "0x8EB07ABf793505F38Adba6302E021AACd4815dBd"),
            ("ZAMA_CONFIRMATIONS", "12"),
            ("ZAMA_HELPER_URL", "http://helper:8790/zama"),
            ("ZAMA_HELPER_TOKEN", " secret "));
        Assert.Null(settings.Problem);
        // A node of the owner's own is the only one asked.
        Assert.Equal((new Uri("https://node.example/rpc"), new Uri("https://node.example/rpc")), (settings.RpcUri, settings.BlocksRpcUri));
        Assert.Equal("0x8eb07abf793505f38adba6302e021aacd4815dbd", settings.Checkout);
        Assert.Equal(12, settings.Confirmations);
        // A trailing slash, so that the helper's routes go under its path.
        Assert.Equal(new Uri("http://helper:8790/zama/v1/info"), new Uri(settings.HelperUri!, "v1/info"));
        Assert.Equal("secret", settings.HelperToken);
    }

    [Fact]
    public void Names_every_bad_key()
    {
        var problem = Read(ChainName.Testnet,
            ("ZAMA_JSONRPC_URI", "ftp://node.example"),
            ("ZAMA_CHECKOUT_CONTRACT", "0x1234"),
            ("ZAMA_CONFIRMATIONS", "0"),
            ("ZAMA_HELPER_URL", "helper")).Problem;
        Assert.NotNull(problem);
        Assert.Contains("ZAMA_JSONRPC_URI", problem);
        Assert.Contains("ZAMA_CHECKOUT_CONTRACT", problem);
        Assert.Contains("ZAMA_CONFIRMATIONS", problem);
        Assert.Contains("ZAMA_HELPER_URL", problem);
    }

    [Fact]
    public void Asks_everything_by_way_of_the_helper_on_the_route_through_Nym()
    {
        var direct = Read(ChainName.Testnet, ("ZAMA_ROUTE", "direct"));
        Assert.Null(direct.Problem);
        Assert.False(direct.ThroughNym);
        Assert.Equal(("pay.html", "merchant.html", "bsc-testnet-rpc.publicnode.com"), (direct.PayPage, direct.MerchantPage, direct.NodeName));

        var nym = Read(ChainName.Testnet, ("ZAMA_ROUTE", "nym"), ("ZAMA_HELPER_URL", "http://helper:8790/zama"), ("ZAMA_HELPER_TOKEN", "secret"));
        Assert.Null(nym.Problem);
        Assert.True(nym.ThroughNym);
        Assert.Equal((new Uri("http://helper:8790/zama/v1/rpc"), new Uri("http://helper:8790/zama/v1/rpc/blocks")), (nym.RpcUri, nym.BlocksRpcUri));
        Assert.Equal(("pay-nym.html", "merchant-nym.html"), (nym.PayPage, nym.MerchantPage));
        Assert.Contains("Nym", nym.NodeName);
    }

    [Theory]
    [InlineData("ZAMA_JSONRPC_URI", "https://node.example/rpc", "HELPER_RPC_URL")]
    [InlineData("ZAMA_HELPER_TOKEN", " ", "ZAMA_HELPER_TOKEN")]
    [InlineData("ZAMA_ROUTE", "Nym", "ZAMA_ROUTE must be direct or nym")]
    [InlineData("ZAMA_ROUTE", "mixnet", "ZAMA_ROUTE must be direct or nym")]
    public void Never_falls_back_to_the_direct_route(string key, string value, string named)
    {
        var keys = new Dictionary<string, string> { ["ZAMA_ROUTE"] = "nym", ["ZAMA_HELPER_TOKEN"] = "secret", [key] = value };
        var settings = Read(ChainName.Testnet, keys.Select(pair => (pair.Key, pair.Value)).ToArray());
        Assert.Contains(named, settings.Problem);
        // Whatever still uses the settings asks the helper, not a node.
        Assert.True(settings.ThroughNym);
        Assert.Equal((new Uri("http://127.0.0.1:8790/v1/rpc"), new Uri("http://127.0.0.1:8790/v1/rpc/blocks")), (settings.RpcUri, settings.BlocksRpcUri));
    }

    [Fact]
    public void Links_to_the_explorer()
    {
        var settings = ZamaSettings.BscTestnet();
        Assert.Equal("https://testnet.bscscan.com/tx/0xabc", settings.TransactionLink("0xabc"));
        Assert.Equal("https://testnet.bscscan.com/address/0xdef", settings.AddressLink("0xdef"));
    }

    [Theory]
    [InlineData(null)]
    [InlineData("kraken")]
    public void Prices_cUSDC_as_USDC(string? preferredExchange)
    {
        (string, string, decimal)[] rates = [("kraken", "USDC_USD", 0.999m), ("kraken", "BTC_USD", 50_000m), ("kraken", "BTC_EUR", 45_000m)];
        Assert.Equal(0.999m, Rate(preferredExchange, "CUSDC_USD", rates));
        Assert.Equal(0.8991m, Math.Round(Rate(preferredExchange, "CUSDC_EUR", rates), 12));
    }

    /// <summary>The rate of <paramref name="pair"/> under the plugin's rules, in a store with BTCPay's recommended sources or one preferred source.</summary>
    static decimal Rate(string? preferredExchange, string pair, (string Exchange, string Pair, decimal Rate)[] rates)
    {
        var services = new ServiceCollection();
        BTCPayServerServices.RegisterExchangeRecommendations(services);
        services.AddSingleton(new DefaultRules(ZamaPlugin.RateRules));
        using var provider = services.BuildServiceProvider();
        var rule = new DefaultRulesCollection(provider.GetServices<DefaultRules>()).WithPreferredExchange(preferredExchange).GetRuleFor(CurrencyPair.Parse(pair));
        foreach (var (exchange, quoted, rate) in rates)
            rule.ExchangeRates.SetRate(exchange, CurrencyPair.Parse(quoted), new BidAsk(rate));
        Assert.True(rule.Reevaluate(), $"{pair}: {string.Join(", ", rule.Errors)} in {rule}");
        return rule.BidAsk!.Bid;
    }
}
