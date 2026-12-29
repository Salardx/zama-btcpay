using System.Collections.Concurrent;
using System.Globalization;
using System.Net;
using System.Text.Json.Nodes;

namespace BTCPayServer.Plugins.Zama.Tests.Host;

/// <summary>One request to decrypt, as the helper received it.</summary>
internal sealed record DecryptRequest(string Delegator, string Contract, string[] Handles);

/// <summary>
/// The decryption helper as the plugin talks to it: its key and chain on /v1/info, and on /v1/decrypt the amounts the
/// test set for each handle, behind the bearer secret. While busy it answers "retry later", as it does when Zama's
/// relayer is. With a node it is a helper on the route through Nym's mixnet: it names its tunnel and asks the node for
/// the server, on requests that say which route they need.
/// </summary>
internal sealed class FakeHelper(string delegateAddress, long chainId, string secret, FakeBscNode? node = null) : LoopbackServer
{
    /// <summary>The mixnet's exit that the helper names.</summary>
    public const string Exit = "203.0.113.7";

    readonly ConcurrentDictionary<string, ulong> amounts = new(StringComparer.OrdinalIgnoreCase);
    readonly ConcurrentQueue<DecryptRequest> requests = new();
    int refused;
    volatile bool busy;

    /// <summary>Whether the helper answers every request to decrypt with "retry later".</summary>
    public bool Busy
    {
        get => busy;
        set => busy = value;
    }

    /// <summary>The requests to decrypt so far, busy or not.</summary>
    public DecryptRequest[] Requests => requests.ToArray();

    /// <summary>Requests without the right secret.</summary>
    public int Refused => Volatile.Read(ref refused);

    /// <summary>What <paramref name="handle"/> decrypts to, in the token's units.</summary>
    public void SetAmount(string handle, ulong units) => amounts[handle] = units;

    protected override (int Status, string Json) Answer(HttpListenerRequest request, string body)
    {
        if (request.Headers["Authorization"] != "Bearer " + secret)
        {
            Interlocked.Increment(ref refused);
            return (401, """{"error":"unauthorized","message":"wrong or missing secret"}""");
        }
        return (request.HttpMethod, request.Url!.AbsolutePath) switch
        {
            _ when node is not null && request.Headers["Helper-Route"] != "nym" => (400, """{"error":"bad_request","message":"no Helper-Route"}"""),
            ("GET", "/v1/info") => (200, Info()),
            ("POST", "/v1/rpc") when node is not null => (200, node.Answer(body)),
            ("POST", "/v1/decrypt") => Decrypt(JsonNode.Parse(body)!.AsObject()),
            _ => (404, """{"error":"not_found","message":"no such route"}"""),
        };
    }

    string Info()
    {
        var info = new JsonObject { ["delegate"] = delegateAddress, ["chainId"] = chainId };
        if (node is not null)
            info["route"] = new JsonObject
            {
                ["name"] = "nym",
                ["state"] = "ready",
                ["since"] = "2026-12-29T06:00:00.000Z",
                ["exit"] = Exit,
                ["refused"] = new JsonArray(),
            };
        return info.ToJsonString();
    }

    (int Status, string Json) Decrypt(JsonObject request)
    {
        var handles = request["handles"]!.AsArray().Select(handle => handle!.GetValue<string>()).ToArray();
        requests.Enqueue(new DecryptRequest(request["delegator"]!.GetValue<string>(), request["contract"]!.GetValue<string>(), handles));
        if (busy)
            return (503, """{"error":"retry_later","message":"the relayer is busy"}""");
        var values = new JsonObject();
        foreach (var handle in handles)
        {
            if (!amounts.TryGetValue(handle, out var units))
                return (403, """{"error":"not_entitled","message":"the delegator may not decrypt that amount"}""");
            values[handle] = units.ToString(CultureInfo.InvariantCulture);
        }
        return (200, new JsonObject { ["values"] = values }.ToJsonString());
    }
}
