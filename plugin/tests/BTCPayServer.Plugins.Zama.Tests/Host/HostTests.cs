using System.Globalization;
using System.Net;
using System.Reflection;
using System.Text.RegularExpressions;
using BTCPayServer.Client;
using BTCPayServer.Client.Models;
using BTCPayServer.Data;
using BTCPayServer.Hosting;
using BTCPayServer.Plugins.Zama.Controllers;
using BTCPayServer.Plugins.Zama.Payments;
using BTCPayServer.Plugins.Zama.Services;
using BTCPayServer.Services.Invoices;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Hosting.Server;
using Microsoft.AspNetCore.Hosting.Server.Features;
using Microsoft.AspNetCore.Identity;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;
using Newtonsoft.Json.Linq;
using Npgsql;

namespace BTCPayServer.Plugins.Zama.Tests.Host;

/// <summary>
/// Runs BTCPay Server in-process with the plugin, a fresh PostgreSQL database, a fake BNB Smart Chain testnet node and a
/// fake decryption helper, and takes cUSDC invoices from creation to settlement: the store's address and its
/// delegation, the invoice's reference and pay link, the checkout, payments found in InvoicePaid logs and decrypted by
/// the helper, what must not count, a payment made after its invoice stopped being watched, payments that a stop or a
/// refused write left half recorded, a payment that waits for its decryption across a restart, and the plugin's pages as
/// an administrator and a customer see them. Once on the direct route, and once with everything by way of a helper that
/// goes through Nym's mixnet.
/// Needs <c>ZAMA_TEST_POSTGRES</c> (a connection string whose user may create databases); without it the test is skipped.
/// </summary>
public class HostTests
{
    const string Pmi = "CUSDC-BSC";
    /// <summary>The store's receiving address, which delegated decryption to the helper's key; addresses from EIP-55's examples.</summary>
    const string Merchant = "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed";
    /// <summary>Another store's address, which never delegated.</summary>
    const string Undelegated = "0xfB6916095ca1df60bB79Ce92cE3Ea74c37c5d359";
    const string Payer = "0xdbF03B407c01E7cD3CBea99509d93f8DDDC8C6FB";
    /// <summary>The helper's key, which holds nothing.</summary>
    const string HelperKey = "0xD1220A0cf47c7B9Be7A2E6BA89F429762e7b9aDb";
    const string HelperSecret = "host-test-secret";
    /// <summary>Zama's plain USDC mock on the testnet: a token the store does not take.</summary>
    const string OtherToken = "0xf468c93b4f9c5fc72698d0674b7c5c61ced124dc";

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Confidential_payments_settle_invoices_and_one_waiting_for_decryption_survives_a_restart(bool throughNym)
    {
        var connectionString = Environment.GetEnvironmentVariable("ZAMA_TEST_POSTGRES");
        if (string.IsNullOrWhiteSpace(connectionString))
            Assert.Skip("Set ZAMA_TEST_POSTGRES to a PostgreSQL connection string to run the host test.");

        var testnet = ZamaSettings.BscTestnet() with { Confirmations = 2, ThroughNym = throughNym };
        await using var node = new FakeBscNode(testnet);
        node.Delegate(Merchant, HelperKey, testnet.Token, ulong.MaxValue);
        await using var helper = new FakeHelper(HelperKey, testnet.ChainId, HelperSecret, throughNym ? node : null);

        var database = "zama_host_" + Guid.NewGuid().ToString("N");
        var builder = new NpgsqlConnectionStringBuilder(connectionString);
        await Execute(builder.ConnectionString, $"CREATE DATABASE {database}");
        builder.Database = database;

        var data = Path.Combine(AppContext.BaseDirectory, "host-data", Guid.NewGuid().ToString("N"));
        var plugins = Path.Combine(data, "plugins");
        Directory.CreateDirectory(plugins);
        var config = new Dictionary<string, string?>
        {
            ["network"] = "regtest",
            ["chains"] = "none",
            ["nodefaultchain"] = "true",
            ["datadir"] = data,
            ["plugindir"] = plugins,
            ["postgres"] = builder.ConnectionString,
            ["TEST_RUNNER_ENABLED"] = "true",
            ["disable-registration"] = "false",
            ["DEBUG_PLUGINS"] = typeof(ZamaPlugin).Assembly.Location,
            ["ZAMA_ROUTE"] = throughNym ? "nym" : "direct",
            ["ZAMA_JSONRPC_URI"] = throughNym ? null : node.Url,
            ["ZAMA_HELPER_URL"] = helper.Url,
            ["ZAMA_HELPER_TOKEN"] = HelperSecret,
            ["ZAMA_CONFIRMATIONS"] = testnet.Confirmations.ToString(CultureInfo.InvariantCulture),
        };
        IHost BuildHost() => Microsoft.Extensions.Hosting.Host.CreateDefaultBuilder()
            .UseEnvironment("Development")
            .UseContentRoot(Path.Combine(BTCPayServerDir(), "BTCPayServer"))
            .ConfigureAppConfiguration(b => b.AddInMemoryCollection(config))
            .ConfigureLogging(b => b.ClearProviders().AddConsole().SetMinimumLevel(LogLevel.Warning).AddFilter("BTCPayServer.Plugins.Zama", LogLevel.Information))
            .ConfigureWebHostDefaults(web => web.UseKestrel().UseUrls("http://127.0.0.1:0").UseStartup<Startup>())
            .Build();

        var host = BuildHost();
        string email, password, secondInvoiceId, thirdInvoiceId;
        try
        {
            await host.StartWithTasksAsync().WaitAsync(TimeSpan.FromMinutes(3));
            var handlers = host.Services.GetRequiredService<PaymentMethodHandlerDictionary>();
            Assert.True(handlers.TryGetValue(ZamaSettings.PaymentMethodId, out _), "the CUSDC-BSC handler is not registered");
            var status = host.Services.GetRequiredService<ZamaStatus>();
            // With no invoice open, the listener reads up to the newest block once and then rests without calling the node.
            await Eventually(() => Task.FromResult(status.Current is { Resting: true }), "the listener did not rest with no invoice open");
            var logReadsAtRest = node.Calls("eth_getLogs");

            var address = Address(host);
            (email, password) = await CreateAdmin(host);
            var api = new BTCPayServerClient(new Uri(address), email, password);
            var store = await api.CreateStore(new CreateStoreRequest { Name = "Zama host test" });

            // An invoice of so many cUSDC, and a payment of all of it.
            async Task<(string Id, Payment Payment)> Invoice(decimal amount)
            {
                var made = await api.CreateInvoice(store.Id, new CreateInvoiceRequest { Amount = amount, Currency = "CUSDC" });
                var itsReference = Assert.Single(await api.GetInvoicePaymentMethods(made.Id)).AdditionalData?["invoiceRef"]?.Value<string>() ?? "";
                var handle = FakeBscNode.Hash($"amount of invoice {made.Id}");
                helper.SetAmount(handle, (ulong)(amount * 1_000_000));
                return (made.Id, new Payment(itsReference, Merchant, Payer, testnet.Token, handle));
            }

            // The store's address must be an address, with a correct checksum if it is in mixed case; it is kept checksummed.
            foreach (var invalid in new[] { "not-an-address", "0x5aaeb6053F3E94C9b9A09f33669435E7Ef1BeAed" })
                await Assert.ThrowsAsync<GreenfieldValidationException>(() => api.UpdateStorePaymentMethod(store.Id, Pmi,
                    new UpdatePaymentMethodRequest { Enabled = true, Config = new JObject { ["merchantAddress"] = invalid } }));
            var saved = await api.UpdateStorePaymentMethod(store.Id, Pmi,
                new UpdatePaymentMethodRequest { Enabled = true, Config = new JObject { ["merchantAddress"] = Merchant.ToLowerInvariant() } });
            Assert.Equal(Merchant, saved.Config?["merchantAddress"]?.Value<string>());

            // A store whose address never delegated decryption to the helper's key offers no cUSDC: no customer pays an
            // invoice the server could not read.
            var undelegated = await api.CreateStore(new CreateStoreRequest { Name = "Zama host test, no delegation" });
            await api.UpdateStorePaymentMethod(undelegated.Id, Pmi,
                new UpdatePaymentMethodRequest { Enabled = true, Config = new JObject { ["merchantAddress"] = Undelegated } });
            var refused = await Assert.ThrowsAsync<GreenfieldAPIException>(() =>
                api.CreateInvoice(undelegated.Id, new CreateInvoiceRequest { Amount = 1m, Currency = "CUSDC" }));
            Assert.Contains("has not delegated decryption", refused.Message);
            Assert.Equal(logReadsAtRest, node.Calls("eth_getLogs"));

            // The invoice: the store's address, a reference of its own, and the pay page's link with the amount due.
            var invoice = await api.CreateInvoice(store.Id, new CreateInvoiceRequest { Amount = 12.5m, Currency = "CUSDC" });
            var method = Assert.Single(await api.GetInvoicePaymentMethods(invoice.Id));
            Assert.Equal(Pmi, method.PaymentMethodId);
            Assert.True(method.Activated);
            Assert.Equal(Merchant, method.Destination);
            Assert.Equal(12.5m, method.Amount);
            var reference = method.AdditionalData?["invoiceRef"]?.Value<string>() ?? "";
            Assert.Matches("^0x[0-9a-f]{64}$", reference);
            Assert.Equal(testnet.Checkout, method.AdditionalData?["checkout"]?.Value<string>());
            Assert.StartsWith($"{address}/{ZamaSettings.PagesPath}/{testnet.PayPage}?merchant={Merchant}&amount=12.5&ref={reference}&",
                method.PaymentLink);

            // The checkout shows no address, since a plain transfer to it carries no reference; its QR code and its button
            // open the pay page.
            using var customer = new HttpClient { BaseAddress = new Uri(address) };
            var checkout = JObject.Parse(await customer.GetStringAsync($"/i/{invoice.Id}/status"));
            Assert.Equal(method.PaymentLink, Text(checkout, "invoiceBitcoinUrl"));
            Assert.Equal(method.PaymentLink, Text(checkout, "invoiceBitcoinUrlQR"));
            Assert.Null(Text(checkout, "address"));
            Assert.Equal("cUSDC", Text(checkout, "paymentMethodCurrency"));

            // The customer pays 7.5 cUSDC of it. The chain shows a handle, which the helper decrypts for the store.
            var firstHandle = FakeBscNode.Hash("amount 1");
            helper.SetAmount(firstHandle, 7_500_000);
            var (firstTransaction, firstLog) = node.AddBlock(new Payment(reference, Merchant, Payer, testnet.Token, firstHandle))[0];
            await Eventually(async () => Assert.Single(await api.GetInvoicePaymentMethods(invoice.Id)).Payments.Count == 1,
                "the first payment was not recorded");
            var partly = Assert.Single(await api.GetInvoicePaymentMethods(invoice.Id));
            Assert.Equal(7.5m, partly.PaymentMethodPaid);
            Assert.Equal(5m, partly.Due);
            Assert.Contains("&amount=5&", partly.PaymentLink);

            // One block with the rest of the price and what must not count: a payment with the invoice's reference to
            // another address, one in another token, one with a reference no invoice has, and an encrypted zero, which is
            // what ERC-7984 moves when the payer's balance is short.
            var restHandle = FakeBscNode.Hash("amount 2");
            var zeroHandle = FakeBscNode.Hash("amount 3");
            string[] decoys = [FakeBscNode.Hash("amount 4"), FakeBscNode.Hash("amount 5"), FakeBscNode.Hash("amount 6")];
            helper.SetAmount(restHandle, 5_000_000);
            helper.SetAmount(zeroHandle, 0);
            foreach (var decoy in decoys)
                helper.SetAmount(decoy, 100_000_000);
            var timeReads = node.Calls("eth_getBlockByNumber");
            var block = node.AddBlock(
                new Payment(reference, Undelegated, Payer, testnet.Token, decoys[0]),
                new Payment(reference, Merchant, Payer, OtherToken, decoys[1]),
                new Payment(ZamaPaymentMethodHandler.NewReference(), Merchant, Payer, testnet.Token, decoys[2]),
                new Payment(reference, Merchant, Payer, testnet.Token, zeroHandle),
                new Payment(reference, Merchant, Payer, testnet.Token, restHandle));
            await Eventually(async () => (await api.GetInvoice(invoice.Id)).Status == InvoiceStatus.Settled, "the invoice did not settle");
            var paid = Assert.Single(await api.GetInvoicePaymentMethods(invoice.Id));
            Assert.Equal(12.5m, paid.PaymentMethodPaid);
            Assert.Equal(
                new[] { ZamaPaymentRecorder.PaymentId(firstTransaction, firstLog), ZamaPaymentRecorder.PaymentId(block[4].Transaction, block[4].LogIndex) }.Order(),
                paid.Payments.Select(payment => payment.Id).Order());
            Assert.Equal(new[] { 5m, 7.5m }, paid.Payments.Select(payment => payment.Value).Order());
            Assert.All(paid.Payments, payment => Assert.Equal(InvoicePaymentMethodDataModel.Payment.PaymentStatus.Settled, payment.Status));
            // The logs name their block's time, so nobody asks for its header.
            Assert.Equal(timeReads, node.Calls("eth_getBlockByNumber"));

            // The helper was asked for the store's own amounts in cUSDC, with the server's secret, and never for the payments
            // that went elsewhere, in another token or to no invoice.
            var asked = helper.Requests;
            Assert.All(asked, request =>
            {
                Assert.Equal(Merchant, request.Delegator, ignoreCase: true);
                Assert.Equal(testnet.Token, request.Contract, ignoreCase: true);
            });
            var handles = asked.SelectMany(request => request.Handles).ToHashSet(StringComparer.OrdinalIgnoreCase);
            Assert.Superset(new HashSet<string>(StringComparer.OrdinalIgnoreCase) { firstHandle, zeroHandle, restHandle }, handles);
            Assert.All(decoys, decoy => Assert.DoesNotContain(decoy, handles));
            Assert.Equal(0, helper.Refused);

            // A payment in a block made after its invoice stopped being watched does not count, and its amount is never
            // decrypted. From here on the logs name no time, as those of older nodes do not.
            node.NamesTimes = false;
            var (lateId, latePayment) = await Invoice(2m);
            node.AddBlockAt((await api.GetInvoice(lateId)).MonitoringExpiration.AddMinutes(1), latePayment);
            var lateBlock = node.Head - testnet.Confirmations;
            await Eventually(() => Task.FromResult(status.Current?.ScannedThrough >= lateBlock), "the listener did not read the late payment's block");
            // Its block's time was read, so the payment was matched to the invoice, and then dropped.
            Assert.True(node.Calls("eth_getBlockByNumber") > timeReads, "the late payment was never matched to its invoice");
            Assert.Empty(Assert.Single(await api.GetInvoicePaymentMethods(lateId)).Payments);
            Assert.Equal(InvoiceStatus.New, (await api.GetInvoice(lateId)).Status);
            Assert.DoesNotContain(latePayment.Handle, helper.Requests.SelectMany(request => request.Handles), StringComparer.OrdinalIgnoreCase);
            Assert.Equal(0, status.Current?.WaitingForDecryption);

            // At its start the listener asks for the open invoices and for those made since it last read the chain. The first
            // invoice is settled, the late one is open.
            var payments = host.Services.GetRequiredService<IZamaPayments>();
            async Task<int> Offered(DateTimeOffset since) => (await payments.InvoicesAsync(since, CancellationToken.None)).DistinctBy(invoice => invoice.MonitoringExpiration).Count();
            Assert.Equal((2, 1), (await Offered(DateTimeOffset.UtcNow.AddHours(-1)), await Offered(DateTimeOffset.UtcNow.AddHours(1))));
            // One that BTCPay Server cannot read is left out, and the listener starts with the others.
            await Execute(builder.ConnectionString, $"UPDATE \"Invoices\" SET \"Blob2\" = jsonb_build_object('prompts', 3, 'kept', \"Blob2\") WHERE \"Id\" = '{invoice.Id}'");
            Assert.Equal(1, await Offered(DateTimeOffset.UtcNow.AddHours(-1)));
            await Execute(builder.ConnectionString, $"UPDATE \"Invoices\" SET \"Blob2\" = \"Blob2\"->'kept' WHERE \"Id\" = '{invoice.Id}'");
            Assert.Equal(2, await Offered(DateTimeOffset.UtcNow.AddHours(-1)));

            // A server that stopped right after it stored a payment: BTCPay Server has not looked at the invoice. It does when
            // the listener finds the payment in the chain's logs again, and the payment is there once.
            var (storedId, storedPayment) = await Invoice(4m);
            // It looks at a new invoice once by itself: let that be over.
            await Task.Delay(TimeSpan.FromSeconds(2));
            await Store(host, storedId, node.NextTransaction, storedPayment, 4m);
            Assert.Equal(InvoiceStatus.New, (await api.GetInvoice(storedId)).Status);
            node.AddBlock(storedPayment);
            await Eventually(async () => (await api.GetInvoice(storedId)).Status == InvoiceStatus.Settled, "a payment found again did not settle its invoice");
            Assert.Single(Assert.Single(await api.GetInvoicePaymentMethods(storedId)).Payments);
            Assert.DoesNotContain(storedPayment.Handle, helper.Requests.SelectMany(request => request.Handles), StringComparer.OrdinalIgnoreCase);

            // A payment that the database does not take waits, and is recorded once it does.
            var (untakenId, untakenPayment) = await Invoice(6m);
            await Execute(builder.ConnectionString, "CREATE FUNCTION refuse() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'no room'; END $$",
                "CREATE TRIGGER refuse BEFORE INSERT ON \"Payments\" FOR EACH ROW EXECUTE FUNCTION refuse()");
            node.AddBlock(untakenPayment);
            await Eventually(() => Task.FromResult(status.Current is { WaitingForDecryption: 1, Problem: "BTCPay Server did not store the payment; it is tried again." }),
                "the payment that the database refused does not wait");
            Assert.Equal(InvoiceStatus.New, (await api.GetInvoice(untakenId)).Status);
            await Execute(builder.ConnectionString, "DROP TRIGGER refuse ON \"Payments\"");
            await Eventually(async () => (await api.GetInvoice(untakenId)).Status == InvoiceStatus.Settled, "the payment that the database refused was not recorded later");
            await Eventually(() => Task.FromResult(status.Current is { WaitingForDecryption: 0 }), "the payment recorded in the end still waits");

            // A second invoice, paid while the helper cannot decrypt: the payment waits in BTCPay Server's settings table.
            (secondInvoiceId, var secondPayment) = await Invoice(3m);
            Assert.NotEqual(reference, secondPayment.Reference);
            helper.Busy = true;
            node.AddBlock(secondPayment);
            await Eventually(() => Task.FromResult(status.Current is { WaitingForDecryption: 1 }), "the second payment is not waiting for its decryption");
            Assert.Equal(InvoiceStatus.New, (await api.GetInvoice(secondInvoiceId)).Status);

            // The pages as an administrator sees them, signed in through the login form.
            using (var browser = await SignIn(address, email, password))
            {
                var storePage = await Page(browser, $"/stores/{store.Id}/zama");
                Assert.Contains("id=\"Nav-Zama\"", storePage);
                Assert.Contains($"value=\"{Merchant}\"", storePage);
                Assert.Contains(HelperKey, storePage, StringComparison.OrdinalIgnoreCase);
                Assert.Contains("with no end date", storePage);
                Assert.Contains($"id=\"BooksLink\" href=\"/{ZamaSettings.PagesPath}/{testnet.MerchantPage}?merchant={Merchant}\"", storePage);
                Assert.Contains("1 payment(s) found on chain wait for their amount to be decrypted", storePage);
                if (throughNym)
                    Assert.Contains($"The node and the relayer see its exit, {FakeHelper.Exit}.", storePage);
                else
                    Assert.DoesNotContain("id=\"RouteStatus\"", storePage);

                var undelegatedPage = await Page(browser, $"/stores/{undelegated.Id}/zama");
                Assert.Contains("has not delegated decryption", undelegatedPage);
                Assert.Contains($"/{ZamaSettings.PagesPath}/{testnet.MerchantPage}?merchant={Undelegated}&amp;delegate=", undelegatedPage);

                var invoicePage = await Page(browser, $"/invoices/{invoice.Id}");
                Assert.Contains("zama-payment-details", invoicePage);
                Assert.Contains("<td>7.50 cUSDC</td>", invoicePage);
                Assert.Contains("<td>5.00 cUSDC</td>", invoicePage);
                Assert.Contains(testnet.TransactionLink(firstTransaction), invoicePage);
            }

            // The pay page as a customer's browser loads it, with its own policy over BTCPay Server's.
            using (var payPage = await customer.GetAsync($"/{ZamaSettings.PagesPath}/{testnet.PayPage}"))
            {
                Assert.Equal(HttpStatusCode.OK, payPage.StatusCode);
                Assert.Equal(throughNym ? UIZamaPayController.NymPolicy : UIZamaPayController.DirectPolicy, Header(payPage, "Content-Security-Policy"));
                Assert.Equal("no-referrer", Header(payPage, "Referrer-Policy"));
                Assert.Contains("<span class=\"brand\">", await payPage.Content.ReadAsStringAsync());
            }
            using (var missing = await customer.GetAsync($"/{ZamaSettings.PagesPath}/index.html"))
                Assert.Equal(HttpStatusCode.NotFound, missing.StatusCode);

            // A third payment waits too, and is stored just before the server stops.
            (thirdInvoiceId, var thirdPayment) = await Invoice(1.5m);
            var (thirdTransaction, _) = node.AddBlock(thirdPayment)[0];
            await Eventually(() => Task.FromResult(status.Current is { WaitingForDecryption: 2 }), "the third payment is not waiting for its decryption");
            await Store(host, thirdInvoiceId, thirdTransaction, thirdPayment, 1.5m);
            Assert.Equal(InvoiceStatus.New, (await api.GetInvoice(thirdInvoiceId)).Status);

            await host.StopAsync().WaitAsync(TimeSpan.FromSeconds(60));
        }
        finally
        {
            host.Dispose();
        }

        // After a restart the waiting payments are decrypted, now that the helper can, and settle their invoices.
        helper.Busy = false;
        host = BuildHost();
        try
        {
            await host.StartWithTasksAsync().WaitAsync(TimeSpan.FromMinutes(3));
            var api = new BTCPayServerClient(new Uri(Address(host)), email, password);
            await Eventually(async () => (await api.GetInvoice(secondInvoiceId)).Status == InvoiceStatus.Settled,
                "the payment that waited for its decryption did not settle its invoice after the restart");
            var payment = Assert.Single(Assert.Single(await api.GetInvoicePaymentMethods(secondInvoiceId)).Payments);
            Assert.Equal(3m, payment.Value);
            await Eventually(async () => (await api.GetInvoice(thirdInvoiceId)).Status == InvoiceStatus.Settled,
                "the payment stored just before the restart did not settle its invoice");
            Assert.Single(Assert.Single(await api.GetInvoicePaymentMethods(thirdInvoiceId)).Payments);
            await host.StopAsync().WaitAsync(TimeSpan.FromSeconds(60));
            // Through Nym the node was asked by way of the helper alone; that the server can reach no other is for RouteTests.
            Assert.Equal(throughNym, node.Direct == 0);
        }
        finally
        {
            host.Dispose();
        }
    }

    static async Task Execute(string connectionString, params string[] commands)
    {
        await using var connection = new NpgsqlConnection(connectionString);
        await connection.OpenAsync();
        foreach (var command in commands)
        {
            await using var one = new NpgsqlCommand(command, connection);
            await one.ExecuteNonQueryAsync();
        }
    }

    /// <summary>
    /// Stores the only payment of a transaction as the plugin does, and leaves it at that: BTCPay Server does not look at the
    /// invoice until it is told to.
    /// </summary>
    static async Task Store(IHost host, string invoiceId, string transaction, Payment payment, decimal amount)
    {
        var invoice = await host.Services.GetRequiredService<InvoiceRepository>().GetInvoice(invoiceId);
        var data = new PaymentData
        {
            Id = ZamaPaymentRecorder.PaymentId(transaction, 0),
            InvoiceDataId = invoiceId,
            Amount = amount,
            Currency = ZamaSettings.Currency,
            Created = DateTimeOffset.UtcNow,
            Status = PaymentStatus.Settled,
        }.Set(invoice, host.Services.GetRequiredService<PaymentMethodHandlerDictionary>()[ZamaSettings.PaymentMethodId], new ZamaPaymentData
        {
            TransactionHash = transaction,
            Payer = payment.Payer,
            Merchant = payment.Merchant,
            InvoiceRef = payment.Reference,
            AmountHandle = payment.Handle,
        });
        Assert.NotNull(await host.Services.GetRequiredService<PaymentService>().AddPayment(data));
    }

    static string Address(IHost host) => host.Services.GetRequiredService<IServer>().Features.Get<IServerAddressesFeature>()!.Addresses.Single();

    /// <summary>The text of a property of the checkout's model, or null.</summary>
    static string? Text(JObject model, string name) =>
        model.GetValue(name, StringComparison.OrdinalIgnoreCase) is { Type: not JTokenType.Null } value ? value.Value<string>() : null;

    static string? Header(HttpResponseMessage response, string name) =>
        response.Headers.TryGetValues(name, out var values) ? string.Join(", ", values) : null;

    static async Task<HttpClient> SignIn(string address, string email, string password)
    {
        var browser = new HttpClient(new HttpClientHandler { CookieContainer = new CookieContainer(), AllowAutoRedirect = false }) { BaseAddress = new Uri(address) };
        var form = await browser.GetStringAsync("/login");
        var antiforgery = Regex.Match(form, "name=\"__RequestVerificationToken\"[^>]*\\svalue=\"([^\"]+)\"").Groups[1].Value;
        Assert.True(antiforgery.Length > 0, "the login form carries no antiforgery token");
        using var signedIn = await browser.PostAsync("/login", new FormUrlEncodedContent(new Dictionary<string, string>
        {
            ["Email"] = email,
            ["Password"] = password,
            ["Method"] = "Password",
            ["RememberMe"] = "false",
            ["__RequestVerificationToken"] = antiforgery,
        }));
        Assert.Equal(HttpStatusCode.Redirect, signedIn.StatusCode);
        return browser;
    }

    static async Task<string> Page(HttpClient browser, string path)
    {
        using var response = await browser.GetAsync(path);
        var html = await response.Content.ReadAsStringAsync();
        Assert.True(response.StatusCode == HttpStatusCode.OK,
            $"{path} answered {(int)response.StatusCode} {response.Headers.Location}: {html[..Math.Min(html.Length, 800)]}");
        return html;
    }

    static async Task<(string Email, string Password)> CreateAdmin(IHost host)
    {
        var email = $"zama-{Guid.NewGuid():N}@example.test";
        var password = Guid.NewGuid().ToString("N") + "!Aa9";
        using var scope = host.Services.CreateScope();
        var users = scope.ServiceProvider.GetRequiredService<UserManager<ApplicationUser>>();
        var roles = scope.ServiceProvider.GetRequiredService<RoleManager<IdentityRole>>();
        if (!await roles.RoleExistsAsync(Roles.ServerAdmin))
            Assert.True((await roles.CreateAsync(new IdentityRole(Roles.ServerAdmin))).Succeeded);
        var user = new ApplicationUser { UserName = email, Email = email, EmailConfirmed = true };
        user.SetBlob(new UserBlob { AllowGreenfieldBasicAuth = true });
        Assert.True((await users.CreateAsync(user, password)).Succeeded);
        Assert.True((await users.AddToRoleAsync(user, Roles.ServerAdmin)).Succeeded);
        return (email, password);
    }

    static async Task Eventually(Func<Task<bool>> condition, string failure, int timeoutSeconds = 90)
    {
        var deadline = DateTimeOffset.UtcNow.AddSeconds(timeoutSeconds);
        while (DateTimeOffset.UtcNow < deadline)
        {
            if (await condition())
                return;
            await Task.Delay(500);
        }
        Assert.Fail(failure);
    }

    /// <summary>BTCPay Server's source, which the tests were built against: its views and static files are the host's.</summary>
    static string BTCPayServerDir() =>
        typeof(HostTests).Assembly.GetCustomAttributes<AssemblyMetadataAttribute>().Single(attribute => attribute.Key == "BTCPayServerDir").Value
        ?? throw new InvalidOperationException("The tests were built without BTCPayServerDir.");
}
