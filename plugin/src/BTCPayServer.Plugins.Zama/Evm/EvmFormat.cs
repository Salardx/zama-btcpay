using System.Buffers;
using System.Globalization;
using System.Numerics;
using System.Text;

namespace BTCPayServer.Plugins.Zama.Evm;

/// <summary>Addresses, 32-byte words and hex quantities as the EVM writes them.</summary>
public static class EvmFormat
{
    /// <summary>
    /// "0x" and 40 hex digits, returned in lowercase. Mixed case is an EIP-55 checksum and is verified, so a mistyped
    /// address is refused; all-lowercase and all-uppercase addresses carry no checksum.
    /// </summary>
    public static bool TryNormalizeAddress(string? value, out string address)
    {
        address = "";
        var text = value?.Trim();
        if (text is not { Length: 42 } || !text.StartsWith("0x", StringComparison.OrdinalIgnoreCase))
            return false;
        var digits = text[2..];
        if (!digits.All(char.IsAsciiHexDigit))
            return false;
        var lower = digits.ToLowerInvariant();
        if (digits != lower && digits != digits.ToUpperInvariant() && Checksum(lower) != digits)
            return false;
        address = "0x" + lower;
        return true;
    }

    /// <summary>The EIP-55 form of a lowercase address ("0x" and 40 lowercase hex digits).</summary>
    public static string ToChecksumAddress(string lowercaseAddress) => "0x" + Checksum(lowercaseAddress[2..]);

    static string Checksum(string lowerDigits)
    {
        var hash = Keccak.Hash256(Encoding.ASCII.GetBytes(lowerDigits));
        var result = new StringBuilder(40);
        for (var i = 0; i < lowerDigits.Length; i++)
        {
            var nibble = (hash[i / 2] >> (i % 2 == 0 ? 4 : 0)) & 0x0f;
            result.Append(nibble >= 8 ? char.ToUpperInvariant(lowerDigits[i]) : lowerDigits[i]);
        }
        return result.ToString();
    }

    /// <summary>A 32-byte word in hex ("0x" and 64 digits), lowercase, or false.</summary>
    public static bool TryNormalizeWord(string? value, out string word)
    {
        word = "";
        var text = value?.Trim();
        if (text is not { Length: 66 } || !text.StartsWith("0x", StringComparison.OrdinalIgnoreCase) || !text[2..].All(char.IsAsciiHexDigit))
            return false;
        word = "0x" + text[2..].ToLowerInvariant();
        return true;
    }

    /// <summary>The address in the low 20 bytes of a 32-byte word: a log topic or an ABI-encoded address.</summary>
    public static string AddressFromWord(string word) => "0x" + word[^40..].ToLowerInvariant();

    /// <summary>An address as a 32-byte word, as an indexed address is written into a log topic.</summary>
    public static string WordFromAddress(string address) => "0x" + new string('0', 24) + address[2..].ToLowerInvariant();

    public static string Quantity(long value) => "0x" + value.ToString("x", CultureInfo.InvariantCulture);

    public static BigInteger ParseQuantity(string? hex)
    {
        if (string.IsNullOrEmpty(hex))
            return BigInteger.Zero;
        var digits = hex.StartsWith("0x", StringComparison.OrdinalIgnoreCase) ? hex[2..] : hex;
        return digits.Length == 0 ? BigInteger.Zero : BigInteger.Parse("0" + digits, NumberStyles.AllowHexSpecifier, CultureInfo.InvariantCulture);
    }

    /// <summary>The first four bytes of the Keccak-256 of a function's signature, in hex: what a call starts with.</summary>
    public static string Selector(string signature) =>
        "0x" + Convert.ToHexStringLower(Keccak.Hash256(Encoding.ASCII.GetBytes(signature)).AsSpan(0, 4));

    /// <summary>The Keccak-256 of an event's signature: its logs' first topic.</summary>
    public static string EventTopic(string signature) =>
        "0x" + Convert.ToHexStringLower(Keccak.Hash256(Encoding.ASCII.GetBytes(signature)));

    /// <summary>
    /// Whether a block may hold a log with this item, a contract's address or a topic, by the filter in the block's header:
    /// 2,048 bits, of which each item sets three. It may say yes by chance, but never no by mistake; without a filter it
    /// says yes.
    /// </summary>
    public static bool MayLog(string? logsBloom, string item)
    {
        Span<byte> filter = stackalloc byte[256];
        if (logsBloom?.Length != 2 + 2 * filter.Length || Convert.FromHexString(logsBloom.AsSpan(2), filter, out _, out _) != OperationStatus.Done)
            return true;
        var hash = Keccak.Hash256(Convert.FromHexString(item.AsSpan(2)));
        for (var i = 0; i < 6; i += 2)
        {
            var bit = ((hash[i] << 8) | hash[i + 1]) & 2047;
            if ((filter[^(bit / 8 + 1)] & (1 << (bit % 8))) == 0)
                return false;
        }
        return true;
    }

    /// <summary>A token amount in its smallest units as a decimal number of tokens.</summary>
    public static decimal ToTokens(BigInteger units, int decimals) =>
        (decimal)units / (decimal)BigInteger.Pow(10, decimals);

    /// <summary>Tokens as their smallest units, cut (never rounded up) to the token's decimals.</summary>
    public static BigInteger ToUnits(decimal tokens, int decimals) =>
        new(decimal.Truncate(tokens * (decimal)BigInteger.Pow(10, decimals)));

    /// <summary>Tokens as text with at least two decimals, as the pay and merchant pages write them: 12.5 is "12.50".</summary>
    public static string Display(decimal tokens) => tokens.ToString("0.00####", CultureInfo.InvariantCulture);
}
