using System.Globalization;
using System.Numerics;
using BTCPayServer.Client.Models;
using BTCPayServer.Data;
using BTCPayServer.Events;
using BTCPayServer.Plugins.Zama.Evm;
using BTCPayServer.Plugins.Zama.Payments;
using BTCPayServer.Services.Invoices;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Logging;
using Newtonsoft.Json;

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
    /// <summary>When its decryption is tried again; not saved, for after a start each is tried at once.</summary>
    [JsonIgnore]
    public DateTimeOffset TryAt { get; set; }
    /// <summary>Whether it is asked for alone, since a request for it and others failed, maybe for one of them; not saved either.</summary>
    [JsonIgnore]
    public bool IsAlone { get; set; }
    /// <summary>When it first failed since the server's start.</summary>
    [JsonIgnore]
    public DateTimeOffset? FailsSince { get; set; }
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
    public async Task<IReadOnlyList<OfferedInvoice>> InvoicesAsync(DateTimeOffset since, CancellationToken cancellationToken)
    {
        // A server may have many others: BTCPay's index of tracked destinations tells which invoices offer cUSDC.
        var pmi = ZamaSettings.PaymentMethodId.ToString();
        await using var db = invoices.DbContextFactory.CreateContext();
        var rows = await db.Invoices.AsNoTracking()
            .Where(invoice => (invoice.Created >= since || Data.InvoiceData.IsPending(invoice.Status))
                              && invoice.AddressInvoices.Any(tracked => tracked.PaymentMethodId == pmi))
            .ToListAsync(cancellationToken);
        return [.. rows.Select(TryRead).OfType<InvoiceEntity>()
            .Select(invoice => new OfferedInvoice(invoice.InvoiceTime, invoice.ExpirationTime, invoice.MonitoringExpiration))];
    }

    /// <summary>Null for an invoice that BTCPay cannot read: one such row must not keep the listener from starting.</summary>
    InvoiceEntity? TryRead(Data.InvoiceData row)
    {
        try
        {
            return invoices.ToEntity(row);
        }
        catch (Exception ex)
        {
            logger.LogWarning(ex, "Zama: BTCPay Server cannot read invoice {Invoice}; its payments cannot be recorded", row.Id);
            return null;
        }
    }

    public async Task MatchAsync(InvoicePaid paid, List<PendingPayment> pending, CancellationToken cancellationToken)
    {
        var pmi = ZamaSettings.PaymentMethodId;
        var invoice = await invoices.GetInvoiceFromAddress(pmi, paid.InvoiceRef);
        if (invoice is null)
        {
            logger.LogDebug("Zama: payment {Tx} names reference {Ref}, which is no invoice of this server; ignored", paid.TransactionHash, paid.InvoiceRef);
            return;
        }
        var prompt = invoice.GetPaymentPrompt(pmi);
        if (prompt?.Destination is null || !string.Equals(prompt.Destination, paid.Merchant, StringComparison.OrdinalIgnoreCase))
        {
            logger.LogWarning("Zama: payment {Tx} names invoice {Invoice} but went to {Merchant}, not to the store's address {Destination}; not counted",
                paid.TransactionHash, invoice.Id, paid.Merchant, prompt?.Destination);
            return;
        }
        if (!string.Equals(paid.Token, settings.Token, StringComparison.OrdinalIgnoreCase))
        {
            logger.LogWarning("Zama: payment {Tx} for invoice {Invoice} is in token {Token}, not in cUSDC {Expected}; not counted",
                paid.TransactionHash, invoice.Id, paid.Token, settings.Token);
            return;
        }
        var id = PaymentId(paid.TransactionHash, paid.LogIndex);
        if (HasPayment(invoice, id))
        {
            HaveLookedAt(invoice);
            return;
        }
        if (pending.Any(p => PaymentId(p.TransactionHash, p.LogIndex) == id))
            return;
        var blockTime = paid.BlockTime ?? await rpc.BlockTimeAsync(paid.BlockNumber, cancellationToken);
        if (blockTime > invoice.MonitoringExpiration)
        {
            // Not even decrypted: it cannot count, and waiting for its amount would keep the listener from resting.
            logger.LogWarning("Zama: payment {Tx} for invoice {Invoice} came after the invoice stopped being watched ({Expiry:u}); not counted. " +
                              "The funds reached the store's address.", paid.TransactionHash, invoice.Id, invoice.MonitoringExpiration);
            return;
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

    public Task<IReadOnlyDictionary<string, BigInteger>> DecryptAsync(IReadOnlyList<PendingPayment> waiting, CancellationToken cancellationToken) =>
        helper.DecryptAsync(waiting[0].Merchant, settings.Token,
            waiting.Select(paid => paid.AmountHandle).Distinct(StringComparer.OrdinalIgnoreCase).ToArray(), cancellationToken);

    public async Task RecordAsync(PendingPayment paid, BigInteger units)
    {
        var invoice = await invoices.GetInvoice(paid.InvoiceId);
        if (invoice is null)
            return;
        var id = PaymentId(paid.TransactionHash, paid.LogIndex);
        if (HasPayment(invoice, id))
        {
            HaveLookedAt(invoice);
            return;
        }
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
        // BTCPay answers null both for a payment it already has and for a write that failed: only the first may leave the
        // waiting list.
        if (await payments.AddPayment(data, [paid.TransactionHash, paid.InvoiceRef]) is { } payment)
        {
            // The amount stays out of the log: logs are often shipped elsewhere, and the invoice already holds it.
            logger.LogInformation("Zama: payment recorded for invoice {Invoice} in block {Block} ({Tx})", invoice.Id, paid.BlockNumber, paid.TransactionHash);
            events.Publish(new InvoiceEvent(invoice, InvoiceEvent.ReceivedPayment) { Payment = payment });
        }
        else if (await invoices.GetInvoice(invoice.Id) is not { } stored || !HasPayment(stored, id))
        {
            throw new InvalidOperationException("BTCPay Server did not store the payment; it is tried again.");
        }
        HaveLookedAt(invoice);
    }

    static bool HasPayment(InvoiceEntity invoice, string id) => invoice.GetPayments(false).Any(payment => payment.Id == id);

    /// <summary>
    /// Has BTCPay look at an invoice with a payment of ours, also at one stored before: a server that stops right after it
    /// stored the payment has not looked. By itself BTCPay looks only after the invoice's expiry, and then takes a payment
    /// made in time for a late one.
    /// </summary>
    void HaveLookedAt(InvoiceEntity invoice) => events.Publish(new InvoiceNeedUpdateEvent(invoice.Id));

    /// <summary>Unique per payment: the transaction, the log's index in its block, and the payment method.</summary>
    public static string PaymentId(string transactionHash, long logIndex) =>
        $"{transactionHash}-{logIndex.ToString(CultureInfo.InvariantCulture)}-{ZamaSettings.PaymentMethodId}";
}
