using System.Net;
using System.Numerics;
using System.Text.Json.Nodes;
using BTCPayServer.Abstractions.Contracts;
using BTCPayServer.Plugins.Zama.Evm;
using BTCPayServer.Plugins.Zama.Services;
using Microsoft.Extensions.Logging;
using Newtonsoft.Json;

namespace BTCPayServer.Plugins.Zama.Tests;

/// <summary>When the listener reads the chain, which blocks, and when it rests, on a fake node and a fake clock.</summary>
public partial class ListenerTests
{
    static readonly DateTimeOffset T0 = new(2026, 12, 22, 12, 0, 0, TimeSpan.Zero);
    const string Checkout = "0x64893fc6404b9ca5c9878b9d23eb9eabad4aadae";

    /// <summary>BTCPay's settings table, through JSON as BTCPay keeps it.</summary>
    sealed class FakeSettings : ISettingsRepository
    {
        readonly Dictionary<string, string> rows = [];
        public int Writes { get; private set; }

        public Task<T?> GetSettingAsync<T>(string? name = null) where T : class =>
            Task.FromResult(rows.TryGetValue(name ?? typeof(T).FullName!, out var json) ? JsonConvert.DeserializeObject<T>(json) : null);

        public Task UpdateSetting<T>(T obj, string? name = null) where T : class
        {
            rows[name ?? typeof(T).FullName!] = JsonConvert.SerializeObject(obj);
            Writes++;
            return Task.CompletedTask;
        }

        public Task<T> WaitSettingsChanged<T>(CancellationToken cancellationToken = default) where T : class => throw new NotSupportedException();
    }

    /// <summary>What the listener writes to the server's log, with the reason, which leaves out what is for debugging.</summary>
    sealed class FakeLog : ILogger<ZamaListener>
    {
        public List<string> Lines { get; } = [];
        /// <summary>The line at which writing fails, once.</summary>
        public string? FailsAt { get; set; }
        public IDisposable? BeginScope<TState>(TState state) where TState : notnull => null;
        public bool IsEnabled(LogLevel logLevel) => logLevel >= LogLevel.Information;
        public void Log<TState>(LogLevel logLevel, EventId eventId, TState state, Exception? exception, Func<TState, Exception?, string> formatter)
        {
            if (!IsEnabled(logLevel))
                return;
            var line = formatter(state, exception) + (exception is null ? "" : $" ({exception.Message})");
            Lines.Add(line);
            if (FailsAt is null || !line.Contains(FailsAt))
                return;
            FailsAt = null;
            throw new InvalidOperationException("The disk is full.");
        }
    }

    sealed class FakePayments : IZamaPayments
    {
        public List<OfferedInvoice> Open { get; } = [];
        /// <summary>Invoices that BTCPay has closed, as it does at its start with those that expired while it was off.</summary>
        public List<OfferedInvoice> Closed { get; } = [];
        public List<InvoicePaid> Found { get; } = [];
        /// <summary>Blocks whose payments cannot be matched now.</summary>
        public HashSet<long> Refused { get; } = [];
        /// <summary>The payments in each request for decryption, and what the helper does with it before it answers.</summary>
        public List<IReadOnlyList<PendingPayment>> Decrypted { get; } = [];
        public Func<IReadOnlyList<PendingPayment>, Task> Decrypt { get; set; } = _ => Task.CompletedTask;
        /// <summary>The payments that BTCPay stored, and what it does before.</summary>
        public List<(long Block, BigInteger Units)> Recorded { get; } = [];
        public Func<PendingPayment, Task> Record { get; set; } = _ => Task.CompletedTask;

        public Task<IReadOnlyList<OfferedInvoice>> InvoicesAsync(DateTimeOffset since, CancellationToken cancellationToken) =>
            Task.FromResult<IReadOnlyList<OfferedInvoice>>([.. Open, .. Closed.Where(invoice => invoice.Created >= since)]);

        public Task MatchAsync(InvoicePaid paid, List<PendingPayment> pending, CancellationToken cancellationToken)
        {
            if (Refused.Contains(paid.BlockNumber))
                throw new InvalidOperationException("The database is out of reach.");
            Found.Add(paid);
            pending.Add(Waiting(paid.Merchant, paid.BlockNumber));
            return Task.CompletedTask;
        }

        /// <summary>Each amount is the number of its block.</summary>
        public async Task<IReadOnlyDictionary<string, BigInteger>> DecryptAsync(IReadOnlyList<PendingPayment> waiting, CancellationToken cancellationToken)
        {
            Decrypted.Add(waiting);
            await Decrypt(waiting);
            return waiting.DistinctBy(paid => paid.AmountHandle).ToDictionary(paid => paid.AmountHandle, paid => new BigInteger(paid.BlockNumber));
        }

        public async Task RecordAsync(PendingPayment paid, BigInteger units)
        {
            await Record(paid);
            Recorded.Add((paid.BlockNumber, units));
        }
    }

    /// <summary>
    /// BSC testnet as its nodes tell it: the newest block, the spans asked for and the widest span served, and the node
    /// that keeps every block, which gives headers and receipts.
    /// </summary>
    sealed class Node
    {
        public long Newest { get; set; } = 10_000;
        public long ChainId { get; set; } = 97;
        public long WidestSpan { get; set; } = long.MaxValue;
        /// <summary>When each block was made; null for a block the node does not have.</summary>
        public Func<long, DateTimeOffset?> TimeOf { get; set; } = Chain(10_000, T0);
        /// <summary>Out of reach: it answers HTTP 503.</summary>
        public bool Down { get; set; }
        public List<(long From, long To)> Asked { get; } = [];
        public List<string> Methods { get; } = [];
        /// <summary>Logs by block number, as eth_getLogs returns them.</summary>
        public Dictionary<long, string> Logs { get; } = [];
        /// <summary>Blocks that may hold a payment, by their headers, and whose receipts the node no longer has.</summary>
        public HashSet<long> Pruned { get; } = [];
        /// <summary>The node has dropped every block before this one, and refuses each span that begins there.</summary>
        public long KeepsFrom { get; set; }
        /// <summary>The words in which it refuses what it has dropped, and the status of every refusal.</summary>
        public string Refusal { get; set; } = """{"code":4444,"message":"pruned history unavailable"}""";
        public HttpStatusCode RefusalStatus { get; set; } = HttpStatusCode.OK;
        /// <summary>The chain of the node that keeps every block.</summary>
        public long BlocksChainId { get; set; } = 97;
        /// <summary>Whether that one does not give a block now.</summary>
        public Func<long, bool> Withholds { get; set; } = _ => false;
        /// <summary>That one never answers for a block, and the client gives up after twenty seconds.</summary>
        public bool Silent { get; set; }
        /// <summary>That one gives single blocks, and never answers for a list of them.</summary>
        public bool HangsOnLists { get; set; }
        /// <summary>That one takes one call in a request, and no list of them.</summary>
        public bool TakesNoLists { get; set; }
        /// <summary>The headers that one was asked for, request by request, and when; and the blocks whose receipts it was asked for.</summary>
        public List<(long From, long To, DateTimeOffset At)> AskedHeaders { get; } = [];
        public List<long> AskedReceipts { get; } = [];

        public FakeHttp Http(FakeClock clock) => new(async (asked, body, cancellationToken) =>
        {
            if (Down)
                return FakeHttp.Json(HttpStatusCode.ServiceUnavailable, "{}");
            var isOther = asked.RequestUri == Settings.BlocksRpcUri;
            var request = JsonNode.Parse(body)!;
            var calls = request is JsonArray list ? list.Select(call => call!).ToList() : [request];
            if (isOther && calls[0]["method"]!.GetValue<string>() == "eth_getBlockByNumber")
            {
                AskedHeaders.Add((Block(calls[0]), Block(calls[^1]), clock.Now));
                if (Silent || (HangsOnLists && calls.Count > 1))
                {
                    await Task.Delay(TimeSpan.FromSeconds(20), clock, cancellationToken);
                    throw new TaskCanceledException("The request was canceled due to the configured HttpClient.Timeout elapsing.");
                }
            }
            if (request is JsonArray && TakesNoLists)
                return FakeHttp.Json(RefusalStatus, """{"jsonrpc":"2.0","id":null,"error":{"code":-32600,"message":"one call at a time"}}""");
            var answers = calls.Select(call => Answer(call, isOther)).ToList();
            var status = answers.Exists(answer => answer.Contains("\"error\"")) ? RefusalStatus : HttpStatusCode.OK;
            return FakeHttp.Json(status, request is JsonArray ? $"[{string.Join(',', answers)}]" : answers[0]);
        });

        static long Block(JsonNode call) => (long)EvmFormat.ParseQuantity(call["params"]![0]!.GetValue<string>());

        string Answer(JsonNode call, bool isOther)
        {
            var method = call["method"]!.GetValue<string>();
            Methods.Add(method);
            string Result(string result) => $$"""{"jsonrpc":"2.0","id":{{call["id"]!.ToJsonString()}},"result":{{result}}}""";
            string Error(string error) => $$"""{"jsonrpc":"2.0","id":{{call["id"]!.ToJsonString()}},"error":{{error}}}""";
            switch (method)
            {
                case "eth_chainId":
                    return Result($"\"{EvmFormat.Quantity(isOther ? BlocksChainId : ChainId)}\"");
                case "eth_getBlockByNumber":
                    var number = Block(call);
                    if ((isOther && Withholds(number)) || TimeOf(number) is not { } time)
                        return Result("null");
                    var filter = Pruned.Contains(number) || Logs.ContainsKey(number) ? Filter.Paid : Filter.Empty;
                    return Result($$"""{"number":"{{EvmFormat.Quantity(number)}}","timestamp":"{{EvmFormat.Quantity(time.ToUnixTimeSeconds())}}","logsBloom":"{{filter}}","transactions":["0x01","0x02"]}""");
                case "eth_getBlockReceipts" when isOther:
                    AskedReceipts.Add(Block(call));
                    return Result($$"""[{"logs":[]},{"logs":[{{Logs.GetValueOrDefault(Block(call))}}]}]""");
                case "eth_blockNumber" when !isOther:
                    return Result($"\"{EvmFormat.Quantity(Newest)}\"");
                case "eth_getLogs" when !isOther:
                    var from = (long)EvmFormat.ParseQuantity(call["params"]![0]!["fromBlock"]!.GetValue<string>());
                    var to = (long)EvmFormat.ParseQuantity(call["params"]![0]!["toBlock"]!.GetValue<string>());
                    Asked.Add((from, to));
                    if (to - from + 1 > WidestSpan)
                        return Error("""{"code":-32005,"message":"block range too wide"}""");
                    if (from < KeepsFrom || Pruned.Any(dropped => dropped >= from && dropped <= to))
                        return Error(Refusal);
                    return Result($"[{string.Join(',', Logs.Where(log => log.Key >= from && log.Key <= to).Select(log => log.Value))}]");
                default:
                    throw new InvalidOperationException($"{method} is not for {(isOther ? "the node that keeps every block" : "the first node")}.");
            }
        }
    }

    /// <summary>
    /// The block times of a chain whose block <paramref name="head"/> was made at <paramref name="headTime"/>, one block
    /// every 0.45 s as on BNB Smart Chain; a node that prunes has no block before <paramref name="oldest"/>.
    /// </summary>
    static Func<long, DateTimeOffset?> Chain(long head, DateTimeOffset headTime, long oldest = 0) =>
        block => block < oldest ? null : headTime - TimeSpan.FromSeconds((head - block) * 0.45);

    static readonly ZamaSettings Settings = ZamaSettings.BscTestnet() with { Checkout = Checkout };

    sealed record Rig(ZamaListener Listener, Node Node, FakeClock Clock, ZamaWatch Watch, ZamaStatus Status, FakePayments Payments, FakeSettings Settings, FakeLog Log);

    static Rig NewRig(Node? node = null, FakeSettings? stored = null, bool throughNym = false)
    {
        // What waits for the fake clock then runs on in the thread that moves it, and nowhere else.
        SynchronizationContext.SetSynchronizationContext(null);
        node ??= new Node();
        var clock = new FakeClock(T0);
        var watch = new ZamaWatch();
        var status = new ZamaStatus();
        var payments = new FakePayments();
        var repository = stored ?? new FakeSettings();
        var log = new FakeLog();
        var listener = new ZamaListener(Settings with { ThroughNym = throughNym },
            new EvmRpcClient(new HttpClient(node.Http(clock)), Settings.RpcUri, Settings.BlocksRpcUri), watch, status, payments, repository, clock, log);
        return new Rig(listener, node, clock, watch, status, payments, repository, log);
    }

    [Fact]
    public async Task Starts_a_little_before_the_newest_final_block_and_polls_fast_while_an_invoice_can_be_paid()
    {
        var rig = NewRig();
        rig.Watch.Extend(T0 + TimeSpan.FromMinutes(15), T0 + TimeSpan.FromDays(1));
        var state = await rig.Listener.LoadAsync(CancellationToken.None);
        var delay = await rig.Listener.TurnAsync(state, CancellationToken.None);
        // Newest 10,000, six confirmations: final through 9,994; started 2,000 blocks before, which is a quarter of an hour.
        Assert.Equal((7_995L, 9_994L), Assert.Single(rig.Node.Asked));
        Assert.Equal(ZamaListener.Fast, delay);
        Assert.Equal(9_995, state.NextBlock);
        Assert.Equal(9_994, rig.Status.Current?.ScannedThrough);
        // The start; the new deadline, before the node was called; then where the reading stands.
        Assert.Equal(3, rig.Settings.Writes);
        Assert.Equal(9_995, (await NewRig(rig.Node, rig.Settings).Listener.LoadAsync(CancellationToken.None)).NextBlock);

        // A payment made just before the expiry shows as fast; later only late ones can come, and it reads less often.
        rig.Clock.Now = T0 + TimeSpan.FromMinutes(19);
        Assert.Equal(ZamaListener.Fast, await rig.Listener.TurnAsync(state, CancellationToken.None));
        rig.Clock.Now = T0 + TimeSpan.FromMinutes(30);
        rig.Node.Newest = 14_000;
        Assert.Equal(ZamaListener.Slow, await rig.Listener.TurnAsync(state, CancellationToken.None));
        Assert.Equal((9_995L, 13_994L), rig.Node.Asked[^1]);
    }

    [Fact]
    public async Task Reads_from_before_its_first_start_when_the_node_was_out_of_reach_long_after_it()
    {
        var node = new Node { Down = true };
        var rig = NewRig(node);
        await Assert.ThrowsAsync<RpcException>(async () => await rig.Listener.TurnAsync(await rig.Listener.LoadAsync(CancellationToken.None), CancellationToken.None));

        // An invoice is made half an hour later, and the server stops before the listener's next turn. Twenty hours on, it
        // starts again, and the node answers. BTCPay has closed that invoice.
        var made = T0 + TimeSpan.FromMinutes(30);
        var restarted = NewRig(node, rig.Settings);
        restarted.Clock.Now = T0 + TimeSpan.FromHours(20);
        restarted.Payments.Closed.Add(new OfferedInvoice(made, made + TimeSpan.FromMinutes(15), made + TimeSpan.FromHours(2)));
        node.Down = false;
        node.Newest = 600_000;
        node.TimeOf = Chain(600_000, restarted.Clock.Now);
        var paid = 600_000 - (long)((restarted.Clock.Now - made).TotalSeconds / 0.45) + 133;
        node.Logs[paid] = PaidLog(paid);
        var state = await restarted.Listener.LoadAsync(CancellationToken.None);
        Assert.Equal(T0 + TimeSpan.FromHours(2.5), restarted.Watch.Until);
        await restarted.Listener.TurnAsync(state, CancellationToken.None);
        // From the first block that is ten minutes older than the start, in doubling steps: 256,000 back.
        Assert.Equal((594_995L, 599_994L), Assert.Single(node.Asked));
        Assert.Equal(new[] { "blocks 343995 to 594994" }, Joined(state.Missed));
        await Work(restarted, state, TimeSpan.FromMinutes(1));
        Assert.Equal(new[] { paid }, Found(restarted));
        Assert.Empty(state.Missed);
    }

    [Fact]
    public async Task Starts_before_the_oldest_open_invoice_was_made()
    {
        // The state of an earlier installation is gone, and one of its invoices is still open. The node is out of reach, and
        // when the server starts again, that invoice is closed.
        var node = new Node { Newest = 600_000, TimeOf = Chain(600_000, T0), Down = true };
        var rig = NewRig(node);
        rig.Payments.Open.AddRange([new OfferedInvoice(T0, T0 + TimeSpan.FromMinutes(15), T0 + TimeSpan.FromDays(1)),
            new OfferedInvoice(T0 - TimeSpan.FromHours(30), T0 + TimeSpan.FromHours(1), T0 + TimeSpan.FromDays(1))]);
        await Assert.ThrowsAsync<RpcException>(async () => await rig.Listener.TurnAsync(await rig.Listener.LoadAsync(CancellationToken.None), CancellationToken.None));
        node.Down = false;
        rig = NewRig(node, rig.Settings);
        var state = await rig.Listener.LoadAsync(CancellationToken.None);
        await rig.Listener.TurnAsync(state, CancellationToken.None);
        // Thirty hours and ten minutes are 241,333 blocks: 256,000 back.
        Assert.Equal(new[] { "blocks 343995 to 594994" }, Joined(state.Missed));

        // On a chain so young, from its first block.
        rig = NewRig(new Node { Newest = 300, TimeOf = Chain(300, T0) });
        await rig.Listener.TurnAsync(await rig.Listener.LoadAsync(CancellationToken.None), CancellationToken.None);
        Assert.Equal((0L, 294L), Assert.Single(rig.Node.Asked));
    }

    [Fact]
    public async Task Skips_nothing_at_its_first_start_when_the_node_does_not_give_an_old_block()
    {
        var node = new Node { Down = true };
        var rig = NewRig(node);
        var state = await rig.Listener.LoadAsync(CancellationToken.None);
        NewInvoice(rig);
        await Assert.ThrowsAsync<RpcException>(() => rig.Listener.TurnAsync(state, CancellationToken.None));

        // Sixteen hours later the node answers, but fails for the header of the block two thousand back.
        rig.Clock.Now += TimeSpan.FromHours(16);
        node.Down = false;
        node.Newest = 600_000;
        var chain = Chain(600_000, rig.Clock.Now);
        node.TimeOf = block => block == 597_995 ? null : chain(block);
        var paid = 600_000 - (long)(TimeSpan.FromHours(15.9).TotalSeconds / 0.45);
        node.Logs[paid] = PaidLog(paid);
        Assert.Equal(ZamaListener.Slow, await rig.Listener.TurnAsync(state, CancellationToken.None));
        Assert.Equal((598_995L, 599_994L), Assert.Single(node.Asked));
        // Sixteen hours and ten minutes, at five blocks a second.
        Assert.Equal(new[] { "blocks 307995 to 598994" }, Joined(state.Missed));
        await Work(rig, state, TimeSpan.FromMinutes(1));
        Assert.Equal(new[] { paid }, Found(rig));
        Assert.Empty(state.Missed);

        // On a young chain, from its first block.
        rig = NewRig(new Node { Newest = 2_500, TimeOf = _ => null });
        state = await rig.Listener.LoadAsync(CancellationToken.None);
        await rig.Listener.TurnAsync(state, CancellationToken.None);
        Assert.Equal(new[] { "blocks 0 to 2494" }, Texts(state.Missed));

        // By a clock that was set back since, nothing was made after the start.
        rig = NewRig(new Node { TimeOf = _ => null });
        state = await rig.Listener.LoadAsync(CancellationToken.None);
        rig.Clock.Now -= TimeSpan.FromHours(1);
        await rig.Listener.TurnAsync(state, CancellationToken.None);
        Assert.Empty(state.Missed);
        Assert.DoesNotContain(rig.Log.Lines, line => line.Contains("are read beside the new ones"));
        Assert.Equal(9_995, state.NextBlock);
    }

    [Fact]
    public async Task Reads_the_newest_blocks_at_once_after_a_stop_and_passes_over_the_others()
    {
        var node = new Node { Newest = 12_006 };
        var (rig, state) = await Behind(node);
        Assert.Equal(ZamaListener.Fast, await rig.Listener.TurnAsync(state, CancellationToken.None));
        Assert.Equal((7_001L, 12_000L), Assert.Single(node.Asked));
        Assert.Equal(new[] { "blocks 1 to 5000", "blocks 5001 to 7000" }, Texts(state.Missed));
        Assert.Equal(T0, state.CaughtUpAt);
        Assert.Contains("Zama: blocks 1 to 7000 are read beside the new ones: the last look at the chain was long ago", rig.Log.Lines);
        // What one question can bring is not passed over.
        node.Newest = 17_006;
        await rig.Listener.TurnAsync(state, CancellationToken.None);
        Assert.Equal((12_001L, 17_000L), node.Asked[^1]);
        Assert.Equal(2, state.Missed.Count);

        // A node that takes no span so wide gives the newest block, and the listener goes on.
        node.WidestSpan = 2_500;
        node.Newest = 21_006;
        Assert.Equal(ZamaListener.Fast, await rig.Listener.TurnAsync(state, CancellationToken.None));
        Assert.Equal(new (long, long)[] { (17_001, 21_000), (21_000, 21_000) }, node.Asked.Skip(2));
        Assert.Equal(new[] { "blocks 1 to 7000", "blocks 17001 to 21000" }, Joined(state.Missed));

        // One that does not give the newest block either is in trouble: the turn fails, and those blocks wait for the next.
        node.WidestSpan = 0;
        node.Newest = 29_006;
        await Assert.ThrowsAsync<RpcException>(() => rig.Listener.TurnAsync(state, CancellationToken.None));
        node.WidestSpan = 5_000;
        node.Newest = 29_015;
        await rig.Listener.TurnAsync(state, CancellationToken.None);
        Assert.Equal((24_010L, 29_009L), node.Asked[^1]);
        Assert.Equal(new[] { "blocks 1 to 7000", "blocks 17001 to 24009" }, Joined(state.Missed));

        // A single block more than one question brings.
        (rig, state) = await Behind(new Node { Newest = 5_007 });
        await rig.Listener.TurnAsync(state, CancellationToken.None);
        Assert.Equal((2L, 5_001L), Assert.Single(rig.Node.Asked));
        Assert.Equal(new[] { "block 1" }, Texts(state.Missed));
    }

    /// <summary>A listener that read every block made before the last deadline, a day after T0, and rests at block 10,095.</summary>
    static async Task<(Rig Rig, ZamaListenerState State)> Rested()
    {
        var rig = NewRig();
        rig.Watch.Extend(T0 + TimeSpan.FromMinutes(15), T0 + TimeSpan.FromDays(1));
        var state = await rig.Listener.LoadAsync(CancellationToken.None);
        await rig.Listener.TurnAsync(state, CancellationToken.None);

        // Past the deadline, it reads on until it has read every block made before it, by the chain's clock too.
        rig.Clock.Now = T0 + TimeSpan.FromDays(1) + TimeSpan.FromMinutes(11);
        rig.Node.Newest = 10_100;
        rig.Node.TimeOf = Chain(10_100, rig.Clock.Now);
        await rig.Listener.TurnAsync(state, CancellationToken.None);
        Assert.Equal(ZamaListener.Rest, await rig.Listener.TurnAsync(state, CancellationToken.None));
        return (rig, state);
    }

    /// <summary>An invoice offers cUSDC: it is made now, and can be paid for a day.</summary>
    static void NewInvoice(Rig rig) => rig.Watch.Extend(rig.Clock.Now + TimeSpan.FromMinutes(15), rig.Clock.Now + TimeSpan.FromDays(1));

    [Fact]
    public async Task Rests_once_every_deadline_is_read_and_wakes_for_a_new_invoice_where_it_rested()
    {
        var (rig, state) = await Rested();
        Assert.Equal(10_095, state.NextBlock);
        Assert.True(state.Resting);
        Assert.True(rig.Status.Current?.Resting);
        var calls = rig.Node.Methods.Count;
        rig.Clock.Now += TimeSpan.FromMinutes(5);
        Assert.Equal(ZamaListener.Rest, await rig.Listener.TurnAsync(state, CancellationToken.None));
        Assert.Equal(calls, rig.Node.Methods.Count);

        // A new invoice five minutes into the rest wakes it: it reads on from where it rested.
        rig.Node.Newest = 10_767;
        rig.Node.TimeOf = Chain(10_767, rig.Clock.Now);
        NewInvoice(rig);
        Assert.Equal(ZamaListener.Fast, await rig.Listener.TurnAsync(state, CancellationToken.None));
        Assert.Equal((10_095L, 10_761L), rig.Node.Asked[^1]);
        Assert.False(state.Resting);
        Assert.Null(state.WokenAt);
    }

    [Fact]
    public async Task Does_not_rest_while_the_node_lags_behind_the_deadline()
    {
        var rig = NewRig();
        rig.Watch.Extend(T0 + TimeSpan.FromMinutes(15), T0 + TimeSpan.FromDays(1));
        var state = await rig.Listener.LoadAsync(CancellationToken.None);
        await rig.Listener.TurnAsync(state, CancellationToken.None);

        // Eleven minutes past the deadline, the node's newest block was made four minutes before it: a payment can still come.
        rig.Clock.Now = T0 + TimeSpan.FromDays(1) + TimeSpan.FromMinutes(11);
        rig.Node.Newest = 10_100;
        rig.Node.TimeOf = Chain(10_100, T0 + TimeSpan.FromDays(1) - TimeSpan.FromMinutes(4));
        await rig.Listener.TurnAsync(state, CancellationToken.None);
        Assert.Equal(ZamaListener.Slow, await rig.Listener.TurnAsync(state, CancellationToken.None));
        Assert.False(state.Resting);

        // The node catches up: the listener reads past the deadline, then rests.
        rig.Clock.Now += TimeSpan.FromMinutes(1);
        rig.Node.Newest = 11_000;
        rig.Node.TimeOf = Chain(11_000, T0 + TimeSpan.FromDays(1) + TimeSpan.FromMinutes(2));
        await rig.Listener.TurnAsync(state, CancellationToken.None);
        Assert.Equal((10_095L, 10_994L), rig.Node.Asked[^1]);
        Assert.Equal(ZamaListener.Rest, await rig.Listener.TurnAsync(state, CancellationToken.None));
    }

    [Fact]
    public async Task Wakes_after_a_long_rest_to_read_from_shortly_before_the_wake()
    {
        var (rig, state) = await Rested();
        rig.Clock.Now += TimeSpan.FromDays(3);
        rig.Node.Newest = 600_000;
        rig.Node.TimeOf = Chain(600_000, rig.Clock.Now);
        NewInvoice(rig);
        Assert.Equal(ZamaListener.Fast, await rig.Listener.TurnAsync(state, CancellationToken.None));
        // A thousand blocks back is seven and a half minutes, within the ten-minute margin; two thousand is fifteen.
        Assert.Equal((597_995L, 599_994L), rig.Node.Asked[^1]);
    }

    [Fact]
    public async Task Reads_from_before_the_wake_when_the_node_was_out_of_reach_long_after_it()
    {
        var (rig, state) = await Rested();
        rig.Clock.Now += TimeSpan.FromDays(3);
        rig.Node.Down = true;
        NewInvoice(rig);
        await Assert.ThrowsAsync<RpcException>(() => rig.Listener.TurnAsync(state, CancellationToken.None));
        var woken = rig.Clock.Now;
        Assert.Equal(woken, (await NewRig(rig.Node, rig.Settings).Listener.LoadAsync(CancellationToken.None)).WokenAt);

        // Twenty hours on, the node answers again: the listener steps back past the wake, when the invoice could first be paid.
        rig.Clock.Now += TimeSpan.FromHours(20);
        rig.Node.Down = false;
        rig.Node.Newest = 600_000;
        rig.Node.TimeOf = Chain(600_000, rig.Clock.Now);
        Assert.Equal(ZamaListener.Slow, await rig.Listener.TurnAsync(state, CancellationToken.None));
        Assert.Equal((594_995L, 599_994L), rig.Node.Asked[^1]);
        Assert.Equal(new[] { "blocks 343995 to 594994" }, Joined(state.Missed));
        Assert.True(rig.Node.TimeOf(343_995) < woken - ZamaListener.RestAfter);
        Assert.Null(state.WokenAt);
    }

    [Fact]
    public async Task Reads_on_from_the_oldest_block_a_pruning_node_still_has()
    {
        var (rig, state) = await Rested();
        rig.Clock.Now += TimeSpan.FromDays(3);
        rig.Node.Down = true;
        NewInvoice(rig);
        await Assert.ThrowsAsync<RpcException>(() => rig.Listener.TurnAsync(state, CancellationToken.None));

        // The node keeps its last 90,000 blocks only, and was out of reach for longer than that after the wake.
        rig.Clock.Now += TimeSpan.FromHours(20);
        rig.Node.Down = false;
        rig.Node.Newest = 600_000;
        rig.Node.TimeOf = Chain(600_000, rig.Clock.Now, oldest: 510_000);
        rig.Node.KeepsFrom = 510_000;
        rig.Node.Withholds = block => block < rig.Node.KeepsFrom;
        foreach (var block in new long[] { 300_000, 520_000, 590_000 })
            rig.Node.Logs[block] = PaidLog(block);
        Assert.Equal(ZamaListener.Slow, await rig.Listener.TurnAsync(state, CancellationToken.None));
        Assert.Equal((594_995L, 599_994L), rig.Node.Asked[^1]);
        // Block 535,995 it still has. Of those before it, as many are noted as five a second since the wake: some of them it
        // has too, and the others it is asked for again.
        Assert.Equal(new[] { "blocks 172995 to 594994" }, Joined(state.Missed));
        await Work(rig, state, TimeSpan.FromMinutes(2));
        Assert.Equal(new long[] { 520_000, 590_000 }, Found(rig));
        Assert.Equal((172_995L, 509_999L), (state.Missed[0].From, state.Missed[^1].To));
        rig.Node.KeepsFrom = 0;
        await Work(rig, state, TimeSpan.FromHours(3));
        Assert.Equal(new long[] { 300_000, 520_000, 590_000 }, Found(rig));
        Assert.Empty(state.Missed);
    }

    [Fact]
    public async Task Reads_on_when_the_node_no_longer_has_the_block_where_it_stopped()
    {
        var rig = NewRig();
        rig.Watch.Extend(T0 + TimeSpan.FromMinutes(15), T0 + TimeSpan.FromDays(1));
        var state = await rig.Listener.LoadAsync(CancellationToken.None);
        rig.Clock.Now = T0 + TimeSpan.FromDays(1) + TimeSpan.FromMinutes(11);
        await rig.Listener.TurnAsync(state, CancellationToken.None);

        // The server stops before the listener's next turn, and is off for longer than the node keeps a block.
        rig.Clock.Now += TimeSpan.FromDays(2);
        rig.Node.Newest = 400_000;
        rig.Node.TimeOf = Chain(400_000, rig.Clock.Now, oldest: 310_000);
        rig.Node.KeepsFrom = 310_000;
        Assert.Equal(ZamaListener.Slow, await rig.Listener.TurnAsync(state, CancellationToken.None));
        Assert.Equal((394_995L, 399_994L), rig.Node.Asked[^1]);
        // The last block it read was made after the last deadline: it rests, and those before are noted.
        Assert.Equal(ZamaListener.Rest, await rig.Listener.TurnAsync(state, CancellationToken.None));
        Assert.Equal(399_995, state.NextBlock);
        Assert.Equal(new[] { "blocks 9995 to 394994" }, Joined(state.Missed));
    }

    [Fact]
    public async Task Reads_on_from_where_it_rested_for_an_invoice_made_just_before_a_restart()
    {
        var (rig, _) = await Rested();

        // An invoice that can be paid for an hour is made, and the server stops before the listener's next turn. It
        // starts again 50 minutes later; a payment may have come meanwhile.
        var made = rig.Clock.Now;
        var restarted = NewRig(rig.Node, rig.Settings);
        restarted.Clock.Now = made + TimeSpan.FromMinutes(50);
        restarted.Payments.Open.Add(new OfferedInvoice(made, made + TimeSpan.FromHours(1), made + TimeSpan.FromDays(1)));
        rig.Node.Newest = 16_767;
        rig.Node.TimeOf = Chain(16_767, restarted.Clock.Now);
        var state = await restarted.Listener.LoadAsync(CancellationToken.None);
        Assert.False(state.Resting);
        Assert.Equal(ZamaListener.Fast, await restarted.Listener.TurnAsync(state, CancellationToken.None));
        Assert.Equal((11_762L, 16_761L), rig.Node.Asked[^1]);
        Assert.Equal(new[] { "blocks 10095 to 11761" }, Texts(state.Missed));
    }

    [Fact]
    public async Task Finds_the_payment_of_an_invoice_made_just_before_a_stop_that_outlasted_its_deadline()
    {
        var (rig, _) = await Rested();
        // An invoice that the listener knew does not end the rest at a start.
        var known = new OfferedInvoice(T0 + TimeSpan.FromMinutes(12), T0 + TimeSpan.FromMinutes(27), T0 + TimeSpan.FromDays(1));
        var restarted = NewRig(rig.Node, rig.Settings);
        restarted.Clock.Now = rig.Clock.Now;
        restarted.Payments.Closed.Add(known);
        Assert.True((await restarted.Listener.LoadAsync(CancellationToken.None)).Resting);

        // After three days of rest an invoice is made, and the server stops before the listener's next turn. A minute later
        // the customer pays. Three hours on, the server starts: BTCPay has closed that invoice, and a new one is made at once.
        var made = rig.Clock.Now + TimeSpan.FromDays(3);
        var started = made + TimeSpan.FromHours(3);
        restarted = NewRig(rig.Node, rig.Settings);
        restarted.Clock.Now = started;
        restarted.Payments.Closed.AddRange([known, new OfferedInvoice(made, made + TimeSpan.FromMinutes(15), made + TimeSpan.FromHours(2))]);
        restarted.Payments.Open.Add(new OfferedInvoice(started, started + TimeSpan.FromMinutes(15), started + TimeSpan.FromDays(1)));
        rig.Node.Newest = 600_000;
        rig.Node.TimeOf = Chain(600_000, started);
        var paid = 600_000 - (long)((started - made).TotalSeconds / 0.45) + 133;
        rig.Node.Logs[paid] = PaidLog(paid);
        rig.Node.Asked.Clear();
        var state = await restarted.Listener.LoadAsync(CancellationToken.None);
        await restarted.Listener.TurnAsync(state, CancellationToken.None);
        // It goes back to shortly before that invoice was made, not to where it rested three days before.
        Assert.Equal((594_995L, 599_994L), Assert.Single(rig.Node.Asked));
        Assert.Equal(new[] { "blocks 567995 to 594994" }, Joined(state.Missed));
        await Work(restarted, state, TimeSpan.FromSeconds(10));
        Assert.Equal(new[] { paid }, Found(restarted));
    }

    [Fact]
    public async Task Looks_for_invoices_made_up_to_a_day_before_it_last_read()
    {
        var (rig, state) = await Rested();
        // Made some hours before, this one offered cUSDC only when its customer chose it: just before the server stopped.
        var made = state.CaughtUpAt - TimeSpan.FromHours(20);
        var restarted = NewRig(rig.Node, rig.Settings);
        restarted.Clock.Now = rig.Clock.Now + TimeSpan.FromDays(4);
        restarted.Payments.Closed.Add(new OfferedInvoice(made, made + TimeSpan.FromDays(1), made + TimeSpan.FromDays(2)));
        var again = await restarted.Listener.LoadAsync(CancellationToken.None);
        Assert.False(again.Resting);
        Assert.Equal(made, again.WokenAt);
        Assert.Equal(made + TimeSpan.FromDays(2), restarted.Watch.Until);
    }

    [Fact]
    public async Task Saves_a_new_deadline_before_it_calls_the_node()
    {
        var rig = NewRig(new Node { Down = true });
        var state = await rig.Listener.LoadAsync(CancellationToken.None);
        rig.Watch.Extend(T0 + TimeSpan.FromMinutes(15), T0 + TimeSpan.FromDays(1));
        await Assert.ThrowsAsync<RpcException>(() => rig.Listener.TurnAsync(state, CancellationToken.None));
        Assert.Equal(T0 + TimeSpan.FromDays(1), (await NewRig(rig.Node, rig.Settings).Listener.LoadAsync(CancellationToken.None)).WatchUntil);
    }

    [Fact]
    public async Task Finds_a_payment_made_before_the_deadline_when_the_server_comes_back_after_it()
    {
        var rig = NewRig();
        rig.Watch.Extend(T0 + TimeSpan.FromMinutes(15), T0 + TimeSpan.FromMinutes(30));
        var state = await rig.Listener.LoadAsync(CancellationToken.None);
        await rig.Listener.TurnAsync(state, CancellationToken.None);

        // The server comes back an hour after the deadline; a payment made before it waits in the blocks it missed.
        var restarted = NewRig(rig.Node, rig.Settings);
        restarted.Clock.Now = T0 + TimeSpan.FromMinutes(90);
        rig.Node.Newest = 20_000;
        rig.Node.TimeOf = Chain(20_000, restarted.Clock.Now);
        rig.Node.Logs[10_500] = PaidLog(10_500);
        var again = await restarted.Listener.LoadAsync(CancellationToken.None);
        Assert.Equal(T0 + TimeSpan.FromMinutes(30), restarted.Watch.Until);
        Assert.Equal(ZamaListener.Slow, await restarted.Listener.TurnAsync(again, CancellationToken.None));
        Assert.Equal((14_995L, 19_994L), rig.Node.Asked[^1]);
        // Nothing new can count any more: the listener rests, and reads the blocks it passed over all the same.
        Assert.Equal(ZamaListener.Rest, await restarted.Listener.TurnAsync(again, CancellationToken.None));
        Assert.Equal(new[] { "blocks 9995 to 14994" }, Texts(again.Missed));
        await Work(restarted, again, TimeSpan.FromSeconds(30));
        Assert.Equal(new long[] { 10_500 }, restarted.Payments.Recorded.Select(paid => paid.Block));
        Assert.True(again.Resting);
    }

    [Fact]
    public async Task Takes_the_deadlines_of_open_invoices_after_a_restart()
    {
        var stored = new FakeSettings();
        await stored.UpdateSetting(new ZamaListenerState { ChainId = 97, Checkout = Checkout, NextBlock = 5_000, WatchUntil = T0 + TimeSpan.FromHours(2) },
            ZamaListener.StateKey);
        var rig = NewRig(stored: stored);
        rig.Payments.Open.Add(new OfferedInvoice(T0 - TimeSpan.FromMinutes(5), T0 + TimeSpan.FromMinutes(10), T0 + TimeSpan.FromHours(24)));
        var state = await rig.Listener.LoadAsync(CancellationToken.None);
        Assert.Equal(5_000, state.NextBlock);
        Assert.Equal(T0 + TimeSpan.FromMinutes(10), rig.Watch.Hot);
        Assert.Equal(T0 + TimeSpan.FromHours(24), rig.Watch.Until);

        // Another checkout contract, or one on another chain: the old position means nothing there.
        async Task<long> NextBlock(long chainId, string checkout)
        {
            var moved = new FakeSettings();
            await moved.UpdateSetting(new ZamaListenerState { ChainId = chainId, Checkout = checkout, NextBlock = 5_000 }, ZamaListener.StateKey);
            return (await NewRig(stored: moved).Listener.LoadAsync(CancellationToken.None)).NextBlock;
        }

        Assert.Equal(0, await NextBlock(97, "0x" + new string('1', 40)));
        Assert.Equal(0, await NextBlock(56, Checkout));
        // The same one, written with its checksum.
        Assert.Equal(5_000, await NextBlock(97, EvmFormat.ToChecksumAddress(Checkout)));
    }

    [Fact]
    public async Task Reads_nothing_twice_when_the_node_falls_behind()
    {
        var rig = NewRig();
        rig.Watch.Extend(T0 + TimeSpan.FromMinutes(15), T0 + TimeSpan.FromDays(1));
        var state = await rig.Listener.LoadAsync(CancellationToken.None);
        await rig.Listener.TurnAsync(state, CancellationToken.None);
        // A public address leads to many nodes, and the next one may not have the newest blocks yet.
        rig.Node.Newest = 9_900;
        Assert.Equal(ZamaListener.Fast, await rig.Listener.TurnAsync(state, CancellationToken.None));
        rig.Node.Newest = 10_009;
        await rig.Listener.TurnAsync(state, CancellationToken.None);
        Assert.Equal(new[] { (7_995L, 9_994L), (9_995L, 10_003L) }, rig.Node.Asked);
        Assert.Empty(state.Missed);
    }

    /// <summary>The log of a payment in <paramref name="block"/>.</summary>
    static string PaidLog(long block) => $$"""
        {"address":"{{Checkout}}","blockNumber":"{{EvmFormat.Quantity(block)}}","logIndex":"0x3","removed":false,
         "transactionHash":"0x648eb8a6839b9b995746a661c28674a78f0dc963f5c7ae4ae25153da51b2a45f",
         "topics":["{{InvoicePaid.Topic}}","0x{{new string('1', 64)}}","0x0000000000000000000000008eb07abf793505f38adba6302e021aacd4815dbd",
                   "0x0000000000000000000000002222222222222222222222222222222222222222"],
         "data":"0x000000000000000000000000bd875fbc6048461f703691793049da082cef9e78{{new string('a', 64)}}"}
        """;

    [Fact]
    public async Task Hands_what_it_finds_to_the_recorder_and_saves_at_once()
    {
        var node = new Node();
        node.Logs[9_990] = PaidLog(9_990);
        var rig = NewRig(node);
        rig.Watch.Extend(T0 + TimeSpan.FromMinutes(15), T0 + TimeSpan.FromDays(1));
        var state = await rig.Listener.LoadAsync(CancellationToken.None);
        await rig.Listener.TurnAsync(state, CancellationToken.None);
        var paid = Assert.Single(rig.Payments.Found);
        Assert.Equal("0x" + new string('1', 64), paid.InvoiceRef);
        Assert.Equal(9_990, paid.BlockNumber);
        Assert.Equal(3, paid.LogIndex);

        // Its amount is asked for in the same turn, and the next one saves that the payment is recorded.
        Assert.Equal(9_990, Assert.Single(Assert.Single(rig.Payments.Decrypted)).BlockNumber);
        Assert.Equal((9_990L, new BigInteger(9_990)), Assert.Single(rig.Payments.Recorded));
        async Task<ZamaListenerState> Saved() => await NewRig(node, rig.Settings).Listener.LoadAsync(CancellationToken.None);
        Assert.Single((await Saved()).Pending);
        rig.Clock.Now += TimeSpan.FromSeconds(4);
        await rig.Listener.TurnAsync(state, CancellationToken.None);
        Assert.Empty((await Saved()).Pending);

        // Later turns save the position at most every half minute, unless something was found.
        var writes = rig.Settings.Writes;
        rig.Clock.Now += TimeSpan.FromSeconds(4);
        rig.Node.Newest += 9;
        await rig.Listener.TurnAsync(state, CancellationToken.None);
        Assert.Equal(writes, rig.Settings.Writes);
        rig.Clock.Now += TimeSpan.FromSeconds(30);
        rig.Node.Newest += 70;
        await rig.Listener.TurnAsync(state, CancellationToken.None);
        Assert.Equal(writes + 1, rig.Settings.Writes);
        rig.Clock.Now += TimeSpan.FromSeconds(4);
        rig.Node.Newest += 9;
        node.Logs[node.Newest - 6] = PaidLog(node.Newest - 6);
        await rig.Listener.TurnAsync(state, CancellationToken.None);
        Assert.Equal(writes + 2, rig.Settings.Writes);
        Assert.Single((await Saved()).Pending);
    }

    [Fact]
    public async Task Holds_up_no_payment_for_one_that_cannot_be_matched()
    {
        var node = new Node();
        foreach (var block in new long[] { 9_980, 9_985, 9_990 })
            node.Logs[block] = PaidLog(block);
        var rig = NewRig(node);
        rig.Payments.Refused.Add(9_985);
        rig.Watch.Extend(T0 + TimeSpan.FromHours(1), T0 + TimeSpan.FromDays(1));
        var state = await rig.Listener.LoadAsync(CancellationToken.None);
        Assert.Equal(ZamaListener.Fast, await rig.Listener.TurnAsync(state, CancellationToken.None));
        // The others are recorded, and the listener goes on. Of all these blocks, that payment's alone is to be read again.
        Assert.Equal(new long[] { 9_980, 9_990 }, rig.Payments.Recorded.Select(paid => paid.Block));
        Assert.Equal(9_995, state.NextBlock);
        Assert.Contains("Zama: blocks 9985 to 9985 are read beside the new ones: a payment there cannot be matched to its invoice now (The database is out of reach.)",
            rig.Log.Lines);
        Assert.Equal(new[] { "block 9985" }, Texts(rig.Status.Current?.Missed));
        Assert.Equal(new[] { "block 9985" }, Texts((await NewRig(node, rig.Settings).Listener.LoadAsync(CancellationToken.None)).Missed));

        // At once, and then every minute, until BTCPay finds its invoice.
        await Work(rig, state, TimeSpan.FromMinutes(4.5));
        Assert.Equal(5, node.Asked.Count(asked => asked == (9_985, 9_985)));
        rig.Payments.Refused.Clear();
        await Work(rig, state, TimeSpan.FromMinutes(1));
        Assert.Equal(new long[] { 9_980, 9_990, 9_985 }, rig.Payments.Recorded.Select(paid => paid.Block));
        Assert.Empty(state.Missed);
    }

    [Fact]
    public async Task Reads_nothing_from_a_node_on_another_chain()
    {
        var rig = NewRig(new Node { ChainId = 56, BlocksChainId = 56 });
        rig.Watch.Extend(T0 + TimeSpan.FromMinutes(15), T0 + TimeSpan.FromDays(1));
        var state = await rig.Listener.LoadAsync(CancellationToken.None);
        state.Missed.Add(new MissedSpan { From = 1, To = 200 });
        Assert.Equal(TimeSpan.FromMinutes(1), await rig.Listener.TurnAsync(state, CancellationToken.None));
        Assert.Contains("chain 56", rig.Status.Current?.Problem);
        Assert.False(rig.Status.Current?.NodeOk);
        Assert.Equal(state.Missed, rig.Status.Current?.Missed);
        // Nor what was passed over before.
        await Pause(rig, state, TimeSpan.FromSeconds(30));
        Assert.All(rig.Node.Methods, method => Assert.Equal("eth_chainId", method));
        Assert.Single(state.Missed);
    }

    [Fact]
    public void Waits_longer_after_each_failure_up_to_a_minute_but_not_so_long_while_a_customer_may_wait()
    {
        static IEnumerable<double> Seconds(bool isHot) => new[] { 1, 2, 3, 4, 5, 6, 1_000 }.Select(failures => ZamaListener.Backoff(failures, isHot).TotalSeconds);
        Assert.Equal(new[] { 5d, 10d, 20d, 40d, 60d, 60d, 60d }, Seconds(isHot: false));
        Assert.Equal(new[] { 5d, 10d, 15d, 15d, 15d, 15d, 15d }, Seconds(isHot: true));
    }
}
