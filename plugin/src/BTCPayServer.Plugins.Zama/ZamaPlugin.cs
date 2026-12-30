using System.Net;
using System.Net.Http.Headers;
using System.Net.Sockets;
using BTCPayServer.Abstractions.Contracts;
using BTCPayServer.Abstractions.Models;
using BTCPayServer.Abstractions.Services;
using BTCPayServer.Hosting;
using BTCPayServer.Payments;
using BTCPayServer.Plugins.Zama.Evm;
using BTCPayServer.Plugins.Zama.Payments;
using BTCPayServer.Plugins.Zama.Services;
using BTCPayServer.Services;
using BTCPayServer.Services.Rates;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using NBXplorer;

namespace BTCPayServer.Plugins.Zama;

/// <summary>
/// Zama's confidential USDC as a BTCPay Server payment method. The customer's browser encrypts the amount and pays
/// through the ConfidentialCheckout contract, which logs the invoice's reference and the encrypted amount; the
/// listener finds the log, and the decryption helper reads the amount with the key the merchant delegated to. The
/// server holds no key that can move funds.
/// </summary>
public sealed class ZamaPlugin : BaseBTCPayServerPlugin
{
    /// <summary>
    /// cUSDC is USDC wrapped one to one, so it takes USDC's dollar price. Other currencies go through bitcoin, which
    /// every store can price in its own money.
    /// </summary>
    internal static readonly string[] RateRules =
    [
        $"{ZamaSettings.Currency}_USD = kraken(USDC_USD)",
        $"{ZamaSettings.Currency}_BTC = {ZamaSettings.Currency}_USD / kraken(BTC_USD)",
        $"{ZamaSettings.Currency}_X = {ZamaSettings.Currency}_BTC * BTC_X",
    ];

    public override IBTCPayServerPlugin.PluginDependency[] Dependencies { get; } =
        [new() { Identifier = nameof(BTCPayServer), Condition = ">=2.4.7" }];

    public override void Execute(IServiceCollection services)
    {
        var bootstrap = ((PluginServiceCollection)services).BootstrapServices;
        var settings = ZamaSettings.Read(bootstrap.GetRequiredService<IConfiguration>(), bootstrap.GetRequiredService<NBXplorerNetworkProvider>().NetworkType);
        services.AddSingleton(settings);
        services.TryAddSingleton(TimeProvider.System);
        services.AddSingleton<ZamaWatch>();
        services.AddSingleton<ZamaStatus>();
        services.AddSingleton(NewRpcClient(settings));
        // A decryption waits for Zama's relayer, and a fresh delegation for the gateway: up to about a minute.
        services.AddSingleton(new HelperClient(NewHttpClient(TimeSpan.FromSeconds(settings.ThroughNym ? 180 : 90), settings), settings));
        services.AddSingleton<DelegationChecker>();

        services.AddSingleton<ZamaPaymentMethodHandler>();
        services.AddSingleton<IPaymentMethodHandler>(provider => provider.GetRequiredService<ZamaPaymentMethodHandler>());
        services.AddSingleton<ZamaPaymentLinkExtension>();
        services.AddSingleton<IPaymentLinkExtension>(provider => provider.GetRequiredService<ZamaPaymentLinkExtension>());
        services.AddSingleton<ICheckoutModelExtension>(provider =>
            new ZamaCheckoutModelExtension(provider.GetRequiredService<ZamaPaymentLinkExtension>(), Icon()));
        services.AddSingleton<IZamaPayments, ZamaPaymentRecorder>();
        services.AddHostedService<ZamaListener>();

        services.AddCurrencyData(new CurrencyData
        {
            Code = ZamaSettings.Currency,
            Name = ZamaSettings.CurrencyName,
            Symbol = ZamaSettings.Currency,
            Divisibility = settings.TokenDecimals,
            Crypto = true,
        });
        services.AddSingleton(new DefaultRules(RateRules));
        services.AddTransactionLinkProvider(ZamaSettings.PaymentMethodId, new DefaultTransactionLinkProvider(settings.ExplorerTransaction));
        services.AddDefaultPrettyName(ZamaSettings.PaymentMethodId, ZamaSettings.DisplayName);
        services.AddUIExtension("store-wallets-nav", "Zama/StoreNav");
        services.AddUIExtension("store-invoices-payments", "Zama/PaymentDetails");
        base.Execute(services);
    }

    /// <summary>
    /// The client of the chain's nodes. Through Nym a request may have to wait for a tunnel first: the helper gives each
    /// two minutes.
    /// </summary>
    internal static EvmRpcClient NewRpcClient(ZamaSettings settings) =>
        new(NewHttpClient(TimeSpan.FromSeconds(settings.ThroughNym ? 130 : 20), settings), settings.RpcUri, settings.BlocksRpcUri, settings.ThroughNym);

    /// <summary>
    /// A client for a long-lived service: its connections are renewed every few minutes, so DNS changes reach it. With the
    /// route through Nym it connects to the helper and to nothing else: a node's address that slipped in, a redirect or a
    /// proxy ends in an error, not in a request around the mixnet. It also asks the helper to refuse unless its own route
    /// is Nym.
    /// </summary>
    internal static HttpClient NewHttpClient(TimeSpan timeout, ZamaSettings settings)
    {
        // Compressed, for the headers of a hundred blocks take a quarter of a megabyte, most of it zeros.
        var handler = new SocketsHttpHandler { PooledConnectionLifetime = TimeSpan.FromMinutes(5), AutomaticDecompression = DecompressionMethods.All };
        var client = new HttpClient(handler) { Timeout = timeout };
        if (!settings.ThroughNym)
            return client;
        handler.AllowAutoRedirect = false;
        handler.UseProxy = false;
        handler.ConnectCallback = async (context, cancellationToken) =>
        {
            var to = context.DnsEndPoint;
            if (settings.HelperUri is not { } helper || to.Port != helper.Port || !string.Equals(to.Host, helper.IdnHost, StringComparison.OrdinalIgnoreCase))
                throw new HttpRequestException($"Refused a direct connection to {to.Host}:{to.Port}: with ZAMA_ROUTE=nym everything goes through the helper.");
            var socket = new Socket(SocketType.Stream, ProtocolType.Tcp) { NoDelay = true };
            try
            {
                await socket.ConnectAsync(to, cancellationToken);
                return new NetworkStream(socket, ownsSocket: true);
            }
            catch
            {
                socket.Dispose();
                throw;
            }
        };
        client.DefaultRequestHeaders.Add("Helper-Route", "nym");
        client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", settings.HelperToken);
        return client;
    }

    /// <summary>The checkout's icon for cUSDC, as a data URI.</summary>
    internal static string Icon()
    {
        using var icon = typeof(ZamaPlugin).Assembly.GetManifestResourceStream("BTCPayServer.Plugins.Zama.cusdc.svg")
                         ?? throw new InvalidOperationException("The embedded cUSDC icon is missing.");
        using var buffer = new MemoryStream();
        icon.CopyTo(buffer);
        return "data:image/svg+xml;base64," + Convert.ToBase64String(buffer.ToArray());
    }
}
