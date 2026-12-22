using System.Globalization;
using System.Numerics;
using BTCPayServer.Client.Models;
using BTCPayServer.Data;
using BTCPayServer.Events;
using BTCPayServer.Plugins.Zama.Evm;
using BTCPayServer.Plugins.Zama.Payments;
using BTCPayServer.Services.Invoices;
using Microsoft.Extensions.Logging;

namespace BTCPayServer.Plugins.Zama.Services;

/// <summary>A payment the listener found on chain and has not recorded yet, because its amount is not decrypted yet.</summary>
public sealed class PendingPayment
{
    public required string InvoiceId { get; init; }
    public required string InvoiceRef { get; init; }
    public required string Merchant { get; init; }
    public required string Payer { get; init; }
    public required string AmountHandle { get; init; }
    public required string TransactionHash { get; init; }
    public long LogIndex { get; init; }
    public long BlockNumber { get; init; }
    public DateTimeOffset BlockTime { get; init; }
    public DateTimeOffset FirstSeen { get; init; }
    public string? LastProblem { get; set; }
}

/// <summary>
/// Turns InvoicePaid events into BTCPay payments. The reference in the event names the invoice through BTCPay's index
/// of tracked destinations; the payment must have gone to the store's address in the store's token; the helper
/// decrypts the amount with the merchant's delegation; then BTCPay records it as settled, since the listener reads
/// final blocks only. An amount that cannot be decrypted yet waits in the listener's state and is tried again, so a
/// helper that is down or a delegation that lapsed delays a payment and loses none.
/// </summary>
public sealed class ZamaPaymentRecorder(
    ZamaSettings settings,
    InvoiceRepository invoices,
    PaymentService payments,
    EventAggregator events,
    HelperClient helper,
    EvmRpcClient rpc,
    ZamaPaymentMethodHandler handler,
    TimeProvider clock,
    ILogger<ZamaPaymentRecorder> logger) : IZamaPayments
{
    /// <summary>How long a payment may wait for its decryption before the listener gives it up, in the log.</summary>
    public static readonly TimeSpan GiveUpAfter = TimeSpan.FromDays(30);

    public async Task<IReadOnlyList<(DateTimeOffset Expiration, DateTimeOffset MonitoringExpiration)>> OpenInvoicesAsync(CancellationToken cancellationToken) =>
        (await invoices.GetMonitoredInvoices(ZamaSettings.PaymentMethodId, false, cancellationToken))
        .Select(invoice => (invoice.ExpirationTime, invoice.MonitoringExpiration))
        .ToList();

    /// <summary>Matches new events to invoices and adds them to <paramref name="pending"/>; then decrypts and records what it can.</summary>
    public async Task HandleAsync(IEnumerable<InvoicePaid> found, List<PendingPayment> pending, CancellationToken cancellationToken)
    {
        var pmi = ZamaSettings.PaymentMethodId;
        foreach (var paid in found)
        {
            var invoice = await invoices.GetInvoiceFromAddress(pmi, paid.InvoiceRef);
            if (invoice is null)
            {
                logger.LogDebug("Zama: payment {Tx} names reference {Ref}, which is no invoice of this server; ignored", paid.TransactionHash, paid.InvoiceRef);
                continue;
            }
            var prompt = invoice.GetPaymentPrompt(pmi);
            if (prompt?.Destination is null || !string.Equals(prompt.Destination, paid.Merchant, StringComparison.OrdinalIgnoreCase))
            {
                logger.LogWarning("Zama: payment {Tx} names invoice {Invoice} but went to {Merchant}, not to the store's address {Destination}; not counted",
                    paid.TransactionHash, invoice.Id, paid.Merchant, prompt?.Destination);
                continue;
            }
            if (!string.Equals(paid.Token, settings.Token, StringComparison.OrdinalIgnoreCase))
            {
                logger.LogWarning("Zama: payment {Tx} for invoice {Invoice} is in token {Token}, not in cUSDC {Expected}; not counted",
                    paid.TransactionHash, invoice.Id, paid.Token, settings.Token);
                continue;
            }
            var id = PaymentId(paid.TransactionHash, paid.LogIndex);
            if (invoice.GetPayments(false).Any(p => p.Id == id) || pending.Any(p => PaymentId(p.TransactionHash, p.LogIndex) == id))
                continue;
            var blockTime = await rpc.BlockTimeAsync(paid.BlockNumber, cancellationToken);
            if (blockTime > invoice.MonitoringExpiration)
            {
                // Not even decrypted: it cannot count, and waiting for its amount would keep the listener from resting.
                logger.LogWarning("Zama: payment {Tx} for invoice {Invoice} came after the invoice stopped being watched ({Expiry:u}); not counted. " +
                                  "The funds reached the store's address.", paid.TransactionHash, invoice.Id, invoice.MonitoringExpiration);
                continue;
            }
            pending.Add(new PendingPayment
            {
                InvoiceId = invoice.Id,
                InvoiceRef = paid.InvoiceRef,
                Merchant = paid.Merchant,
                Payer = paid.Payer,
                AmountHandle = paid.AmountHandle,
                TransactionHash = paid.TransactionHash,
                LogIndex = paid.LogIndex,
                BlockNumber = paid.BlockNumber,
                BlockTime = blockTime,
                FirstSeen = clock.GetUtcNow(),
            });
            logger.LogInformation("Zama: payment {Tx} in block {Block} for invoice {Invoice} found; decrypting its amount",
                paid.TransactionHash, paid.BlockNumber, invoice.Id);
        }
        await DecryptAndRecordAsync(pending, cancellationToken);
    }

    /// <summary>Decrypts the waiting payments, merchant by merchant, records those it could, and removes them from <paramref name="pending"/>.</summary>
    public async Task DecryptAndRecordAsync(List<PendingPayment> pending, CancellationToken cancellationToken)
    {
        foreach (var chunk in pending.GroupBy(p => p.Merchant, StringComparer.OrdinalIgnoreCase).SelectMany(g => g.Chunk(HelperClient.MaxHandles)).ToList())
        {
            IReadOnlyDictionary<string, BigInteger> values;
            try
            {
                values = await helper.DecryptAsync(chunk[0].Merchant, settings.Token, chunk.Select(p => p.AmountHandle).Distinct(StringComparer.OrdinalIgnoreCase).ToArray(),
                    cancellationToken);
            }
            catch (Exception ex) when (ex is not OperationCanceledException)
            {
                foreach (var waiting in chunk)
                    Wait(waiting, ex);
                continue;
            }
            foreach (var waiting in chunk)
            {
                try
                {
                    await RecordAsync(waiting, values[waiting.AmountHandle]);
                    pending.Remove(waiting);
                }
                catch (Exception ex) when (ex is not OperationCanceledException)
                {
                    Wait(waiting, ex);
                }
            }
        }
        var now = clock.GetUtcNow();
        foreach (var stale in pending.Where(p => now - p.FirstSeen > GiveUpAfter).ToList())
        {
            logger.LogError("Zama: payment {Tx} for invoice {Invoice} waited {Days} days for its decryption and is given up; last problem: {Problem}. " +
                            "The funds reached the store's address; settle the invoice by hand.",
                stale.TransactionHash, stale.InvoiceId, (int)GiveUpAfter.TotalDays, stale.LastProblem);
            pending.Remove(stale);
        }
    }

    /// <summary>Keeps a payment waiting, and logs why once for each new reason; whatever went wrong delays it and loses nothing.</summary>
    void Wait(PendingPayment waiting, Exception problem)
    {
        if (waiting.LastProblem != problem.Message)
            logger.LogWarning(problem is HelperException ? null : problem, "Zama: payment {Tx} for invoice {Invoice} cannot be recorded yet: {Problem}",
                waiting.TransactionHash, waiting.InvoiceId, problem.Message);
        waiting.LastProblem = problem.Message;
    }

    async Task RecordAsync(PendingPayment paid, BigInteger units)
    {
        var invoice = await invoices.GetInvoice(paid.InvoiceId);
        if (invoice is null)
            return;
        var id = PaymentId(paid.TransactionHash, paid.LogIndex);
        if (invoice.GetPayments(false).Any(p => p.Id == id))
            return;
        if (units.IsZero)
        {
            // ERC-7984 moves an encrypted zero when the payer's balance is short, instead of failing in public.
            logger.LogInformation("Zama: payment {Tx} for invoice {Invoice} moved nothing: the payer's confidential balance was short", paid.TransactionHash, invoice.Id);
            return;
        }
        var details = new ZamaPaymentData
        {
            TransactionHash = paid.TransactionHash,
            LogIndex = paid.LogIndex,
            BlockNumber = paid.BlockNumber,
            Payer = paid.Payer,
            Merchant = paid.Merchant,
            InvoiceRef = paid.InvoiceRef,
            AmountHandle = paid.AmountHandle,
        };
        var amount = EvmFormat.ToTokens(units, settings.TokenDecimals);
        var data = new PaymentData
        {
            Id = id,
            InvoiceDataId = invoice.Id,
            Amount = amount,
            Currency = ZamaSettings.Currency,
            Created = paid.BlockTime,
            Status = PaymentStatus.Settled,
        }.Set(invoice, handler, details);
        var payment = await payments.AddPayment(data, [paid.TransactionHash, paid.InvoiceRef]);
        if (payment is null)
        {
            // BTCPay answers null both for a payment it already has and for a write that failed: only the first may
            // leave the waiting list.
            if ((await invoices.GetInvoice(invoice.Id))?.GetPayments(false).Any(p => p.Id == id) is true)
                return;
            throw new InvalidOperationException("BTCPay Server did not store the payment; it is tried again.");
        }
        // The amount stays out of the log: logs are often shipped elsewhere, and the invoice already holds it.
        logger.LogInformation("Zama: payment recorded for invoice {Invoice} in block {Block} ({Tx})", invoice.Id, paid.BlockNumber, paid.TransactionHash);
        events.Publish(new InvoiceEvent(invoice, InvoiceEvent.ReceivedPayment) { Payment = payment });
        events.Publish(new InvoiceNeedUpdateEvent(invoice.Id));
    }

    /// <summary>Unique per payment: the transaction, the log's index in its block, and the payment method.</summary>
    public static string PaymentId(string transactionHash, long logIndex) =>
        $"{transactionHash}-{logIndex.ToString(CultureInfo.InvariantCulture)}-{ZamaSettings.PaymentMethodId}";
}
