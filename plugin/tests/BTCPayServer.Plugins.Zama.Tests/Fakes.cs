using System.Net;
using System.Text;
using System.Text.Json.Nodes;

namespace BTCPayServer.Plugins.Zama.Tests;

/// <summary>An HTTP server in memory: records every request with its body, and answers with <c>respond</c>.</summary>
sealed class FakeHttp(Func<HttpRequestMessage, string, HttpResponseMessage> respond) : HttpMessageHandler
{
    public List<(HttpRequestMessage Request, string Body)> Requests { get; } = [];

    protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
    {
        var body = request.Content is null ? "" : await request.Content.ReadAsStringAsync(cancellationToken);
        Requests.Add((request, body));
        return respond(request, body);
    }

    public static HttpResponseMessage Json(HttpStatusCode status, string json) =>
        new(status) { Content = new StringContent(json, Encoding.UTF8, "application/json") };

    /// <summary>A JSON-RPC node that answers each method with <paramref name="results"/>, a JSON value per method name.</summary>
    public static FakeHttp Node(Func<string, JsonNode, string> results) => new((_, body) =>
    {
        var request = JsonNode.Parse(body)!;
        var method = request["method"]!.GetValue<string>();
        var id = request["id"]!.ToJsonString();
        return Json(HttpStatusCode.OK, $$"""{"jsonrpc":"2.0","id":{{id}},"result":{{results(method, request["params"]!)}}}""");
    });
}

/// <summary>A clock that shows the time it is set to.</summary>
sealed class FakeClock(DateTimeOffset now) : TimeProvider
{
    public DateTimeOffset Now { get; set; } = now;

    public override DateTimeOffset GetUtcNow() => Now;
}
