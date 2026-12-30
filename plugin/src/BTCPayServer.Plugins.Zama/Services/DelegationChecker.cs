using System.Collections.Concurrent;
using System.Numerics;
using BTCPayServer.Plugins.Zama.Evm;

namespace BTCPayServer.Plugins.Zama.Services;

/// <summary>Whether a merchant lets the helper's key decrypt the token's amounts, and until when.</summary>
public sealed record DelegationState(bool Active, string? Delegate, DateTimeOffset? Expires, string? Problem)
{
    /// <summary>A delegation that ends within this margin counts as ended: an invoice made now could outlive it.</summary>
    public static readonly TimeSpan Margin = TimeSpan.FromHours(1);
}

/// <summary>
/// Reads a merchant's delegation from Zama's ACL contract on chain: <c>getUserDecryptionDelegationExpirationDate
/// (merchant, helper's key, token)</c>. The merchant grants it once from their wallet, on the plugin's merchant page; it
/// lets the helper decrypt every amount of that token that the merchant can, the balance among them, and nothing else.
/// Answers are kept for a minute, and the helper's key for five. A check takes <see cref="CheckTimeout"/> at most: every
/// new invoice of the store waits for it, whatever payment method the customer picks.
/// </summary>
public sealed class DelegationChecker(ZamaSettings settings, HelperClient helper, EvmRpcClient rpc, TimeProvider clock)
{
    static readonly TimeSpan KeepAnswer = TimeSpan.FromMinutes(1);
    static readonly TimeSpan KeepHelperInfo = TimeSpan.FromMinutes(5);
    static readonly string ExpirySelector = EvmFormat.Selector("getUserDecryptionDelegationExpirationDate(address,address,address)");

    readonly ConcurrentDictionary<string, (DateTimeOffset At, DelegationState State)> answers = new(StringComparer.OrdinalIgnoreCase);
    // One reference, so that concurrent invoices read either the old answer or the new one, never half of each.
    volatile KeptInfo? info;

    sealed record KeptInfo(DateTimeOffset At, HelperInfo Info);

    /// <summary>How long a check may take before it counts as no delegation, for a minute like every other answer.</summary>
    /// <remarks>Through Nym's mixnet a node takes a second to answer, and now and then several.</remarks>
    internal TimeSpan CheckTimeout { get; init; } = TimeSpan.FromSeconds(settings.ThroughNym ? 10 : 5);

    /// <summary>
    /// The helper's key, checked to be on this chain; null with the reason when the helper cannot say, or says nothing
    /// within <see cref="CheckTimeout"/>. <paramref name="fresh"/> asks it anew, for how its tunnel is now.
    /// </summary>
    public async Task<(HelperInfo? Info, string? Problem)> GetHelperAsync(CancellationToken cancellationToken, bool fresh = false)
    {
        var now = clock.GetUtcNow();
        if (!fresh && info is { } kept && now - kept.At < KeepHelperInfo)
            return (kept.Info, null);
        using var bounded = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        bounded.CancelAfter(CheckTimeout);
        try
        {
            var answer = await helper.GetInfoAsync(bounded.Token);
            if (answer.ChainId != settings.ChainId)
                return (null, $"The decryption helper works on chain {answer.ChainId}, not on {settings.NetworkName} ({settings.ChainId}).");
            info = new KeptInfo(now, answer);
            return (answer, null);
        }
        catch (HelperException ex)
        {
            return (null, ex.Message);
        }
        catch (OperationCanceledException) when (!cancellationToken.IsCancellationRequested)
        {
            return (null, $"The decryption helper did not answer within {CheckTimeout.TotalSeconds:0.#} s.");
        }
    }

    public async Task<DelegationState> CheckAsync(string merchant, CancellationToken cancellationToken, bool fresh = false)
    {
        var now = clock.GetUtcNow();
        if (!fresh && answers.TryGetValue(merchant, out var kept) && now - kept.At < KeepAnswer)
            return kept.State;
        using var bounded = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        bounded.CancelAfter(CheckTimeout);
        DelegationState state;
        try
        {
            state = await ReadAsync(merchant, now, bounded.Token);
        }
        catch (OperationCanceledException) when (!cancellationToken.IsCancellationRequested)
        {
            state = new DelegationState(false, info?.Info.Delegate, null,
                $"The decryption helper or the chain's node did not answer within {CheckTimeout.TotalSeconds:0.#} s; cUSDC is offered again once they do.");
        }
        answers[merchant] = (now, state);
        return state;
    }

    async Task<DelegationState> ReadAsync(string merchant, DateTimeOffset now, CancellationToken cancellationToken)
    {
        var (helperInfo, problem) = await GetHelperAsync(cancellationToken);
        if (helperInfo is null)
            return new DelegationState(false, null, null, problem);
        BigInteger seconds;
        try
        {
            var data = ExpirySelector + Word(merchant) + Word(helperInfo.Delegate) + Word(settings.Token);
            seconds = EvmFormat.ParseQuantity(await rpc.CallContractAsync(settings.Acl, data, cancellationToken));
        }
        catch (Exception ex) when (ex is RpcException or FormatException)
        {
            return new DelegationState(false, helperInfo.Delegate, null, $"The delegation could not be read from the chain: {ex.Message}");
        }
        // A delegation without an end is stored as the largest uint64; anything past year 9999 means the same.
        var expires = seconds > DateTimeOffset.MaxValue.ToUnixTimeSeconds() ? DateTimeOffset.MaxValue : DateTimeOffset.FromUnixTimeSeconds((long)seconds);
        if (seconds == 0)
            return new DelegationState(false, helperInfo.Delegate, null,
                "The store has not delegated decryption of its cUSDC to this server's key yet: open the store's cUSDC page and delegate.");
        if (expires <= now + DelegationState.Margin)
            return new DelegationState(false, helperInfo.Delegate, expires,
                $"The store's delegation to this server's key ended or ends within the hour ({expires:yyyy-MM-dd HH:mm} UTC): delegate again on the store's cUSDC page.");
        return new DelegationState(true, helperInfo.Delegate, expires, null);
    }

    /// <summary>Forgets what is kept about a merchant, after the merchant delegated anew.</summary>
    public void Forget(string merchant) => answers.TryRemove(merchant, out _);

    static string Word(string address) => EvmFormat.WordFromAddress(address)[2..];
}
