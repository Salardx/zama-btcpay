using System.Security.Cryptography;
using BTCPayServer.Data;
using BTCPayServer.Payments;
using BTCPayServer.Plugins.Zama.Evm;
using BTCPayServer.Plugins.Zama.Services;
using Newtonsoft.Json;
using Newtonsoft.Json.Linq;

namespace BTCPayServer.Plugins.Zama.Payments;

/// <summary>
/// cUSDC as a BTCPay payment method. Every invoice gets a random 32-byte reference; the customer's payment carries it
/// into the checkout contract's InvoicePaid log, and BTCPay's own index of tracked destinations leads the listener
/// from the reference back to the invoice. One store address serves every invoice, and nothing is reserved.
/// </summary>
public sealed class ZamaPaymentMethodHandler(ZamaSettings settings, ZamaWatch watch, DelegationChecker delegations) : IPaymentMethodHandler
{
    public JsonSerializer Serializer { get; } = BlobSerializer.CreateSerializer().Serializer;

    public PaymentMethodId PaymentMethodId => ZamaSettings.PaymentMethodId;

    public Task BeforeFetchingRates(PaymentMethodContext context)
    {
        context.Prompt.Currency = ZamaSettings.Currency;
        context.Prompt.Divisibility = settings.TokenDecimals;
        context.Prompt.RateDivisibility = null;
        return Task.CompletedTask;
    }

    public async Task ConfigurePrompt(PaymentMethodContext context)
    {
        if (settings.Problem is not null)
            throw new PaymentMethodUnavailableException(settings.Problem);
        var config = ParsePaymentMethodConfig(context.PaymentMethodConfig);
        if (!EvmFormat.TryNormalizeAddress(config.MerchantAddress, out var merchant))
            throw new PaymentMethodUnavailableException("This store has no cUSDC receiving address.");
        // The server reads an amount only with the merchant's delegation. Without one the method stays off, so that no
        // customer pays an invoice that could not settle.
        var delegation = await delegations.CheckAsync(merchant, CancellationToken.None);
        if (!delegation.Active)
            throw new PaymentMethodUnavailableException(delegation.Problem ?? "The store has not delegated decryption to this server's key.");

        // An invoice keeps the reference it was given first. BTCPay indexes a prompt's tracked destinations only when its
        // destination changes, and the destination, the store's address, stays the same when a prompt is made anew.
        var previous = context.InvoiceEntity.GetPaymentPrompt(PaymentMethodId)?.Details is JObject details ? ParsePaymentPromptDetails(details) : null;
        var reference = EvmFormat.TryNormalizeWord(previous?.InvoiceRef, out var kept) ? kept : NewReference();

        context.Prompt.Destination = EvmFormat.ToChecksumAddress(merchant);
        context.Prompt.PaymentMethodFee = 0;
        context.TrackedDestinations.Add(reference);
        context.AdditionalSearchTerms.Add(reference);
        context.Prompt.Details = JObject.FromObject(new ZamaPromptDetails { InvoiceRef = reference, Checkout = settings.Checkout, Token = settings.Token }, Serializer);
        watch.Extend(context.InvoiceEntity.ExpirationTime, context.InvoiceEntity.MonitoringExpiration);
    }

    /// <summary>A fresh reference: 32 random bytes, which nobody can guess or link to the invoice.</summary>
    public static string NewReference() => "0x" + Convert.ToHexStringLower(RandomNumberGenerator.GetBytes(32));

    public Task ValidatePaymentMethodConfig(PaymentMethodConfigValidationContext validationContext)
    {
        var config = ParsePaymentMethodConfig(validationContext.Config);
        if (EvmFormat.TryNormalizeAddress(config.MerchantAddress, out var merchant))
        {
            config.MerchantAddress = EvmFormat.ToChecksumAddress(merchant);
            validationContext.Config = JToken.FromObject(config, Serializer);
        }
        else
        {
            validationContext.ModelState.AddModelError(nameof(config.MerchantAddress),
                "Enter the address that receives the store's cUSDC: 0x and 40 hex digits, with a correct checksum if it is in mixed case.");
        }
        return Task.CompletedTask;
    }

    object IPaymentMethodHandler.ParsePaymentMethodConfig(JToken config) => ParsePaymentMethodConfig(config);

    object IPaymentMethodHandler.ParsePaymentPromptDetails(JToken details) => ParsePaymentPromptDetails(details);

    object IPaymentMethodHandler.ParsePaymentDetails(JToken details) => ParsePaymentDetails(details);

    public ZamaPaymentMethodConfig ParsePaymentMethodConfig(JToken config) =>
        config.ToObject<ZamaPaymentMethodConfig>(Serializer) ?? throw new FormatException($"Invalid {nameof(ZamaPaymentMethodConfig)}");

    public ZamaPromptDetails ParsePaymentPromptDetails(JToken details) =>
        details.ToObject<ZamaPromptDetails>(Serializer) ?? new ZamaPromptDetails();

    public ZamaPaymentData ParsePaymentDetails(JToken details) =>
        details.ToObject<ZamaPaymentData>(Serializer) ?? throw new FormatException($"Invalid {nameof(ZamaPaymentData)}");
}
