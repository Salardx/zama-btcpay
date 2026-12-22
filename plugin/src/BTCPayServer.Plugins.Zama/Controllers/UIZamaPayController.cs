using System.Collections.Frozen;
using System.Reflection;
using BTCPayServer.Filters;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;

namespace BTCPayServer.Plugins.Zama.Controllers;

/// <summary>
/// Serves the pay page and the merchant page, built in ../web and embedded in this assembly, with their scripts.
/// Public, like the checkout. Every response carries its own content security policy: Zama's SDK compiles
/// WebAssembly, decodes it through a data: URL and runs its threads from blob: URLs, and the pages talk over https
/// to the chain's node and Zama's relayer. Nothing leaves in a Referer header: the pay page's address holds the
/// invoice's reference and amount.
/// </summary>
/// <remarks>
/// BTCPay Server's global filters set both headers again as each response starts, over what an action set: its policy
/// for every page (<c>script-src 'self'</c>) would stop Zama's WebAssembly and workers, and its Referrer-Policy is
/// same-origin. A controller's own filters take the place of the global ones: this one turns BTCPay's policy off, since
/// the action sets the whole policy itself, and asks for no Referer at all.
/// </remarks>
[Route(ZamaSettings.PagesPath)]
[AllowAnonymous]
[ContentSecurityPolicy(Enabled = false)]
[ReferrerPolicy("no-referrer")]
public sealed class UIZamaPayController : Controller
{
    internal const string ContentSecurityPolicy =
        "default-src 'self'; script-src 'self' 'wasm-unsafe-eval' blob:; worker-src 'self' blob:; connect-src 'self' https: data:; " +
        "img-src 'self' data:; style-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";

    const string Prefix = "ZamaWeb/";
    static readonly Assembly Pages = typeof(UIZamaPayController).Assembly;

    /// <summary>What is served ("pay.html", "assets/pay-1a2b3c.js"), to the embedded resource that holds it.</summary>
    internal static readonly FrozenDictionary<string, string> Files = Pages.GetManifestResourceNames()
        .Where(name => name.StartsWith(Prefix, StringComparison.Ordinal))
        .ToFrozenDictionary(name => name[Prefix.Length..].Replace('\\', '/'), name => name, StringComparer.Ordinal);

    [HttpGet("{**path}")]
    public IActionResult Get(string? path)
    {
        if (path is null || !Files.TryGetValue(path, out var resource) || Pages.GetManifestResourceStream(resource) is not { } content)
            return NotFound();
        var headers = Response.Headers;
        headers.ContentSecurityPolicy = ContentSecurityPolicy;
        headers.XContentTypeOptions = "nosniff";
        // The scripts' names carry a hash of their content, so they never change; the pages name the scripts of the
        // plugin version that serves them, so they are asked for anew every time.
        headers.CacheControl = path.StartsWith("assets/", StringComparison.Ordinal) ? "public, max-age=31536000, immutable" : "no-cache";
        return File(content, ContentType(path));
    }

    internal static string ContentType(string path) => Path.GetExtension(path).ToLowerInvariant() switch
    {
        ".html" => "text/html; charset=utf-8",
        ".js" => "text/javascript; charset=utf-8",
        ".css" => "text/css; charset=utf-8",
        ".wasm" => "application/wasm",
        ".svg" => "image/svg+xml",
        ".json" => "application/json",
        _ => "application/octet-stream",
    };
}
