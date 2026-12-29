using System.Net;
using System.Net.Sockets;
using BTCPayServer.Plugins.Zama.Tests.Host;

namespace BTCPayServer.Plugins.Zama.Tests;

/// <summary>On the route through Nym's mixnet the plugin's HTTP client reaches the helper and nothing else.</summary>
public class RouteTests
{
    /// <summary>A server that says who asked it, and on /elsewhere sends the client on to another address.</summary>
    sealed class Server : LoopbackServer
    {
        public List<(string Path, string? Route, string? Authorization)> Asked { get; } = [];
        /// <summary>Where /elsewhere leads.</summary>
        public string Elsewhere { get; set; } = "";

        protected override (int Status, string Json) Answer(HttpListenerRequest request, string body)
        {
            Asked.Add((request.Url!.AbsolutePath, request.Headers["Helper-Route"], request.Headers["Authorization"]));
            return (200, "{}");
        }

        protected override string? Location(HttpListenerRequest request) => request.Url!.AbsolutePath == "/elsewhere" ? Elsewhere : null;
    }

    static HttpClient Client(Server helper, bool throughNym) => ZamaPlugin.NewHttpClient(TimeSpan.FromSeconds(10),
        ZamaSettings.BscTestnet() with { ThroughNym = throughNym, HelperUri = new Uri(helper.Url), HelperToken = "secret" });

    [Fact]
    public async Task Asks_the_helper_with_its_secret_and_the_route_it_must_have()
    {
        await using var helper = new Server();
        using var client = Client(helper, throughNym: true);
        Assert.Equal("{}", await client.GetStringAsync(new Uri(helper.Url + "v1/rpc")));
        Assert.Equal(("/v1/rpc", "nym", "Bearer secret"), Assert.Single(helper.Asked));
    }

    [Fact]
    public async Task Refuses_every_other_address_before_it_connects()
    {
        await using var helper = new Server();
        await using var node = new Server();
        using var client = Client(helper, throughNym: true);
        // Another port of the same machine, another name of it, and a host that is looked up by no one.
        foreach (var address in new[] { node.Url, helper.Url.Replace("127.0.0.1", "localhost", StringComparison.Ordinal), "https://node.invalid/" })
        {
            var refused = await Assert.ThrowsAsync<HttpRequestException>(() => client.GetStringAsync(new Uri(address)));
            Assert.Contains("Refused a direct connection to " + new Uri(address).Host, refused.Message + refused.InnerException?.Message);
            Assert.IsNotType<SocketException>(refused.InnerException);
        }
        Assert.Empty(node.Asked);
        Assert.Empty(helper.Asked);
    }

    [Fact]
    public async Task Follows_no_redirect_away_from_the_helper()
    {
        await using var node = new Server();
        await using var helper = new Server { Elsewhere = node.Url };
        using var nym = Client(helper, throughNym: true);
        using var answer = await nym.GetAsync(new Uri(helper.Url + "elsewhere"));
        Assert.Equal(HttpStatusCode.Redirect, answer.StatusCode);
        Assert.Empty(node.Asked);

        // The direct route's client follows it, and sends no secret of the helper's along.
        using var direct = Client(helper, throughNym: false);
        Assert.Equal("{}", await direct.GetStringAsync(new Uri(helper.Url + "elsewhere")));
        Assert.Equal(("/", null, null), Assert.Single(node.Asked));
    }
}
