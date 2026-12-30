using System.Globalization;
using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Numerics;
using System.Text.Json.Nodes;

namespace BTCPayServer.Plugins.Zama.Services;

/// <summary>Why the helper could not decrypt, in the helper's own terms.</summary>
public enum HelperFailureKind
{
    /// <summary>The merchant has not delegated decryption of the token to the helper's key, or the delegation expired.</summary>
    NotDelegated,
    /// <summary>The merchant may not decrypt that amount: it was not paid to them.</summary>
    NotEntitled,
    /// <summary>Try again later: the relayer is busy, or a fresh delegation has not reached it yet.</summary>
    RetryLater,
    /// <summary>The helper is not set up, cannot be reached, refused our secret or answered something unreadable.</summary>
    Unavailable,
}

public sealed class HelperException(HelperFailureKind kind, string message, Exception? inner = null) : Exception(message, inner)
{
    public HelperFailureKind Kind { get; } = kind;
}

/// <summary>What the helper says about itself: the key merchants delegate to, its chain, and its tunnel if this server uses one.</summary>
public sealed record HelperInfo(string Delegate, long ChainId, NymTunnel? Tunnel = null);

/// <summary>The helper's tunnel through Nym's mixnet, as the helper reports it.</summary>
/// <param name="Stands">Whether a tunnel stands. While none does, requests wait for the next one; none goes another way.</param>
/// <param name="Since">Since when a tunnel stands, or since when none does.</param>
/// <param name="Exit">The address that the chain's node and Zama's relayer see: the mixnet's exit, not this server's.</param>
/// <param name="LastProblem">Why the last tunnel ended or did not come up.</param>
/// <param name="Refused">Hosts that something tried to reach around the mixnet; the helper refused each.</param>
public sealed record NymTunnel(bool Stands, DateTimeOffset? Since, string? Exit, string? LastProblem, IReadOnlyList<string> Refused);

/// <summary>
/// The decryption helper next to BTCPay Server (../helper): a small Node service on Zama's SDK, which is TypeScript
/// only. It holds a key with no funds that merchants delegate decryption to, and turns encrypted amount handles into
/// numbers for them. It can read every cUSDC amount of a merchant who delegated; it can move nothing.
/// </summary>
public sealed class HelperClient(HttpClient http, ZamaSettings settings)
{
    /// <summary>The helper's handles per request; it refuses more.</summary>
    public const int MaxHandles = 50;

    public async Task<HelperInfo> GetInfoAsync(CancellationToken cancellationToken)
    {
        var body = await SendAsync(HttpMethod.Get, "v1/info", null, cancellationToken);
        if (!Evm.EvmFormat.TryNormalizeAddress(Text(body["delegate"]), out var normalized))
            throw new HelperException(HelperFailureKind.Unavailable, "The helper named no valid delegate address.");
        var chainId = body["chainId"] is JsonValue chain && chain.TryGetValue<long>(out var id) ? id : 0;
        return new HelperInfo(normalized, chainId, settings.ThroughNym ? Tunnel(body["route"] as JsonObject) : null);
    }

    /// <summary>The tunnel in the helper's own words. A helper that names another route, or none as older ones do, is of no use here.</summary>
    static NymTunnel Tunnel(JsonObject? route)
    {
        if (Text(route?["name"]) != "nym")
            throw new HelperException(HelperFailureKind.Unavailable, "The helper does not go through Nym's mixnet: start it with HELPER_ROUTE=nym.");
        return new NymTunnel(
            Text(route?["state"]) == "ready",
            DateTimeOffset.TryParse(Text(route?["since"]), CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal, out var since) ? since : null,
            Text(route?["exit"]),
            Text(route?["lastProblem"]),
            route?["refused"] is JsonArray refused ? refused.Select(Text).OfType<string>().ToArray() : []);
    }

    /// <summary>The amounts behind <paramref name="handles"/>, in token units, decrypted for <paramref name="delegator"/>.</summary>
    public async Task<IReadOnlyDictionary<string, BigInteger>> DecryptAsync(string delegator, string contract, IReadOnlyCollection<string> handles,
        CancellationToken cancellationToken)
    {
        if (handles.Count is 0 or > MaxHandles)
            throw new ArgumentOutOfRangeException(nameof(handles), $"Between 1 and {MaxHandles} handles per request.");
        var request = new JsonObject
        {
            ["delegator"] = delegator,
            ["contract"] = contract,
            ["handles"] = new JsonArray(handles.Select(h => (JsonNode)h.ToLowerInvariant()).ToArray()),
        };
        var body = await SendAsync(HttpMethod.Post, "v1/decrypt", request, cancellationToken);
        if (body["values"] is not JsonObject values)
            throw new HelperException(HelperFailureKind.Unavailable, "The helper answered without values.");
        var result = new Dictionary<string, BigInteger>(StringComparer.OrdinalIgnoreCase);
        foreach (var handle in handles)
        {
            var text = Text(values[handle.ToLowerInvariant()]);
            if (text is null || !BigInteger.TryParse(text, NumberStyles.None, CultureInfo.InvariantCulture, out var units))
                throw new HelperException(HelperFailureKind.Unavailable, $"The helper sent no amount for {handle}.");
            result[handle] = units;
        }
        return result;
    }

    async Task<JsonObject> SendAsync(HttpMethod method, string path, JsonObject? content, CancellationToken cancellationToken)
    {
        if (settings.HelperUri is null || string.IsNullOrEmpty(settings.HelperToken))
            throw new HelperException(HelperFailureKind.Unavailable, "The decryption helper is not set up: set ZAMA_HELPER_URL and ZAMA_HELPER_TOKEN.");
        using var request = new HttpRequestMessage(method, new Uri(settings.HelperUri, path));
        request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", settings.HelperToken);
        if (content is not null)
            request.Content = JsonContent.Create(content);
        try
        {
            using var response = await http.SendAsync(request, cancellationToken);
            var body = await response.Content.ReadFromJsonAsync<JsonObject>(cancellationToken)
                       ?? throw new HelperException(HelperFailureKind.Unavailable, "The helper sent an empty answer.");
            if (response.IsSuccessStatusCode)
                return body;
            var code = Text(body["error"]);
            var message = Text(body["message"]) ?? $"HTTP {(int)response.StatusCode}";
            throw new HelperException(KindOf(response.StatusCode, code), $"The helper refused: {message}");
        }
        catch (Exception ex) when (ex is HttpRequestException or System.Text.Json.JsonException or InvalidOperationException
                                   || (ex is TaskCanceledException && !cancellationToken.IsCancellationRequested))
        {
            throw new HelperException(HelperFailureKind.Unavailable, $"The helper cannot be reached: {ex.Message}", ex);
        }
    }

    /// <summary>The text in <paramref name="node"/>, or null when it holds none: a helper that answers otherwise is unavailable, not a crash.</summary>
    static string? Text(JsonNode? node) => node is JsonValue value && value.TryGetValue<string>(out var text) ? text : null;

    internal static HelperFailureKind KindOf(HttpStatusCode status, string? code) => code switch
    {
        "not_delegated" => HelperFailureKind.NotDelegated,
        "not_entitled" => HelperFailureKind.NotEntitled,
        "retry_later" => HelperFailureKind.RetryLater,
        _ when status is HttpStatusCode.ServiceUnavailable or HttpStatusCode.TooManyRequests => HelperFailureKind.RetryLater,
        _ => HelperFailureKind.Unavailable,
    };
}
