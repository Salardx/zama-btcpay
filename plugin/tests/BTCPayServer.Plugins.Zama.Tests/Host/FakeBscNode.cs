using System.Collections.Concurrent;
using System.Globalization;
using System.Net;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json.Nodes;
using BTCPayServer.Plugins.Zama.Evm;

namespace BTCPayServer.Plugins.Zama.Tests.Host;

/// <summary>One payment through the checkout contract, as its InvoicePaid log names it.</summary>
internal sealed record Payment(string Reference, string Merchant, string Payer, string Token, string Handle);

/// <summary>
/// BNB Smart Chain testnet as the plugin reads it over JSON-RPC: the chain's id, a newest block that moves only when the
/// test adds blocks, the checkout contract's InvoicePaid logs, block times, and Zama's ACL answering for the delegations
/// the test granted. A node refuses logs past its newest block, as real ones do.
/// </summary>
internal sealed class FakeBscNode(ZamaSettings settings) : LoopbackServer
{
    static readonly string ExpirySelector = EvmFormat.Selector("getUserDecryptionDelegationExpirationDate(address,address,address)");

    readonly Lock gate = new();
    readonly List<JsonObject> logs = [];
    readonly Dictionary<long, DateTimeOffset> blockTimes = [];
    readonly Dictionary<string, ulong> delegations = new(StringComparer.OrdinalIgnoreCase);
    readonly ConcurrentDictionary<string, int> calls = new();
    long head = 150_000_000;
    int transactions;
    int direct;

    /// <summary>Whether its logs name their block's time, as those of newer nodes do.</summary>
    public bool NamesTimes { get; set; } = true;

    /// <summary>The hash of the next payment's transaction.</summary>
    public string NextTransaction => Hash($"transaction {transactions + 1}");

    /// <summary>How many requests came to the node itself, not by way of the helper.</summary>
    public int Direct => Volatile.Read(ref direct);

    /// <summary>How many times the plugin called <paramref name="method"/>.</summary>
    public int Calls(string method) => calls.GetValueOrDefault(method);

    /// <summary>
    /// Records on the ACL that <paramref name="delegator"/> lets <paramref name="delegateAddress"/> decrypt the amounts of
    /// <paramref name="contract"/> until <paramref name="expires"/>, in unix seconds; the largest uint64 is a delegation
    /// without an end.
    /// </summary>
    public void Delegate(string delegator, string delegateAddress, string contract, ulong expires)
    {
        lock (gate)
            delegations[Key(delegator, delegateAddress, contract)] = expires;
    }

    /// <summary>The newest block.</summary>
    public long Head
    {
        get
        {
            lock (gate)
                return head;
        }
    }

    /// <summary>
    /// Adds a block with these payments, in this order, then as many empty blocks as the listener stays behind, so the
    /// payments are final at once. Returns each payment's transaction hash and log index.
    /// </summary>
    public (string Transaction, long LogIndex)[] AddBlock(params Payment[] payments) => AddBlockAt(DateTimeOffset.UtcNow, payments);

    /// <summary><see cref="AddBlock"/>, with a block made at <paramref name="time"/>.</summary>
    public (string Transaction, long LogIndex)[] AddBlockAt(DateTimeOffset time, params Payment[] payments)
    {
        lock (gate)
        {
            var block = ++head;
            blockTimes[block] = time;
            var added = new (string Transaction, long LogIndex)[payments.Length];
            for (var i = 0; i < payments.Length; i++)
            {
                var payment = payments[i];
                var transaction = NextTransaction;
                transactions++;
                logs.Add(new JsonObject
                {
                    ["address"] = settings.Checkout,
                    ["topics"] = new JsonArray(InvoicePaid.Topic, payment.Reference, EvmFormat.WordFromAddress(payment.Merchant), EvmFormat.WordFromAddress(payment.Payer)),
                    ["data"] = "0x" + EvmFormat.WordFromAddress(payment.Token)[2..] + payment.Handle[2..],
                    ["blockNumber"] = EvmFormat.Quantity(block),
                    ["blockHash"] = Hash($"block {block}"),
                    ["blockTimestamp"] = NamesTimes ? EvmFormat.Quantity(time.ToUnixTimeSeconds()) : null,
                    ["transactionHash"] = transaction,
                    ["transactionIndex"] = EvmFormat.Quantity(i),
                    ["logIndex"] = EvmFormat.Quantity(i),
                    ["removed"] = false,
                });
                added[i] = (transaction, i);
            }
            head += settings.Confirmations;
            return added;
        }
    }

    /// <summary>A 32-byte value made from <paramref name="seed"/>, as a hash or an amount's handle looks on chain.</summary>
    public static string Hash(string seed) => "0x" + Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(seed)));

    protected override (int Status, string Json) Answer(HttpListenerRequest request, string body)
    {
        Interlocked.Increment(ref direct);
        return (200, Answer(body));
    }

    /// <summary>The answer to a JSON-RPC request, whoever brings it.</summary>
    public string Answer(string body)
    {
        var call = JsonNode.Parse(body)!.AsObject();
        var method = call["method"]!.GetValue<string>();
        calls.AddOrUpdate(method, 1, (_, count) => count + 1);
        var reply = new JsonObject { ["jsonrpc"] = "2.0", ["id"] = call["id"]?.DeepClone() };
        try
        {
            reply["result"] = Reply(method, call["params"]?.AsArray() ?? []);
        }
        catch (RpcFailure failure)
        {
            reply["error"] = new JsonObject { ["code"] = failure.Code, ["message"] = failure.Message };
        }
        return reply.ToJsonString();
    }

    JsonNode? Reply(string method, JsonArray parameters)
    {
        lock (gate)
        {
            return method switch
            {
                "eth_chainId" => JsonValue.Create(EvmFormat.Quantity(settings.ChainId)),
                "eth_blockNumber" => JsonValue.Create(EvmFormat.Quantity(head)),
                "eth_getBlockByNumber" => Block(Number(parameters[0]!)),
                "eth_getLogs" => Logs(parameters[0]!.AsObject()),
                "eth_call" => Call(parameters[0]!["to"]!.GetValue<string>(), parameters[0]!["data"]!.GetValue<string>()),
                _ => throw new RpcFailure(-32601, $"the method {method} does not exist"),
            };
        }
    }

    /// <summary>A block's header as far as the plugin reads it: its number and its time, which goes back 0.45 s a block.</summary>
    JsonObject? Block(long number) => number > head
        ? null
        : new JsonObject
        {
            ["number"] = EvmFormat.Quantity(number),
            ["timestamp"] = EvmFormat.Quantity(blockTimes.GetValueOrDefault(number, DateTimeOffset.UtcNow.AddSeconds((number - head) * 0.45)).ToUnixTimeSeconds()),
        };

    JsonArray Logs(JsonObject filter)
    {
        var from = Number(filter["fromBlock"]!);
        var to = Number(filter["toBlock"]!);
        if (to > head)
            throw new RpcFailure(-32000, "block range extends beyond current head block");
        var address = filter["address"]!.GetValue<string>();
        var topic = filter["topics"]![0]!.GetValue<string>();
        var found = logs.Where(log => string.Equals(log["address"]!.GetValue<string>(), address, StringComparison.OrdinalIgnoreCase)
                                      && string.Equals(log["topics"]![0]!.GetValue<string>(), topic, StringComparison.OrdinalIgnoreCase)
                                      && Number(log["blockNumber"]!) >= from && Number(log["blockNumber"]!) <= to);
        return new JsonArray(found.Select(log => log.DeepClone()).ToArray());
    }

    /// <summary>The ACL's answer to <c>getUserDecryptionDelegationExpirationDate</c>; anything else reverts.</summary>
    JsonValue? Call(string target, string data)
    {
        if (!string.Equals(target, settings.Acl, StringComparison.OrdinalIgnoreCase) || !data.StartsWith(ExpirySelector, StringComparison.OrdinalIgnoreCase)
            || data.Length != ExpirySelector.Length + 3 * 64)
            throw new RpcFailure(3, "execution reverted");
        var words = data[ExpirySelector.Length..];
        var expires = delegations.GetValueOrDefault(Key("0x" + words[24..64], "0x" + words[88..128], "0x" + words[152..192]));
        return JsonValue.Create("0x" + expires.ToString("x64", CultureInfo.InvariantCulture));
    }

    static long Number(JsonNode quantity) => (long)EvmFormat.ParseQuantity(quantity.GetValue<string>());

    static string Key(string delegator, string delegateAddress, string contract) =>
        string.Join('/', delegator.ToLowerInvariant(), delegateAddress.ToLowerInvariant(), contract.ToLowerInvariant());

    sealed class RpcFailure(int code, string message) : Exception(message)
    {
        public int Code { get; } = code;
    }
}
