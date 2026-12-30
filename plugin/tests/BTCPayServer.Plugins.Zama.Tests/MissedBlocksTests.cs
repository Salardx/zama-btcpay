using System.Net;
using BTCPayServer.Plugins.Zama.Evm;
using BTCPayServer.Plugins.Zama.Services;

namespace BTCPayServer.Plugins.Zama.Tests;

/// <summary>The blocks whose logs the node has dropped: the listener's turns pass over them, and between its turns they are read.</summary>
public partial class ListenerTests
{
    /// <summary>The time between two turns. The clock goes from timer to timer.</summary>
    static async Task Pause(Rig rig, ZamaListenerState state, TimeSpan delay, bool hasFailed = false)
    {
        var pause = rig.Listener.PauseAsync(state, delay, hasFailed, CancellationToken.None);
        while (!pause.IsCompleted)
            Assert.True(rig.Clock.Ring(), "Nothing waits for the clock.");
        await pause;
    }

    /// <summary>The listener at work, turn after turn, for so much time.</summary>
    static async Task Work(Rig rig, ZamaListenerState state, TimeSpan time)
    {
        for (var until = rig.Clock.Now + time; rig.Clock.Now < until;)
            await Pause(rig, state, await rig.Listener.TurnAsync(state, CancellationToken.None));
    }

    /// <summary>A listener that stopped before the first block and goes on from there, in a store whose invoice can be paid.</summary>
    static Task<(Rig Rig, ZamaListenerState State)> Behind(Node node, params long[] paid) => Behind(node, false, paid);

    static async Task<(Rig Rig, ZamaListenerState State)> Behind(Node node, bool throughNym, params long[] paid)
    {
        foreach (var block in paid)
            node.Logs[block] = PaidLog(block);
        var rig = NewRig(node, throughNym: throughNym);
        rig.Watch.Extend(T0 + TimeSpan.FromDays(1), T0 + TimeSpan.FromDays(60));
        var state = await rig.Listener.LoadAsync(CancellationToken.None);
        state.NextBlock = 1;
        state.WokenAt = null;
        return (rig, state);
    }

    static IEnumerable<long> Found(Rig rig) => rig.Payments.Found.Select(paid => paid.BlockNumber).Order();

    static MissedSpan One(long block) => new() { From = block, To = block, Since = T0 };

    static IEnumerable<string> Texts(IEnumerable<MissedSpan>? spans) => (spans ?? []).Select(span => span.ToString());

    /// <summary>The same, with spans that follow on one another as one.</summary>
    static List<string> Joined(IEnumerable<MissedSpan> spans)
    {
        var joined = new List<MissedSpan>();
        foreach (var span in spans)
        {
            if (joined.Count > 0 && joined[^1].To + 1 == span.From)
                joined[^1] = new MissedSpan { From = joined[^1].From, To = span.To };
            else
                joined.Add(span);
        }
        return [.. Texts(joined)];
    }

    [Fact]
    public async Task Reads_the_new_blocks_first_and_then_each_dropped_one_from_the_node_that_keeps_every_block()
    {
        var node = new Node { Newest = 12_006, Pruned = { 3_000, 6_777 } };
        var (rig, state) = await Behind(node, 2_999, 3_000, 3_001, 5_500, 11_000);
        await rig.Listener.TurnAsync(state, CancellationToken.None);
        Assert.Equal(new long[] { 11_000 }, Found(rig));
        Assert.Equal(12_001, state.NextBlock);
        Assert.Equal(new[] { "blocks 1 to 5000", "blocks 5001 to 7000" }, Texts(state.Missed));
        Assert.Equal(state.Missed, rig.Status.Current?.Missed);
        // The page has a list of its own, for the listener's changes while the page is made.
        Assert.NotSame(state.Missed, rig.Status.Current?.Missed);
        // A restart finds them, and since when they are missing.
        var again = await NewRig(node, rig.Settings).Listener.LoadAsync(CancellationToken.None);
        Assert.Equal(Texts(state.Missed), Texts(again.Missed));
        Assert.All(again.Missed, span => Assert.Equal(T0, span.Since));

        // One pause is enough for all of it.
        await Pause(rig, state, TimeSpan.FromSeconds(30));
        Assert.Equal(new long[] { 2_999, 3_000, 3_001, 5_500, 11_000 }, Found(rig));
        Assert.Empty(state.Missed);
        // Two spans, of 1,000 blocks and of 625, came by their headers, and from the first node the rest, in few questions.
        Assert.Equal(new[] { (6_001L, 6_100L), (6_901L, 7_000L), (2_501L, 2_600L), (3_101L, 3_125L) },
            new[] { 0, 9, 10, 16 }.Select(request => (node.AskedHeaders[request].From, node.AskedHeaders[request].To)));
        Assert.Equal(17, node.AskedHeaders.Count);
        Assert.Equal(new long[] { 6_777, 2_999, 3_000, 3_001 }, node.AskedReceipts);
        Assert.InRange(node.Asked.Count, 10, 20);
        // The first node may have dropped more than the logs: the time comes with the header.
        Assert.Equal(node.TimeOf(3_000), rig.Payments.Found.Single(paid => paid.BlockNumber == 3_000).BlockTime);
        Assert.Null(rig.Payments.Found.Single(paid => paid.BlockNumber == 5_500).BlockTime);
        // The next turn saves that they are read.
        await rig.Listener.TurnAsync(state, CancellationToken.None);
        Assert.Empty((await NewRig(node, rig.Settings).Listener.LoadAsync(CancellationToken.None)).Missed);
        Assert.Empty(rig.Status.Current?.Missed!);
    }

    [Fact]
    public async Task Reads_a_stretch_that_only_the_node_that_keeps_every_block_still_has()
    {
        var node = new Node { Newest = 15_006, KeepsFrom = 9_000 };
        var (rig, state) = await Behind(node, 1, 6_000, 8_999, 9_100, 14_990);
        await rig.Listener.TurnAsync(state, CancellationToken.None);
        Assert.Equal(new[] { "blocks 1 to 5000", "blocks 5001 to 10000" }, Texts(state.Missed));
        await Pause(rig, state, TimeSpan.FromSeconds(30));
        Assert.Equal(new long[] { 1, 6_000, 8_999, 9_100, 14_990 }, Found(rig));
        Assert.Empty(state.Missed);
        Assert.All(node.AskedHeaders, asked => Assert.InRange(asked.To - asked.From, 0, 99));
        Assert.InRange(node.AskedHeaders.Count, 90, 140);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Finds_the_one_block_without_lists_through_Nym_and_at_a_node_that_takes_none(bool throughNym)
    {
        var node = new Node { Newest = 12_006, Pruned = { 7_777 }, KeepsFrom = 20, TakesNoLists = !throughNym };
        var (rig, state) = await Behind(node, throughNym, 1, 19, 20, 7_776, 7_777, 7_778);
        await Work(rig, state, TimeSpan.FromMinutes(3));
        Assert.Equal(new long[] { 1, 19, 20, 7_776, 7_777, 7_778 }, Found(rig));
        Assert.Empty(state.Missed);
        var lists = node.AskedHeaders.Where(asked => asked.From != asked.To).ToList();
        // One in vain for each span narrow enough, on the way to the single blocks.
        Assert.InRange(lists.Count, throughNym ? 0 : 20, throughNym ? 0 : 40);
        Assert.Equal(Enumerable.Range(1, 19).Select(number => (long)number).Append(7_777), node.AskedHeaders.Except(lists).Select(asked => asked.From).Distinct().Order());
    }

    [Fact]
    public async Task Reads_new_blocks_every_few_seconds_while_the_node_that_keeps_every_block_is_silent()
    {
        var node = new Node { Newest = 60_006, Silent = true };
        var dropped = Enumerable.Range(1, 40).Select(number => number * 1_000L).ToArray();
        node.Pruned.UnionWith(dropped);
        var (rig, state) = await Behind(node, 4_000, 4_001, 39_999);
        await rig.Listener.TurnAsync(state, CancellationToken.None);
        for (var turn = 0; turn < 900; turn++)
        {
            var before = rig.Clock.Now;
            await Pause(rig, state, ZamaListener.Fast);
            Assert.Equal(before + ZamaListener.Fast, rig.Clock.Now);
            // Each turn finds the payment that became final since the last.
            node.Newest += 9;
            node.Logs[node.Newest - 6] = PaidLog(node.Newest - 6);
            Assert.Equal(ZamaListener.Fast, await rig.Listener.TurnAsync(state, CancellationToken.None));
            Assert.Equal(node.Newest - 6, rig.Payments.Found[^1].BlockNumber);
        }
        // For wider spans that one was not asked again before a minute had passed, once it had failed twice.
        var lists = node.AskedHeaders.Where(asked => asked.From != asked.To).Select(asked => asked.At).Skip(1).ToList();
        Assert.InRange(lists.Count, 2, 10);
        Assert.All(lists.Zip(lists.Skip(1)), two => Assert.True(two.Second - two.First >= TimeSpan.FromSeconds(80)));
        // Meanwhile the payments next to dropped blocks are found, and the dropped blocks were asked for in turn.
        Assert.Equal(new long[] { 4_001, 39_999 }, Found(rig).Take(2));
        Assert.Equal(dropped, state.Missed.Select(span => span.From));
        Assert.Equal(dropped, state.Missed.Select(span => span.To));
        var times = node.AskedHeaders.Where(asked => asked.From == asked.To).CountBy(asked => asked.From).ToDictionary();
        Assert.Equal(dropped, times.Keys.Order());
        Assert.InRange(times.Values.Min(), 3, 5);
        Assert.InRange(times.Values.Max(), 4, 6);
        // Which chain each node is on is asked every ten minutes: for the listener's turns, and for either node here.
        Assert.InRange(node.Methods.Count(method => method == "eth_chainId"), 16, 21);

        // It answers again: a few minutes later everything is read.
        node.Silent = false;
        await Work(rig, state, MissedBlocks.AwayPause + TimeSpan.FromMinutes(1));
        Assert.Empty(state.Missed);
        Assert.Equal(new long[] { 4_000, 4_001, 39_999 }, Found(rig).Take(3));
    }

    [Fact]
    public async Task Asks_for_a_block_that_no_node_gives_ever_less_often_and_for_a_new_one_at_once()
    {
        var node = new Node { Newest = 60_006, Pruned = { 1_000, 2_000 }, Withholds = _ => true };
        var (rig, state) = await Behind(node);
        state.NextBlock = 60_001;
        state.Missed.Add(One(1_000));
        await Work(rig, state, TimeSpan.FromSeconds(40));
        state.Missed.Add(One(2_000));
        await Work(rig, state, TimeSpan.FromHours(5));
        foreach (var block in new long[] { 1_000, 2_000 })
        {
            var times = node.AskedHeaders.Where(asked => asked.From == block).Select(asked => asked.At).ToList();
            Assert.Equal(new[] { 1, 2, 4, 8, 16, 32, 60, 60, 60 }, times.Zip(times.Skip(1), (one, next) => (int)(next - one).TotalMinutes));
        }
        Assert.InRange(node.AskedHeaders.First(asked => asked.From == 2_000).At - T0, TimeSpan.FromSeconds(40), TimeSpan.FromSeconds(45));
        Assert.Single(rig.Log.Lines, line => line.Contains("block 1000 may hold a payment and cannot be read now"));

        // Within the hour a node gives one of them, and its payment cannot be matched: from then on it is asked for every minute.
        node.Logs[1_000] = PaidLog(1_000);
        node.Withholds = block => block == 2_000;
        rig.Payments.Refused.Add(1_000);
        await Work(rig, state, TimeSpan.FromMinutes(61));
        node.AskedReceipts.Clear();
        await Work(rig, state, TimeSpan.FromMinutes(10));
        Assert.InRange(node.AskedReceipts.Count, 9, 10);
    }

    [Theory]
    [InlineData(1, true)]
    [InlineData(1, false)]
    [InlineData(200, true)]
    [InlineData(2_000, true)]
    [InlineData(2_000, false)]
    public async Task Asks_for_what_no_node_gives_every_few_minutes_while_one_of_them_does_not_answer(long size, bool isKeeperAway)
    {
        // One node does not answer, and the other says that it has none of these blocks.
        var node = new Node { Newest = 60_006, KeepsFrom = 10_000, Silent = isKeeperAway, Withholds = _ => true };
        node.RefusalStatus = isKeeperAway ? HttpStatusCode.OK : HttpStatusCode.ServiceUnavailable;
        var (rig, state) = await Behind(node, 101);
        state.NextBlock = 60_001;
        state.Missed.Add(new MissedSpan { From = 101, To = 100 + size });
        await Work(rig, state, TimeSpan.FromHours(2));
        var pauses = new List<TimeSpan>();
        for (var until = rig.Clock.Now + TimeSpan.FromHours(1); rig.Clock.Now < until;)
        {
            await Work(rig, state, TimeSpan.FromSeconds(1));
            pauses.Add(state.Missed[0].Pause);
        }
        Assert.Equal(new[] { TimeSpan.FromMinutes(5) }, pauses.Distinct());

        // It is back, and has them.
        node.KeepsFrom = 0;
        node.Silent = false;
        await Work(rig, state, TimeSpan.FromMinutes(6));
        Assert.Equal(new long[] { 101 }, Found(rig));
        Assert.Empty(state.Missed);
    }

    [Fact]
    public async Task Finds_where_the_blocks_end_that_a_node_has_dropped_and_reads_the_others_at_once()
    {
        // A node of the store's own, which keeps the newest blocks alone, and no other to ask.
        var node = new Node { Newest = 100_006, KeepsFrom = 37_300 };
        node.Withholds = block => block < node.KeepsFrom;
        var (rig, state) = await Behind(node, 20_000, 37_299, 37_300, 39_000, 90_000, 99_000);
        await rig.Listener.TurnAsync(state, CancellationToken.None);
        Assert.Equal(new long[] { 99_000 }, Found(rig));
        await Work(rig, state, TimeSpan.FromSeconds(40));
        // The newest first: as time passes, such a node drops more of the oldest.
        Assert.Equal(new long[] { 99_000, 90_000, 39_000, 37_300 }, rig.Payments.Found.Select(paid => paid.BlockNumber));
        // Few questions, though thousands of blocks are gone; and each of those is still asked for.
        Assert.InRange(node.Asked.Count + node.AskedHeaders.Count, 50, 200);
        Assert.InRange(state.Missed.Count, 8, 80);
        Assert.Equal(37_299, state.Missed.Sum(span => span.To - span.From + 1));
        Assert.Equal(37_299, state.Missed[^1].To);
        Assert.All(state.Missed, span => Assert.Equal(T0, span.Since));

        // The owner names a node that has them all, and starts the server again.
        node.KeepsFrom = 0;
        var restarted = NewRig(node, rig.Settings);
        restarted.Clock.Now = rig.Clock.Now;
        var again = await restarted.Listener.LoadAsync(CancellationToken.None);
        await Work(restarted, again, TimeSpan.FromMinutes(1));
        Assert.Equal(new long[] { 20_000, 37_299 }, Found(restarted));
        Assert.Empty(again.Missed);
    }

    [Theory]
    [InlineData(HttpStatusCode.OK)]
    [InlineData(HttpStatusCode.BadRequest)]
    public async Task Looks_at_more_than_one_block_before_it_takes_a_whole_span_for_dropped(HttpStatusCode refusal)
    {
        // The newest block of the span and the one the clock points at are dropped, and the others are not.
        var node = new Node { Newest = 12_006, Pruned = { 5_000, 1 + (T0 + MissedBlocks.Breath).ToUnixTimeMilliseconds() % 5_000 }, RefusalStatus = refusal };
        var (rig, state) = await Behind(node, 5_000);
        state.NextBlock = 12_001;
        state.Missed.Add(new MissedSpan { From = 1, To = 5_000 });
        await Work(rig, state, TimeSpan.FromSeconds(30));
        Assert.Equal(new long[] { 5_000 }, Found(rig));
        Assert.Empty(state.Missed);
        Assert.Equal(node.Pruned.OrderDescending(), node.AskedReceipts);
    }

    [Fact]
    public async Task Looks_at_other_blocks_each_time()
    {
        // No node has the ends of this span and its middle.
        var node = new Node { Newest = 12_006, Pruned = { 1, 2_501, 5_000 } };
        node.Withholds = node.Pruned.Contains;
        var (rig, state) = await Behind(node, 2, 2_500, 4_999);
        await Work(rig, state, TimeSpan.FromMinutes(1));
        Assert.Equal(new long[] { 2, 2_500, 4_999 }, Found(rig));
        Assert.Equal(new[] { "block 1", "block 2501", "block 5000" }, Texts(state.Missed));
    }

    [Fact]
    public async Task Asks_for_less_when_a_node_refuses_wide_spans_of_missed_blocks()
    {
        // The node that keeps every block is no help here.
        var node = new Node { Newest = 60_006, WidestSpan = 100, BlocksChainId = 56 };
        var (rig, state) = await Behind(node, 1, 4_999);
        state.NextBlock = 60_001;
        state.Missed.Add(new MissedSpan { From = 1, To = 5_000 });
        // It gives single blocks, so narrower spans will do: half as wide each time, without a pause.
        await Pause(rig, state, TimeSpan.FromMinutes(1));
        Assert.Equal(new long[] { 1, 4_999 }, Found(rig));
        Assert.Empty(state.Missed);
        Assert.Equal(63 * 2 + 64, node.Asked.Count);
        Assert.Empty(node.AskedHeaders);

        // A node out of reach is another matter: nothing is halved for that.
        node.Down = true;
        state.Missed.Add(new MissedSpan { From = 1, To = 5_000 });
        await Pause(rig, state, TimeSpan.FromHours(1));
        Assert.Equal(new[] { "blocks 1 to 5000" }, Texts(state.Missed));
    }

    [Fact]
    public async Task Passes_over_old_blocks_that_a_node_refuses_in_words_of_its_own()
    {
        var node = new Node { Newest = 12_006, KeepsFrom = 9_000, Refusal = """{"code":-32000,"message":"header not found"}""" };
        node.Withholds = block => block < node.KeepsFrom;
        var (rig, state) = await Behind(node, 8_500, 9_100, 11_990);
        Assert.Equal(ZamaListener.Fast, await rig.Listener.TurnAsync(state, CancellationToken.None));
        Assert.Equal(new[] { (7_001L, 12_000L), (12_000L, 12_000L) }, node.Asked);
        Assert.Equal(12_001, state.NextBlock);
        Assert.Equal(new[] { "blocks 1 to 5000", "blocks 5001 to 7000", "blocks 7001 to 12000" }, Texts(state.Missed));

        // It finds where the dropped blocks end, the newest payment first; and asks for those again.
        await Pause(rig, state, TimeSpan.FromSeconds(1));
        Assert.Equal(new long[] { 11_990 }, Found(rig));
        await Work(rig, state, TimeSpan.FromMinutes(1));
        Assert.Equal(new long[] { 9_100, 11_990 }, Found(rig));
        Assert.Equal(8_999, state.Missed.Sum(span => span.To - span.From + 1));
        Assert.Equal(8_999, state.Missed[^1].To);

        node.KeepsFrom = 0;
        await Work(rig, state, TimeSpan.FromHours(1));
        Assert.Equal(new long[] { 8_500, 9_100, 11_990 }, Found(rig));
        Assert.Empty(state.Missed);
    }

    [Fact]
    public async Task Asks_for_new_blocks_first_and_for_spans_before_single_blocks()
    {
        var node = new Node { Newest = 60_006 };
        var (rig, state) = await Behind(node);
        state.NextBlock = 60_001;
        static MissedSpan InVain(long from, TimeSpan pause, int due = 0, int size = 10) => new() { From = from, To = from + size - 1, Pause = pause, AskAt = T0.AddSeconds(-due) };
        // Of the old blocks asked for in vain before, one has its turn after three questions about others: in turn the one with
        // the shortest pause, and the one that is due the longest. Of the new ones, the last 5,000, it is always the latter.
        state.Missed.AddRange([InVain(1, MissedBlocks.FirstPause, due: 1), new MissedSpan { From = 11, To = 20 }, One(30), new MissedSpan { From = 40, To = 49 }, One(55),
            InVain(60, MissedBlocks.FirstPause, size: 1), InVain(70, MissedBlocks.LastPause, due: 3), InVain(80, MissedBlocks.LastPause, due: 2, size: 1), One(100), One(200), One(300),
            One(54_991), InVain(54_992, MissedBlocks.LastPause, due: 2), InVain(55_400, MissedBlocks.FirstPause, due: 1), InVain(55_500, MissedBlocks.FirstPause, due: 3),
            new MissedSpan { From = 55_300, To = 55_309 }]);
        await Pause(rig, state, TimeSpan.FromSeconds(10));
        Assert.Equal(new[] { (55_300L, 55_309L), (55_500L, 55_509L), (54_992L, 55_001L), (55_400L, 55_409L), (1L, 10L), (11L, 20L), (40L, 49L), (30L, 30L), (70L, 79L),
            (54_991L, 54_991L), (55L, 55L), (300L, 300L), (60L, 60L), (100L, 100L), (200L, 200L), (80L, 80L) }, node.Asked);

        // Among the new ones a single block waits for the spans each time, whichever of the four old ones comes next.
        for (var round = 0; round < 4; round++)
        {
            node.Asked.Clear();
            state.Missed.AddRange([One(400), One(55_100), new MissedSpan { From = 55_200, To = 55_209 }]);
            await Pause(rig, state, TimeSpan.FromSeconds(1));
            Assert.Equal(new[] { (55_200L, 55_209L), (55_100L, 55_100L), (400L, 400L) }, node.Asked);
        }

        // Without room no span can be halved, so that single blocks go before spans.
        node.Asked.Clear();
        state.Missed.AddRange([One(5), One(6), One(7)]);
        state.Missed.AddRange(Enumerable.Range(1, MissedBlocks.Most - 1).Select(number => new MissedSpan { From = number * 10L, To = number * 10L + 1 }));
        await Pause(rig, state, TimeSpan.FromSeconds(1.5));
        Assert.Equal(new long[] { 5, 7, 6 }, node.Asked.Take(3).Select(asked => asked.From));
        Assert.InRange(node.Asked.Count, 5, 7);
        Assert.All(node.Asked.Skip(3), asked => Assert.Equal(1, asked.To - asked.From));
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Asks_for_the_oldest_and_the_newest_of_the_old_blocks_in_turn_and_for_single_ones_between_spans(bool isKeeperSilent)
    {
        var node = new Node { Newest = 60_006, Silent = isKeeperSilent, Pruned = { 20, 100 } };
        var (rig, state) = await Behind(node);
        state.NextBlock = 60_001;
        state.Missed.AddRange(Enumerable.Range(1, 5).SelectMany(number => new[] { new MissedSpan { From = number * 20 - 10, To = number * 20 - 1 }, One(number * 20) }));
        await Pause(rig, state, TimeSpan.FromSeconds(50));
        // Once the node that keeps every block did not answer for two, the single blocks wait for the spans, a minute at most.
        Assert.Equal(isKeeperSilent ? new long[] { 10, 90, 20, 100, 30, 70, 50, 80, 40, 60 } : [10, 90, 20, 100, 30, 70, 40, 80, 50, 60], node.Asked.Select(asked => asked.From));
        Assert.All(node.Asked, asked => Assert.Equal(asked.From % 20 == 0 ? asked.From : asked.From + 9, asked.To));
    }

    [Fact]
    public async Task Asks_the_node_that_keeps_every_block_on_for_wide_spans_though_every_third_answer_does_not_come()
    {
        // The other node has none of these blocks. While that one rested, they would be halved down to twenty thousand.
        var node = new Node { Newest = 60_006, KeepsFrom = 50_000 };
        var paid = Enumerable.Range(1, 20).Select(number => number * 1_000L).ToArray();
        var (rig, state) = await Behind(node, paid);
        state.NextBlock = 60_001;
        MissedBlocks.Add(state.Missed, 1, 20_000, T0);
        for (var until = T0.AddHours(1); rig.Clock.Now < until && state.Missed.Count > 0;)
        {
            node.Silent = node.AskedHeaders.Count % 3 == 0;
            await Pause(rig, state, MissedBlocks.Breath);
        }
        Assert.Equal(paid, Found(rig));
        Assert.InRange(node.AskedHeaders.Count, 100, 1_000);
    }

    [Fact]
    public async Task Reads_block_by_block_from_a_node_that_never_answers_for_a_list()
    {
        // The other node has none of these blocks. Were this one asked for the headers of each half, it would take six hours.
        var node = new Node { Newest = 60_006, KeepsFrom = 50_000, HangsOnLists = true };
        var (rig, state) = await Behind(node, 700);
        state.NextBlock = 60_001;
        MissedBlocks.Add(state.Missed, 1, 1_000, T0);
        await Work(rig, state, TimeSpan.FromMinutes(45));
        Assert.Equal(new long[] { 700 }, Found(rig));
        Assert.Empty(state.Missed);
    }

    [Fact]
    public async Task Asks_the_node_that_keeps_every_block_on_for_wide_spans_though_single_blocks_fail_now_and_then()
    {
        var node = new Node { Newest = 60_006, KeepsFrom = 50_000 };
        var (rig, state) = await Behind(node);
        state.NextBlock = 60_001;
        for (var block = 1; block <= 20; block++)
        {
            node.Silent = block % 2 == 0;
            state.Missed.Add(One(block));
            await Pause(rig, state, TimeSpan.FromSeconds(21));
            state.Missed.Clear();
        }
        node.Silent = false;
        state.Missed.Add(new MissedSpan { From = 101, To = 200 });
        await Pause(rig, state, TimeSpan.FromSeconds(1));
        Assert.Equal((21, 101L, 200L), (node.AskedHeaders.Count, node.AskedHeaders[^1].From, node.AskedHeaders[^1].To));
        Assert.Empty(state.Missed);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Finds_the_first_payments_after_a_long_stop_began_within_seconds_and_the_others_one_by_one(bool throughNym)
    {
        // Two days off, a payment every quarter of an hour, and the first node has dropped the logs of them all.
        var node = new Node { Newest = 400_006 };
        var paid = Enumerable.Range(0, 197).Select(number => 300 + number * 2_000L).ToArray();
        node.Pruned.UnionWith(paid);
        var (rig, state) = await Behind(node, throughNym, paid);
        await rig.Listener.TurnAsync(state, CancellationToken.None);
        await Work(rig, state, TimeSpan.FromSeconds(throughNym ? 40 : 10));
        Assert.Contains(paid[0], Found(rig));
        Assert.Contains(paid[^1], Found(rig));
        // The others are not left until every span is read.
        await Work(rig, state, TimeSpan.FromMinutes(throughNym ? 5 : 0.5));
        Assert.InRange(Found(rig).Count(), 10, 150);
        Assert.Contains(state.Missed, span => span.To - span.From > 1_000);
        await Work(rig, state, TimeSpan.FromHours(1));
        Assert.Equal(paid, Found(rig));
    }

    [Fact]
    public async Task Takes_the_new_spans_in_turns_and_the_old_ones_after_them()
    {
        // The node that keeps every block is no help here.
        var node = new Node { Newest = 60_006, WidestSpan = 100, BlocksChainId = 56 };
        var (rig, state) = await Behind(node);
        state.NextBlock = 60_001;
        static MissedSpan Noted(long from, long to, int secondsAgo) => new() { From = from, To = to, AskAt = T0.AddSeconds(-secondsAgo) };
        state.Missed.AddRange([Noted(1, 10, 9), Noted(21, 30, 8), Noted(55_101, 55_300, 7), Noted(55_500, 55_509, 5), Noted(55_600, 55_609, 6)]);
        await Pause(rig, state, TimeSpan.FromSeconds(30));
        // The first is too wide for the node: its halves wait until the others had their turn.
        Assert.Equal(new[] { (55_101L, 55_300L), (55_600L, 55_609L), (55_500L, 55_509L), (55_201L, 55_300L), (55_101L, 55_200L), (1L, 10L), (21L, 30L) },
            node.Asked.Where(asked => asked.From != asked.To));
        Assert.Empty(state.Missed);
    }

    [Fact]
    public void Notes_blocks_in_spans_that_a_node_may_give_at_once()
    {
        var missed = new List<MissedSpan>();
        MissedBlocks.Add(missed, 10, 9, T0);
        Assert.Empty(missed);
        MissedBlocks.Add(missed, 1, 10_000, T0);
        MissedBlocks.Add(missed, 10_001, 10_001, T0);
        Assert.Equal(new[] { "blocks 1 to 5000", "blocks 5001 to 10000", "block 10001" }, Texts(missed));
        Assert.All(missed, span => Assert.Equal((T0, T0), (span.Since, span.AskAt)));

        // What there is no room for goes into the last span, which counts as new.
        missed.AddRange(Enumerable.Range(1, MissedBlocks.Most - 4).Select(number => One(20_000 + number)));
        MissedBlocks.Add(missed, 30_001, 50_000, T0);
        Assert.Equal((MissedBlocks.Most, "blocks 30001 to 50000"), (missed.Count, $"{missed[^1]}"));
        MissedBlocks.Add(missed, 50_001, 50_009, T0.AddDays(1));
        Assert.Equal((MissedBlocks.Most, "blocks 30001 to 50009", T0.AddDays(1), T0.AddDays(1)), (missed.Count, $"{missed[^1]}", missed[^1].Since, missed[^1].AskAt));
    }

    [Fact]
    public async Task Asks_again_for_the_newest_payment_as_soon_as_it_may_while_thousands_of_blocks_wait()
    {
        // A month of blocks, and a payment in the newest that cannot be matched at first.
        var node = new Node { Newest = 5_760_000 };
        var paid = node.Newest - 7;
        var (rig, state) = await Behind(node, paid);
        rig.Payments.Refused.Add(paid);
        state.NextBlock = node.Newest - 5;
        MissedBlocks.Add(state.Missed, 1, node.Newest - 6, T0);
        await Pause(rig, state, TimeSpan.FromSeconds(30));
        Assert.Empty(Found(rig));
        rig.Payments.Refused.Clear();
        await Work(rig, state, TimeSpan.FromSeconds(32));
        Assert.Equal(new[] { paid }, Found(rig));
        Assert.InRange(state.Missed.Count, 800, 1_150);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Asks_again_for_an_old_payment_after_a_minute_while_thousands_of_blocks_wait(bool isAtKeeper)
    {
        // A month of blocks, and a payment in the oldest: it cannot be matched at first, or the node that has it does not give it.
        var node = new Node { Newest = 5_760_000 };
        var (rig, state) = await Behind(node, 3_000);
        if (isAtKeeper)
        {
            node.Pruned.Add(3_000);
            node.Withholds = block => block == 3_000;
        }
        else
        {
            rig.Payments.Refused.Add(3_000);
        }
        state.NextBlock = node.Newest - 5;
        MissedBlocks.Add(state.Missed, 1, node.Newest - 6, T0);
        await Pause(rig, state, TimeSpan.FromSeconds(30));
        Assert.Empty(Found(rig));
        rig.Payments.Refused.Clear();
        node.Withholds = _ => false;
        await Work(rig, state, TimeSpan.FromSeconds(60));
        Assert.Equal(new long[] { 3_000 }, Found(rig));
        Assert.InRange(state.Missed.Count, 700, 1_000);
    }

    [Theory]
    [InlineData(false, 0, 2, 120, 360)]
    [InlineData(true, 0, 4, 3, 717)]
    [InlineData(true, 4, 4, 3, 701)]
    public async Task Spends_a_quarter_of_the_time_on_what_was_asked_for_in_vain_while_others_wait(bool isSilent, int unmatched, int minutes, int inVain, int others)
    {
        // The first node gives a month of blocks, a question every quarter of a second. Three hundred older ones no node gives:
        // the one that may have them says so at once, or does not answer for twenty seconds. New payments that cannot be
        // matched are asked for every minute, and change nothing about that.
        var node = new Node { Newest = 5_760_000, Silent = isSilent, Withholds = _ => true };
        long[] never = [.. Enumerable.Range(1, unmatched).Select(number => node.Newest - number * 100L)];
        var (rig, state) = await Behind(node, never);
        state.NextBlock = node.Newest - 5;
        rig.Payments.Refused.UnionWith(never);
        state.Missed.AddRange(never.Select(One));
        state.Missed.AddRange(Enumerable.Range(1, 300).Select(number => new MissedSpan { From = number, To = number, Pause = MissedBlocks.FirstPause, AskAt = T0 }));
        node.Pruned.UnionWith(state.Missed.Select(span => span.From).Where(block => block <= 300));
        MissedBlocks.Add(state.Missed, 5_001, node.Newest - 10_000, T0);
        await Pause(rig, state, TimeSpan.FromMinutes(minutes));
        Assert.InRange(node.Asked.Count(asked => asked.To <= 300), inVain, inVain + 1);
        Assert.InRange(node.Asked.Count(asked => asked.From > 300 && asked.To <= node.Newest - 10_000), others - 1, others + 1);
        Assert.InRange(node.Asked.Count(asked => never.Contains(asked.To)), unmatched * minutes, unmatched * (minutes + 1));
    }

    [Fact]
    public async Task Finds_a_block_given_late_though_hundreds_of_payments_can_never_be_matched()
    {
        // These are asked for every minute, for a month, and take all the time there is.
        var never = Enumerable.Range(1, 300).Select(number => (long)number).ToArray();
        var node = new Node { Newest = 60_006, Pruned = { 1_000 }, Withholds = _ => true };
        var (rig, state) = await Behind(node, [.. never, 1_000]);
        state.NextBlock = 60_001;
        rig.Payments.Refused.UnionWith(never);
        state.Missed.AddRange([.. never.Select(One), One(1_000)]);
        await Work(rig, state, TimeSpan.FromMinutes(10));
        Assert.Empty(Found(rig));
        node.Withholds = _ => false;
        await Work(rig, state, TimeSpan.FromMinutes(12));
        Assert.Equal(new long[] { 1_000 }, Found(rig));
        Assert.Equal(300, state.Missed.Count);
    }

    [Fact]
    public async Task Takes_a_breath_before_each_question_when_every_node_refuses_at_once()
    {
        var node = new Node { Newest = 60_006, Down = true };
        var (rig, state) = await Behind(node);
        state.Missed.AddRange(Enumerable.Range(1, 1_000).Select(number => One(number)));
        await Pause(rig, state, TimeSpan.FromSeconds(30));
        Assert.InRange(state.Missed.Count(span => span.Pause > TimeSpan.Zero), 100, 120);
    }

    [Fact]
    public async Task Takes_no_block_from_a_node_on_another_chain()
    {
        var node = new Node { Newest = 12_006, BlocksChainId = 56, Pruned = { 3_000 } };
        var (rig, state) = await Behind(node, 3_000);
        await Work(rig, state, TimeSpan.FromSeconds(30));
        Assert.Empty(node.AskedHeaders);
        Assert.Equal(new[] { "block 3000" }, Texts(state.Missed));

        node.BlocksChainId = 97;
        await Work(rig, state, TimeSpan.FromMinutes(1));
        Assert.Equal(new long[] { 3_000 }, Found(rig));
        Assert.Empty(state.Missed);

        // Nor from the first one, should that change; the other one is still right.
        rig.Clock.Now += ZamaListener.CheckChainEvery;
        node.ChainId = 56;
        node.Asked.Clear();
        state.Missed.Add(new MissedSpan { From = 1, To = 100 });
        await Pause(rig, state, TimeSpan.FromSeconds(30));
        Assert.Empty(node.Asked);
        Assert.Equal((1L, 100L), (node.AskedHeaders[^1].From, node.AskedHeaders[^1].To));
        Assert.Empty(state.Missed);
    }

    [Fact]
    public async Task Asks_again_only_for_the_blocks_whose_payments_cannot_be_matched()
    {
        var node = new Node { Newest = 12_006, Pruned = { 3_000, 4_000 } };
        var (rig, state) = await Behind(node, 2_999, 3_000, 3_001, 4_000);
        rig.Payments.Refused.Add(3_000);
        await Work(rig, state, TimeSpan.FromSeconds(30));
        Assert.Equal(new long[] { 2_999, 3_001, 4_000 }, Found(rig));
        Assert.Equal(new[] { "block 3000" }, Texts(state.Missed));
        rig.Payments.Refused.Clear();
        await Work(rig, state, TimeSpan.FromMinutes(1));
        Assert.Equal(new long[] { 2_999, 3_000, 3_001, 4_000 }, Found(rig));
        Assert.Empty(state.Missed);

        // The same with a span that the first node gives. What is left of it is as old as the span.
        foreach (var block in new long[] { 1_000, 2_000, 2_100 })
            node.Logs[block] = PaidLog(block);
        rig.Payments.Refused.UnionWith([1_000, 2_000]);
        state.Missed.Add(new MissedSpan { From = 1, To = 2_500, Since = T0.AddDays(-1) });
        await Work(rig, state, TimeSpan.FromSeconds(30));
        Assert.Contains(2_100, Found(rig));
        Assert.Equal(new[] { "block 1000", "block 2000" }, Texts((await NewRig(node, rig.Settings).Listener.LoadAsync(CancellationToken.None)).Missed));
        Assert.All(state.Missed, span => Assert.Equal(T0.AddDays(-1), span.Since));
        // They are asked for every minute, for BTCPay may take the payments in at any time; in vain, there is nothing to save.
        node.Asked.Clear();
        var writes = rig.Settings.Writes;
        await Work(rig, state, TimeSpan.FromMinutes(20));
        Assert.Equal(writes, rig.Settings.Writes);
        Assert.All(new long[] { 1_000, 2_000 }, block => Assert.InRange(node.Asked.Count(asked => asked == (block, block)), 18, 20));
        Assert.DoesNotContain((1L, 2_500L), node.Asked);
        Assert.Single(rig.Log.Lines, line => line.Contains("block 2000 may hold a payment and cannot be read now") && line.EndsWith("(The database is out of reach.)"));
    }

    [Fact]
    public async Task Asks_for_payments_that_could_not_be_matched_before_blocks_that_may_hold_none()
    {
        var node = new Node { Newest = 60_006 };
        var (rig, state) = await Behind(node, 1_500, 1_600);
        state.NextBlock = 60_001;
        rig.Payments.Refused.UnionWith([1_500, 1_600]);
        state.Missed.Add(new MissedSpan { From = 1_001, To = 2_500 });
        state.Missed.AddRange(Enumerable.Range(1, 100).SelectMany(number => new[] { One(number), One(3_000 + number) }));
        await Pause(rig, state, TimeSpan.FromSeconds(10));
        // The span, one of its two payments, three of the other blocks, and the second payment.
        Assert.Equal((1_001L, 2_500L), node.Asked[0]);
        Assert.Equal(new[] { 1, 5 }, new[] { node.Asked.IndexOf((1_500, 1_500)), node.Asked.IndexOf((1_600, 1_600)) }.Order());
    }

    [Fact]
    public async Task Leaves_a_span_whole_whose_payments_cannot_be_matched_while_there_is_no_room()
    {
        var node = new Node { Newest = 60_006 };
        var (rig, state) = await Behind(node, 110, 120, 130);
        state.NextBlock = 60_001;
        rig.Payments.Refused.UnionWith([110, 130]);
        state.Missed.Add(new MissedSpan { From = 101, To = 200 });
        state.Missed.AddRange(Enumerable.Range(1, MissedBlocks.Most - 1).Select(number => new MissedSpan { From = 1_000 + number, To = 1_000 + number, AskAt = T0.AddDays(1) }));
        await Pause(rig, state, TimeSpan.FromSeconds(30));
        Assert.Equal(new long[] { 120 }, Found(rig));
        Assert.Equal((MissedBlocks.Most, "blocks 101 to 200"), (state.Missed.Count, $"{state.Missed[0]}"));
        Assert.Equal((101L, 200L), Assert.Single(node.Asked));

        state.Missed.RemoveAt(1);
        await Pause(rig, state, TimeSpan.FromSeconds(31));
        await Pause(rig, state, TimeSpan.FromSeconds(1));
        Assert.Equal(new[] { "block 110", "block 130", "block 1002" }, Texts(state.Missed.Take(3)));
    }

    [Fact]
    public async Task Asks_for_the_missed_blocks_at_rest_too_and_after_a_restart_at_once()
    {
        var (rig, state) = await Rested();
        rig.Node.Pruned.UnionWith([9_100, 9_200]);
        rig.Node.Withholds = _ => true;
        rig.Node.Logs[9_100] = PaidLog(9_100);
        state.Missed.AddRange([One(9_100), One(9_200)]);
        await rig.Settings.UpdateSetting(state, ZamaListener.StateKey);
        rig.Node.Methods.Clear();
        await Work(rig, state, TimeSpan.FromMinutes(20));
        Assert.True(state.Resting);
        Assert.Equal(new[] { "block 9100", "block 9200" }, Texts(rig.Status.Current?.Missed));
        // At once, and after one, three, seven and fifteen minutes; and the listener itself asks for nothing.
        Assert.Equal(new[] { 5, 5 }, rig.Node.AskedHeaders.CountBy(asked => asked.From).Select(asked => asked.Value));
        Assert.DoesNotContain("eth_blockNumber", rig.Node.Methods);

        // The server starts again, and the node has them.
        rig.Node.Withholds = _ => false;
        var restarted = NewRig(rig.Node, rig.Settings);
        restarted.Clock.Now = rig.Clock.Now;
        var again = await restarted.Listener.LoadAsync(CancellationToken.None);
        await Work(restarted, again, TimeSpan.FromSeconds(20));
        Assert.Equal(new long[] { 9_100 }, Found(restarted));
        Assert.True(again.Resting);
        Assert.Empty(restarted.Status.Current?.Missed!);
        Assert.Empty((await NewRig(rig.Node, rig.Settings).Listener.LoadAsync(CancellationToken.None)).Missed);

        // A payment found that way, whose amount is not decrypted yet, ends the rest.
        again.Pending.Add(Waiting());
        Assert.NotEqual(ZamaListener.Rest, await restarted.Listener.TurnAsync(again, CancellationToken.None));
        Assert.False(again.Resting);
    }

    [Fact]
    public async Task Saves_once_that_missed_blocks_are_read_even_if_they_held_nothing()
    {
        var (rig, state) = await Rested();
        state.Missed.Add(One(9_100));
        await rig.Settings.UpdateSetting(state, ZamaListener.StateKey);
        var writes = rig.Settings.Writes;
        await Work(rig, state, TimeSpan.FromMinutes(1));
        Assert.Empty((await NewRig(rig.Node, rig.Settings).Listener.LoadAsync(CancellationToken.None)).Missed);
        Assert.Equal(writes + 1, rig.Settings.Writes);
    }

    [Fact]
    public async Task Gives_a_block_up_after_a_month_in_which_no_node_gave_it_and_says_so()
    {
        var node = new Node { Newest = 60_006, KeepsFrom = 9_300, Withholds = _ => true };
        var (rig, state) = await Behind(node);
        state.NextBlock = 60_001;
        var month = ZamaListener.GiveUpAfter;
        state.Missed.AddRange([new MissedSpan { From = 9_000, To = 9_199, Since = T0 - month }, new MissedSpan { From = 9_200, To = 9_201, Since = T0 - month + TimeSpan.FromHours(27) }]);
        // Not before a day is over: the server may have been off for all that time, and no node was asked.
        await Work(rig, state, TimeSpan.FromMinutes(5));
        rig.Clock.Now = T0 + TimeSpan.FromHours(24);
        await rig.Listener.TurnAsync(state, CancellationToken.None);
        Assert.Equal(2, state.Missed.Count);
        await Work(rig, state, TimeSpan.FromMinutes(5));
        Assert.Equal(new[] { "blocks 9200 to 9201" }, Texts(state.Missed));
        Assert.Single(rig.Log.Lines, line => line.StartsWith("Zama: given up") && line.Contains("blocks 9000 to 9199,"));
        Assert.Equal(new[] { "blocks 9200 to 9201" }, Texts((await NewRig(node, rig.Settings).Listener.LoadAsync(CancellationToken.None)).Missed));
        // The other one when its month is over.
        await Work(rig, state, TimeSpan.FromMinutes(170));
        Assert.Single(state.Missed);
        await Work(rig, state, TimeSpan.FromMinutes(10));
        Assert.Empty(state.Missed);

        // It does so at rest, too.
        (rig, state) = await Rested();
        rig.Node.Pruned.Add(9_100);
        rig.Node.Withholds = _ => true;
        state.Missed.Add(new MissedSpan { From = 9_100, To = 9_100, Since = rig.Clock.Now - month });
        await Work(rig, state, ZamaListener.TryAtLeast - TimeSpan.FromMinutes(1));
        Assert.Single(state.Missed);
        await Work(rig, state, TimeSpan.FromMinutes(2));
        Assert.Empty(state.Missed);
        Assert.True(state.Resting);
        Assert.Empty((await NewRig(rig.Node, rig.Settings).Listener.LoadAsync(CancellationToken.None)).Missed);
    }

    [Fact]
    public async Task Counts_the_month_across_restarts_and_after_each_tries_for_a_day_at_least()
    {
        // No node gives the block, and the helper no amount.
        var node = new Node { Newest = 10_000, Pruned = { 9_100 }, Withholds = _ => true };
        var stored = new FakeSettings();
        async Task<(Rig, ZamaListenerState)> Start(TimeSpan at)
        {
            var rig = NewRig(node, stored);
            rig.Clock.Now = T0 + at;
            rig.Payments.Decrypt = _ => Fails(HelperFailureKind.RetryLater, "The relayer is busy.");
            return (rig, await rig.Listener.LoadAsync(CancellationToken.None));
        }

        var (rig, state) = await Start(TimeSpan.Zero);
        state.Pending.Add(Waiting());
        await Work(rig, state, TimeSpan.FromMinutes(2));
        Assert.NotNull(Assert.Single(state.Pending).FailsSince);
        Assert.NotNull(Assert.Single(state.Missed).FailsSince);
        // Two days later both are tried for more than a day, and not given up.
        (rig, state) = await Start(TimeSpan.FromDays(2));
        await Work(rig, state, TimeSpan.FromHours(30));
        Assert.Equal((1, 1), (state.Pending.Count, state.Missed.Count));
        // When the month is over, they are again, for a day.
        (rig, state) = await Start(ZamaListener.GiveUpAfter + TimeSpan.FromHours(1));
        await Work(rig, state, ZamaListener.TryAtLeast - TimeSpan.FromMinutes(1));
        Assert.Equal((1, 1), (state.Pending.Count, state.Missed.Count));
        await Work(rig, state, TimeSpan.FromHours(2));
        Assert.Equal((0, 0), (state.Pending.Count, state.Missed.Count));
    }

    [Fact]
    public async Task Leaves_the_others_as_they_are_when_the_answer_comes_for_a_span_just_given_up()
    {
        var node = new Node { Newest = 60_006, Pruned = { 9_100, 20_000 } };
        node.Withholds = node.Pruned.Contains;
        var (rig, state) = await Behind(node);
        state.NextBlock = 60_001;
        // The month of this span is over while it is asked for once more. A node has some of its blocks again.
        state.Missed.AddRange([new MissedSpan { From = 9_000, To = 9_200, Since = T0 - ZamaListener.GiveUpAfter, FailsSince = T0 - ZamaListener.TryAtLeast },
            new MissedSpan { From = 20_000, To = 20_000, Since = T0, Pause = MissedBlocks.LastPause, AskAt = T0 + MissedBlocks.LastPause }]);
        await Pause(rig, state, TimeSpan.FromSeconds(0.1));
        await rig.Listener.TurnAsync(state, CancellationToken.None);
        Assert.Equal(new[] { "block 20000" }, Texts(state.Missed));
        await Pause(rig, state, TimeSpan.FromSeconds(10));
        Assert.NotEmpty(node.AskedHeaders);
        Assert.Equal(new[] { "block 20000" }, Texts(state.Missed));
    }

    [Fact]
    public async Task Stops_for_nothing_and_forgets_nothing_when_too_much_is_missing()
    {
        var node = new Node { Newest = 60_006, WidestSpan = 10_000, Pruned = { 60_000, 60_050 }, Withholds = block => block != 30_000 };
        var (rig, state) = await Behind(node, 10, 30_000, 45_000, 59_900, 60_000, 60_050, 60_060);
        state.NextBlock = 59_901;
        state.Missed.AddRange(Enumerable.Range(1, MissedBlocks.Most).Select(number => One(number * 10L)));
        node.Pruned.UnionWith(state.Missed.Select(span => span.From));
        // The last block of the list is asked for just now. Its answer comes when a wider span has taken its place, and
        // that one stays.
        foreach (var span in state.Missed.SkipLast(1))
            span.AskAt = T0 + TimeSpan.FromMinutes(1);
        await Pause(rig, state, TimeSpan.FromSeconds(0.1));
        // A dropped block, and there is no room for it: the last span of the list takes it in.
        await rig.Listener.TurnAsync(state, CancellationToken.None);
        Assert.Equal(60_001, state.NextBlock);
        Assert.Equal((MissedBlocks.Most, "blocks 30000 to 60000"), (state.Missed.Count, $"{state.Missed[^1]}"));
        node.Newest = 60_056;
        await rig.Listener.TurnAsync(state, CancellationToken.None);
        Assert.Equal((MissedBlocks.Most, "blocks 30000 to 60050"), (state.Missed.Count, $"{state.Missed[^1]}"));
        // New blocks are read as ever.
        node.Newest = 60_066;
        await rig.Listener.TurnAsync(state, CancellationToken.None);
        Assert.Equal(new long[] { 60_060 }, Found(rig));

        // The single blocks are to make room: until then the wide span is asked for less often, at last every five minutes,
        // and is not halved.
        node.AskedHeaders.Clear();
        node.Asked.Clear();
        await Work(rig, state, TimeSpan.FromMinutes(20));
        Assert.InRange(node.AskedHeaders.Count, 3_600, 4_800);
        Assert.InRange(node.Asked.Count(asked => asked == (30_000, 60_050)), 4, 6);
        Assert.Equal((MissedBlocks.Most, "blocks 30000 to 60050", MissedBlocks.AwayPause), (state.Missed.Count, $"{state.Missed[^1]}", state.Missed[^1].Pause));

        // The node has them again: everything is read, the last span's payments too.
        node.Withholds = _ => false;
        await Work(rig, state, TimeSpan.FromHours(3));
        Assert.Equal(new long[] { 10, 30_000, 45_000, 59_900, 60_000, 60_050, 60_060 }, Found(rig).Distinct());
        Assert.Empty(state.Missed);
    }

    [Fact]
    public async Task Waits_until_its_next_turn_whatever_goes_wrong_before()
    {
        var (rig, state) = await Behind(new Node { Newest = 60_006, Down = true });
        state.Missed.Add(One(3_000));
        rig.Log.FailsAt = "block 3000 may hold a payment";
        await Assert.ThrowsAsync<InvalidOperationException>(() => Pause(rig, state, TimeSpan.FromSeconds(30)));
        Assert.Equal(T0 + TimeSpan.FromSeconds(30), rig.Clock.Now);
    }

    [Fact]
    public async Task Goes_on_by_itself_after_a_failed_turn_until_it_is_stopped()
    {
        var stored = new FakeSettings();
        await stored.UpdateSetting(new ZamaListenerState { ChainId = 97, Checkout = Checkout, NextBlock = 9_000, WatchUntil = T0.AddDays(1), Missed = [One(3_000), One(8_000)] },
            ZamaListener.StateKey);
        // A node that gives no logs, not even the newest block's.
        var rig = NewRig(new Node { WidestSpan = 0, Withholds = _ => true }, stored);
        rig.Node.Logs[3_000] = PaidLog(3_000);
        rig.Node.Pruned.UnionWith([3_000, 8_000]);

        // The loop runs in the thread that moves the clock, once it waits for it.
        void Until(Func<ZamaListenerStatus, bool> isSo)
        {
            for (var tries = 0; rig.Status.Current is not { } current || !isSo(current); tries++)
            {
                Assert.True(tries < 10_000, $"{rig.Status.Current}");
                if (!rig.Clock.Ring())
                    Thread.Sleep(1);
            }
        }

        await rig.Listener.StartAsync(CancellationToken.None);
        Until(_ => rig.Clock.Now > T0.AddHours(1));
        Assert.Equal("eth_getLogs: block range too wide", rig.Status.Current?.Problem);
        Assert.Equal(new[] { "block 3000", "block 8000" }, Texts(rig.Status.Current?.Missed));
        // While its turns fail, of the blocks passed over the listener asks for the new ones alone, and in each second pause,
        // for it may be the node that fails.
        Assert.DoesNotContain((3_000L, 3_000L), rig.Node.Asked);
        Assert.InRange(rig.Node.AskedHeaders.Count(asked => asked.From == 8_000), 28, 33);
        Assert.DoesNotContain(rig.Node.AskedHeaders, asked => asked.From != 8_000);
        // Its tries are a minute apart; and a quarter of that once an invoice is open.
        var turns = rig.Node.Methods.Count(method => method == "eth_blockNumber");
        Assert.InRange(turns, 60, 66);
        // Each time it asks anew which chain the node is on, for another one may answer there now; besides, both nodes are
        // asked that every ten minutes.
        Assert.InRange(rig.Node.Methods.Count(method => method == "eth_chainId"), turns + 10, turns + 16);
        rig.Watch.Extend(T0.AddHours(10), T0.AddHours(10));
        Until(_ => rig.Clock.Now > T0.AddHours(2));
        Assert.InRange(rig.Node.Methods.Count(method => method == "eth_blockNumber") - turns, 236, 242);

        // An error that nobody foresaw, between two turns, does not end it either.
        rig.Log.FailsAt = "block 3000 may hold a payment and cannot be read now";
        rig.Node.WidestSpan = long.MaxValue;
        Until(status => status.Problem is "The disk is full.");
        rig.Node.Withholds = _ => false;
        Until(status => status is { NodeOk: true, Missed.Count: 0 });
        Assert.Equal(new long[] { 3_000 }, Found(rig));
        await rig.Listener.StopAsync(CancellationToken.None);
        // Being stopped is no failure.
        Assert.Null(rig.Status.Current?.Problem);
        var calls = rig.Node.Methods.Count;
        while (rig.Clock.Ring())
        {
        }
        Assert.Equal(calls, rig.Node.Methods.Count);
    }
}
