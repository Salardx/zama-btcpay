using System.Globalization;
using BTCPayServer.Payments;
using BTCPayServer.Payments.Bitcoin;
using BTCPayServer.Services.Invoices;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Newtonsoft.Json.Linq;

namespace BTCPayServer.Plugins.Zama.Payments;

/// <summary>
/// The link behind the checkout's QR code and its "Pay in wallet" button: the plugin's pay page, with the store's
/// address, the amount due, the invoice's reference and the checkout contract in its query string. There the
/// customer's browser encrypts the amount and sends the payment. No wallet link standard can carry an encrypted
/// amount, so there is no link without the page.
/// </summary>
public sealed class ZamaPaymentLinkExtension(ZamaSettings settings, ZamaPaymentMethodHandler handler) : IPaymentLinkExtension
{
    /// <summary>The longest description the pay page shows.</summary>
    internal const int MaxLabel = 120;

    public PaymentMethodId PaymentMethodId => ZamaSettings.PaymentMethodId;

    public string? GetPaymentLink(PaymentPrompt prompt, IUrlHelper? urlHelper)
    {
        if (urlHelper is null || prompt.ParentEntity is not { } invoice || string.IsNullOrEmpty(prompt.Destination)
            || prompt.Details is not JObject details)
            return null;
        var reference = handler.ParsePaymentPromptDetails(details).InvoiceRef;
        if (string.IsNullOrEmpty(reference))
            return null;
        var request = urlHelper.ActionContext.HttpContext.Request;
        var root = $"{request.Scheme}://{request.Host.ToUriComponent()}{request.PathBase.ToUriComponent()}";
        return Build(root, settings.PayPage, prompt.Destination, prompt.Calculate().Due, reference, settings.Checkout, invoice.Id, invoice.Metadata.ItemDesc);
    }

    /// <summary>
    /// The address of the pay page, one of the plugin's <paramref name="page"/>s, under <paramref name="root"/> (scheme,
    /// host and BTCPay's base path), or null when nothing is due: a paid invoice, or a top-up invoice, which names no
    /// amount the page could encrypt.
    /// </summary>
    internal static string? Build(string root, string page, string merchant, decimal due, string reference, string checkout, string invoiceId, string? itemDescription)
    {
        if (due <= 0)
            return null;
        var label = string.IsNullOrWhiteSpace(itemDescription) ? $"Invoice {invoiceId}" : itemDescription.Trim();
        if (label.Length > MaxLabel)
            label = label[..MaxLabel];
        var query = QueryString.Create(new Dictionary<string, string?>
        {
            ["merchant"] = merchant,
            // The page takes at most the token's six decimals; BTCPay keeps the due amount at that divisibility.
            ["amount"] = due.ToString("0.######", CultureInfo.InvariantCulture),
            ["ref"] = reference,
            ["checkout"] = checkout,
            ["label"] = label,
            ["return"] = $"{root}/i/{Uri.EscapeDataString(invoiceId)}",
        });
        return $"{root}/{ZamaSettings.PagesPath}/{page}{query.ToUriComponent()}";
    }
}

/// <summary>
/// Reuses BTCPay's Bitcoin checkout body. The QR code and the button both open the pay page. The store's address
/// stays out of the checkout: a plain transfer to it would carry no reference, so no invoice would see it.
/// </summary>
public sealed class ZamaCheckoutModelExtension(ZamaPaymentLinkExtension link, string image) : ICheckoutModelExtension
{
    public PaymentMethodId PaymentMethodId => ZamaSettings.PaymentMethodId;

    public string Image => image;

    public string Badge => "";

    public void ModifyCheckoutModel(CheckoutModelContext context)
    {
        if (context.Handler.PaymentMethodId != PaymentMethodId)
            return;
        var page = link.GetPaymentLink(context.Prompt, context.UrlHelper);
        context.Model.CheckoutBodyComponentName = BitcoinCheckoutModelExtension.CheckoutBodyComponentName;
        // The Bitcoin body reads the link as text even when it shows no button, so it is never null.
        context.Model.InvoiceBitcoinUrl = page ?? "";
        context.Model.InvoiceBitcoinUrlQR = page;
        context.Model.ShowPayInWalletButton = page is not null;
        context.Model.Address = null;
        context.Model.PaymentMethodCurrency = "cUSDC";
    }
}
