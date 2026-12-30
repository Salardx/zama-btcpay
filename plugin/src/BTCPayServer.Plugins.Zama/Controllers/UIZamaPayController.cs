using System.Collections.Frozen;
using System.Reflection;
using BTCPayServer.Filters;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;

namespace BTCPayServer.Plugins.Zama.Controllers;

/// <summary>
/// Serves the pay page, the merchant page and the page that shows a store's proof, built in ../web and embedded in this
/// assembly, with their scripts, each page in two forms: one talks over https to the chain's node and Zama's relayer,
/// the other through Nym's mixnet, from a hidden frame of its own. Public, like the checkout. Every response carries its
/// own content security policy: Zama's SDK compiles WebAssembly, decodes it through a data: URL and runs its threads
/// from blob: URLs. Nothing leaves in a Referer header: the pay page's address holds the invoice's reference and amount.
/// </summary>
/// <remarks>
/// BTCPay Server's global filters set these headers again as each response starts, over what an action set: its policy
/// for every page (<c>script-src 'self'</c>) would stop Zama's WebAssembly and workers, its Referrer-Policy is
/// same-origin, and its X-Frame-Options would keep the tunnel's frame out of our own page too. A controller's own
/// filters take the place of the global ones: these turn BTCPay's policy off, since the action sets the whole policy
/// itself, ask for no Referer at all, and leave the frame to this server's own pages.
/// </remarks>
[Route(ZamaSettings.PagesPath)]
[AllowAnonymous]
[ContentSecurityPolicy(Enabled = false)]
[ReferrerPolicy("no-referrer")]
[XFrameOptions(XFrameOptionsAttribute.XFrameOptions.SameOrigin)]
public sealed class UIZamaPayController : Controller
{
    /// <summary>The page of the hidden frame in which the tunnel through Nym's mixnet runs.</summary>
    internal const string TunnelPage = "nym-tunnel.html";

    const string CommonPolicy =
        "default-src 'self'; script-src 'self' 'wasm-unsafe-eval' blob:; img-src 'self' data:; style-src 'self'; object-src 'none'; " +
        "base-uri 'none'; form-action 'self'; frame-ancestors 'none'; ";

    internal const string DirectPolicy = CommonPolicy + "worker-src 'self' blob:; connect-src 'self' https: data:";

    /// <summary>
    /// For the pages that go through Nym's mixnet: they may call this server and nobody else, so the browser itself
    /// refuses a call to the node or the relayer around the mixnet. Their workers start from blob: URLs alone, which are
    /// bound by the page's policy; a worker from a file would come with the file's own.
    /// </summary>
    internal const string NymPolicy = CommonPolicy + "worker-src blob:; connect-src 'self' data: blob:";

    /// <summary>For the tunnel's frame: it may call Nym's directory and, over wss:, its gateways, and nobody else.</summary>
    internal const string TunnelPolicy =
        "default-src 'none'; script-src 'self' 'wasm-unsafe-eval' blob:; worker-src blob:; connect-src wss: https://validator.nymtech.net; " +
        "base-uri 'none'; form-action 'none'; frame-ancestors 'self'";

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
        headers.ContentSecurityPolicy = PolicyOf(path);
        headers.XContentTypeOptions = "nosniff";
        // The scripts' names carry a hash of their content, so they never change; the pages name the scripts of the
        // plugin version that serves them, so they are asked for anew every time.
        headers.CacheControl = path.StartsWith("assets/", StringComparison.Ordinal) ? "public, max-age=31536000, immutable" : "no-cache";
        return File(content, ContentType(path));
    }

    static string PolicyOf(string path) =>
        path == TunnelPage ? TunnelPolicy
        : path.EndsWith("-nym.html", StringComparison.Ordinal) ? NymPolicy
        : DirectPolicy;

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
