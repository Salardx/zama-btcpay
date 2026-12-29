// Runs BTCPay Server 2.4.7 in-process with the cUSDC plugin on a fresh PostgreSQL database, with BTCPay's network set to
// regtest, which the plugin reads as BNB Smart Chain testnet. An admin user is created; its login is printed and written
// to demo-host.json in the current folder, for the video recorder (../../../video) or for a person who wants to click
// through the plugin. No Bitcoin node and no NBXplorer: the chain is read from a public BNB Smart Chain testnet node.
//
//   DEMO_POSTGRES=Host=127.0.0.1;Port=5432;Username=postgres   (a user that may create databases; required)
//   DEMO_PORT=14142                                              (optional)
//   ZAMA_HELPER_URL, ZAMA_HELPER_TOKEN                           (the decryption helper; without it no invoice offers cUSDC)
//   ZAMA_ROUTE, ZAMA_JSONRPC_URI, ZAMA_CHECKOUT_CONTRACT, ZAMA_CONFIRMATIONS (optional, as in the README)
//
// Stop it with Ctrl+C; the database it created is left behind for inspection.
using System.Reflection;
using System.Text.Json;
using BTCPayServer;
using BTCPayServer.Data;
using BTCPayServer.Hosting;
using BTCPayServer.Plugins.Zama;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Identity;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;
using Npgsql;

var connectionString = Environment.GetEnvironmentVariable("DEMO_POSTGRES");
if (string.IsNullOrWhiteSpace(connectionString))
{
    Console.Error.WriteLine("Set DEMO_POSTGRES to a PostgreSQL connection string whose user may create databases.");
    return 2;
}
var port = int.TryParse(Environment.GetEnvironmentVariable("DEMO_PORT"), out var p) ? p : 14142;
var url = $"http://127.0.0.1:{port}";

var database = "zama_demo_" + Guid.NewGuid().ToString("N")[..12];
var builder = new NpgsqlConnectionStringBuilder(connectionString);
await using (var admin = new NpgsqlConnection(builder.ConnectionString))
{
    await admin.OpenAsync();
    await using var create = new NpgsqlCommand($"CREATE DATABASE {database}", admin);
    await create.ExecuteNonQueryAsync();
}
builder.Database = database;

var data = Path.Combine(PluginFolder(), "artifacts", "demo-host", database);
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
    ["disable-registration"] = "false",
    ["DEBUG_PLUGINS"] = typeof(ZamaPlugin).Assembly.Location,
};
// The plugin's own settings pass through from the environment.
foreach (var setting in new[] { "ZAMA_HELPER_URL", "ZAMA_HELPER_TOKEN", "ZAMA_ROUTE", "ZAMA_JSONRPC_URI", "ZAMA_CHECKOUT_CONTRACT", "ZAMA_CONFIRMATIONS" })
    if (Environment.GetEnvironmentVariable(setting) is { Length: > 0 } value)
        config[setting] = value;

var host = Host.CreateDefaultBuilder()
    .UseEnvironment("Development")
    .UseContentRoot(Path.Combine(BTCPayServerDir(), "BTCPayServer"))
    .ConfigureAppConfiguration(b => b.AddInMemoryCollection(config))
    .ConfigureLogging(b => b.ClearProviders().AddSimpleConsole(o => o.SingleLine = true).SetMinimumLevel(LogLevel.Warning)
        .AddFilter("BTCPayServer.Plugins.Zama", LogLevel.Information))
    .ConfigureWebHostDefaults(web => web.UseKestrel().UseUrls(url).UseStartup<Startup>())
    .Build();

await host.StartWithTasksAsync();
var (email, password) = await CreateAdmin(host);
// The password goes only to demo-host.json, never to the console, whose output CI keeps in its logs.
Console.WriteLine($"BTCPAY_URL={url}");
Console.WriteLine($"BTCPAY_EMAIL={email}");
await File.WriteAllTextAsync(Path.Combine(Directory.GetCurrentDirectory(), "demo-host.json"),
    JsonSerializer.Serialize(new { url, email, password, database }));
Console.WriteLine("BTCPay Server is up with the cUSDC plugin. Press Ctrl+C to stop.");
await host.WaitForShutdownAsync();
return 0;

static async Task<(string Email, string Password)> CreateAdmin(IHost host)
{
    var email = $"demo-{Guid.NewGuid():N}@example.test";
    var password = Guid.NewGuid().ToString("N") + "!Aa9";
    using var scope = host.Services.CreateScope();
    var users = scope.ServiceProvider.GetRequiredService<UserManager<ApplicationUser>>();
    var roles = scope.ServiceProvider.GetRequiredService<RoleManager<IdentityRole>>();
    if (!await roles.RoleExistsAsync(Roles.ServerAdmin))
        Ensure((await roles.CreateAsync(new IdentityRole(Roles.ServerAdmin))).Succeeded, "creating the admin role");
    var user = new ApplicationUser { UserName = email, Email = email, EmailConfirmed = true };
    user.SetBlob(new UserBlob { AllowGreenfieldBasicAuth = true });
    Ensure((await users.CreateAsync(user, password)).Succeeded, "creating the admin user");
    Ensure((await users.AddToRoleAsync(user, Roles.ServerAdmin)).Succeeded, "making the user an admin");
    return (email, password);
}

static void Ensure(bool ok, string what)
{
    if (!ok)
        throw new InvalidOperationException($"BTCPay Server refused {what}.");
}

static string BTCPayServerDir() =>
    typeof(Program).Assembly.GetCustomAttributes<AssemblyMetadataAttribute>().Single(attribute => attribute.Key == "BTCPayServerDir").Value
    ?? throw new InvalidOperationException("The demo host was built without BTCPayServerDir.");

static string PluginFolder()
{
    var dir = new DirectoryInfo(AppContext.BaseDirectory);
    while (dir is not null && !File.Exists(Path.Combine(dir.FullName, "BTCPayServer.Plugins.Zama.slnx")))
        dir = dir.Parent;
    return dir?.FullName ?? throw new InvalidOperationException("Cannot locate the plugin folder.");
}
