using System.Net;
using System.Reflection;
using BTCPayServer.Filters;
using BTCPayServer.Plugins.Zama.Controllers;
using BTCPayServer.Security;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Hosting.Server;
using Microsoft.AspNetCore.Hosting.Server.Features;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.Mvc.ApplicationParts;
using Microsoft.Extensions.DependencyInjection;

namespace BTCPayServer.Plugins.Zama.Tests;

/// <summary>
/// The pay pages through ASP.NET Core's MVC pipeline with the global filters BTCPay Server's Startup adds, which set
/// their own security headers as each response starts. In-process, on a loopback port, for the length of the test.
/// </summary>
public class PayPageTests
{
    [Fact]
    public async Task Keep_their_own_headers_under_BTCPay_Servers_filters()
    {
        var builder = WebApplication.CreateSlimBuilder();
        builder.WebHost.UseKestrel().UseUrls("http://127.0.0.1:0");
        builder.Services.AddScoped<ContentSecurityPolicies>();
        builder.Services.AddControllers(options =>
            {
                // As in BTCPay Server's Startup.
                options.Filters.Add(new XFrameOptionsAttribute(XFrameOptionsAttribute.XFrameOptions.Deny));
                options.Filters.Add(new XContentTypeOptionsAttribute("nosniff"));
                options.Filters.Add(new ReferrerPolicyAttribute("same-origin"));
                options.Filters.Add(new ContentSecurityPolicyAttribute(CSPTemplate.AntiXSS));
            })
            .ConfigureApplicationPartManager(parts =>
            {
                parts.ApplicationParts.Clear();
                parts.ApplicationParts.Add(new ControllersPart(typeof(UIZamaPayController), typeof(HeaderControlController)));
            });
        await using var app = builder.Build();
        app.MapControllers();
        await app.StartAsync();
        var address = app.Services.GetRequiredService<IServer>().Features.Get<IServerAddressesFeature>()!.Addresses.Single();
        using var http = new HttpClient { BaseAddress = new Uri(address) };

        // A controller without filters of its own gets BTCPay's headers, whatever its action set: the filters are in force.
        using (var control = await http.GetAsync("/header-control"))
        {
            Assert.Equal("script-src 'self'", Header(control, "Content-Security-Policy"));
            Assert.Equal("same-origin", Header(control, "Referrer-Policy"));
            Assert.Equal("DENY", Header(control, "X-Frame-Options"));
        }

        foreach (var (name, policy) in new[]
                 {
                     ("pay.html", UIZamaPayController.DirectPolicy), ("merchant.html", UIZamaPayController.DirectPolicy),
                     ("proof.html", UIZamaPayController.DirectPolicy), ("proof-nym.html", UIZamaPayController.NymPolicy),
                     ("pay-nym.html", UIZamaPayController.NymPolicy), ("merchant-nym.html", UIZamaPayController.NymPolicy),
                     ("nym-tunnel.html", UIZamaPayController.TunnelPolicy),
                 })
        {
            using var page = await http.GetAsync($"/{ZamaSettings.PagesPath}/{name}");
            Assert.Equal(HttpStatusCode.OK, page.StatusCode);
            Assert.Equal(policy, Header(page, "Content-Security-Policy"));
            // The tunnel runs in a frame of the page; the policies' frame-ancestors decide where browsers know them.
            Assert.Equal("SAMEORIGIN", Header(page, "X-Frame-Options"));
            Assert.Equal("no-referrer", Header(page, "Referrer-Policy"));
            Assert.Equal("nosniff", Header(page, "X-Content-Type-Options"));
            Assert.Equal("no-cache", page.Headers.CacheControl?.ToString());
            Assert.Equal("text/html", page.Content.Headers.ContentType?.MediaType);
        }

        var script = UIZamaPayController.Files.Keys.First(name => name.StartsWith("assets/", StringComparison.Ordinal) && name.EndsWith(".js", StringComparison.Ordinal));
        using var asset = await http.GetAsync($"/{ZamaSettings.PagesPath}/{script}");
        Assert.Equal(HttpStatusCode.OK, asset.StatusCode);
        Assert.Equal(UIZamaPayController.DirectPolicy, Header(asset, "Content-Security-Policy"));
        Assert.Equal("no-referrer", Header(asset, "Referrer-Policy"));
        Assert.Contains("immutable", asset.Headers.CacheControl?.ToString());
        Assert.Equal("text/javascript", asset.Content.Headers.ContentType?.MediaType);

        // The demo store's page is not served by the plugin.
        using var missing = await http.GetAsync($"/{ZamaSettings.PagesPath}/index.html");
        Assert.Equal(HttpStatusCode.NotFound, missing.StatusCode);

        await app.StopAsync();
    }

    static string? Header(HttpResponseMessage response, string name) =>
        response.Headers.TryGetValues(name, out var values) ? string.Join(", ", values) : null;

    /// <summary>An application part made of the given controllers alone.</summary>
    sealed class ControllersPart(params Type[] controllers) : ApplicationPart, IApplicationPartTypeProvider
    {
        public override string Name => "Zama pay pages";

        public IEnumerable<TypeInfo> Types => controllers.Select(type => type.GetTypeInfo());
    }
}

/// <summary>Sets both headers BTCPay's filters set, to other values, and has no filters of its own.</summary>
[Route("header-control")]
public sealed class HeaderControlController : Controller
{
    [HttpGet]
    public IActionResult Get()
    {
        Response.Headers.ContentSecurityPolicy = "default-src *";
        Response.Headers["Referrer-Policy"] = "unsafe-url";
        return Content("control");
    }
}
