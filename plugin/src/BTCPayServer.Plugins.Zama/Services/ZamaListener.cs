using System.Numerics;
using BTCPayServer.Abstractions.Contracts;
using BTCPayServer.Plugins.Zama.Evm;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;

namespace BTCPayServer.Plugins.Zama.Services;

/// <summary>Where the listener is, kept in BTCPay's settings table so that a restart goes on from there.</summary>
public sealed class ZamaListenerState
{
    public long ChainId { get; set; }
    public string Checkout { get; set; } = "";
    /// <summary>The first block not read yet; 0 until the first read.</summary>
    public long NextBlock { get; set; }
    /// <summary>
    /// Whether the listener rests: no invoice can be paid any more, and every block made before the last deadline is
    /// read. It goes on from <see cref="NextBlock"/>, or from shortly before the wake, when an invoice wakes it.
    /// </summary>
    public bool Resting { get; set; }
    /// <summary>
    /// When an invoice woke the listener, or when it started for the first time, until it next reads the chain: a payment
    /// can come from then on, so the blocks since then are read even if the node was out of reach at that time.
    /// </summary>
    public DateTimeOffset? WokenAt { get; set; }
    /// <summary>The latest monitoring deadline of an invoice that offered cUSDC.</summary>
    public DateTimeOffset WatchUntil { get; set; }
    /// <summary>When the listener last stood at the newest final block, every block before it read or passed over.</summary>
    public DateTimeOffset CaughtUpAt { get; set; }
    public List<PendingPayment> Pending { get; set; } = [];
    /// <summary>The blocks passed over that <see cref="MissedBlocks"/> has not read yet, in the chain's order.</summary>
    public List<MissedSpan> Missed { get; set; } = [];
}

/// <summary>An invoice that offers cUSDC: when it was made, its expiry, and its monitoring deadline.</summary>
public readonly record struct OfferedInvoice(DateTimeOffset Created, DateTimeOffset Expiration, DateTimeOffset MonitoringExpiration);

/// <summary>What the listener does with the payments it finds; <see cref="ZamaPaymentRecorder"/> in BTCPay.</summary>
public interface IZamaPayments
{
    /// <summary>
    /// Every open invoice that offers cUSDC, and every one made since <paramref name="since"/>, open or not: when BTCPay
    /// starts, it closes those that expired while it was off.
    /// </summary>
    Task<IReadOnlyList<OfferedInvoice>> InvoicesAsync(DateTimeOffset since, CancellationToken cancellationToken);

    /// <summary>Adds a payment that counts for an invoice, and is new, to those that wait for their decryption.</summary>
    Task MatchAsync(InvoicePaid paid, List<PendingPayment> pending, CancellationToken cancellationToken);

    /// <summary>The amounts of some payments to one merchant, in token units, by their handles.</summary>
    Task<IReadOnlyDictionary<string, BigInteger>> DecryptAsync(IReadOnlyList<PendingPayment> waiting, CancellationToken cancellationToken);

    /// <summary>
    /// Has BTCPay store a payment of so many units, unless it did so before, and look at the invoice. Returns once nothing
    /// is left to do for the payment.
    /// </summary>
    Task RecordAsync(PendingPayment paid, BigInteger units);
}

/// <summary>
/// Reads the checkout contract's InvoicePaid logs while any invoice that offered cUSDC can still be paid, and hands
/// what it finds to <see cref="IZamaPayments"/>. It stays <see cref="ZamaSettings.Confirmations"/> blocks behind the
/// newest, so what it records is final, and reads nothing from a node on another chain. Once every invoice is past
/// its monitoring deadline and every block made before that deadline is read (by the chain's clock, so a node that
/// lags cannot end the reading early), nothing on chain can count any more, and the listener rests without calling the
/// node until an invoice offers cUSDC again; then it reads on from where it stopped, or from shortly before the wake.
/// Nothing holds it up: when it is far behind, it reads the newest blocks and passes over the others, as it does those
/// that the node does not give at once, or whose payment BTCPay cannot match to an invoice now. <see cref="MissedBlocks"/>
/// reads them beside it, as <see cref="Decryptions"/> has the amounts decrypted.
/// </summary>
public sealed class ZamaListener(
    ZamaSettings settings,
    EvmRpcClient rpc,
    ZamaWatch watch,
    ZamaStatus status,
    IZamaPayments payments,
    ISettingsRepository settingsRepository,
    TimeProvider clock,
    ILogger<ZamaListener> logger) : IHostedService
{
    internal const string StateKey = "Zama.Listener";
    /// <summary>
    /// Blocks per eth_getLogs request at most, and the most that a turn reads: about 40 minutes of BNB Smart Chain. Public
    /// nodes refuse much wider spans.
    /// </summary>
    internal const long MaxSpan = 5_000;
    /// <summary>The first step back when the listener looks for where to read on after a wake: about seven minutes of blocks.</summary>
    internal const long ResumeBlocks = 1_000;
    /// <summary>More blocks than are made in a second, where a node does not tell their time: BNB Smart Chain makes a little over two.</summary>
    internal const long BlocksPerSecond = 5;
    /// <summary>
    /// How long past the last deadline, by the server's clock, before the listener checks whether it may rest; it rests
    /// once the chain's own clock is past the deadline too. Also the margin for the clocks after a wake.
    /// </summary>
    internal static readonly TimeSpan RestAfter = TimeSpan.FromMinutes(10);
    internal static readonly TimeSpan Rest = TimeSpan.FromSeconds(10);
    /// <summary>Between reads while an invoice can be paid on time: a payment shows within seconds.</summary>
    internal static readonly TimeSpan Fast = TimeSpan.FromSeconds(4);
    /// <summary>Between reads while only late payments can come.</summary>
    internal static readonly TimeSpan Slow = TimeSpan.FromSeconds(30);
    static readonly TimeSpan HotMargin = TimeSpan.FromMinutes(5);
    internal static readonly TimeSpan CheckChainEvery = TimeSpan.FromMinutes(10);
    /// <summary>How long it tries for blocks that no node gives, and for payments that cannot be recorded.</summary>
    internal static readonly TimeSpan GiveUpAfter = TimeSpan.FromDays(30);
    /// <summary>
    /// How long it tries at least after the first failure since the server's start, even for what was found a month ago: the
    /// server may have been off since, its helper may not be up yet, and a delegation that lapsed takes someone to renew it.
    /// </summary>
    internal static readonly TimeSpan TryAtLeast = TimeSpan.FromDays(1);
    static readonly TimeSpan SaveEvery = TimeSpan.FromSeconds(30);
    static readonly TimeSpan MaxBackoff = TimeSpan.FromMinutes(1);

    readonly MissedBlocks missed = new(settings, rpc, clock, logger);
    readonly Decryptions decryptions = new(payments, clock, logger);
    CancellationTokenSource? cts;
    Task loop = Task.CompletedTask;
    /// <summary>Whether passed-over blocks were read since the last turn: the next one saves the state.</summary>
    bool hasReadMissed;
    DateTimeOffset chainCheckedAt = DateTimeOffset.MinValue;
    DateTimeOffset savedAt = DateTimeOffset.MinValue;

    public Task StartAsync(CancellationToken cancellationToken)
    {
        if (settings.Problem is not null)
        {
            logger.LogWarning("Zama: {Problem}", settings.Problem);
            status.Set(new ZamaListenerStatus(clock.GetUtcNow(), false, null, null, 0, settings.Problem));
            return Task.CompletedTask;
        }
        cts = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        loop = Task.Run(() => Loop(cts.Token), CancellationToken.None);
        return Task.CompletedTask;
    }

    public async Task StopAsync(CancellationToken cancellationToken)
    {
        if (cts is null)
            return;
        await cts.CancelAsync();
        try
        {
            await loop.WaitAsync(cancellationToken);
        }
        catch (OperationCanceledException)
        {
        }
    }

    async Task Loop(CancellationToken token)
    {
        ZamaListenerState? state = null;
        var delay = TimeSpan.Zero;
        var failures = 0;
        while (!token.IsCancellationRequested)
        {
            try
            {
                await PauseAsync(state, delay, failures > 0, token);
                state ??= await LoadAsync(token);
                delay = await TurnAsync(state, token);
                failures = 0;
            }
            catch (Exception ex) when (!token.IsCancellationRequested)
            {
                failures++;
                delay = Backoff(failures, IsHot(clock.GetUtcNow()));
                logger.LogWarning(ex, "Zama: the listener's turn failed; trying again in {Seconds} s", delay.TotalSeconds);
                status.Set(new ZamaListenerStatus(clock.GetUtcNow(), false, null, state?.NextBlock > 0 ? state.NextBlock - 1 : null, state?.Pending.Count ?? 0,
                    ex.Message, Missed: [.. state?.Missed ?? []]));
                chainCheckedAt = DateTimeOffset.MinValue;
            }
            catch (Exception)
            {
                break;
            }
        }
        await decryptions.EndAsync();
    }

    /// <summary>
    /// The time until the next turn, in which the passed-over blocks of <paramref name="state"/> are read, if there is one,
    /// one question after another. A question that is not answered by then stays under way during the turn.
    /// </summary>
    internal async Task PauseAsync(ZamaListenerState? state, TimeSpan delay, bool hasFailed, CancellationToken cancellationToken)
    {
        var pause = Task.Delay(delay, clock, cancellationToken);
        try
        {
            if (state is null)
                return;
            do
                hasReadMissed |= await missed.StepAsync(state.Missed, state.NextBlock - MaxSpan, hasFailed, logs => HandleAsync(state, logs, cancellationToken), cancellationToken);
            while (missed.Question is { } question && await Task.WhenAny(pause, question) == question);
        }
        finally
        {
            // Whatever goes wrong, the next turn comes no sooner.
            await pause;
        }
    }

    /// <summary>5 s after a first failure, doubling up to a minute, or to 15 s while an invoice can be paid on time.</summary>
    internal static TimeSpan Backoff(int failures, bool isHot) =>
        TimeSpan.FromSeconds(Math.Min(5 << Math.Min(failures - 1, 4), isHot ? 15 : MaxBackoff.TotalSeconds));

    bool IsHot(DateTimeOffset now) => now <= watch.Hot + HotMargin;

    /// <summary>The saved state, and the watch it needs: its own deadline and those of BTCPay's invoices.</summary>
    internal async Task<ZamaListenerState> LoadAsync(CancellationToken cancellationToken)
    {
        var now = clock.GetUtcNow();
        var state = await settingsRepository.GetSettingAsync<ZamaListenerState>(StateKey);
        if (state is null || state.ChainId != settings.ChainId || !string.Equals(state.Checkout, settings.Checkout, StringComparison.OrdinalIgnoreCase))
        {
            if (state is not null)
                logger.LogWarning("Zama: the chain or the checkout contract changed; reading starts anew, and {Count} payment(s) waiting for decryption on the old one are dropped",
                    state.Pending.Count);
            state = new ZamaListenerState { ChainId = settings.ChainId, Checkout = settings.Checkout, CaughtUpAt = now };
        }
        watch.Extend(DateTimeOffset.UnixEpoch, state.WatchUntil);
        // An invoice made just before the server stopped may be unknown to the state. The day more is for one that offered
        // cUSDC only when its customer chose it.
        var since = state.CaughtUpAt == default ? now : state.CaughtUpAt - TimeSpan.FromDays(1);
        var invoices = (await payments.InvoicesAsync(since, cancellationToken)).OrderBy(invoice => invoice.Created).ToList();
        if (state.NextBlock <= 0 && state.WokenAt is null)
        {
            // Saved, for the node may stay out of reach longer than the server runs.
            state.WokenAt = invoices.Select(invoice => invoice.Created).Append(now).Min();
            await SaveAsync(state, now);
        }
        foreach (var invoice in invoices)
        {
            watch.Extend(invoice.Expiration, invoice.MonitoringExpiration);
            if (state.Resting && watch.Until > state.WatchUntil)
            {
                // The first one that never woke the listener: it may have been paid while the server was down.
                state.Resting = false;
                state.WokenAt = invoice.Created;
            }
        }
        return state;
    }

    /// <summary>One look at the chain; returns how long to wait before the next.</summary>
    internal async Task<TimeSpan> TurnAsync(ZamaListenerState state, CancellationToken cancellationToken)
    {
        var now = clock.GetUtcNow();
        // Set when something changed that a restart must find: the turn's end saves the state then.
        var mustSave = hasReadMissed;
        hasReadMissed = false;
        mustSave |= decryptions.Step(state.Pending, cancellationToken);
        mustSave |= missed.GiveUp(state.Missed);
        if (watch.Until > state.WatchUntil)
        {
            state.WatchUntil = watch.Until;
            mustSave = true;
        }
        var mayRest = state.Pending.Count == 0 && now > state.WatchUntil && state.CaughtUpAt - state.WatchUntil > RestAfter;
        if (state.Resting && !mayRest)
        {
            // An invoice woke it: a payment can come from now on, whenever the node answers next. Or one found in blocks
            // passed over waits for its decryption.
            state.Resting = false;
            state.WokenAt = now;
            mustSave = true;
        }
        if (mustSave)
        {
            // Saved before the node is called, and even if it fails: after a restart a new deadline is all that recalls
            // an expired invoice that still takes late payments, and the wake when a payment could first come.
            await SaveAsync(state, now);
        }

        if (mayRest && (state.Resting || await ReadPastDeadlineAsync(state, cancellationToken)))
        {
            if (!state.Resting)
            {
                state.Resting = true;
                state.WokenAt = null;
                logger.LogInformation("Zama: no invoice offering cUSDC is open, and every block made before the last deadline is read; the listener rests");
                await SaveAsync(state, now);
            }
            status.Set(new ZamaListenerStatus(now, true, null, null, 0, null, Resting: true, Missed: [.. state.Missed]));
            return Rest;
        }

        if (now - chainCheckedAt >= CheckChainEvery)
        {
            var chainId = await rpc.ChainIdAsync(cancellationToken);
            if (chainId != settings.ChainId)
            {
                var problem = $"The chain's node ({settings.NodeName}) is on chain {chainId}, not on {settings.NetworkName} ({settings.ChainId}); nothing is read from it.";
                status.Set(new ZamaListenerStatus(now, false, null, null, state.Pending.Count, problem, Missed: [.. state.Missed]));
                return MaxBackoff;
            }
            chainCheckedAt = now;
        }
        var newest = await rpc.BlockNumberAsync(cancellationToken);
        var safe = newest - settings.Confirmations;
        if (state.WokenAt is { } wokenAt)
        {
            state.NextBlock = await WakeStartAsync(state, safe, now, wokenAt - RestAfter, cancellationToken);
            state.WokenAt = null;
            logger.LogInformation("Zama: the listener is awake and reads on from block {Block}", state.NextBlock);
            mustSave = true;
        }

        if (safe - state.NextBlock >= MaxSpan)
        {
            PassOver(state, state.NextBlock, safe - MaxSpan, "the last look at the chain was long ago");
            state.NextBlock = safe - MaxSpan + 1;
        }
        var hasRead = state.NextBlock <= safe;
        if (hasRead)
        {
            try
            {
                mustSave |= await ReadAsync(state, state.NextBlock, safe, cancellationToken);
            }
            catch (RpcException ex)
            {
                // The node has dropped some of these blocks, takes no span so wide, or failed just now. New payments do not
                // wait for that, if it gives the newest block; or else it is in trouble, and the turn fails.
                if (!ex.ReceiptsDropped)
                    await rpc.GetLogsAsync(settings.Checkout, InvoicePaid.Topic, safe, safe, cancellationToken);
                PassOver(state, state.NextBlock, safe, "the node does not give them at once", ex);
            }
            state.NextBlock = safe + 1;
        }
        state.CaughtUpAt = now;

        if (mustSave || (hasRead && now - savedAt >= SaveEvery))
            await SaveAsync(state, now);
        status.Set(new ZamaListenerStatus(now, true, newest, state.NextBlock - 1, state.Pending.Count,
            state.Pending.Select(p => p.LastProblem).FirstOrDefault(p => p is not null), Missed: [.. state.Missed]));
        return IsHot(now) ? Fast : Slow;
    }

    /// <summary>Leaves blocks to <see cref="MissedBlocks"/>, if there are any from the one to the other.</summary>
    void PassOver(ZamaListenerState state, long from, long to, string why, Exception? problem = null)
    {
        if (from > to)
            return;
        logger.LogInformation(problem, "Zama: blocks {From} to {To} are read beside the new ones: {Why}", from, to, why);
        MissedBlocks.Add(state.Missed, from, to, clock.GetUtcNow());
    }

    /// <summary>Hands the payments in a span of blocks to BTCPay; whether there were any.</summary>
    async Task<bool> ReadAsync(ZamaListenerState state, long from, long to, CancellationToken cancellationToken)
    {
        var logs = await rpc.GetLogsAsync(settings.Checkout, InvoicePaid.Topic, from, to, cancellationToken);
        foreach (var (block, problem) in await HandleAsync(state, logs, cancellationToken))
            PassOver(state, block, block, "a payment there cannot be matched to its invoice now", problem);
        return logs.Count > 0;
    }

    /// <summary>
    /// Has the payments among these logs matched to their invoices, and decrypted. One that cannot be matched now holds up no
    /// other: returned are the blocks of such payments, which must be read again, each with the problem.
    /// </summary>
    async Task<IReadOnlyDictionary<long, Exception>> HandleAsync(ZamaListenerState state, IReadOnlyList<RpcLog> logs, CancellationToken cancellationToken)
    {
        var unmatched = new SortedDictionary<long, Exception>();
        var found = logs.Select(log => InvoicePaid.TryDecode(log, settings.Checkout)).OfType<InvoicePaid>().ToList();
        foreach (var paid in found)
        {
            try
            {
                await payments.MatchAsync(paid, state.Pending, cancellationToken);
            }
            catch (Exception ex) when (!cancellationToken.IsCancellationRequested)
            {
                unmatched[paid.BlockNumber] = ex;
            }
        }
        if (found.Count > 0)
            decryptions.Step(state.Pending, cancellationToken);
        return unmatched;
    }

    /// <summary>
    /// Whether the last block read was made after the last deadline, by the chain's clock: then every block in which a
    /// payment could still count is read, even if the node lagged behind the server's clock. Not if the node no longer has
    /// that block: then the reading goes on.
    /// </summary>
    async Task<bool> ReadPastDeadlineAsync(ZamaListenerState state, CancellationToken cancellationToken) =>
        state.NextBlock > 0 && await rpc.TryBlockTimeAsync(state.NextBlock - 1, cancellationToken) > state.WatchUntil;

    /// <summary>
    /// Where to read on after a rest, or at the first start: a block made before <paramref name="before"/>, found by stepping
    /// back from the newest final block in doubling steps, and never before where the listener rested. Only a few headers are
    /// read when the wake is recent. If the node does not give one of them (it may drop its oldest blocks, or fail just then),
    /// the reading starts at the step before, and the blocks that may have been made since <paramref name="before"/> until
    /// there are passed over.
    /// </summary>
    async Task<long> WakeStartAsync(ZamaListenerState state, long safe, DateTimeOffset now, DateTimeOffset before, CancellationToken cancellationToken)
    {
        var start = safe + 1;
        for (var back = ResumeBlocks; ; back *= 2)
        {
            var block = safe + 1 - back;
            if (block <= state.NextBlock)
                return state.NextBlock;
            var time = await rpc.TryBlockTimeAsync(block, cancellationToken);
            if (time is null)
            {
                PassOver(state, Math.Max(state.NextBlock, start - BlocksPerSecond * (long)(now - before).TotalSeconds), start - 1,
                    $"the node does not give block {block}");
                return start;
            }
            if (time < before)
                return block;
            start = block;
        }
    }

    async Task SaveAsync(ZamaListenerState state, DateTimeOffset now)
    {
        await settingsRepository.UpdateSetting(state, StateKey);
        savedAt = now;
    }
}
