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
    /// <summary>The first block not read yet; 0 before the first read.</summary>
    public long NextBlock { get; set; }
    /// <summary>
    /// Whether the listener rests: no invoice can be paid any more, and every block made before the last deadline is
    /// read. It goes on from <see cref="NextBlock"/>, or from shortly before the wake, when an invoice wakes it.
    /// </summary>
    public bool Resting { get; set; }
    /// <summary>
    /// When an invoice woke the listener, until it next reads the chain: a payment can come from then on, so the blocks
    /// since then are read even if the node was out of reach at the wake.
    /// </summary>
    public DateTimeOffset? WokenAt { get; set; }
    /// <summary>The latest monitoring deadline of an invoice that offered cUSDC.</summary>
    public DateTimeOffset WatchUntil { get; set; }
    /// <summary>When the listener last stood at the newest final block, every block before it read.</summary>
    public DateTimeOffset CaughtUpAt { get; set; }
    public List<PendingPayment> Pending { get; set; } = [];
    /// <summary>
    /// Blocks that may hold a payment and whose receipts the node no longer has. The listener passes over them, so that
    /// they hold up no other payment, and asks for them again now and then.
    /// </summary>
    public List<long> Dropped { get; set; } = [];
}

/// <summary>What the listener does with the payments it finds; <see cref="ZamaPaymentRecorder"/> in BTCPay.</summary>
public interface IZamaPayments
{
    /// <summary>The expiry and monitoring deadline of every open invoice that offers cUSDC.</summary>
    Task<IReadOnlyList<(DateTimeOffset Expiration, DateTimeOffset MonitoringExpiration)>> OpenInvoicesAsync(CancellationToken cancellationToken);

    Task HandleAsync(IEnumerable<InvoicePaid> found, List<PendingPayment> pending, CancellationToken cancellationToken);

    Task DecryptAndRecordAsync(List<PendingPayment> pending, CancellationToken cancellationToken);
}

/// <summary>
/// Reads the checkout contract's InvoicePaid logs while any invoice that offered cUSDC can still be paid, and hands
/// what it finds to <see cref="IZamaPayments"/>. It stays <see cref="ZamaSettings.Confirmations"/> blocks behind the
/// newest, so what it records is final, and reads nothing from a node on another chain. Once every invoice is past
/// its monitoring deadline and every block made before that deadline is read (by the chain's clock, so a node that
/// lags cannot end the reading early), nothing on chain can count any more, and the listener rests without calling the
/// node until an invoice offers cUSDC again; then it reads on from where it stopped, or from shortly before the wake.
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
    /// <summary>Blocks per eth_getLogs request at most: about 40 minutes of BNB Smart Chain. Public nodes refuse much wider spans.</summary>
    internal const long MaxSpan = 5_000;
    const long MinSpan = 200;
    /// <summary>The most dropped blocks kept, the newest: far more than any node leaves behind in a store's days offline.</summary>
    internal const int MaxDropped = 100;
    /// <summary>How long a dropped block is asked for, in blocks: about thirty days of BNB Smart Chain.</summary>
    internal const long KeepDropped = 5_760_000;
    /// <summary>
    /// Where the listener starts the first time, with nothing saved: about seven minutes of blocks before the newest
    /// final one. Also its first step back when it looks for where to read on after a wake.
    /// </summary>
    internal const long ResumeBlocks = 1_000;
    /// <summary>
    /// How long past the last deadline, by the server's clock, before the listener checks whether it may rest; it rests
    /// once the chain's own clock is past the deadline too. Also the margin for the clocks after a wake.
    /// </summary>
    internal static readonly TimeSpan RestAfter = TimeSpan.FromMinutes(10);
    internal static readonly TimeSpan Rest = TimeSpan.FromSeconds(10);
    /// <summary>Between reads while an invoice can be paid on time: a payment shows within seconds.</summary>
    internal static readonly TimeSpan Fast = TimeSpan.FromSeconds(4);
    /// <summary>Between reads while only late payments can come, and between tries of a decryption.</summary>
    internal static readonly TimeSpan Slow = TimeSpan.FromSeconds(30);
    static readonly TimeSpan HotMargin = TimeSpan.FromMinutes(5);
    static readonly TimeSpan CheckChainEvery = TimeSpan.FromMinutes(10);
    /// <summary>Between tries of the dropped blocks: a public node is a pool, and some of its nodes keep more than others.</summary>
    internal static readonly TimeSpan AskAgainEvery = TimeSpan.FromHours(1);
    static readonly TimeSpan SaveEvery = TimeSpan.FromSeconds(30);
    static readonly TimeSpan MaxBackoff = TimeSpan.FromMinutes(1);

    CancellationTokenSource? cts;
    Task loop = Task.CompletedTask;
    long span = MaxSpan;
    /// <summary>The last block of the span that the node last refused for a dropped block in it; past it, spans are wide again.</summary>
    long refusedTo = long.MaxValue;
    DateTimeOffset chainCheckedAt = DateTimeOffset.MinValue;
    DateTimeOffset pendingTriedAt = DateTimeOffset.MinValue;
    DateTimeOffset droppedTriedAt = DateTimeOffset.MinValue;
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
        var failures = 0;
        while (!token.IsCancellationRequested)
        {
            TimeSpan delay;
            try
            {
                state ??= await LoadAsync(token);
                delay = await TurnAsync(state, token);
                failures = 0;
            }
            catch (OperationCanceledException) when (token.IsCancellationRequested)
            {
                break;
            }
            catch (Exception ex)
            {
                failures++;
                delay = Backoff(failures);
                logger.LogWarning(ex, "Zama: the listener's turn failed; trying again in {Seconds} s", delay.TotalSeconds);
                status.Set(new ZamaListenerStatus(clock.GetUtcNow(), false, null, state?.NextBlock > 0 ? state.NextBlock - 1 : null, state?.Pending.Count ?? 0,
                    ex.Message));
                chainCheckedAt = DateTimeOffset.MinValue;
            }
            try
            {
                await Task.Delay(delay, clock, token);
            }
            catch (OperationCanceledException)
            {
                break;
            }
        }
    }

    /// <summary>5 s after a first failure, doubling up to a minute.</summary>
    internal static TimeSpan Backoff(int failures) =>
        failures >= 5 ? MaxBackoff : TimeSpan.FromSeconds(5 << (failures - 1));

    /// <summary>The saved state, and the watch it needs: its own deadline and those of BTCPay's open invoices.</summary>
    internal async Task<ZamaListenerState> LoadAsync(CancellationToken cancellationToken)
    {
        var state = await settingsRepository.GetSettingAsync<ZamaListenerState>(StateKey);
        if (state is null || state.ChainId != settings.ChainId || !string.Equals(state.Checkout, settings.Checkout, StringComparison.OrdinalIgnoreCase))
        {
            if (state is not null)
                logger.LogWarning("Zama: the chain or the checkout contract changed; reading starts anew, and {Count} payment(s) waiting for decryption on the old one are dropped",
                    state.Pending.Count);
            state = new ZamaListenerState { ChainId = settings.ChainId, Checkout = settings.Checkout };
        }
        watch.Extend(DateTimeOffset.UnixEpoch, state.WatchUntil);
        foreach (var (expiration, monitoringExpiration) in await payments.OpenInvoicesAsync(cancellationToken))
            watch.Extend(expiration, monitoringExpiration);
        if (state.Resting && watch.Until > state.WatchUntil)
        {
            // An invoice made just before the server stopped, which never woke the listener: it may have been paid
            // while the server was down, so the listener reads on from where it rested.
            state.Resting = false;
            state.WokenAt = state.CaughtUpAt;
        }
        return state;
    }

    /// <summary>One look at the chain; returns how long to wait before the next.</summary>
    internal async Task<TimeSpan> TurnAsync(ZamaListenerState state, CancellationToken cancellationToken)
    {
        var now = clock.GetUtcNow();
        // Set when the turn changed something a restart must find: the turn's end saves the state then.
        var mustSave = false;
        if (watch.Until > state.WatchUntil)
        {
            state.WatchUntil = watch.Until;
            mustSave = true;
        }
        // Dropped blocks are asked for first: at a start, perhaps with a node that has them, and then once an hour.
        var mustAskAgain = state.Dropped.Count > 0 && now - droppedTriedAt >= AskAgainEvery;
        var mayRest = state.Pending.Count == 0 && !mustAskAgain && now > state.WatchUntil && state.CaughtUpAt - state.WatchUntil > RestAfter;
        if (state.Resting && !mayRest)
        {
            // An invoice woke it, or a dropped block: a payment can come from now on, whenever the node answers next.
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
            status.Set(new ZamaListenerStatus(now, true, null, null, 0, null, Resting: true, Dropped: [.. state.Dropped]));
            return Rest;
        }

        if (now - chainCheckedAt >= CheckChainEvery)
        {
            var chainId = await rpc.ChainIdAsync(cancellationToken);
            if (chainId != settings.ChainId)
            {
                var problem = $"The chain's node ({settings.NodeName}) is on chain {chainId}, not on {settings.NetworkName} ({settings.ChainId}); nothing is read from it.";
                status.Set(new ZamaListenerStatus(now, false, null, null, state.Pending.Count, problem));
                return MaxBackoff;
            }
            chainCheckedAt = now;
        }
        var newest = await rpc.BlockNumberAsync(cancellationToken);
        var safe = newest - settings.Confirmations;
        var changed = false;
        if (state.NextBlock <= 0)
        {
            state.NextBlock = Math.Max(1, safe + 1 - ResumeBlocks);
            changed = true;
        }
        if (state.WokenAt is { } wokenAt)
        {
            state.NextBlock = await WakeStartAsync(state.NextBlock, safe, wokenAt - RestAfter, cancellationToken);
            state.WokenAt = null;
            logger.LogInformation("Zama: the listener is awake and reads on from block {Block}", state.NextBlock);
            mustSave = true;
        }

        if (state.Pending.Count > 0 && now - pendingTriedAt >= Slow)
        {
            pendingTriedAt = now;
            var waiting = state.Pending.Count;
            try
            {
                await payments.DecryptAndRecordAsync(state.Pending, cancellationToken);
            }
            catch (Exception ex) when (ex is not OperationCanceledException)
            {
                // The payments wait on, saved; they must not stop the reading for every other invoice.
                logger.LogWarning(ex, "Zama: the payments waiting for decryption could not be recorded now; they are tried again in {Seconds} s", Slow.TotalSeconds);
            }
            mustSave |= state.Pending.Count != waiting;
        }

        if (mustAskAgain)
        {
            droppedTriedAt = now;
            mustSave |= await AskAgainAsync(state, safe, cancellationToken);
        }

        var delay = now <= watch.Hot + HotMargin ? Fast : Slow;
        if (state.NextBlock <= safe)
        {
            var to = Math.Min(safe, state.NextBlock + span - 1);
            try
            {
                mustSave |= await ReadAsync(state, state.NextBlock, to, cancellationToken);
            }
            catch (RpcException ex) when (ex.ReceiptsDropped && to == state.NextBlock)
            {
                state.Dropped.Add(to);
                if (state.Dropped.Count > MaxDropped)
                    state.Dropped.RemoveAt(0);
                refusedTo = to;
                mustSave = true;
                logger.LogWarning("Zama: the node no longer has the receipts of block {Block}, which may hold a payment; the listener reads on, and asks for it again every hour and after a restart",
                    to);
            }
            catch (RpcException ex) when (ex.ReceiptsDropped)
            {
                // Ask for less, at once, until only the block that is missing is left out.
                refusedTo = to;
                span = (to - state.NextBlock + 1) / 2;
                return TimeSpan.Zero;
            }
            catch (RpcException) when (span > MinSpan)
            {
                // Some nodes refuse wide spans or many results: ask for less, at once, until caught up.
                span = Math.Max(MinSpan, span / 2);
                return TimeSpan.Zero;
            }
            state.NextBlock = to + 1;
            if (state.NextBlock > refusedTo)
            {
                // Past the block that was missing, whether it was left out or another node of a public pool had it.
                span = MaxSpan;
                refusedTo = long.MaxValue;
            }
            changed = true;
            if (state.NextBlock <= safe)
                delay = TimeSpan.Zero;
        }
        if (state.NextBlock > safe)
        {
            state.CaughtUpAt = now;
            span = MaxSpan;
        }

        if (mustSave || (changed && now - savedAt >= SaveEvery))
            await SaveAsync(state, now);
        status.Set(new ZamaListenerStatus(now, true, newest, state.NextBlock - 1, state.Pending.Count,
            state.Pending.Select(p => p.LastProblem).FirstOrDefault(p => p is not null), Dropped: [.. state.Dropped]));
        return delay;
    }

    /// <summary>Hands the payments in a span of blocks to BTCPay; whether there were any.</summary>
    async Task<bool> ReadAsync(ZamaListenerState state, long from, long to, CancellationToken cancellationToken)
    {
        var logs = await rpc.GetLogsAsync(settings.Checkout, InvoicePaid.Topic, from, to, cancellationToken);
        var found = logs.Select(log => InvoicePaid.TryDecode(log, settings.Checkout)).OfType<InvoicePaid>().ToList();
        if (found.Count > 0)
            await payments.HandleAsync(found, state.Pending, cancellationToken);
        return found.Count > 0;
    }

    /// <summary>Asks again for the blocks whose receipts the node had dropped; whether fewer are missing now.</summary>
    async Task<bool> AskAgainAsync(ZamaListenerState state, long safe, CancellationToken cancellationToken)
    {
        var before = state.Dropped.Count;
        state.Dropped.RemoveAll(block => block <= safe - KeepDropped);
        foreach (var block in state.Dropped.ToArray())
        {
            try
            {
                await ReadAsync(state, block, block, cancellationToken);
                state.Dropped.Remove(block);
            }
            catch (RpcException ex) when (ex.ReceiptsDropped)
            {
                // Still not there.
            }
        }
        return state.Dropped.Count < before;
    }

    /// <summary>
    /// Whether the last block read was made after the last deadline, by the chain's clock: then every block in which a
    /// payment could still count is read, even if the node lagged behind the server's clock.
    /// </summary>
    async Task<bool> ReadPastDeadlineAsync(ZamaListenerState state, CancellationToken cancellationToken) =>
        state.NextBlock > 0 && await rpc.BlockTimeAsync(state.NextBlock - 1, cancellationToken) > state.WatchUntil;

    /// <summary>
    /// Where to read on after a rest: a block made before <paramref name="before"/>, found by stepping back from the
    /// newest final block in doubling steps, and never before where the listener rested. Only a few headers are read
    /// when the wake is recent. A node that no longer has a block (one that prunes its oldest) has nothing to read there
    /// either: the reading then starts at the oldest block it still has, as far as the steps found.
    /// </summary>
    async Task<long> WakeStartAsync(long rested, long safe, DateTimeOffset before, CancellationToken cancellationToken)
    {
        var start = safe + 1;
        for (var back = ResumeBlocks; ; back *= 2)
        {
            var block = safe + 1 - back;
            if (block <= rested)
                return rested;
            var time = await rpc.TryBlockTimeAsync(block, cancellationToken);
            if (time is null)
            {
                logger.LogWarning("Zama: the node no longer has block {Block}; the listener reads on from block {Start} and cannot see a payment made before it",
                    block, start);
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
