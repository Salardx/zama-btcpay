using System.Net;
using System.Numerics;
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

    [Fact]
    public async Task Fails_as_a_node_does_on_logs_and_blocks_it_cannot_read()
    {
        await Assert.ThrowsAsync<RpcException>(() =>
            Rpc(HttpStatusCode.OK, """{"jsonrpc":"2.0","id":1,"result":[1]}""").GetLogsAsync(Checkout, InvoicePaid.Topic, 1, 2, CancellationToken.None));
        await Assert.ThrowsAsync<RpcException>(() =>
            Rpc(HttpStatusCode.OK, """{"jsonrpc":"2.0","id":1,"result":[{"blockNumber":"0x1","logIndex":3}]}""")
                .GetLogsAsync(Checkout, InvoicePaid.Topic, 1, 2, CancellationToken.None));
        await Assert.ThrowsAsync<RpcException>(() =>
            Rpc(HttpStatusCode.OK, """{"jsonrpc":"2.0","id":1,"result":{"timestamp":"0x7fffffffffffffff"}}""").BlockTimeAsync(1, CancellationToken.None));
        await Assert.ThrowsAsync<RpcException>(() =>
            Rpc(HttpStatusCode.OK, """{"jsonrpc":"2.0","id":1,"result":null}""").BlockTimeAsync(1, CancellationToken.None));

        var error = await Assert.ThrowsAsync<RpcException>(() =>
            Rpc(HttpStatusCode.OK, """{"jsonrpc":"2.0","id":1,"error":{"code":-32005,"message":"limit exceeded"}}""").BlockNumberAsync(CancellationToken.None));
        Assert.Equal(-32005, error.Code);
        Assert.Equal("eth_blockNumber: limit exceeded", error.Message);
        Assert.False(error.ReceiptsDropped);
        var pruned = await Assert.ThrowsAsync<RpcException>(() =>
            Rpc(HttpStatusCode.OK, """{"jsonrpc":"2.0","id":1,"error":{"code":4444,"message":"pruned history unavailable"}}""")
                .GetLogsAsync(Checkout, InvoicePaid.Topic, 1, 2, CancellationToken.None));
        Assert.True(pruned.ReceiptsDropped);
    }

    [Fact]
    public async Task Tells_the_helpers_reason_and_never_a_nodes_own_words()
    {
        const string refusal = """{"error":"upstream_failed","message":"The node could not be asked: no tunnel through Nym's mixnet stands."}""";
        async Task<string> Message(bool viaHelper) => (await Assert.ThrowsAsync<RpcException>(() =>
            new EvmRpcClient(new HttpClient(new FakeHttp((_, _) => FakeHttp.Json(HttpStatusCode.BadGateway, refusal))), new Uri("http://node.test/"), viaHelper)
                .BlockNumberAsync(CancellationToken.None))).Message;
        Assert.Equal("eth_blockNumber: the helper answered HTTP 502: The node could not be asked: no tunnel through Nym's mixnet stands.", await Message(viaHelper: true));
        Assert.Equal("eth_blockNumber: the node answered HTTP 502.", await Message(viaHelper: false));
    }
}
