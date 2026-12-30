using System.Numerics;
using Microsoft.Extensions.Logging;

namespace BTCPayServer.Plugins.Zama.Services;

/// <summary>
/// Has the amounts of the payments found decrypted, and the payments recorded, beside the listener: while an answer is slow
/// to come for one merchant, the listener reads on, and the others' payments are recorded. What fails is tried again, for
/// thirty days: whatever went wrong delays a payment and loses none.
/// </summary>
sealed class Decryptions(IZamaPayments payments, TimeProvider clock, ILogger logger)
{
    /// <summary>The most requests to the helper at a time.</summary>
    internal const int Most = 8;
    /// <summary>With so many under way, none begins for payments that failed before: a new one finds a place.</summary>
    internal const int MostAgain = 6;
    /// <summary>With so many under way for one merchant, none begins for another of its payments that failed before: those to others find a place.</summary>
    internal const int MostAgainOfOne = 4;
    internal static readonly TimeSpan TryEvery = TimeSpan.FromSeconds(30);

    readonly List<(PendingPayment[] Payments, Task<List<PendingPayment>> Task)> underWay = [];

    /// <summary>
    /// Takes the payments that are done out of <paramref name="pending"/>, and begins with those whose turn it is, the new
    /// ones first; whether any was done.
    /// </summary>
    public bool Step(List<PendingPayment> pending, CancellationToken cancellationToken)
    {
        var now = clock.GetUtcNow();
        var isAnyDone = false;
        foreach (var ended in underWay.Where(one => one.Task.IsCompleted).ToList())
        {
            underWay.Remove(ended);
            if (ended.Task.IsCompletedSuccessfully)
                isAnyDone |= pending.RemoveAll(ended.Task.Result.Contains) > 0;
            foreach (var payment in ended.Payments)
                payment.TryAt = now + TryEvery;
        }
        // Those of one merchant share a request, but none waits for one whose amount no request brings.
        var due = pending.Where(payment => payment.TryAt <= now).Except(underWay.SelectMany(one => one.Payments))
            .OrderBy(payment => payment.TryAt)
            .GroupBy(payment => (MerchantOf(payment), payment.IsAlone ? payment : null))
            .SelectMany(group => group.Chunk(HelperClient.MaxHandles));
        foreach (var some in due.ToList())
        {
            var hasPlace = some[0].TryAt == default
                ? underWay.Count < Most
                : underWay.Count < MostAgain && underWay.Count(one => MerchantOf(one.Payments[0]) == MerchantOf(some[0])) < MostAgainOfOne;
            if (hasPlace)
                underWay.Add((some, TryAsync(some, cancellationToken)));
        }
        return isAnyDone;
    }

    static string MerchantOf(PendingPayment payment) => payment.Merchant.ToLowerInvariant();

    /// <summary>Has the amounts of some payments to one merchant decrypted, and records them; returns those that need no other try.</summary>
    async Task<List<PendingPayment>> TryAsync(PendingPayment[] some, CancellationToken cancellationToken)
    {
        IReadOnlyDictionary<string, BigInteger> amounts;
        try
        {
            amounts = await payments.DecryptAsync(some, cancellationToken);
        }
        catch (Exception ex) when (!cancellationToken.IsCancellationRequested)
        {
            // Where the merchant's delegation is what lacks, one request tells it for all. Any other failure may be that of
            // one amount among them.
            foreach (var payment in some)
                payment.IsAlone = ex is not HelperException { Kind: HelperFailureKind.NotDelegated };
            return [.. some.Where(payment => IsGivenUp(payment, ex))];
        }
        var done = new List<PendingPayment>();
        foreach (var payment in some)
        {
            try
            {
                await payments.RecordAsync(payment, amounts[payment.AmountHandle]);
                done.Add(payment);
            }
            catch (Exception ex) when (!cancellationToken.IsCancellationRequested)
            {
                if (IsGivenUp(payment, ex))
                    done.Add(payment);
            }
        }
        return done;
    }

    /// <summary>Says why a payment waits, once for each new reason; whether it has waited too long.</summary>
    bool IsGivenUp(PendingPayment payment, Exception problem)
    {
        if (payment.LastProblem != problem.Message)
            logger.LogWarning(problem is HelperException ? null : problem, "Zama: payment {Tx} for invoice {Invoice} cannot be recorded yet: {Problem}",
                payment.TransactionHash, payment.InvoiceId, problem.Message);
        payment.LastProblem = problem.Message;
        var now = clock.GetUtcNow();
        payment.FailsSince ??= now;
        if (now - payment.FirstSeen <= ZamaListener.GiveUpAfter || now - payment.FailsSince < ZamaListener.TryAtLeast)
            return false;
        logger.LogError("Zama: payment {Tx} for invoice {Invoice} waited {Days} days for its decryption and is given up; last problem: {Problem}. " +
                        "The funds reached the store's address; settle the invoice by hand.",
            payment.TransactionHash, payment.InvoiceId, (int)(now - payment.FirstSeen).TotalDays, problem.Message);
        return true;
    }

    /// <summary>When the listener stops, for a payment that is being recorded.</summary>
    public async Task EndAsync()
    {
        foreach (Task task in underWay.Select(one => one.Task))
            await task.ConfigureAwait(ConfigureAwaitOptions.SuppressThrowing);
    }
}
