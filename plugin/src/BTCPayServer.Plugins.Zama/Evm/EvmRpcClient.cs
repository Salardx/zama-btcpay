using System.Net.Http.Json;
using System.Text.Json.Nodes;

namespace BTCPayServer.Plugins.Zama.Evm;

/// <summary>A JSON-RPC call failed: the node answered with an error, an unexpected status or something unreadable.</summary>
public sealed class RpcException(string message, int? code = null, Exception? inner = null) : Exception(message, inner)
{
    public int? Code { get; } = code;

    /// <summary>
    /// The node has dropped the receipts of a block it would have to look into: "pruned history unavailable", or geth's
    /// "failed to get logs for block" when it does not know where its history begins. It still answers for the blocks
    /// whose header alone shows that they hold nothing of what was asked for.
    /// </summary>
    public bool ReceiptsDropped => Code == 4444 || Message.Contains("failed to get logs for block");

    /// <summary>The node, or the way to it, gave no answer or takes no call just now: it may have what it was asked for.</summary>
    public bool IsAway { get; init; }
}

/// <summary>One log as <c>eth_getLogs</c> returns it; with its block's time, if the node names it there or gave the block's header too.</summary>
public sealed record RpcLog(string Address, string[] Topics, string Data, long BlockNumber, string TransactionHash, long LogIndex, bool Removed,
    DateTimeOffset? BlockTime = null);

/// <summary>
/// The JSON-RPC calls the plugin makes: the chain's id, the newest block, a block's time, logs and read-only calls.
/// Nothing it sends can move funds, and it holds no key. They go to a node, or, with <c>viaHelper</c>, to the helper,
/// which takes them to its node through Nym's mixnet. What the node no longer has comes from <c>blocksEndpoint</c>, a
/// node that keeps every block; without it, from the same node.
/// </summary>
public sealed class EvmRpcClient(HttpClient http, Uri endpoint, Uri? blocksEndpoint = null, bool viaHelper = false)
{
    /// <summary>The most calls in one request: BNB Chain's testnet node takes no more.</summary>
    internal const int MostCalls = 100;

    long nextId;

    /// <summary>The chain the node is on, or the one that keeps every block.</summary>
    public async Task<long> ChainIdAsync(CancellationToken cancellationToken, bool ofBlocks = false) =>
        Number(Text(await CallAsync("eth_chainId", [], cancellationToken, ofBlocks ? blocksEndpoint : null), "eth_chainId"), "eth_chainId");

    public async Task<long> BlockNumberAsync(CancellationToken cancellationToken) =>
        Number(Text(await CallAsync("eth_blockNumber", [], cancellationToken), "eth_blockNumber"), "eth_blockNumber");

    /// <summary>When a block was made, from its header.</summary>
    public async Task<DateTimeOffset> BlockTimeAsync(long number, CancellationToken cancellationToken) =>
        await TryBlockTimeAsync(number, cancellationToken) ?? throw new RpcException($"The node does not give block {number}.");

    /// <summary>When a block was made, from its header; null when the node does not have the block, or not any more, in whatever words.</summary>
    public async Task<DateTimeOffset?> TryBlockTimeAsync(long number, CancellationToken cancellationToken)
    {
        JsonNode? result;
        try
        {
            result = await CallAsync("eth_getBlockByNumber", [EvmFormat.Quantity(number), false], cancellationToken);
        }
        catch (RpcException ex) when (ex.Code is not null)
        {
            return null;
        }
        return result is null ? null : BlockTime(Header(result, number), number);
    }

    /// <summary>The header of the block <paramref name="number"/>, and of no other.</summary>
    static JsonObject Header(JsonNode? node, long number)
    {
        const string method = "eth_getBlockByNumber";
        if (node is not JsonObject block)
            throw new RpcException($"The node does not have block {number}.");
        var given = Number(Text(block["number"], method), method);
        return given == number ? block : throw new RpcException($"{method} gave block {given} for block {number}.");
    }

    static DateTimeOffset BlockTime(JsonObject block, long number)
    {
        var seconds = Text(block["timestamp"], "eth_getBlockByNumber");
        return TimeOf(seconds) ?? throw new RpcException($"eth_getBlockByNumber gave block {number} the time {seconds}.");
    }

    /// <summary>The time in a hex quantity of seconds; null if it is none, or before any block of a chain.</summary>
    static DateTimeOffset? TimeOf(string? seconds)
    {
        try
        {
            var number = (long)EvmFormat.ParseQuantity(seconds);
            return number > 0 ? DateTimeOffset.FromUnixTimeSeconds(number) : null;
        }
        catch (Exception ex) when (ex is FormatException or OverflowException or ArgumentOutOfRangeException)
        {
            return null;
        }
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
        return Logs(await CallAsync("eth_getLogs", [filter], cancellationToken), "eth_getLogs");
    }

    /// <summary>
    /// The same logs from the node that keeps every block, which may refuse eth_getLogs: the filter in a block's header
    /// tells whether the block may hold one, and only then are its receipts asked for.
    /// </summary>
    public async Task<IReadOnlyList<RpcLog>> GetLogsByHeadersAsync(string address, string topic0, long fromBlock, long toBlock, CancellationToken cancellationToken)
    {
        const string headers = "eth_getBlockByNumber";
        const string receipts = "eth_getBlockReceipts";
        var logs = new List<RpcLog>();
        for (var first = fromBlock; first <= toBlock; first += MostCalls)
        {
            var numbers = Enumerable.Range(0, (int)Math.Min(MostCalls, toBlock - first + 1)).Select(offset => first + offset).ToList();
            var blocks = await CallAllAsync(headers, numbers.Select(number => new JsonArray(EvmFormat.Quantity(number), false)), cancellationToken);
            foreach (var (number, node) in numbers.Zip(blocks))
            {
                var block = Header(node, number);
                var filter = OptionalText(block["logsBloom"], headers);
                if (!EvmFormat.MayLog(filter, address) || !EvmFormat.MayLog(filter, topic0))
                    continue;
                var time = BlockTime(block, number);
                if (await CallAsync(receipts, [EvmFormat.Quantity(number)], cancellationToken, blocksEndpoint) is not JsonArray all
                    || all.Count != (block["transactions"] as JsonArray)?.Count)
                    throw new RpcException($"The node does not have all receipts of block {number}.");
                logs.AddRange(all.SelectMany(receipt => Logs((receipt as JsonObject)?["logs"], receipts))
                    .Where(log => string.Equals(log.Address, address, StringComparison.OrdinalIgnoreCase)
                                  && string.Equals(log.Topics.FirstOrDefault(), topic0, StringComparison.OrdinalIgnoreCase))
                    .Select(log => log with { BlockTime = time }));
            }
        }
        return logs;
    }

    static List<RpcLog> Logs(JsonNode? list, string method)
    {
        if (list is not JsonArray entries)
            throw new RpcException($"{method} returned no list.");
        var logs = new List<RpcLog>(entries.Count);
        foreach (var node in entries)
        {
            if (node is not JsonObject log)
                throw new RpcException($"{method} returned an entry that is not an object.");
            logs.Add(new RpcLog(
                Address: OptionalText(log["address"], method) ?? "",
                Topics: log["topics"] is JsonArray topics ? topics.Select(t => OptionalText(t, method) ?? "").ToArray() : [],
                Data: OptionalText(log["data"], method) ?? "0x",
                BlockNumber: Number(Text(log["blockNumber"], method), method),
                TransactionHash: OptionalText(log["transactionHash"], method) ?? "",
                LogIndex: Number(Text(log["logIndex"], method), method),
                Removed: log["removed"] is JsonValue removed && removed.TryGetValue<bool>(out var gone) && gone,
                BlockTime: log["blockTimestamp"] is JsonValue time && time.TryGetValue<string>(out var seconds) ? TimeOf(seconds) : null));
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

    async Task<JsonNode?> CallAsync(string method, JsonArray parameters, CancellationToken cancellationToken, Uri? to = null) =>
        Result(await PostAsync(method, Request(method, parameters), to ?? endpoint, cancellationToken), method);

    /// <summary>
    /// The results of several calls of one method, in order, from the node that keeps every block: all in one request. One
    /// alone goes as it is, for a node that takes no lists.
    /// </summary>
    async Task<IReadOnlyList<JsonNode?>> CallAllAsync(string method, IEnumerable<JsonArray> calls, CancellationToken cancellationToken)
    {
        var requests = calls.Select(parameters => Request(method, parameters)).ToList();
        var to = blocksEndpoint ?? endpoint;
        if (requests.Count == 1)
            return [Result(await PostAsync(method, requests[0], to, cancellationToken), method)];
        var ids = requests.Select(request => request["id"]!.GetValue<long>()).ToList();
        var answer = await PostAsync(method, new JsonArray([.. requests]), to, cancellationToken);
        if (answer is not JsonArray list)
        {
            // A node that refuses the whole list says so once.
            Result(answer, method);
            throw new RpcException($"{method}: the node answered {ids.Count} calls with one result.");
        }
        var answers = list.OfType<JsonObject>().ToLookup(one => one["id"] is JsonValue id && id.TryGetValue<long>(out var number) ? number : -1);
        return [.. ids.Select(id => Result(answers[id].FirstOrDefault(), method))];
    }

    JsonObject Request(string method, JsonArray parameters) => new()
    {
        ["jsonrpc"] = "2.0",
        ["id"] = Interlocked.Increment(ref nextId),
        ["method"] = method,
        ["params"] = parameters,
    };

    async Task<JsonNode?> PostAsync(string method, JsonNode request, Uri to, CancellationToken cancellationToken)
    {
        try
        {
            // Not PostAsJsonAsync: BTCPay Server adds a Newtonsoft one of the same name.
            using var content = JsonContent.Create(request);
            using var response = await http.PostAsync(to, content, cancellationToken);
            if (!response.IsSuccessStatusCode)
                throw new RpcException($"{method}: {await RefusalAsync(response, cancellationToken)}") { IsAway = (int)response.StatusCode is 408 or 429 or >= 500 };
            return await response.Content.ReadFromJsonAsync<JsonNode>(cancellationToken);
        }
        // A TaskCanceledException that the caller did not ask for is HttpClient's timeout. InvalidOperationException:
        // an answer in a character set that cannot be read.
        catch (Exception ex) when (ex is HttpRequestException or System.Text.Json.JsonException or InvalidOperationException
                                   || (ex is TaskCanceledException && !cancellationToken.IsCancellationRequested))
        {
            throw new RpcException($"{method}: {ex.Message}", inner: ex) { IsAway = true };
        }
    }

    static JsonNode? Result(JsonNode? answer, string method)
    {
        if (answer is not JsonObject body)
            throw new RpcException($"{method}: the node sent no answer.");
        if (body["error"] is JsonObject error)
        {
            var message = error["message"] is JsonValue text && text.TryGetValue<string>(out var said) ? said : "error";
            int? code = error["code"] is JsonValue number && number.TryGetValue<int>(out var value) ? value : null;
            throw new RpcException($"{method}: {message}", code);
        }
        return body["result"];
    }
}
