using BTCPayServer.Plugins.Zama.Evm;
using Microsoft.Extensions.Logging;
using Newtonsoft.Json;

namespace BTCPayServer.Plugins.Zama.Services;

/// <summary>
/// Blocks that the listener passed over, both ends included, because the node did not give all of their logs, or because a
/// payment there could not be matched to its invoice.
/// </summary>
public sealed class MissedSpan
{
    public long From { get; init; }
    public long To { get; init; }
    /// <summary>When the listener passed over them.</summary>
    public DateTimeOffset Since { get; init; }

    /// <summary>The pause after the last question in vain. Not saved: after a start every span is asked for at once.</summary>
    [JsonIgnore]
    public TimeSpan Pause { get; set; }
    /// <summary>When its turn comes: at once, or at the end of that pause.</summary>
    [JsonIgnore]
    public DateTimeOffset AskAt { get; set; }
    /// <summary>When it was first asked for in vain since the server's start.</summary>
    [JsonIgnore]
    public DateTimeOffset? FailsSince { get; set; }

    public override string ToString() => From == To ? $"block {From}" : $"blocks {From} to {To}";
}

/// <summary>
/// Reads the blocks that the listener passed over, beside it, so that no new payment waits for an old one. What the node
/// refuses, mostly because it has dropped the logs of some of the blocks, comes from the node that keeps every block, by
/// their headers. One question is under way at a time: between its turns the listener takes the answer and has the next
/// one asked. What no node gives is asked for again after a minute, then ever less often, at last every hour, or every
/// five minutes if a node did not answer; what a node gave and BTCPay could not take in, every minute. The old ones among
/// these get a quarter of the time while other old blocks wait.
/// </summary>
sealed class MissedBlocks(ZamaSettings settings, EvmRpcClient rpc, TimeProvider clock, ILogger logger)
{
    /// <summary>
    /// The most spans kept apart: with so many, none is taken apart until some are read. Thirty days are not half as many
    /// when they are noted.
    /// </summary>
    internal const int Most = 3_000;
    /// <summary>
    /// The most blocks read by their headers in one question: ten requests, a second or so. Through Nym, where each header
    /// would be a request of a second, small questions lead to the one block sooner.
    /// </summary>
    internal const long ByHeaders = 10 * EvmRpcClient.MostCalls;
    internal static readonly TimeSpan FirstPause = TimeSpan.FromMinutes(1);
    internal static readonly TimeSpan LastPause = TimeSpan.FromHours(1);
    /// <summary>
    /// The longest pause after a question that a node did not answer, and for a span whose halves find no room in the list:
    /// either may change at any time.
    /// </summary>
    internal static readonly TimeSpan AwayPause = TimeSpan.FromMinutes(5);
    /// <summary>Before each question to the first node: a public one takes about five calls a second, and the listener needs some.</summary>
    internal static readonly TimeSpan Breath = TimeSpan.FromMilliseconds(250);

    /// <summary>When the chain's node was last seen on the right chain, and the one that keeps every block.</summary>
    DateTimeOffset nodeCheckedAt, keeperCheckedAt;
    /// <summary>
    /// The node that keeps every block failed twice in a row, or for ten spans in a row. Until then it is asked for single
    /// blocks alone, and old ones not asked for before wait for the wider spans, since the other node still gives most of
    /// these, half by half. Three times as long as it took to fail, so that nothing waits long for one that is silent. After
    /// one failure it is asked on, for that may be chance.
    /// </summary>
    DateTimeOffset keeperRestsUntil;
    bool hasKeeperFailed;
    /// <summary>The spans it failed for in a row: it may hang on each list of headers, and give single blocks all the same.</summary>
    int spansFailed;
    /// <summary>
    /// Until then the other old blocks go before those that were asked for in vain, and after it one of these goes first.
    /// Three times as long as the last question about one of them took: most failed by chance and are there the next time,
    /// and those that no node gives take no more than a quarter of the time.
    /// </summary>
    DateTimeOffset othersFirstUntil;
    /// <summary>Whether the next of these is the one that is due the longest, or else the one with the shortest pause.</summary>
    bool isForLongestDue;
    MissedSpan? asked;
    /// <summary>When the question under way began.</summary>
    DateTimeOffset begunAt;
    /// <summary>Which of four questions about the other old blocks comes next.</summary>
    int turn;

    /// <summary>The question under way, or its answer until <see cref="StepAsync"/> takes it: null asks for a narrower span.</summary>
    public Task<IReadOnlyList<RpcLog>?>? Question { get; private set; }

    /// <summary>Takes note of blocks that the listener passes over, in spans such as a public node gives at once.</summary>
    public static void Add(List<MissedSpan> missed, long from, long to, DateTimeOffset now)
    {
        for (; from <= to; from += ZamaListener.MaxSpan)
        {
            if (missed.Count >= Most)
            {
                // All that is left goes into the last span, for the listener stops for nothing. Blocks between the two are
                // read once more, which does no harm.
                missed[^1] = new MissedSpan { From = missed[^1].From, To = to, Since = now, AskAt = now };
                return;
            }
            missed.Add(new MissedSpan { From = from, To = Math.Min(to, from + ZamaListener.MaxSpan - 1), Since = now, AskAt = now });
        }
    }

    /// <summary>
    /// Takes the answer to the last question, if it is there, and has the next one asked. <paramref name="handOver"/> gets
    /// the logs of blocks that were given, which then leave <paramref name="missed"/>, but for those it returns with a problem;
    /// whether there were any. From the block <paramref name="newFrom"/> on, a customer may still wait for a payment. If the
    /// listener's last turn failed, the node or the database may be out of reach: <paramref name="hasFailed"/> leaves the
    /// other blocks for later, and does not take it for the fault of these that they are not read.
    /// </summary>
    public async Task<bool> StepAsync(List<MissedSpan> missed, long newFrom, bool hasFailed,
        Func<IReadOnlyList<RpcLog>, Task<IReadOnlyDictionary<long, Exception>>> handOver, CancellationToken cancellationToken)
    {
        if (Question is { IsCompleted: false })
            return false;
        var wasInVain = asked?.Pause > TimeSpan.Zero && asked.To < newFrom;
        var isRead = asked is not null && Question is not null && await TakeAsync(asked, hasFailed, Question, missed, handOver, cancellationToken);
        var now = clock.GetUtcNow();
        if (wasInVain)
        {
            othersFirstUntil = now + 3 * (now - begunAt);
            isForLongestDue = !isForLongestDue;
        }
        // New blocks first. Of these and of the old ones, those never asked for in vain, so that what no node gives holds up
        // nothing; but old ones asked for in vain get a quarter of the time: in turn the one with the shortest pause, which
        // most likely failed by chance, and the one that is due the longest.
        // Of those never asked for in vain, spans before single blocks, for the nodes still give most of them. But a full
        // list needs the blocks out of the way, and of the old ones a single block goes first at two of four questions: it
        // may hold a payment, which would wait for every span. Then the new ones take turns, and so do those asked for in
        // vain. Of the old ones it is the oldest and the newest in turn: most payments missed in a stop were made soon after
        // it began, and a node that keeps its last blocks alone drops the oldest of them all the while.
        var isFull = missed.Count >= Most;
        var isForBlocks = turn >= 2 && now >= keeperRestsUntil;
        asked = missed.Where(span => span.AskAt <= now && (span.To >= newFrom || !hasFailed)).MinBy(span =>
        {
            var isOld = span.To < newFrom;
            var isInVain = span.Pause > TimeSpan.Zero;
            return (isOld, isInVain == (!isOld || now < othersFirstUntil), !isOld || isForLongestDue ? default : span.Pause,
                !isInVain && (span.From == span.To) != (isFull || (isOld && isForBlocks)),
                !isOld || isInVain ? span.AskAt : default, isOld && turn % 2 == 0 ? span.From : -span.From);
        });
        begunAt = now;
        if (asked?.To < newFrom && asked.Pause == TimeSpan.Zero)
            turn = (turn + 1) % 4;
        Question = asked is null ? null : AskAsync(asked.From, asked.To, cancellationToken);
        return isRead;
    }

    async Task<bool> TakeAsync(MissedSpan span, bool hasFailed, Task<IReadOnlyList<RpcLog>?> answer, List<MissedSpan> missed,
        Func<IReadOnlyList<RpcLog>, Task<IReadOnlyDictionary<long, Exception>>> handOver, CancellationToken cancellationToken)
    {
        var pause = hasFailed ? FirstPause : span.Pause * 2;
        try
        {
            if (await answer is not { } logs)
            {
                var middle = span.From + (span.To - span.From + 1) / 2;
                if (!Narrow(span, missed, [(span.From, middle - 1), (middle, span.To)]))
                    PutOff(span, pause);
                return false;
            }
            pause = FirstPause;
            var unmatched = await handOver(logs);
            if (unmatched.Count > 0)
            {
                // Only the blocks with those payments are read again: at once, and then every minute.
                if (span.From < span.To && Narrow(span, missed, [.. unmatched.Keys.Select(block => (block, block))], FirstPause))
                    return true;
                PutOff(span, pause, unmatched.Values.First());
                return false;
            }
        }
        catch (Exception ex) when (!cancellationToken.IsCancellationRequested)
        {
            // Whatever went wrong delays these blocks and no others.
            PutOff(span, pause, ex);
            return false;
        }
        if (span.Pause > TimeSpan.Zero)
            logger.LogInformation("Zama: read now, after an attempt in vain: {Blocks}", span);
        missed.Remove(span);
        return true;
    }

    void PutOff(MissedSpan span, TimeSpan pause, Exception? problem = null)
    {
        if (span.FailsSince is null)
            logger.LogWarning(problem, "Zama: {Blocks} may hold a payment and cannot be read now; the listener reads on, and asks again later", span);
        var now = clock.GetUtcNow();
        span.FailsSince ??= now;
        // No problem: the list has no room for its halves.
        var longest = problem is null or RpcException { IsAway: true } ? AwayPause : LastPause;
        span.Pause = pause < FirstPause ? FirstPause : pause < longest ? pause : longest;
        span.AskAt = now + span.Pause;
    }

    /// <summary>Puts parts of a span in its place, each to be asked for at once; false if the list is too full for that.</summary>
    bool Narrow(MissedSpan span, List<MissedSpan> missed, (long From, long To)[] parts, TimeSpan pause = default)
    {
        if (missed.Count >= Most)
            return false;
        var at = missed.IndexOf(span);
        if (at < 0)
            return true; // Given up meanwhile, or part of a wider span.
        missed.RemoveAt(at);
        missed.InsertRange(at, parts.Select(part => new MissedSpan { From = part.From, To = part.To, Since = span.Since, Pause = pause, AskAt = clock.GetUtcNow() }));
        return true;
    }

    /// <summary>
    /// The logs of these blocks, from either node. Null if they are too many for that, or not all of them are given, but one
    /// is. It fails as the first node did, unless one did not answer: that one may have them.
    /// </summary>
    async Task<IReadOnlyList<RpcLog>?> AskAsync(long from, long to, CancellationToken cancellationToken)
    {
        Exception problem;
        void Note(Exception ex) => problem = ex is RpcException { IsAway: true } ? ex : problem;
        try
        {
            return await FromNodeAsync(from, to, cancellationToken);
        }
        catch (Exception ex) when (!cancellationToken.IsCancellationRequested)
        {
            problem = ex;
        }
        var size = to - from + 1;
        if (size == 1 || (size <= ByHeaders && !settings.ThroughNym && clock.GetUtcNow() >= keeperRestsUntil))
        {
            try
            {
                return await FromKeeperAsync(from, to, cancellationToken);
            }
            catch (Exception ex) when (!cancellationToken.IsCancellationRequested)
            {
                Note(ex);
            }
        }
        if (size == 1)
            throw problem;
        // Halving would go on for days if both nodes had dropped every block before some height, or were out of reach. So it
        // begins only if one of them gives the newest of these blocks, or one of two others, which change with the clock.
        var some = clock.GetUtcNow().ToUnixTimeMilliseconds();
        long[] three = [to, from + some % size, from + (some + size / 2) % size];
        foreach (var ask in new[] { FromNodeAsync, FromKeeperAsync })
        {
            foreach (var block in three)
            {
                try
                {
                    await ask(block, block, cancellationToken);
                    return null;
                }
                catch (Exception ex) when (!cancellationToken.IsCancellationRequested)
                {
                    Note(ex);
                }
            }
        }
        throw problem;
    }

    async Task<IReadOnlyList<RpcLog>> FromNodeAsync(long from, long to, CancellationToken cancellationToken)
    {
        await Task.Delay(Breath, clock, cancellationToken);
        nodeCheckedAt = await CheckChainAsync(nodeCheckedAt, false, cancellationToken);
        return await rpc.GetLogsAsync(settings.Checkout, InvoicePaid.Topic, from, to, cancellationToken);
    }

    async Task<IReadOnlyList<RpcLog>> FromKeeperAsync(long from, long to, CancellationToken cancellationToken)
    {
        var askedAt = clock.GetUtcNow();
        try
        {
            keeperCheckedAt = await CheckChainAsync(keeperCheckedAt, true, cancellationToken);
            var logs = await rpc.GetLogsByHeadersAsync(settings.Checkout, InvoicePaid.Topic, from, to, cancellationToken);
            hasKeeperFailed = false;
            spansFailed = from < to ? 0 : spansFailed;
            return logs;
        }
        catch when (!cancellationToken.IsCancellationRequested)
        {
            spansFailed += from < to ? 1 : 0;
            if (hasKeeperFailed || spansFailed >= 10)
                keeperRestsUntil = clock.GetUtcNow() + 3 * (clock.GetUtcNow() - askedAt);
            hasKeeperFailed = true;
            throw;
        }
    }

    async Task<DateTimeOffset> CheckChainAsync(DateTimeOffset checkedAt, bool isKeeper, CancellationToken cancellationToken)
    {
        var now = clock.GetUtcNow();
        if (now - checkedAt < ZamaListener.CheckChainEvery)
            return checkedAt;
        var chainId = await rpc.ChainIdAsync(cancellationToken, isKeeper);
        return chainId == settings.ChainId ? now : throw new InvalidOperationException($"The node is on chain {chainId}, not on {settings.ChainId}.");
    }

    /// <summary>Gives up what could not be read in thirty days; whether there was any.</summary>
    public bool GiveUp(List<MissedSpan> missed)
    {
        var now = clock.GetUtcNow();
        return missed.RemoveAll(span =>
        {
            if (now - span.Since <= ZamaListener.GiveUpAfter || now - (span.FailsSince ?? now) < ZamaListener.TryAtLeast)
                return false;
            logger.LogWarning("Zama: given up after a month in which they could not be read: {Blocks}, which may hold a payment", span);
            return true;
        }) > 0;
    }
}
