using System.Diagnostics;
using System.Net;
using System.Text.Json.Nodes;
using BTCPayServer.Plugins.Zama.Evm;
using BTCPayServer.Plugins.Zama.Services;

namespace BTCPayServer.Plugins.Zama.Tests;

/// <summary>The helper's API as ../helper serves it, and the delegation read from Zama's ACL.</summary>
public class HelperTests
{
    const string Delegate = "0x1234567890abcdef1234567890abcdef12345678";
    const string Merchant = "0x8eb07abf793505f38adba6302e021aacd4815dbd";
    static readonly DateTimeOffset Now = new(2026, 12, 22, 12, 0, 0, TimeSpan.Zero);

    static ZamaSettings Settings(string? token = "secret") =>
        ZamaSettings.BscTestnet() with { HelperUri = new Uri("http://helper.test/"), HelperToken = token };

    static FakeHttp Helper(long chainId = 97) => new((request, _) => request.RequestUri!.AbsolutePath switch
    {
        "/v1/info" => FakeHttp.Json(HttpStatusCode.OK, $$"""{"delegate":"{{Delegate}}","chainId":{{chainId}}}"""),
        _ => FakeHttp.Json(HttpStatusCode.NotFound, """{"error":"not_found","message":"No such route."}"""),
    });

    [Fact]
    public async Task Reads_the_helpers_key_with_the_bearer_secret()
    {
        var http = Helper();
        var info = await new HelperClient(new HttpClient(http), Settings()).GetInfoAsync(CancellationToken.None);
        Assert.Equal(new HelperInfo(Delegate, 97), info);
        var (request, _) = Assert.Single(http.Requests);
        Assert.Equal("Bearer", request.Headers.Authorization?.Scheme);
        Assert.Equal("secret", request.Headers.Authorization?.Parameter);
    }

    static HelperClient NymClient(string route) => new(
        new HttpClient(new FakeHttp((_, _) => FakeHttp.Json(HttpStatusCode.OK, $$$"""{"delegate":"{{{Delegate}}}","chainId":97{{{route}}}}"""))),
        Settings() with { ThroughNym = true });

    [Fact]
    public async Task Tells_how_the_helpers_tunnel_is()
    {
        var up = await NymClient("""
            ,"route":{"name":"nym","state":"ready","since":"2026-12-22T11:58:00.000Z","exit":"203.0.113.7","tunnels":2,"lastProblem":"nothing comes back through it",
            "refused":["bsc-testnet-rpc.publicnode.com"]}
            """).GetInfoAsync(CancellationToken.None);
        Assert.NotNull(up.Tunnel);
        Assert.True(up.Tunnel.Stands);
        Assert.Equal(Now - TimeSpan.FromMinutes(2), up.Tunnel.Since);
        Assert.Equal("203.0.113.7", up.Tunnel.Exit);
        Assert.Equal("nothing comes back through it", up.Tunnel.LastProblem);
        Assert.Equal("bsc-testnet-rpc.publicnode.com", Assert.Single(up.Tunnel.Refused));

        var starting = await NymClient(""","route":{"name":"nym","state":"starting","since":5,"exit":null,"refused":"none"}""").GetInfoAsync(CancellationToken.None);
        Assert.False(starting.Tunnel?.Stands);
        Assert.Null(starting.Tunnel?.Since);
        Assert.Null(starting.Tunnel?.Exit);
        Assert.Empty(starting.Tunnel!.Refused);
    }

    [Theory]
    [InlineData(""","route":{"name":"direct"}""")]
    [InlineData(""","route":"nym" """)]
    [InlineData("")]
    public async Task Counts_a_helper_on_another_route_as_no_helper(string route)
    {
        var failure = await Assert.ThrowsAsync<HelperException>(() => NymClient(route).GetInfoAsync(CancellationToken.None));
        Assert.Equal(HelperFailureKind.Unavailable, failure.Kind);
        Assert.Contains("HELPER_ROUTE=nym", failure.Message);
    }

    [Fact]
    public async Task Decrypts_handles_for_the_delegator()
    {
        const string handle = "0xABCDEF0000000000000000000000000000000000000000000000000000000500";
        var http = new FakeHttp((_, _) => FakeHttp.Json(HttpStatusCode.OK, $$$"""{"values":{"{{{handle.ToLowerInvariant()}}}":"12500000"}}"""));
        var values = await new HelperClient(new HttpClient(http), Settings()).DecryptAsync(Merchant, "0xbd875fbc6048461f703691793049da082cef9e78", [handle],
            CancellationToken.None);
        Assert.Equal(12_500_000, values[handle]);
        var (request, body) = Assert.Single(http.Requests);
        Assert.Equal(HttpMethod.Post, request.Method);
        Assert.Equal("/v1/decrypt", request.RequestUri!.AbsolutePath);
        var sent = JsonNode.Parse(body)!;
        Assert.Equal(Merchant, sent["delegator"]!.GetValue<string>());
        Assert.Equal(handle.ToLowerInvariant(), sent["handles"]![0]!.GetValue<string>());
    }

    [Theory]
    [InlineData(HttpStatusCode.Forbidden, "not_delegated", HelperFailureKind.NotDelegated)]
    [InlineData(HttpStatusCode.Forbidden, "not_entitled", HelperFailureKind.NotEntitled)]
    [InlineData(HttpStatusCode.ServiceUnavailable, "retry_later", HelperFailureKind.RetryLater)]
    [InlineData(HttpStatusCode.BadGateway, "upstream_failed", HelperFailureKind.Unavailable)]
    [InlineData(HttpStatusCode.Unauthorized, "unauthorized", HelperFailureKind.Unavailable)]
    public async Task Tells_why_the_helper_refused(HttpStatusCode status, string code, HelperFailureKind kind)
    {
        var http = new FakeHttp((_, _) => FakeHttp.Json(status, $$"""{"error":"{{code}}","message":"Because."}"""));
        var failure = await Assert.ThrowsAsync<HelperException>(() =>
            new HelperClient(new HttpClient(http), Settings()).DecryptAsync(Merchant, Merchant, ["0x" + new string('1', 64)], CancellationToken.None));
        Assert.Equal(kind, failure.Kind);
        Assert.Contains("Because.", failure.Message);
    }

    [Fact]
    public async Task Fails_as_unavailable_without_setup_or_without_an_answer()
    {
        var http = Helper();
        var unset = await Assert.ThrowsAsync<HelperException>(() => new HelperClient(new HttpClient(http), Settings(token: null)).GetInfoAsync(CancellationToken.None));
        Assert.Equal(HelperFailureKind.Unavailable, unset.Kind);
        Assert.Empty(http.Requests);

        var down = new FakeHttp((_, _) => throw new HttpRequestException("Connection refused"));
        var unreachable = await Assert.ThrowsAsync<HelperException>(() => new HelperClient(new HttpClient(down), Settings()).GetInfoAsync(CancellationToken.None));
        Assert.Equal(HelperFailureKind.Unavailable, unreachable.Kind);

        var missing = new FakeHttp((_, _) => FakeHttp.Json(HttpStatusCode.OK, """{"values":{}}"""));
        var none = await Assert.ThrowsAsync<HelperException>(() =>
            new HelperClient(new HttpClient(missing), Settings()).DecryptAsync(Merchant, Merchant, ["0x" + new string('1', 64)], CancellationToken.None));
        Assert.Equal(HelperFailureKind.Unavailable, none.Kind);

        var numeric = new FakeHttp((_, _) => FakeHttp.Json(HttpStatusCode.OK, $$$"""{"values":{"0x{{{new string('1', 64)}}}":12500000}}"""));
        var unread = await Assert.ThrowsAsync<HelperException>(() =>
            new HelperClient(new HttpClient(numeric), Settings()).DecryptAsync(Merchant, Merchant, ["0x" + new string('1', 64)], CancellationToken.None));
        Assert.Equal(HelperFailureKind.Unavailable, unread.Kind);

        var odd = new FakeHttp((_, _) => FakeHttp.Json(HttpStatusCode.Forbidden, """{"error":5,"message":{"text":"Because."}}"""));
        var refused = await Assert.ThrowsAsync<HelperException>(() =>
            new HelperClient(new HttpClient(odd), Settings()).DecryptAsync(Merchant, Merchant, ["0x" + new string('1', 64)], CancellationToken.None));
        Assert.Equal(HelperFailureKind.Unavailable, refused.Kind);
        Assert.Contains("HTTP 403", refused.Message);

        Assert.Equal(HelperFailureKind.RetryLater, HelperClient.KindOf(HttpStatusCode.TooManyRequests, null));
    }

    [Theory]
    [InlineData("""{"delegate":"0x1234567890abcdef1234567890abcdef12345678","chainId":"97"}""")]
    [InlineData("""{"delegate":12,"chainId":97}""")]
    [InlineData("""{"delegate":["0x1234567890abcdef1234567890abcdef12345678"],"chainId":97}""")]
    [InlineData("""[1]""")]
    [InlineData("""not json""")]
    public async Task Counts_a_helper_that_says_something_unreadable_as_no_helper(string answer)
    {
        var settings = Settings();
        var helper = new FakeHttp((_, _) => FakeHttp.Json(HttpStatusCode.OK, answer));
        var checker = new DelegationChecker(settings, new HelperClient(new HttpClient(helper), settings),
            new EvmRpcClient(new HttpClient(FakeHttp.Node((_, _) => "null")), settings.RpcUri), new FakeClock(Now));
        var (info, problem) = await checker.GetHelperAsync(CancellationToken.None);
        Assert.Null(info);
        Assert.NotNull(problem);
        Assert.False((await checker.CheckAsync(Merchant, CancellationToken.None)).Active);
    }

    /// <summary>A server that takes every request and never answers.</summary>
    sealed class Silent : HttpMessageHandler
    {
        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            await Task.Delay(Timeout.Infinite, cancellationToken);
            throw new UnreachableException();
        }
    }

    [Fact]
    public async Task Counts_a_helper_that_does_not_answer_in_time_as_no_delegation_for_a_minute()
    {
        var settings = Settings();
        var checker = new DelegationChecker(settings, new HelperClient(new HttpClient(new Silent()), settings),
            new EvmRpcClient(new HttpClient(FakeHttp.Node((_, _) => "null")), settings.RpcUri), new FakeClock(Now))
        {
            CheckTimeout = TimeSpan.FromMilliseconds(200),
        };
        var (info, problem) = await checker.GetHelperAsync(CancellationToken.None);
        Assert.Null(info);
        Assert.StartsWith("The decryption helper did not answer within 0", problem);

        var state = await checker.CheckAsync(Merchant, CancellationToken.None);
        Assert.False(state.Active);
        Assert.Contains("did not answer within 0", state.Problem);
        Assert.Same(state, await checker.CheckAsync(Merchant, CancellationToken.None));

        // A request that is given up is no answer to keep.
        using var gone = new CancellationTokenSource();
        await gone.CancelAsync();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => checker.CheckAsync(Merchant, gone.Token, fresh: true));
    }

    [Fact]
    public async Task Counts_a_node_that_does_not_answer_in_time_as_no_delegation()
    {
        var settings = Settings();
        var checker = new DelegationChecker(settings, new HelperClient(new HttpClient(Helper()), settings),
            new EvmRpcClient(new HttpClient(new Silent()), settings.RpcUri), new FakeClock(Now))
        {
            CheckTimeout = TimeSpan.FromMilliseconds(200),
        };
        var state = await checker.CheckAsync(Merchant, CancellationToken.None);
        Assert.False(state.Active);
        Assert.Equal(Delegate, state.Delegate);
        Assert.Contains("did not answer within 0", state.Problem);
    }

    /// <summary>A checker on a fake helper and a fake node whose ACL answers <paramref name="expiry"/> (a uint64 in hex).</summary>
    static (DelegationChecker Checker, FakeHttp Node, FakeClock Clock) Checker(string expiry, long helperChain = 97)
    {
        var settings = Settings();
        var node = FakeHttp.Node((method, _) => method == "eth_call" ? $"\"0x{expiry.PadLeft(64, '0')}\"" : "null");
        var clock = new FakeClock(Now);
        var checker = new DelegationChecker(settings, new HelperClient(new HttpClient(Helper(helperChain)), settings),
            new EvmRpcClient(new HttpClient(node), settings.RpcUri), clock);
        return (checker, node, clock);
    }

    [Fact]
    public async Task Reads_the_delegation_from_the_ACL()
    {
        var (checker, node, _) = Checker((Now + TimeSpan.FromDays(30)).ToUnixTimeSeconds().ToString("x"));
        var state = await checker.CheckAsync(Merchant, CancellationToken.None);
        Assert.True(state.Active);
        Assert.Equal(Now + TimeSpan.FromDays(30), state.Expires);
        Assert.Equal(Delegate, state.Delegate);

        var call = JsonNode.Parse(Assert.Single(node.Requests).Body)!["params"]![0]!;
        Assert.Equal("0x9adac873ae2f737af011f0778305cff0b220ac36", call["to"]!.GetValue<string>());
        Assert.Equal("0x3f462dbe"
                     + "0000000000000000000000008eb07abf793505f38adba6302e021aacd4815dbd"
                     + "0000000000000000000000001234567890abcdef1234567890abcdef12345678"
                     + "000000000000000000000000bd875fbc6048461f703691793049da082cef9e78", call["data"]!.GetValue<string>());
    }

    [Fact]
    public async Task Keeps_an_answer_for_a_minute_unless_asked_for_a_fresh_one()
    {
        var (checker, node, clock) = Checker("ffffffffffffffff");
        var state = await checker.CheckAsync(Merchant, CancellationToken.None);
        Assert.True(state.Active);
        Assert.Equal(DateTimeOffset.MaxValue, state.Expires);
        await checker.CheckAsync(Merchant, CancellationToken.None);
        Assert.Single(node.Requests);
        await checker.CheckAsync(Merchant, CancellationToken.None, fresh: true);
        Assert.Equal(2, node.Requests.Count);
        checker.Forget(Merchant);
        await checker.CheckAsync(Merchant, CancellationToken.None);
        Assert.Equal(3, node.Requests.Count);
        clock.Now += TimeSpan.FromMinutes(2);
        await checker.CheckAsync(Merchant, CancellationToken.None);
        Assert.Equal(4, node.Requests.Count);
    }

    [Fact]
    public async Task Keeps_the_helpers_key_for_five_minutes_unless_asked_for_the_tunnel_as_it_is_now()
    {
        var settings = Settings();
        var http = Helper();
        var checker = new DelegationChecker(settings, new HelperClient(new HttpClient(http), settings),
            new EvmRpcClient(new HttpClient(FakeHttp.Node((_, _) => "null")), settings.RpcUri), new FakeClock(Now));
        await checker.GetHelperAsync(CancellationToken.None);
        await checker.GetHelperAsync(CancellationToken.None);
        Assert.Single(http.Requests);
        await checker.GetHelperAsync(CancellationToken.None, fresh: true);
        Assert.Equal(2, http.Requests.Count);
    }

    [Fact]
    public async Task Counts_no_delegation_an_ending_one_or_a_helper_on_another_chain_as_inactive()
    {
        var none = await Checker("0").Checker.CheckAsync(Merchant, CancellationToken.None);
        Assert.False(none.Active);
        Assert.Contains("not delegated", none.Problem);

        var ending = await Checker((Now + TimeSpan.FromMinutes(30)).ToUnixTimeSeconds().ToString("x")).Checker.CheckAsync(Merchant, CancellationToken.None);
        Assert.False(ending.Active);
        Assert.Equal(Now + TimeSpan.FromMinutes(30), ending.Expires);

        var (elsewhere, node, _) = Checker("ffffffffffffffff", helperChain: 56);
        var state = await elsewhere.CheckAsync(Merchant, CancellationToken.None);
        Assert.False(state.Active);
        Assert.Contains("chain 56", state.Problem);
        Assert.Empty(node.Requests);
    }
}
