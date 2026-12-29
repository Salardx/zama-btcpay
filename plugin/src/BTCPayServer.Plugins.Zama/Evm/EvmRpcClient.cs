using System.Net.Http.Json;
using System.Text.Json.Nodes;

namespace BTCPayServer.Plugins.Zama.Evm;

/// <summary>A JSON-RPC call failed: the node answered with an error, an unexpected status or something unreadable.</summary>
public sealed class RpcException(string message, int? code = null, Exception? inner = null) : Exception(message, inner)
{
    public int? Code { get; } = code;

    /// <summary>
    /// "Pruned history unavailable": the node has dropped the receipts of a block it would have to look into. It still
    /// answers for the blocks whose header alone shows that they hold nothing of what was asked for.
    /// </summary>
    public bool ReceiptsDropped => Code == 4444;
}

/// <summary>One log as <c>eth_getLogs</c> returns it.</summary>
public sealed record RpcLog(string Address, string[] Topics, string Data, long BlockNumber, string TransactionHash, long LogIndex, bool Removed);

/// <summary>
/// The JSON-RPC calls the plugin makes: the chain's id, the newest block, a block's time, logs and read-only calls.
/// Nothing it sends can move funds, and it holds no key. They go to a node, or, with <c>viaHelper</c>, to the helper,
/// which takes them to its node through Nym's mixnet.
/// </summary>
public sealed class EvmRpcClient(HttpClient http, Uri endpoint, bool viaHelper = false)
{
    long nextId;

    public async Task<long> ChainIdAsync(CancellationToken cancellationToken) =>
        Number(Text(await CallAsync("eth_chainId", [], cancellationToken), "eth_chainId"), "eth_chainId");

    public async Task<long> BlockNumberAsync(CancellationToken cancellationToken) =>
        Number(Text(await CallAsync("eth_blockNumber", [], cancellationToken), "eth_blockNumber"), "eth_blockNumber");

    /// <summary>When a block was made, from its header.</summary>
    public async Task<DateTimeOffset> BlockTimeAsync(long number, CancellationToken cancellationToken) =>
        await TryBlockTimeAsync(number, cancellationToken) ?? throw new RpcException($"The node does not have block {number}.");

    /// <summary>When a block was made, from its header; null when the node does not have the block.</summary>
    public async Task<DateTimeOffset?> TryBlockTimeAsync(long number, CancellationToken cancellationToken)
    {
        var result = await CallAsync("eth_getBlockByNumber", [EvmFormat.Quantity(number), false], cancellationToken);
        if (result is null)
            return null;
        if (result is not JsonObject block)
            throw new RpcException("eth_getBlockByNumber returned something that is not a block.");
        var seconds = Number(Text(block["timestamp"], "eth_getBlockByNumber"), "eth_getBlockByNumber");
        if (seconds < 0 || seconds > DateTimeOffset.MaxValue.ToUnixTimeSeconds())
            throw new RpcException($"eth_getBlockByNumber gave block {number} the time {seconds}.");
        return DateTimeOffset.FromUnixTimeSeconds(seconds);
    }

    /// <summary>The logs of <paramref name="address"/> whose first topic is <paramref name="topic0"/>, in a span of blocks.</summary>
    public async Task<IReadOnlyList<RpcLog>> GetLogsAsync(string address, string topic0, long fromBlock, long toBlock, CancellationToken cancellationToken)
    {
        var filter = new JsonObject
        {
            ["address"] = address,
            ["topics"] = new JsonArray(topic0),
            ["fromBlock"] = EvmFormat.Quantity(fromBlock),
            ["toBlock"] = EvmFormat.Quantity(toBlock),
        };
        var result = await CallAsync("eth_getLogs", [filter], cancellationToken) as JsonArray
                     ?? throw new RpcException("eth_getLogs returned no list.");
        var logs = new List<RpcLog>(result.Count);
        foreach (var node in result)
        {
            if (node is not JsonObject log)
                throw new RpcException("eth_getLogs returned an entry that is not an object.");
            logs.Add(new RpcLog(
                Address: OptionalText(log["address"], "eth_getLogs") ?? "",
                Topics: log["topics"] is JsonArray topics ? topics.Select(t => OptionalText(t, "eth_getLogs") ?? "").ToArray() : [],
                Data: OptionalText(log["data"], "eth_getLogs") ?? "0x",
                BlockNumber: Number(Text(log["blockNumber"], "eth_getLogs"), "eth_getLogs"),
                TransactionHash: OptionalText(log["transactionHash"], "eth_getLogs") ?? "",
                LogIndex: Number(Text(log["logIndex"], "eth_getLogs"), "eth_getLogs"),
                Removed: log["removed"] is JsonValue removed && removed.TryGetValue<bool>(out var gone) && gone));
        }
        return logs;
    }

    /// <summary>A read-only call at the newest block: the raw return data.</summary>
    public async Task<string> CallContractAsync(string to, string data, CancellationToken cancellationToken) =>
        Text(await CallAsync("eth_call", [new JsonObject { ["to"] = to, ["data"] = data }, "latest"], cancellationToken), "eth_call");

    static string? OptionalText(JsonNode? node, string method) => node is null ? null : Text(node, method);

    /// <summary>A hex quantity; a node that sends something else fails as a node does.</summary>
    static long Number(string text, string method)
    {
        try
        {
            return (long)EvmFormat.ParseQuantity(text);
        }
        catch (Exception ex) when (ex is FormatException or OverflowException)
        {
            throw new RpcException($"{method} returned {text}, which is not a number.", inner: ex);
        }
    }

    static string Text(JsonNode? node, string method)
    {
        try
        {
            return node?.GetValue<string>() ?? throw new RpcException($"{method} returned nothing.");
        }
        catch (InvalidOperationException ex)
        {
            throw new RpcException($"{method} returned something that is not text.", inner: ex);
        }
    }

    /// <summary>What an answer that is no success says. The helper names its reason; a node's own words are not passed on.</summary>
    async Task<string> RefusalAsync(HttpResponseMessage response, CancellationToken cancellationToken)
    {
        var status = $"HTTP {(int)response.StatusCode}";
        if (!viaHelper)
            return $"the node answered {status}.";
        var body = await response.Content.ReadFromJsonAsync<JsonObject>(cancellationToken);
        return body?["message"] is JsonValue text && text.TryGetValue<string>(out var reason)
            ? $"the helper answered {status}: {reason}"
            : $"the helper answered {status}.";
    }

    async Task<JsonNode?> CallAsync(string method, JsonArray parameters, CancellationToken cancellationToken)
    {
        var request = new JsonObject
        {
            ["jsonrpc"] = "2.0",
            ["id"] = Interlocked.Increment(ref nextId),
            ["method"] = method,
            ["params"] = parameters,
        };
        JsonObject? body;
        try
        {
            // Not PostAsJsonAsync: BTCPay Server adds a Newtonsoft one of the same name.
            using var content = JsonContent.Create(request);
            using var response = await http.PostAsync(endpoint, content, cancellationToken);
            if (!response.IsSuccessStatusCode)
                throw new RpcException($"{method}: {await RefusalAsync(response, cancellationToken)}");
            body = await response.Content.ReadFromJsonAsync<JsonObject>(cancellationToken);
        }
        // A TaskCanceledException that the caller did not ask for is HttpClient's timeout. InvalidOperationException:
        // an answer that is JSON but no object, or in a character set that cannot be read.
        catch (Exception ex) when (ex is HttpRequestException or System.Text.Json.JsonException or InvalidOperationException
                                   || (ex is TaskCanceledException && !cancellationToken.IsCancellationRequested))
        {
            throw new RpcException($"{method}: {ex.Message}", inner: ex);
        }
        if (body is null)
            throw new RpcException($"{method}: the node sent an empty answer.");
        if (body["error"] is JsonObject error)
        {
            var message = error["message"] is JsonValue text && text.TryGetValue<string>(out var said) ? said : "error";
            int? code = error["code"] is JsonValue number && number.TryGetValue<int>(out var value) ? value : null;
            throw new RpcException($"{method}: {message}", code);
        }
        return body["result"];
    }
}
