using System.Net;
using System.Numerics;
using System.Text.Json.Nodes;
using BTCPayServer.Plugins.Zama.Evm;

namespace BTCPayServer.Plugins.Zama.Tests;

/// <summary>
/// The EVM encodings the plugin reads and writes. Reference values come from viem: the checksums of the deployed
/// addresses, the selectors, and an InvoicePaid log encoded from the deployed contract's ABI.
/// </summary>
public class EvmTests
{
    [Theory]
    [InlineData("0x64893fc6404b9ca5c9878b9d23eb9eabad4aadae", "0x64893fc6404B9ca5c9878b9D23eB9eAbAD4AaDAE")]
    [InlineData("0xbd875fbc6048461f703691793049da082cef9e78", "0xbD875FBC6048461f703691793049Da082CeF9e78")]
    [InlineData("0x9adac873ae2f737af011f0778305cff0b220ac36", "0x9Adac873Ae2f737AF011f0778305Cff0B220ac36")]
    [InlineData("0x8eb07abf793505f38adba6302e021aacd4815dbd", "0x8EB07ABf793505F38Adba6302E021AACd4815dBd")]
    // EIP-55's own examples.
    [InlineData("0x5aaeb6053f3e94c9b9a09f33669435e7ef1beaed", "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed")]
    [InlineData("0xfb6916095ca1df60bb79ce92ce3ea74c37c5d359", "0xfB6916095ca1df60bB79Ce92cE3Ea74c37c5d359")]
    public void Checksums_addresses_as_EIP55_does(string lower, string checksummed)
    {
        Assert.Equal(checksummed, EvmFormat.ToChecksumAddress(lower));
        Assert.True(EvmFormat.TryNormalizeAddress(checksummed, out var normalized));
        Assert.Equal(lower, normalized);
    }

    [Theory]
    [InlineData("0x8eb07abf793505f38adba6302e021aacd4815dbd", true)]
    [InlineData("0x8EB07ABF793505F38ADBA6302E021AACD4815DBD", true)]
    [InlineData(" 0x8EB07ABf793505F38Adba6302E021AACd4815dBd ", true)]
    // One letter's case flipped: the checksum catches it.
    [InlineData("0x8EB07ABf793505F38Adba6302E021AACd4815dbd", false)]
    [InlineData("0x8eb07abf793505f38adba6302e021aacd4815db", false)]
    [InlineData("8eb07abf793505f38adba6302e021aacd4815dbd00", false)]
    [InlineData("0x8eb07abf793505f38adba6302e021aacd4815dbg", false)]
    [InlineData("", false)]
    [InlineData(null, false)]
    public void Accepts_only_whole_addresses_with_a_correct_checksum(string? text, bool valid)
    {
        Assert.Equal(valid, EvmFormat.TryNormalizeAddress(text, out var address));
        if (valid)
            Assert.Equal("0x8eb07abf793505f38adba6302e021aacd4815dbd", address);
    }

    [Fact]
    public void Computes_selectors_and_topics()
    {
        Assert.Equal("0xa9059cbb", EvmFormat.Selector("transfer(address,uint256)"));
        Assert.Equal("0x3f462dbe", EvmFormat.Selector("getUserDecryptionDelegationExpirationDate(address,address,address)"));
        Assert.Equal("0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef", EvmFormat.EventTopic("Transfer(address,address,uint256)"));
        Assert.Equal("0xdd0c7499bd32137baf3c397a816017e06097368d26bfa7793929e8438d82552a", InvoicePaid.Topic);
    }

    [Fact]
    public void Converts_words_quantities_and_amounts()
    {
        var word = EvmFormat.WordFromAddress("0x8EB07ABf793505F38Adba6302E021AACd4815dBd");
        Assert.Equal("0x0000000000000000000000008eb07abf793505f38adba6302e021aacd4815dbd", word);
        Assert.Equal("0x8eb07abf793505f38adba6302e021aacd4815dbd", EvmFormat.AddressFromWord(word));
        Assert.True(EvmFormat.TryNormalizeWord("0x" + new string('A', 64), out var normalized));
        Assert.Equal("0x" + new string('a', 64), normalized);
        Assert.False(EvmFormat.TryNormalizeWord("0x" + new string('a', 63), out _));

        Assert.Equal("0x8f030ec", EvmFormat.Quantity(149_958_892));
        Assert.Equal(new BigInteger(149_958_892), EvmFormat.ParseQuantity("0x8f030ec"));
        Assert.Equal(BigInteger.Zero, EvmFormat.ParseQuantity("0x"));
        Assert.Equal(ulong.MaxValue, (ulong)EvmFormat.ParseQuantity("0x" + new string('0', 48) + "ffffffffffffffff"));

        Assert.Equal(12.5m, EvmFormat.ToTokens(12_500_000, 6));
        Assert.Equal(new BigInteger(12_500_000), EvmFormat.ToUnits(12.5m, 6));
        Assert.Equal(new BigInteger(1), EvmFormat.ToUnits(0.0000019m, 6));

        Assert.Equal("12.50", EvmFormat.Display(12.5m));
        Assert.Equal("5.00", EvmFormat.Display(5m));
        Assert.Equal("0.000001", EvmFormat.Display(EvmFormat.ToTokens(1, 6)));
        Assert.Equal("1234.123456", EvmFormat.Display(1234.123456m));
    }

    const string Ref = "0x1111111111111111111111111111111111111111111111111111111111111111";
    const string Checkout = "0x64893fc6404b9ca5c9878b9d23eb9eabad4aadae";
    const string Tx = "0x648eb8a6839b9b995746a661c28674a78f0dc963f5c7ae4ae25153da51b2a45f";

    /// <summary>The log viem encodes for InvoicePaid(ref, merchant, payer = 0x22…22, cUSDC, handle) from the deployed ABI.</summary>
    static RpcLog VectorLog(string address = Checkout, bool removed = false, string? data = null, string[]? topics = null) => new(
        address,
        topics ??
        [
            "0xdd0c7499bd32137baf3c397a816017e06097368d26bfa7793929e8438d82552a",
            Ref,
            "0x0000000000000000000000008eb07abf793505f38adba6302e021aacd4815dbd",
            "0x0000000000000000000000002222222222222222222222222222222222222222",
        ],
        data ?? "0x000000000000000000000000bd875fbc6048461f703691793049da082cef9e78abababababababababababababababababababababababababababababab0500",
        BlockNumber: 150_000_000,
        TransactionHash: Tx,
        LogIndex: 3,
        Removed: removed);

    [Fact]
    public void Decodes_an_InvoicePaid_log()
    {
        var paid = InvoicePaid.TryDecode(VectorLog(), "0x64893fc6404B9ca5c9878b9D23eB9eAbAD4AaDAE");
        Assert.NotNull(paid);
        Assert.Equal(Ref, paid.InvoiceRef);
        Assert.Equal("0x8eb07abf793505f38adba6302e021aacd4815dbd", paid.Merchant);
        Assert.Equal("0x2222222222222222222222222222222222222222", paid.Payer);
        Assert.Equal("0xbd875fbc6048461f703691793049da082cef9e78", paid.Token);
        Assert.Equal("0x" + string.Concat(Enumerable.Repeat("ab", 30)) + "0500", paid.AmountHandle);
        Assert.Equal(150_000_000, paid.BlockNumber);
        Assert.Equal(Tx, paid.TransactionHash);
        Assert.Equal(3, paid.LogIndex);
    }

    [Fact]
    public void Refuses_logs_that_are_not_a_whole_InvoicePaid_of_the_checkout()
    {
        Assert.Null(InvoicePaid.TryDecode(VectorLog(removed: true), Checkout));
        Assert.Null(InvoicePaid.TryDecode(VectorLog(address: "0x" + new string('1', 40)), Checkout));
        Assert.Null(InvoicePaid.TryDecode(VectorLog(data: "0x00"), Checkout));
        Assert.Null(InvoicePaid.TryDecode(VectorLog(topics: [InvoicePaid.Topic, Ref]), Checkout));
        var transfer = VectorLog().Topics.ToArray();
        transfer[0] = EvmFormat.EventTopic("Transfer(address,address,uint256)");
        Assert.Null(InvoicePaid.TryDecode(VectorLog(topics: transfer), Checkout));
    }

    static EvmRpcClient Rpc(HttpStatusCode status, string answer) =>
        new(new HttpClient(new FakeHttp((_, _) => FakeHttp.Json(status, answer))), new Uri("http://node.test/"));

    [Theory]
    [InlineData(HttpStatusCode.OK, """{"jsonrpc":"2.0","id":1,"result":12}""")]
    [InlineData(HttpStatusCode.OK, """{"jsonrpc":"2.0","id":1,"result":"0xzz"}""")]
    [InlineData(HttpStatusCode.OK, """{"jsonrpc":"2.0","id":1,"result":"0x10000000000000000"}""")]
    [InlineData(HttpStatusCode.OK, """{"jsonrpc":"2.0","id":1,"result":{"number":"0x1"}}""")]
    [InlineData(HttpStatusCode.OK, """{"jsonrpc":"2.0","id":1,"result":null}""")]
    [InlineData(HttpStatusCode.OK, """{"jsonrpc":"2.0","id":1,"error":{"code":"bad","message":5}}""")]
    [InlineData(HttpStatusCode.OK, """[1]""")]
    [InlineData(HttpStatusCode.OK, """null""")]
    [InlineData(HttpStatusCode.OK, """not json""")]
    [InlineData(HttpStatusCode.BadGateway, """{"jsonrpc":"2.0","id":1,"result":"0x10"}""")]
    public async Task Fails_as_a_node_does_on_an_answer_it_cannot_read(HttpStatusCode status, string answer)
    {
        await Assert.ThrowsAsync<RpcException>(() => Rpc(status, answer).BlockNumberAsync(CancellationToken.None));
    }

    [Theory]
    [InlineData(HttpStatusCode.RequestTimeout, "", true)]
    [InlineData(HttpStatusCode.TooManyRequests, "", true)]
    [InlineData(HttpStatusCode.InternalServerError, "", true)]
    [InlineData(HttpStatusCode.ServiceUnavailable, "{}", true)]
    [InlineData(HttpStatusCode.OK, "<html>Back soon</html>", true)]
    [InlineData(HttpStatusCode.BadRequest, "", false)]
    [InlineData(HttpStatusCode.RequestEntityTooLarge, "", false)]
    [InlineData(HttpStatusCode.OK, """{"jsonrpc":"2.0","id":1,"error":{"code":-32000,"message":"header not found"}}""", false)]
    [InlineData(HttpStatusCode.OK, """{"jsonrpc":"2.0","id":1,"result":null}""", false)]
    public async Task Tells_a_node_that_does_not_answer_now_from_one_that_does_not_have_a_block(HttpStatusCode status, string answer, bool isAway)
    {
        Assert.Equal(isAway, (await Assert.ThrowsAsync<RpcException>(() => Rpc(status, answer).BlockNumberAsync(CancellationToken.None))).IsAway);
    }

    [Fact]
    public async Task Tells_a_node_out_of_reach_from_a_call_that_is_given_up()
    {
        static Task<long> Ask(Exception problem, CancellationToken cancellationToken) =>
            new EvmRpcClient(new HttpClient(new FakeHttp((_, _, _) => Task.FromException<HttpResponseMessage>(problem))), new Uri("http://node.test/")).BlockNumberAsync(cancellationToken);
        Assert.True((await Assert.ThrowsAsync<RpcException>(() => Ask(new HttpRequestException("No route to host"), CancellationToken.None))).IsAway);
        // The client's own timeout.
        Assert.True((await Assert.ThrowsAsync<RpcException>(() => Ask(new TaskCanceledException(), CancellationToken.None))).IsAway);
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => Ask(new TaskCanceledException(), new CancellationToken(canceled: true)));
    }

    [Fact]
    public async Task Fails_as_a_node_does_on_logs_and_blocks_it_cannot_read()
    {
        await Assert.ThrowsAsync<RpcException>(() =>
            Rpc(HttpStatusCode.OK, """{"jsonrpc":"2.0","id":1,"result":[1]}""").GetLogsAsync(Checkout, InvoicePaid.Topic, 1, 2, CancellationToken.None));
        await Assert.ThrowsAsync<RpcException>(() =>
            Rpc(HttpStatusCode.OK, """{"jsonrpc":"2.0","id":1,"result":[{"blockNumber":"0x1","logIndex":3}]}""")
                .GetLogsAsync(Checkout, InvoicePaid.Topic, 1, 2, CancellationToken.None));
        await Assert.ThrowsAsync<RpcException>(() =>
            Rpc(HttpStatusCode.OK, """{"jsonrpc":"2.0","id":1,"result":{"number":"0x1","timestamp":"0x7fffffffffffffff"}}""").BlockTimeAsync(1, CancellationToken.None));
        await Assert.ThrowsAsync<RpcException>(() =>
            Rpc(HttpStatusCode.OK, """{"jsonrpc":"2.0","id":1,"result":null}""").BlockTimeAsync(1, CancellationToken.None));

        var error = await Assert.ThrowsAsync<RpcException>(() =>
            Rpc(HttpStatusCode.OK, """{"jsonrpc":"2.0","id":1,"error":{"code":-32005,"message":"limit exceeded"}}""").BlockNumberAsync(CancellationToken.None));
        Assert.Equal(-32005, error.Code);
        Assert.Equal("eth_blockNumber: limit exceeded", error.Message);
        Assert.False(error.ReceiptsDropped);
    }

    [Theory]
    [InlineData("\"0x6952a1c0\"", 0x6952a1c0L)]
    // Some nodes leave it out, others get it wrong: then the block's header tells the time.
    [InlineData("null", null)]
    [InlineData("\"0x0\"", null)]
    [InlineData("\"soon\"", null)]
    [InlineData("\"0x7fffffffffffffff\"", null)]
    [InlineData("\"0x10000000000000000\"", null)]
    [InlineData("1767023040", null)]
    public async Task Takes_a_blocks_time_from_its_logs_where_the_node_names_it(string named, long? seconds)
    {
        var log = $$"""{"address":"{{Checkout}}","blockNumber":"0x64","blockTimestamp":{{named}},"logIndex":"0x3"}""";
        var logs = await Rpc(HttpStatusCode.OK, $$"""{"jsonrpc":"2.0","id":1,"result":[{{log}}]}""").GetLogsAsync(Checkout, InvoicePaid.Topic, 100, 100, CancellationToken.None);
        Assert.Equal(seconds, Assert.Single(logs).BlockTime?.ToUnixTimeSeconds());
        // It goes with the payment.
        Assert.Equal(logs[0].BlockTime, InvoicePaid.TryDecode(VectorLog() with { BlockTime = logs[0].BlockTime }, Checkout)!.BlockTime);
    }

    [Theory]
    [InlineData("""{"code":4444,"message":"pruned history unavailable"}""")]
    [InlineData("""{"code":-32000,"message":"failed to get logs for block #149958892 (0x648eb8..b2a45f)"}""")]
    public async Task Knows_when_a_node_has_dropped_the_receipts(string answer)
    {
        var error = await Assert.ThrowsAsync<RpcException>(() => Rpc(HttpStatusCode.OK, $$"""{"jsonrpc":"2.0","id":1,"error":{{answer}}}""")
            .GetLogsAsync(Checkout, InvoicePaid.Topic, 1, 2, CancellationToken.None));
        Assert.True(error.ReceiptsDropped);
    }

    [Theory]
    [InlineData("""{"jsonrpc":"2.0","id":1,"result":null}""")]
    [InlineData("""{"jsonrpc":"2.0","id":1,"error":{"code":4444,"message":"pruned history unavailable"}}""")]
    [InlineData("""{"jsonrpc":"2.0","id":1,"error":{"code":-32000,"message":"header not found"}}""")]
    public async Task Knows_when_a_node_does_not_have_a_block(string answer)
    {
        var rpc = Rpc(HttpStatusCode.OK, answer);
        Assert.Null(await rpc.TryBlockTimeAsync(1, CancellationToken.None));
        await Assert.ThrowsAsync<RpcException>(() => rpc.BlockTimeAsync(1, CancellationToken.None));
        // One that cannot be asked now may have it.
        await Assert.ThrowsAsync<RpcException>(() => Rpc(HttpStatusCode.ServiceUnavailable, "{}").TryBlockTimeAsync(1, CancellationToken.None));
    }

    [Fact]
    public void Tells_by_the_filter_in_a_header_whether_the_block_may_hold_a_log()
    {
        Assert.True(EvmFormat.MayLog(Filter.Paid, "0x64893fc6404B9ca5c9878b9D23eB9eAbAD4AaDAE"));
        Assert.True(EvmFormat.MayLog(Filter.Paid, InvoicePaid.Topic));
        Assert.False(EvmFormat.MayLog(Filter.Paid, "0xbd875fbc6048461f703691793049da082cef9e78"));
        // Each of the three bits counts.
        foreach (var two in new[] { Filter.Of(1384, 281), Filter.Of(1384, 574), Filter.Of(281, 574), Filter.Empty })
            Assert.False(EvmFormat.MayLog(two, Checkout));
        // Without a filter that can be read, nothing is ruled out.
        foreach (var none in new[] { null, "", "0x", Filter.Empty[..^2], Filter.Empty + "00", Filter.Empty[..^1] + "g" })
            Assert.True(EvmFormat.MayLog(none, Checkout));
    }

    static string Header(string number, string filter, int transactions = 1) =>
        $$"""{"number":"{{number}}","timestamp":"0x6952a1c0","logsBloom":"{{filter}}","transactions":[{{string.Join(',', Enumerable.Repeat("\"0x01\"", transactions))}}]}""";

    static EvmRpcClient RpcOf(FakeHttp node) => new(new HttpClient(node), new Uri("http://node.test/"), new Uri("http://blocks.test/"));

    [Fact]
    public async Task Finds_the_logs_by_the_headers_and_the_receipts_of_the_blocks_that_may_hold_one()
    {
        const string other = "0xbd875fbc6048461f703691793049da082cef9e78";
        static string Log(string address, string topic, string index) =>
            $$"""{"address":"{{address}}","topics":["{{topic}}"],"data":"0x","blockNumber":"0x64","transactionHash":"{{Tx}}","logIndex":"{{index}}"}""";
        var node = FakeHttp.Node((method, parameters) => (method, parameters[0]!.GetValue<string>()) switch
        {
            // Of four blocks the first two have the contract's bits or the event's alone, and the last has both by chance.
            ("eth_getBlockByNumber", "0x62") => Header("0x62", Filter.Of(1384, 281, 574)),
            ("eth_getBlockByNumber", "0x63") => Header("0x63", Filter.Of(1534, 68, 243)),
            ("eth_getBlockByNumber", "0x64") => Header("0x64", Filter.Paid, 3),
            ("eth_getBlockByNumber", "0x65") => Header("0x65", Filter.Paid),
            ("eth_getBlockReceipts", "0x64") => $$"""
                [{"logs":[{{Log(other, InvoicePaid.Topic, "0x0")}},{{Log("0x64893fc6404B9ca5c9878b9D23eB9eAbAD4AaDAE", InvoicePaid.Topic, "0x1")}}]},{"logs":[]},
                 {"logs":[{{Log(Checkout, Ref, "0x2")}},{{Log(Checkout, InvoicePaid.Topic, "0x3")}}]}]
                """,
            ("eth_getBlockReceipts", "0x65") => """[{"logs":[]}]""",
            _ => "null",
        });
        var logs = await RpcOf(node).GetLogsByHeadersAsync(Checkout, InvoicePaid.Topic, 98, 101, CancellationToken.None);
        Assert.Equal(new long[] { 1, 3 }, logs.Select(log => log.LogIndex));
        Assert.All(logs, log => Assert.Equal(DateTimeOffset.FromUnixTimeSeconds(0x6952a1c0), log.BlockTime));
        // All the headers in one request, and then two blocks' receipts.
        Assert.Equal(3, node.Requests.Count);
        Assert.Equal(new[] { "0x62", "0x63", "0x64", "0x65" }, JsonNode.Parse(node.Requests[0].Body)!.AsArray().Select(call => call!["params"]![0]!.GetValue<string>()));
        Assert.All(node.Requests, asked => Assert.Equal("blocks.test", asked.Request.RequestUri!.Host));

        // One header alone is asked for as one call, not as a list; a block that the node does not have is no empty one.
        Assert.Empty(await RpcOf(node).GetLogsByHeadersAsync(Checkout, InvoicePaid.Topic, 98, 98, CancellationToken.None));
        Assert.IsType<JsonObject>(JsonNode.Parse(node.Requests[^1].Body));
        await Assert.ThrowsAsync<RpcException>(() => RpcOf(node).GetLogsByHeadersAsync(Checkout, InvoicePaid.Topic, 101, 102, CancellationToken.None));
    }

    [Fact]
    public async Task Asks_for_a_hundred_headers_at_a_time()
    {
        var node = FakeHttp.Node((_, parameters) => Header(parameters[0]!.GetValue<string>(), Filter.Empty));
        Assert.Empty(await RpcOf(node).GetLogsByHeadersAsync(Checkout, InvoicePaid.Topic, 1, 250, CancellationToken.None));
        var asked = node.Requests.Select(request => JsonNode.Parse(request.Body)!.AsArray().Select(call => (long)EvmFormat.ParseQuantity(call!["params"]![0]!.GetValue<string>())).ToList()).ToList();
        Assert.Equal(new[] { 100, 100, 50 }, asked.Select(list => list.Count));
        Assert.Equal(Enumerable.Range(1, 250).Select(number => (long)number), asked.SelectMany(list => list));
    }

    [Fact]
    public async Task Takes_a_block_without_transactions_for_empty()
    {
        // This node names no filter, so the block may hold any log, and its receipts are asked for.
        var node = FakeHttp.Node((method, parameters) =>
            method == "eth_getBlockByNumber" ? $$"""{"number":"{{parameters[0]}}","timestamp":"0x1","transactions":[]}""" : "[]");
        Assert.Empty(await RpcOf(node).GetLogsByHeadersAsync(Checkout, InvoicePaid.Topic, 1, 1, CancellationToken.None));
        Assert.Equal(2, node.Requests.Count);
    }

    const string Whole = """{"number":"#","timestamp":"0x1","transactions":["0x01"]}""";
    const string Receipt = """[{"logs":[]}]""";

    [Theory]
    [InlineData(Whole, "null", "does not have all receipts of block 1.")]
    [InlineData(Whole, "[]", "does not have all receipts of block 1.")]
    [InlineData(Whole, """[{"logs":[]},{"logs":[]}]""", "does not have all receipts of block 1.")]
    [InlineData("""{"number":"#","timestamp":"0x1"}""", Receipt, "does not have all receipts of block 1.")]
    [InlineData(Whole, "[1]", "no list")]
    [InlineData(Whole, """[{"logs":7}]""", "no list")]
    [InlineData("""{"number":"#","timestamp":"0x1","logsBloom":7,"transactions":["0x01"]}""", Receipt, "not text")]
    [InlineData("""{"number":"#","transactions":["0x01"]}""", Receipt, "nothing")]
    [InlineData("""{"timestamp":"0x1","transactions":["0x01"]}""", Receipt, "nothing")]
    [InlineData("""{"number":"0x7","timestamp":"0x1","transactions":["0x01"]}""", Receipt, "gave block 7 for block 1.")]
    [InlineData("7", Receipt, "does not have block 1.")]
    [InlineData("null", Receipt, "does not have block 1.")]
    public async Task Fails_as_a_node_does_on_a_block_that_is_not_whole(string header, string receipts, string problem)
    {
        var node = FakeHttp.Node((method, parameters) => method == "eth_getBlockByNumber" ? header.Replace("#", parameters[0]!.GetValue<string>()) : receipts);
        foreach (var to in new[] { 1, 2 })
            Assert.Contains(problem, (await Assert.ThrowsAsync<RpcException>(() => RpcOf(node).GetLogsByHeadersAsync(Checkout, InvoicePaid.Topic, 1, to, CancellationToken.None))).Message);
    }

    [Fact]
    public async Task Takes_no_block_for_another()
    {
        var rpc = RpcOf(FakeHttp.Node((_, _) => Header("0x2", Filter.Empty)));
        Assert.Equal(0x6952a1c0, (await rpc.BlockTimeAsync(2, CancellationToken.None)).ToUnixTimeSeconds());
        await Assert.ThrowsAsync<RpcException>(() => rpc.TryBlockTimeAsync(1, CancellationToken.None));
    }

    [Theory]
    [InlineData("""{"jsonrpc":"2.0","id":null,"error":{"code":-32000,"message":"batch length does not support more than 100"}}""", "batch length")]
    [InlineData("""{"jsonrpc":"2.0","id":1,"result":{"timestamp":"0x1"}}""", "2 calls with one result")]
    [InlineData("""[{"jsonrpc":"2.0","id":1,"result":{"timestamp":"0x1","logsBloom":"0x"}}]""", "no answer")]
    [InlineData("""[7,{"id":"1","result":{}},{"result":{}}]""", "no answer")]
    public async Task Fails_as_a_node_does_when_a_list_is_refused_or_an_answer_is_missing(string answer, string problem)
    {
        var error = await Assert.ThrowsAsync<RpcException>(() => Rpc(HttpStatusCode.OK, answer).GetLogsByHeadersAsync(Checkout, InvoicePaid.Topic, 1, 2, CancellationToken.None));
        Assert.Contains(problem, error.Message);
    }

    [Fact]
    public async Task Tells_the_helpers_reason_and_never_a_nodes_own_words()
    {
        const string refusal = """{"error":"upstream_failed","message":"The node could not be asked: no tunnel through Nym's mixnet stands."}""";
        async Task<string> Message(bool viaHelper) => (await Assert.ThrowsAsync<RpcException>(() =>
            new EvmRpcClient(new HttpClient(new FakeHttp((_, _) => FakeHttp.Json(HttpStatusCode.BadGateway, refusal))), new Uri("http://node.test/"), viaHelper: viaHelper)
                .BlockNumberAsync(CancellationToken.None))).Message;
        Assert.Equal("eth_blockNumber: the helper answered HTTP 502: The node could not be asked: no tunnel through Nym's mixnet stands.", await Message(viaHelper: true));
        Assert.Equal("eth_blockNumber: the node answered HTTP 502.", await Message(viaHelper: false));
    }
}
