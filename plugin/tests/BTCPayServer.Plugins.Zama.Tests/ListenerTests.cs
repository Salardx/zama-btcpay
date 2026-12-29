using System.Net;
using System.Text.Json.Nodes;
using BTCPayServer.Abstractions.Contracts;
using BTCPayServer.Plugins.Zama.Evm;
using BTCPayServer.Plugins.Zama.Services;
using Microsoft.Extensions.Logging.Abstractions;
using Newtonsoft.Json;

namespace BTCPayServer.Plugins.Zama.Tests;

/// <summary>When the listener reads the chain, which blocks, and when it rests, on a fake node and a fake clock.</summary>
public class ListenerTests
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

    sealed class FakePayments : IZamaPayments
    {
        public List<(DateTimeOffset, DateTimeOffset)> Open { get; } = [];
        public List<InvoicePaid> Found { get; } = [];
        public int DecryptTries { get; private set; }
        public bool DecryptFails { get; set; }

        public Task<IReadOnlyList<(DateTimeOffset Expiration, DateTimeOffset MonitoringExpiration)>> OpenInvoicesAsync(CancellationToken cancellationToken) =>
            Task.FromResult<IReadOnlyList<(DateTimeOffset, DateTimeOffset)>>(Open);

        public Task HandleAsync(IEnumerable<InvoicePaid> found, List<PendingPayment> pending, CancellationToken cancellationToken)
        {
            Found.AddRange(found);
            return Task.CompletedTask;
        }

        public Task DecryptAndRecordAsync(List<PendingPayment> pending, CancellationToken cancellationToken)
        {
            DecryptTries++;
            return DecryptFails ? Task.FromException(new InvalidOperationException("The database is out of reach.")) : Task.CompletedTask;
        }
    }

    /// <summary>A BSC testnet node: its newest block, the spans it was asked for, and the widest span it serves.</summary>
    sealed class Node
    {
        public long Newest { get; set; } = 10_000;
        public long ChainId { get; set; } = 97;
        public long WidestSpan { get; set; } = long.MaxValue;
        /// <summary>When each block was made; null for a block the node does not have.</summary>
        public Func<long, DateTimeOffset?> TimeOf { get; set; } = _ => T0;
        /// <summary>Out of reach: it answers HTTP 503.</summary>
        public bool Down { get; set; }
        public List<(long From, long To)> Asked { get; } = [];
        public List<string> Methods { get; } = [];
        /// <summary>Logs by block number, as eth_getLogs returns them.</summary>
        public Dictionary<long, string> Logs { get; } = [];
        /// <summary>Blocks that may hold a payment, by their headers, and whose receipts the node no longer has.</summary>
        public HashSet<long> Pruned { get; } = [];

        public FakeHttp Http => new((_, body) =>
        {
            if (Down)
                return FakeHttp.Json(HttpStatusCode.ServiceUnavailable, "{}");
            var request = JsonNode.Parse(body)!;
            var method = request["method"]!.GetValue<string>();
            Methods.Add(method);
            var id = request["id"]!.ToJsonString();
            string Answer(string result) => $$"""{"jsonrpc":"2.0","id":{{id}},"result":{{result}}}""";
            switch (method)
            {
                case "eth_chainId":
                    return FakeHttp.Json(HttpStatusCode.OK, Answer($"\"{EvmFormat.Quantity(ChainId)}\""));
                case "eth_blockNumber":
                    return FakeHttp.Json(HttpStatusCode.OK, Answer($"\"{EvmFormat.Quantity(Newest)}\""));
                case "eth_getBlockByNumber":
                    var number = (long)EvmFormat.ParseQuantity(request["params"]![0]!.GetValue<string>());
                    return FakeHttp.Json(HttpStatusCode.OK, Answer(TimeOf(number) is { } time
                        ? $$"""{"timestamp":"{{EvmFormat.Quantity(time.ToUnixTimeSeconds())}}"}"""
                        : "null"));
                case "eth_getLogs":
                    var filter = request["params"]![0]!;
                    var from = (long)EvmFormat.ParseQuantity(filter["fromBlock"]!.GetValue<string>());
                    var to = (long)EvmFormat.ParseQuantity(filter["toBlock"]!.GetValue<string>());
                    Asked.Add((from, to));
                    if (to - from + 1 > WidestSpan)
                        return FakeHttp.Json(HttpStatusCode.OK, $$$"""{"jsonrpc":"2.0","id":{{{id}}},"error":{"code":-32005,"message":"block range too wide"}}""");
                    if (Pruned.Any(block => block >= from && block <= to))
                        return FakeHttp.Json(HttpStatusCode.OK, $$$"""{"jsonrpc":"2.0","id":{{{id}}},"error":{"code":4444,"message":"pruned history unavailable"}}""");
                    return FakeHttp.Json(HttpStatusCode.OK, Answer("[" + string.Join(",", Logs.Where(l => l.Key >= from && l.Key <= to).Select(l => l.Value)) + "]"));
                default:
                    return FakeHttp.Json(HttpStatusCode.OK, Answer("null"));
            }
        });
    }

    /// <summary>
    /// The block times of a chain whose block <paramref name="head"/> was made at <paramref name="headTime"/>, one block
    /// every 0.45 s as on BNB Smart Chain; a node that prunes has no block before <paramref name="oldest"/>.
    /// </summary>
    static Func<long, DateTimeOffset?> Chain(long head, DateTimeOffset headTime, long oldest = 0) =>
        block => block < oldest ? null : headTime - TimeSpan.FromSeconds((head - block) * 0.45);

    sealed record Rig(ZamaListener Listener, Node Node, FakeClock Clock, ZamaWatch Watch, ZamaStatus Status, FakePayments Payments, FakeSettings Settings);

    static Rig NewRig(Node? node = null, FakeSettings? stored = null)
    {
        var settings = ZamaSettings.BscTestnet();
        node ??= new Node();
        var clock = new FakeClock(T0);
        var watch = new ZamaWatch();
        var status = new ZamaStatus();
        var payments = new FakePayments();
        var repository = stored ?? new FakeSettings();
        var listener = new ZamaListener(settings, new EvmRpcClient(new HttpClient(node.Http), settings.RpcUri), watch, status, payments, repository, clock,
            NullLogger<ZamaListener>.Instance);
        return new Rig(listener, node, clock, watch, status, payments, repository);
    }

    [Fact]
    public async Task Starts_a_little_before_the_newest_final_block_and_polls_fast_while_an_invoice_can_be_paid()
    {
        var rig = NewRig();
        rig.Watch.Extend(T0 + TimeSpan.FromMinutes(15), T0 + TimeSpan.FromDays(1));
        var state = await rig.Listener.LoadAsync(CancellationToken.None);
        var delay = await rig.Listener.TurnAsync(state, CancellationToken.None);
        // Newest 10,000, six confirmations: final through 9,994; started 1,000 blocks before.
        Assert.Equal((8_995L, 9_994L), Assert.Single(rig.Node.Asked));
        Assert.Equal(ZamaListener.Fast, delay);
        Assert.Equal(9_995, state.NextBlock);
        Assert.Equal(9_994, rig.Status.Current?.ScannedThrough);
        // The new deadline, before the node was called; then where the reading stands.
        Assert.Equal(2, rig.Settings.Writes);
        Assert.Equal(9_995, (await NewRig(rig.Node, rig.Settings).Listener.LoadAsync(CancellationToken.None)).NextBlock);

        // After the expiry only late payments can come: it reads less often.
        rig.Clock.Now = T0 + TimeSpan.FromMinutes(30);
        rig.Node.Newest = 14_000;
        Assert.Equal(ZamaListener.Slow, await rig.Listener.TurnAsync(state, CancellationToken.None));
        Assert.Equal((9_995L, 13_994L), rig.Node.Asked[^1]);
    }

    [Fact]
    public async Task Catches_up_in_spans_and_asks_for_less_when_the_node_refuses()
    {
        var node = new Node { Newest = 12_006, WidestSpan = 2_500 };
        var rig = NewRig(node);
        rig.Watch.Extend(T0 + TimeSpan.FromMinutes(15), T0 + TimeSpan.FromDays(1));
        var state = await rig.Listener.LoadAsync(CancellationToken.None);
        state.NextBlock = 1;
        var delays = new List<TimeSpan>();
        for (var turn = 0; turn < 6; turn++)
            delays.Add(await rig.Listener.TurnAsync(state, CancellationToken.None));
        Assert.Equal(new (long, long)[] { (1, 5_000), (1, 2_500), (2_501, 5_000), (5_001, 7_500), (7_501, 10_000), (10_001, 12_000) }, node.Asked);
        Assert.All(delays.Take(5), delay => Assert.Equal(TimeSpan.Zero, delay));
        Assert.Equal(ZamaListener.Fast, delays[5]);

        // Caught up, it may ask for wide spans again.
        rig.Clock.Now += TimeSpan.FromHours(1);
        node.Newest = 22_006;
        node.WidestSpan = long.MaxValue;
        await rig.Listener.TurnAsync(state, CancellationToken.None);
        Assert.Equal((12_001L, 17_000L), node.Asked[^1]);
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
        Assert.Equal(TimeSpan.Zero, await rig.Listener.TurnAsync(state, CancellationToken.None));
        var (from, _) = rig.Node.Asked[^1];
        Assert.Equal(343_995, from);
        Assert.True(rig.Node.TimeOf(from) < woken - ZamaListener.RestAfter);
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
        Assert.Equal(TimeSpan.Zero, await rig.Listener.TurnAsync(state, CancellationToken.None));
        Assert.Equal((535_995L, 540_994L), rig.Node.Asked[^1]);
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
        restarted.Payments.Open.Add((made + TimeSpan.FromHours(1), made + TimeSpan.FromDays(1)));
        rig.Node.Newest = 16_767;
        rig.Node.TimeOf = Chain(16_767, restarted.Clock.Now);
        var state = await restarted.Listener.LoadAsync(CancellationToken.None);
        Assert.False(state.Resting);
        Assert.Equal(TimeSpan.Zero, await restarted.Listener.TurnAsync(state, CancellationToken.None));
        Assert.Equal((10_095L, 15_094L), rig.Node.Asked[^1]);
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
    public async Task Does_not_rest_after_a_downtime_before_reading_the_blocks_it_missed()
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
        var again = await restarted.Listener.LoadAsync(CancellationToken.None);
        Assert.Equal(T0 + TimeSpan.FromMinutes(30), restarted.Watch.Until);
        Assert.Equal(TimeSpan.Zero, await restarted.Listener.TurnAsync(again, CancellationToken.None));
        Assert.Equal((9_995L, 14_994L), rig.Node.Asked[^1]);
        Assert.Equal(ZamaListener.Slow, await restarted.Listener.TurnAsync(again, CancellationToken.None));
        Assert.Equal((14_995L, 19_994L), rig.Node.Asked[^1]);
        Assert.Equal(ZamaListener.Rest, await restarted.Listener.TurnAsync(again, CancellationToken.None));
    }

    [Fact]
    public async Task Takes_the_deadlines_of_open_invoices_after_a_restart()
    {
        var stored = new FakeSettings();
        await stored.UpdateSetting(new ZamaListenerState { ChainId = 97, Checkout = Checkout, NextBlock = 5_000, WatchUntil = T0 + TimeSpan.FromHours(2) },
            ZamaListener.StateKey);
        var rig = NewRig(stored: stored);
        rig.Payments.Open.Add((T0 + TimeSpan.FromMinutes(10), T0 + TimeSpan.FromHours(24)));
        var state = await rig.Listener.LoadAsync(CancellationToken.None);
        Assert.Equal(5_000, state.NextBlock);
        Assert.Equal(T0 + TimeSpan.FromMinutes(10), rig.Watch.Hot);
        Assert.Equal(T0 + TimeSpan.FromHours(24), rig.Watch.Until);

        // Another checkout contract: the old position means nothing there.
        var moved = new FakeSettings();
        await moved.UpdateSetting(new ZamaListenerState { ChainId = 97, Checkout = "0x" + new string('1', 40), NextBlock = 5_000 }, ZamaListener.StateKey);
        Assert.Equal(0, (await NewRig(stored: moved).Listener.LoadAsync(CancellationToken.None)).NextBlock);
    }

    /// <summary>The log of a payment in <paramref name="block"/>.</summary>
    static string PaidLog(long block) => $$"""
        {"address":"{{Checkout}}","blockNumber":"{{EvmFormat.Quantity(block)}}","logIndex":"0x3","removed":false,
         "transactionHash":"0x648eb8a6839b9b995746a661c28674a78f0dc963f5c7ae4ae25153da51b2a45f",
         "topics":["{{InvoicePaid.Topic}}","0x{{new string('1', 64)}}","0x0000000000000000000000008eb07abf793505f38adba6302e021aacd4815dbd",
                   "0x0000000000000000000000002222222222222222222222222222222222222222"],
         "data":"0x000000000000000000000000bd875fbc6048461f703691793049da082cef9e78{{new string('a', 64)}}"}
        """;

    /// <summary>Turns until the listener waits for new blocks.</summary>
    static async Task CatchUp(Rig rig, ZamaListenerState state)
    {
        for (var turn = 0; turn < 60; turn++)
        {
            if (await rig.Listener.TurnAsync(state, CancellationToken.None) != TimeSpan.Zero)
                return;
        }
        Assert.Fail("The listener never caught up.");
    }

    [Fact]
    public async Task Passes_over_the_blocks_whose_receipts_the_node_dropped_and_reads_every_other()
    {
        var node = new Node { Newest = 12_006, Pruned = { 3_000, 7_777 } };
        foreach (var block in new long[] { 2_999, 3_000, 3_001, 9_000 })
            node.Logs[block] = PaidLog(block);
        var rig = NewRig(node);
        rig.Watch.Extend(T0 + TimeSpan.FromMinutes(15), T0 + TimeSpan.FromDays(1));
        var state = await rig.Listener.LoadAsync(CancellationToken.None);
        state.NextBlock = 1;
        await CatchUp(rig, state);
        Assert.Equal(new long[] { 2_999, 3_001, 9_000 }, rig.Payments.Found.Select(paid => paid.BlockNumber));
        Assert.Equal(new long[] { 3_000, 7_777 }, state.Dropped);
        Assert.Equal(new long[] { 3_000, 7_777 }, rig.Status.Current?.Dropped);
        Assert.Equal(12_001, state.NextBlock);
        Assert.True(node.Asked.Count < 60, $"{node.Asked.Count} requests");
        // A restart finds them again.
        Assert.Equal(state.Dropped, (await NewRig(node, rig.Settings).Listener.LoadAsync(CancellationToken.None)).Dropped);

        // Within the hour they are not asked for again; after it another node of the pool has one of them.
        var asked = node.Asked.Count;
        rig.Clock.Now += TimeSpan.FromMinutes(30);
        await rig.Listener.TurnAsync(state, CancellationToken.None);
        Assert.Equal(asked, node.Asked.Count);
        node.Pruned.Remove(3_000);
        rig.Clock.Now += TimeSpan.FromMinutes(30);
        await rig.Listener.TurnAsync(state, CancellationToken.None);
        Assert.Equal(new[] { (3_000L, 3_000L), (7_777L, 7_777L) }, node.Asked.Skip(asked));
        Assert.Equal(3_000, rig.Payments.Found[^1].BlockNumber);
        Assert.Equal(new long[] { 7_777 }, state.Dropped);
    }

    [Fact]
    public async Task Reads_wide_spans_again_once_another_node_of_the_pool_had_the_receipts()
    {
        var node = new Node { Newest = 100_006, Pruned = { 4 } };
        var rig = NewRig(node);
        rig.Watch.Extend(T0 + TimeSpan.FromMinutes(15), T0 + TimeSpan.FromDays(1));
        var state = await rig.Listener.LoadAsync(CancellationToken.None);
        state.NextBlock = 1;
        while (state.NextBlock == 1)
            await rig.Listener.TurnAsync(state, CancellationToken.None);
        Assert.Equal((1L, 2L), node.Asked[^1]);

        node.Pruned.Clear();
        var asked = node.Asked.Count;
        await CatchUp(rig, state);
        Assert.Equal(new[] { (3L, 4L), (5L, 5_004L), (5_005L, 10_004L) }, node.Asked.Skip(asked).Take(3));
        Assert.Equal(100_001, state.NextBlock);
        Assert.Empty(state.Dropped);
    }

    [Fact]
    public async Task Asks_for_the_dropped_blocks_after_a_restart_and_every_hour_even_at_rest()
    {
        var (rig, state) = await Rested();
        state.Dropped.AddRange([9_100, 9_200]);
        await rig.Settings.UpdateSetting(state, ZamaListener.StateKey);
        rig.Node.Pruned.UnionWith([9_100, 9_200]);
        rig.Node.Logs[9_100] = PaidLog(9_100);

        // The server starts again: one look for them, still in vain, and the listener rests on.
        var restarted = NewRig(rig.Node, rig.Settings);
        restarted.Clock.Now = rig.Clock.Now + TimeSpan.FromMinutes(5);
        rig.Node.Newest = 10_767;
        rig.Node.TimeOf = Chain(10_767, restarted.Clock.Now);
        var again = await restarted.Listener.LoadAsync(CancellationToken.None);
        var asked = rig.Node.Asked.Count;
        await CatchUp(restarted, again);
        Assert.Equal(new[] { (9_100L, 9_100L), (9_200L, 9_200L), (10_095L, 10_761L) }, rig.Node.Asked.Skip(asked));
        Assert.Equal(ZamaListener.Rest, await restarted.Listener.TurnAsync(again, CancellationToken.None));
        Assert.Equal(new long[] { 9_100, 9_200 }, restarted.Status.Current?.Dropped);

        // It rests for the hour without a call; then a node of the pool has the block with the payment.
        var calls = rig.Node.Methods.Count;
        restarted.Clock.Now += TimeSpan.FromMinutes(59);
        Assert.Equal(ZamaListener.Rest, await restarted.Listener.TurnAsync(again, CancellationToken.None));
        Assert.Equal(calls, rig.Node.Methods.Count);
        rig.Node.Pruned.Remove(9_100);
        restarted.Clock.Now += TimeSpan.FromMinutes(1);
        rig.Node.Newest = 18_767;
        rig.Node.TimeOf = Chain(18_767, restarted.Clock.Now);
        await CatchUp(restarted, again);
        Assert.Equal(9_100, Assert.Single(restarted.Payments.Found).BlockNumber);
        Assert.Equal(new long[] { 9_200 }, again.Dropped);
        Assert.Equal(ZamaListener.Rest, await restarted.Listener.TurnAsync(again, CancellationToken.None));

        // After a month it is given up.
        restarted.Clock.Now += TimeSpan.FromDays(31);
        rig.Node.Newest = 9_200 + ZamaListener.KeepDropped + 6;
        rig.Node.TimeOf = Chain(rig.Node.Newest, restarted.Clock.Now);
        await CatchUp(restarted, again);
        Assert.Empty(again.Dropped);
        Assert.Equal(ZamaListener.Rest, await restarted.Listener.TurnAsync(again, CancellationToken.None));
        Assert.Empty(restarted.Status.Current?.Dropped!);
    }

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
    }

    static PendingPayment Waiting() => new()
    {
        InvoiceId = "INV1",
        InvoiceRef = "0x" + new string('1', 64),
        Merchant = "0x" + new string('8', 40),
        Payer = "0x" + new string('2', 40),
        AmountHandle = "0x" + new string('a', 64),
        TransactionHash = "0x" + new string('3', 64),
        BlockNumber = 9_000,
        FirstSeen = T0,
    };

    [Fact]
    public async Task Tries_waiting_decryptions_every_half_minute_and_never_rests_with_one_waiting()
    {
        var rig = NewRig();
        var state = await rig.Listener.LoadAsync(CancellationToken.None);
        state.Pending.Add(Waiting());
        state.CaughtUpAt = T0;
        await rig.Listener.TurnAsync(state, CancellationToken.None);
        Assert.Equal(1, rig.Payments.DecryptTries);
        rig.Clock.Now += TimeSpan.FromSeconds(4);
        await rig.Listener.TurnAsync(state, CancellationToken.None);
        Assert.Equal(1, rig.Payments.DecryptTries);
        rig.Clock.Now += TimeSpan.FromHours(30);
        Assert.NotEqual(ZamaListener.Rest, await rig.Listener.TurnAsync(state, CancellationToken.None));
        Assert.Equal(2, rig.Payments.DecryptTries);
    }

    [Fact]
    public async Task Reads_on_for_every_other_invoice_when_the_waiting_payments_cannot_be_recorded()
    {
        var rig = NewRig();
        rig.Payments.DecryptFails = true;
        rig.Watch.Extend(T0 + TimeSpan.FromMinutes(15), T0 + TimeSpan.FromDays(1));
        var state = await rig.Listener.LoadAsync(CancellationToken.None);
        state.Pending.Add(Waiting());
        Assert.Equal(ZamaListener.Fast, await rig.Listener.TurnAsync(state, CancellationToken.None));
        Assert.Equal(1, rig.Payments.DecryptTries);
        Assert.Equal((8_995L, 9_994L), Assert.Single(rig.Node.Asked));
        Assert.Single(state.Pending);
    }

    [Fact]
    public async Task Reads_nothing_from_a_node_on_another_chain()
    {
        var rig = NewRig(new Node { ChainId = 56 });
        rig.Watch.Extend(T0 + TimeSpan.FromMinutes(15), T0 + TimeSpan.FromDays(1));
        var state = await rig.Listener.LoadAsync(CancellationToken.None);
        Assert.Equal(TimeSpan.FromMinutes(1), await rig.Listener.TurnAsync(state, CancellationToken.None));
        Assert.Equal(new[] { "eth_chainId" }, rig.Node.Methods);
        Assert.Contains("chain 56", rig.Status.Current?.Problem);
        Assert.False(rig.Status.Current?.NodeOk);
    }

    [Fact]
    public void Waits_longer_after_each_failure_up_to_a_minute()
    {
        Assert.Equal(new[] { 5d, 10d, 20d, 40d, 60d, 60d }, Enumerable.Range(1, 6).Select(failures => ZamaListener.Backoff(failures).TotalSeconds));
    }
}
