using System.Net;
using System.Text.RegularExpressions;
using BTCPayServer.Data;
using BTCPayServer.Logging;
using BTCPayServer.Payments;
using BTCPayServer.Plugins.Zama.Controllers;
using BTCPayServer.Plugins.Zama.Evm;
using BTCPayServer.Plugins.Zama.Payments;
using BTCPayServer.Plugins.Zama.Services;
using BTCPayServer.Services.Invoices;
using Microsoft.AspNetCore.WebUtilities;
using Newtonsoft.Json.Linq;

namespace BTCPayServer.Plugins.Zama.Tests;

/// <summary>What an invoice offers: the prompt with its reference, the pay page's link, and the pages themselves.</summary>
public class CheckoutTests
{
    const string Merchant = "0x8eb07abf793505f38adba6302e021aacd4815dbd";
    const string Ref = "0x1111111111111111111111111111111111111111111111111111111111111111";

    [Theory]
    [InlineData(false, "/btcpay/plugins/zama/pay/pay.html")]
    [InlineData(true, "/btcpay/plugins/zama/pay/pay-nym.html")]
    public void Links_to_the_pay_page_of_the_servers_route_with_the_invoice(bool throughNym, string page)
    {
        var settings = ZamaSettings.BscTestnet() with { ThroughNym = throughNym };
        var link = ZamaPaymentLinkExtension.Build("https://shop.test/btcpay", settings.PayPage, "0x8EB07ABf793505F38Adba6302E021AACd4815dBd", 12.5m, Ref,
            "INV1", null);
        Assert.NotNull(link);
        var url = new Uri(link);
        Assert.Equal(page, url.AbsolutePath);
        var query = QueryHelpers.ParseQuery(url.Query).ToDictionary(pair => pair.Key, pair => pair.Value.ToString());
        Assert.Equal("0x8EB07ABf793505F38Adba6302E021AACd4815dBd", query["merchant"]);
        Assert.Equal("12.5", query["amount"]);
        Assert.Equal(Ref, query["ref"]);
        // A page that took the contract from its link would let a stranger's contract move a customer's cUSDC.
        Assert.DoesNotContain("checkout", query.Keys);
        Assert.Equal("Invoice INV1", query["label"]);
        Assert.Equal("https://shop.test/btcpay/i/INV1", query["return"]);
    }

    [Fact]
    public void Shortens_the_label_and_links_nothing_when_nothing_is_due()
    {
        var link = ZamaPaymentLinkExtension.Build("https://shop.test", "pay.html", Merchant, 0.000001m, Ref, "INV1", "  " + new string('x', 200) + " ");
        var query = QueryHelpers.ParseQuery(new Uri(link!).Query).ToDictionary(pair => pair.Key, pair => pair.Value.ToString());
        Assert.Equal(new string('x', ZamaPaymentLinkExtension.MaxLabel), query["label"]);
        Assert.Equal("0.000001", query["amount"]);
        Assert.Null(ZamaPaymentLinkExtension.Build("https://shop.test", "pay.html", Merchant, 0m, Ref, "INV1", null));
    }

    static ZamaPaymentMethodHandler Handler(string expiry, ZamaWatch watch)
    {
        var settings = ZamaSettings.BscTestnet() with { HelperUri = new Uri("http://helper.test/"), HelperToken = "secret" };
        var helper = new FakeHttp((_, _) => FakeHttp.Json(HttpStatusCode.OK, """{"delegate":"0x1234567890abcdef1234567890abcdef12345678","chainId":97}"""));
        var node = FakeHttp.Node((method, _) => method == "eth_call" ? $"\"0x{expiry.PadLeft(64, '0')}\"" : "null");
        var checker = new DelegationChecker(settings, new HelperClient(new HttpClient(helper), settings), new EvmRpcClient(new HttpClient(node), settings.RpcUri),
            TimeProvider.System);
        return new ZamaPaymentMethodHandler(settings, watch, checker);
    }

    static PaymentMethodContext Context(ZamaPaymentMethodHandler handler, InvoiceEntity invoice) =>
        new(new StoreData(), new StoreBlob(), JToken.FromObject(new ZamaPaymentMethodConfig { MerchantAddress = Merchant }, handler.Serializer), handler, invoice,
            new InvoiceLogs(), null!);

    static InvoiceEntity Invoice() => new()
    {
        Id = "INV1",
        Currency = "USD",
        ExpirationTime = new DateTimeOffset(2026, 12, 31, 0, 15, 0, TimeSpan.Zero),
        MonitoringExpiration = new DateTimeOffset(2027, 1, 1, 0, 0, 0, TimeSpan.Zero),
    };

    [Fact]
    public async Task Gives_each_invoice_its_own_reference_and_keeps_it()
    {
        var watch = new ZamaWatch();
        var handler = Handler("ffffffffffffffff", watch);
        var invoice = Invoice();
        var first = Context(handler, invoice);
        await handler.ConfigurePrompt(first);
        var details = handler.ParsePaymentPromptDetails(first.Prompt.Details);
        Assert.True(EvmFormat.TryNormalizeWord(details.InvoiceRef, out _));
        Assert.Equal("0x8EB07ABf793505F38Adba6302E021AACd4815dBd", first.Prompt.Destination);
        Assert.Equal(details.InvoiceRef, Assert.Single(first.TrackedDestinations));
        Assert.Contains(details.InvoiceRef, first.AdditionalSearchTerms);
        Assert.Equal(invoice.ExpirationTime, watch.Hot);
        Assert.Equal(invoice.MonitoringExpiration, watch.Until);

        // The prompt made anew, as BTCPay does when the customer switches back to cUSDC, keeps the reference.
        invoice.SetPaymentPrompt(ZamaSettings.PaymentMethodId, first.Prompt);
        var again = Context(handler, invoice);
        await handler.ConfigurePrompt(again);
        Assert.Equal(details.InvoiceRef, handler.ParsePaymentPromptDetails(again.Prompt.Details).InvoiceRef);

        var other = Context(handler, Invoice());
        await handler.ConfigurePrompt(other);
        Assert.NotEqual(details.InvoiceRef, handler.ParsePaymentPromptDetails(other.Prompt.Details).InvoiceRef);
    }

    [Fact]
    public async Task Offers_nothing_until_the_store_delegated()
    {
        var handler = Handler("0", new ZamaWatch());
        var refused = await Assert.ThrowsAsync<PaymentMethodUnavailableException>(() => handler.ConfigurePrompt(Context(handler, Invoice())));
        Assert.Contains("not delegated", refused.Message);
    }

    [Fact]
    public void Embeds_the_pages_and_every_file_they_load()
    {
        string[] pages = ["merchant-nym.html", "merchant.html", "nym-tunnel.html", "pay-nym.html", "pay.html", "proof-nym.html", "proof.html"];
        Assert.Equal(pages, UIZamaPayController.Files.Keys.Where(name => name.EndsWith(".html", StringComparison.Ordinal)).Order(StringComparer.Ordinal));
        Assert.Contains(UIZamaPayController.Files.Keys, name => name.StartsWith("assets/encrypt.worker-", StringComparison.Ordinal));
        foreach (var page in pages)
        {
            var html = Html(page);
            var loaded = Regex.Matches(html, """(?:src|href)="\./([^"]+)""").Select(m => m.Groups[1].Value).ToList();
            Assert.NotEmpty(loaded);
            Assert.All(loaded, file => Assert.Contains(file, UIZamaPayController.Files.Keys));
        }
    }

    /// <summary>A payment through another contract than the one that the server reads would settle nothing.</summary>
    [Fact]
    public void Embeds_pages_that_pay_through_the_contract_that_the_server_reads()
    {
        var checkout = ZamaSettings.BscTestnet().Checkout;
        Assert.Contains(UIZamaPayController.Files.Keys, name => name.EndsWith(".js", StringComparison.Ordinal)
            && Html(name).Contains(checkout, StringComparison.OrdinalIgnoreCase));
    }

    /// <summary>The demo site offers wallets whose keys everybody knows: a build of the pages for it must never get into the plugin.</summary>
    [Fact]
    public void Embeds_no_demo_wallet()
    {
        var scripts = UIZamaPayController.Files.Keys.Where(name => name.EndsWith(".js", StringComparison.Ordinal)).ToList();
        Assert.Contains(scripts, name => Html(name).Contains("InvoicePaid", StringComparison.Ordinal));
        Assert.DoesNotContain(scripts, name => name.Contains("demo", StringComparison.OrdinalIgnoreCase));
        Assert.DoesNotContain(scripts, name => Html(name).Contains("may use this test wallet", StringComparison.Ordinal));
    }

    [Theory]
    [InlineData("pay.html", "text/html; charset=utf-8")]
    [InlineData("assets/pay-1a2b.js", "text/javascript; charset=utf-8")]
    [InlineData("assets/ui-1a2b.css", "text/css; charset=utf-8")]
    [InlineData("assets/tfhe_bg.wasm", "application/wasm")]
    [InlineData("assets/thing.bin", "application/octet-stream")]
    public void Serves_each_file_as_what_it_is(string path, string type) => Assert.Equal(type, UIZamaPayController.ContentType(path));

    static string Html(string page)
    {
        using var reader = new StreamReader(typeof(UIZamaPayController).Assembly.GetManifestResourceStream(UIZamaPayController.Files[page])!);
        return reader.ReadToEnd();
    }

    [Theory]
    [InlineData(UIZamaPayController.DirectPolicy, "frame-ancestors 'none'")]
    [InlineData(UIZamaPayController.NymPolicy, "frame-ancestors 'none'")]
    [InlineData(UIZamaPayController.TunnelPolicy, "frame-ancestors 'self'")]
    public void Lets_the_pages_run_their_WebAssembly_and_no_script_from_elsewhere(string policy, string framing)
    {
        Assert.Contains("script-src 'self' 'wasm-unsafe-eval' blob:;", policy);
        Assert.Contains(framing, policy);
        Assert.DoesNotContain("unsafe-inline", policy);
        Assert.DoesNotContain("'unsafe-eval'", policy);
    }

    [Fact]
    public void Lets_the_pages_of_the_mixnet_reach_nobody_but_this_server_and_their_tunnel_nobody_but_Nym()
    {
        Assert.Equal("'self' data: blob:", Directive(UIZamaPayController.NymPolicy, "connect-src"));
        // A worker from a file would come with that file's own policy; one from a blob: URL is bound by the page's.
        Assert.Equal("blob:", Directive(UIZamaPayController.NymPolicy, "worker-src"));
        Assert.Equal("wss: https://validator.nymtech.net", Directive(UIZamaPayController.TunnelPolicy, "connect-src"));
        Assert.Equal("blob:", Directive(UIZamaPayController.TunnelPolicy, "worker-src"));

        // The pages carry the same limits themselves, for a server that sends no policy, and nothing they load weakens them.
        foreach (var (page, policy) in new[]
                 {
                     ("pay-nym.html", UIZamaPayController.NymPolicy), ("merchant-nym.html", UIZamaPayController.NymPolicy),
                     ("proof-nym.html", UIZamaPayController.NymPolicy), ("nym-tunnel.html", UIZamaPayController.TunnelPolicy),
                 })
        {
            var own = Regex.Match(Html(page), """http-equiv="Content-Security-Policy"\s+content="([^"]+)""").Groups[1].Value;
            foreach (var directive in new[] { "default-src", "script-src", "worker-src", "connect-src", "base-uri", "form-action" })
                Assert.Equal(Directive(policy, directive), Directive(own, directive));
        }
    }

    /// <summary>What a policy allows for one directive.</summary>
    static string Directive(string policy, string name) =>
        Assert.Single(policy.Split(';', StringSplitOptions.TrimEntries), part => part.StartsWith(name + " ", StringComparison.Ordinal))[(name.Length + 1)..];

    [Fact]
    public void Names_each_payment_by_its_log()
    {
        Assert.Equal("0xabc-7-CUSDC-BSC", ZamaPaymentRecorder.PaymentId("0xabc", 7));
        var link = new BTCPayServer.Services.DefaultTransactionLinkProvider(ZamaSettings.BscTestnet().ExplorerTransaction)
            .GetTransactionLink(ZamaPaymentRecorder.PaymentId("0xabc", 7));
        Assert.Equal("https://testnet.bscscan.com/tx/0xabc", link);
    }
}
