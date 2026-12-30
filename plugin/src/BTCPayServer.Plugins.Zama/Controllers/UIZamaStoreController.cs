using BTCPayServer.Abstractions.Constants;
using BTCPayServer.Abstractions.Extensions;
using BTCPayServer.Abstractions.Models;
using BTCPayServer.Client;
using BTCPayServer.Data;
using BTCPayServer.Payments;
using BTCPayServer.Plugins.Zama.Evm;
using BTCPayServer.Plugins.Zama.Payments;
using BTCPayServer.Plugins.Zama.Services;
using BTCPayServer.Services.Invoices;
using BTCPayServer.Services.Stores;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;

namespace BTCPayServer.Plugins.Zama.Controllers;

/// <summary>What the store's cUSDC page sends.</summary>
public class ZamaStoreInput
{
    public string? MerchantAddress { get; set; }
    public bool Enabled { get; set; }
}

/// <summary>What the store's cUSDC page shows.</summary>
public sealed class ZamaStoreViewModel : ZamaStoreInput
{
    public required ZamaSettings Settings { get; init; }
    public bool Saved { get; init; }
    public string? HelperDelegate { get; init; }
    public string? HelperProblem { get; init; }
    public DelegationState? Delegation { get; init; }
    /// <summary>The merchant page, set to delegate from the store's address to the helper's key; null until both are known.</summary>
    public string? DelegateLink { get; init; }
    /// <summary>The merchant page, for the store's totals of each month; null without a saved address.</summary>
    public string? BooksLink { get; init; }
    public ZamaListenerStatus? Listener { get; init; }
    /// <summary>The helper's tunnel through Nym's mixnet; null without that route, or while the helper does not answer.</summary>
    public NymTunnel? Tunnel { get; init; }
}

/// <summary>
/// The store's cUSDC page: the receiving address, the switch, and whether the store delegated decryption to the
/// helper's key, which the payment method needs before any invoice offers it.
/// </summary>
[Route("stores/{storeId}/zama")]
[AutoValidateAntiforgeryToken]
[Authorize(AuthenticationSchemes = AuthenticationSchemes.Cookie)]
[Authorize(Policy = Policies.CanModifyStoreSettings, AuthenticationSchemes = AuthenticationSchemes.Cookie)]
public sealed class UIZamaStoreController(
    ZamaSettings settings,
    PaymentMethodHandlerDictionary handlers,
    StoreRepository stores,
    DelegationChecker delegations,
    ZamaStatus status) : Controller
{
    static PaymentMethodId Pmi => ZamaSettings.PaymentMethodId;

    [HttpGet("")]
    public async Task<IActionResult> GetStoreSettings()
    {
        var store = HttpContext.GetStoreData();
        var config = store.GetPaymentMethodConfig<ZamaPaymentMethodConfig>(Pmi, handlers);
        var cancellationToken = HttpContext.RequestAborted;
        var (helper, helperProblem) = await delegations.GetHelperAsync(cancellationToken, fresh: settings.ThroughNym);
        DelegationState? delegation = null;
        string? delegateLink = null;
        string? booksLink = null;
        if (EvmFormat.TryNormalizeAddress(config?.MerchantAddress, out var merchant))
        {
            // The page is where a merchant comes back to after delegating: it reads the chain anew.
            delegation = await delegations.CheckAsync(merchant, cancellationToken, fresh: true);
            booksLink = Url.Content($"~/{ZamaSettings.PagesPath}/{settings.MerchantPage}")
                        + QueryString.Create("merchant", EvmFormat.ToChecksumAddress(merchant)).ToUriComponent();
            if (helper is not null)
                delegateLink = $"{booksLink}&delegate={EvmFormat.ToChecksumAddress(helper.Delegate)}";
        }
        return View(new ZamaStoreViewModel
        {
            Settings = settings,
            MerchantAddress = config?.MerchantAddress,
            Enabled = config is not null && !store.GetStoreBlob().IsExcluded(Pmi),
            Saved = config is not null,
            HelperDelegate = helper is null ? null : EvmFormat.ToChecksumAddress(helper.Delegate),
            HelperProblem = helperProblem,
            Delegation = delegation,
            DelegateLink = delegateLink,
            BooksLink = booksLink,
            Listener = status.Current,
            Tunnel = helper?.Tunnel,
        });
    }

    [HttpPost("")]
    public async Task<IActionResult> GetStoreSettings(ZamaStoreInput input)
    {
        var store = HttpContext.GetStoreData();
        var blob = store.GetStoreBlob();
        string message;
        if (string.IsNullOrWhiteSpace(input.MerchantAddress))
        {
            store.SetPaymentMethodConfig(handlers[Pmi], null);
            blob.SetExcluded(Pmi, true);
            message = "cUSDC is off, and the store's address is removed.";
        }
        else if (EvmFormat.TryNormalizeAddress(input.MerchantAddress, out var merchant))
        {
            store.SetPaymentMethodConfig(handlers[Pmi], new ZamaPaymentMethodConfig { MerchantAddress = EvmFormat.ToChecksumAddress(merchant) });
            blob.SetExcluded(Pmi, !input.Enabled);
            delegations.Forget(merchant);
            message = input.Enabled ? "Saved: cUSDC is on." : "Saved: cUSDC is off.";
        }
        else
        {
            ModelState.AddModelError(nameof(input.MerchantAddress),
                "Enter the address that receives the store's cUSDC: 0x and 40 hex digits, with a correct checksum if it is in mixed case.");
            return await GetStoreSettings();
        }
        store.SetStoreBlob(blob);
        await stores.UpdateStore(store);
        TempData.SetStatusMessageModel(new StatusMessageModel { Message = message, Severity = StatusMessageModel.StatusSeverity.Success });
        return RedirectToAction(nameof(GetStoreSettings), new { storeId = store.Id });
    }
}
