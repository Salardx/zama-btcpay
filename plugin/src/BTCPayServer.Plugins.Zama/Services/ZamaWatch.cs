namespace BTCPayServer.Plugins.Zama.Services;

/// <summary>
/// How long the listener must read the chain, from the invoices that offered cUSDC. Until the latest expiry a
/// customer may pay at any moment, so the listener reads every few seconds; until the latest monitoring deadline,
/// a day after the invoice by default, BTCPay still takes a late payment, so it reads every half minute.
/// </summary>
public sealed class ZamaWatch
{
    long hotSeconds;
    long untilSeconds;

    /// <summary>The latest expiry of an invoice that offered cUSDC.</summary>
    public DateTimeOffset Hot => DateTimeOffset.FromUnixTimeSeconds(Interlocked.Read(ref hotSeconds));

    /// <summary>The latest monitoring deadline of an invoice that offered cUSDC.</summary>
    public DateTimeOffset Until => DateTimeOffset.FromUnixTimeSeconds(Interlocked.Read(ref untilSeconds));

    public void Extend(DateTimeOffset expiration, DateTimeOffset monitoringExpiration)
    {
        Raise(ref hotSeconds, expiration.ToUnixTimeSeconds());
        Raise(ref untilSeconds, monitoringExpiration.ToUnixTimeSeconds());
    }

    static void Raise(ref long field, long seconds)
    {
        var current = Interlocked.Read(ref field);
        while (seconds > current)
        {
            var seen = Interlocked.CompareExchange(ref field, seconds, current);
            if (seen == current)
                return;
            current = seen;
        }
    }
}

/// <summary>What the listener last saw, for the store's page; <c>Missed</c>: blocks passed over and not read yet, which may hold a payment.</summary>
public sealed record ZamaListenerStatus(
    DateTimeOffset At,
    bool NodeOk,
    long? NewestBlock,
    long? ScannedThrough,
    int WaitingForDecryption,
    string? Problem,
    bool Resting = false,
    IReadOnlyList<MissedSpan>? Missed = null);

public sealed class ZamaStatus
{
    volatile ZamaListenerStatus? current;

    public ZamaListenerStatus? Current => current;

    public void Set(ZamaListenerStatus status) => current = status;
}
