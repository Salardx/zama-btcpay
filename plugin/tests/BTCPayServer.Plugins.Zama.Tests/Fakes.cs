using System.Net;
using System.Text;
using System.Text.Json.Nodes;

namespace BTCPayServer.Plugins.Zama.Tests;

/// <summary>An HTTP server in memory: records every request with its body, and answers with <c>respond</c>.</summary>
sealed class FakeHttp(Func<HttpRequestMessage, string, CancellationToken, Task<HttpResponseMessage>> respond) : HttpMessageHandler
{
    public FakeHttp(Func<HttpRequestMessage, string, HttpResponseMessage> respond) : this((request, body, _) => Task.FromResult(respond(request, body)))
    {
    }

    public List<(HttpRequestMessage Request, string Body)> Requests { get; } = [];

    protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
    {
        var body = request.Content is null ? "" : await request.Content.ReadAsStringAsync(cancellationToken);
        Requests.Add((request, body));
        return await respond(request, body, cancellationToken);
    }

    public static HttpResponseMessage Json(HttpStatusCode status, string json) =>
        new(status) { Content = new StringContent(json, Encoding.UTF8, "application/json") };

    /// <summary>
    /// A JSON-RPC node that answers each method with <paramref name="results"/>, a JSON value per method name. A list of
    /// calls it answers from the last to the first, for a node may take any order.
    /// </summary>
    public static FakeHttp Node(Func<string, JsonNode, string> results) => new((_, body) =>
    {
        string Answer(JsonNode? call) =>
            $$"""{"jsonrpc":"2.0","id":{{call!["id"]!.ToJsonString()}},"result":{{results(call["method"]!.GetValue<string>(), call["params"]!)}}}""";
        var request = JsonNode.Parse(body)!;
        return Json(HttpStatusCode.OK, request is JsonArray calls ? $"[{string.Join(',', calls.Reverse().Select(Answer))}]" : Answer(request));
    });
}

/// <summary>The filter in a block's header: 2,048 bits as hex, the lowest last.</summary>
static class Filter
{
    public static readonly string Empty = Of();
    /// <summary>With the bits of the testnet's checkout and of InvoicePaid, as viem's keccak256 gives them.</summary>
    public static readonly string Paid = Of(1384, 281, 574, 1534, 68, 243);

    public static string Of(params int[] bits)
    {
        var filter = new byte[256];
        foreach (var bit in bits)
            filter[^(bit / 8 + 1)] |= (byte)(1 << (bit % 8));
        return "0x" + Convert.ToHexStringLower(filter);
    }
}

/// <summary>A clock that shows the time it is set to, and moves on to its next timer when told.</summary>
sealed class FakeClock(DateTimeOffset now) : TimeProvider
{
    readonly List<FakeTimer> timers = [];

    public DateTimeOffset Now { get; set; } = now;

    public override DateTimeOffset GetUtcNow() => Now;

    public override ITimer CreateTimer(TimerCallback callback, object? state, TimeSpan dueTime, TimeSpan period)
    {
        var timer = new FakeTimer(this, () => callback(state), Now + dueTime);
        lock (timers)
            timers.Add(timer);
        return timer;
    }

    /// <summary>
    /// Moves on to the next timer and lets it go off, in this thread: what waited for it runs on before this returns.
    /// Whether there was one.
    /// </summary>
    public bool Ring()
    {
        FakeTimer? next;
        lock (timers)
        {
            next = timers.MinBy(timer => timer.At);
            if (next is null)
                return false;
            timers.Remove(next);
        }
        if (next.At > Now)
            Now = next.At;
        next.Ring();
        return true;
    }

    sealed class FakeTimer(FakeClock clock, Action ring, DateTimeOffset at) : ITimer
    {
        public DateTimeOffset At => at;
        public Action Ring => ring;
        public bool Change(TimeSpan dueTime, TimeSpan period) => throw new NotSupportedException();

        public void Dispose()
        {
            lock (clock.timers)
                clock.timers.Remove(this);
        }

        public ValueTask DisposeAsync()
        {
            Dispose();
            return ValueTask.CompletedTask;
        }
    }
}
