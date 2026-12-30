using System.Numerics;
using BTCPayServer.Plugins.Zama.Evm;
using BTCPayServer.Plugins.Zama.Services;

namespace BTCPayServer.Plugins.Zama.Tests;

/// <summary>The amounts of the payments found are decrypted, and the payments recorded, beside the listener's turns.</summary>
public partial class ListenerTests
{
    static PendingPayment Waiting(string merchant = "0x8888888888888888888888888888888888888888", long block = 9_000) => new()
    {
        InvoiceId = "INV1",
        InvoiceRef = "0x" + new string('1', 64),
        Merchant = merchant,
        Payer = "0x" + new string('2', 40),
        AmountHandle = "0x" + block.ToString("x64"),
        TransactionHash = "0x" + new string('3', 64),
        BlockNumber = block,
        FirstSeen = T0,
    };

    static string Merchant(int number) => $"0x{number:d40}";

    static Task Fails(HelperFailureKind kind, string why) => Task.FromException(new HelperException(kind, why));

    /// <summary>The decryptions by themselves, one step after another.</summary>
    sealed class Desk
    {
        readonly Decryptions decryptions;
        public FakePayments Payments { get; } = new();
        public FakeClock Clock { get; } = new(T0);
        public FakeLog Log { get; } = new();
        public List<PendingPayment> Pending { get; } = [];

        public Desk()
        {
            SynchronizationContext.SetSynchronizationContext(null);
            decryptions = new Decryptions(Payments, Clock, Log);
        }

        public bool Step(TimeSpan later = default)
        {
            Clock.Now += later;
            return decryptions.Step(Pending, CancellationToken.None);
        }

        /// <summary>The blocks of the payments in each request since the last look.</summary>
        public List<string> Asked()
        {
            List<string> asked = [.. Payments.Decrypted.Select(some => string.Join(' ', some.Select(payment => payment.BlockNumber)))];
            Payments.Decrypted.Clear();
            return asked;
        }
    }

    [Fact]
    public async Task Tries_waiting_decryptions_every_half_minute_and_never_rests_with_one_waiting()
    {
        var rig = NewRig();
        rig.Payments.Decrypt = _ => Fails(HelperFailureKind.RetryLater, "The relayer is busy.");
        var state = await rig.Listener.LoadAsync(CancellationToken.None);
        state.Pending.Add(Waiting());
        async Task<TimeSpan> Turn(TimeSpan later)
        {
            rig.Clock.Now += later;
            return await rig.Listener.TurnAsync(state, CancellationToken.None);
        }

        await Turn(TimeSpan.Zero);
        Assert.Single(rig.Payments.Decrypted);
        // That it failed is seen a turn later.
        await Turn(TimeSpan.FromSeconds(4));
        await Turn(TimeSpan.FromSeconds(29));
        Assert.Single(rig.Payments.Decrypted);
        Assert.Equal("The relayer is busy.", rig.Status.Current?.Problem);
        // The state says nothing of the next try: after a restart it is tried at once.
        await rig.Settings.UpdateSetting(state, ZamaListener.StateKey);
        var restarted = NewRig(rig.Node, rig.Settings);
        restarted.Clock.Now = rig.Clock.Now;
        await restarted.Listener.TurnAsync(await restarted.Listener.LoadAsync(CancellationToken.None), CancellationToken.None);
        Assert.Single(restarted.Payments.Decrypted);
        await Turn(TimeSpan.FromSeconds(1));
        Assert.Equal(2, rig.Payments.Decrypted.Count);
        Assert.NotEqual(ZamaListener.Rest, await Turn(TimeSpan.FromHours(30)));
    }

    [Fact]
    public async Task Holds_up_neither_the_reading_nor_another_payment_while_one_amount_is_slow_to_come()
    {
        var slow = Merchant(1);
        var answer = new TaskCompletionSource();
        var rig = NewRig();
        rig.Payments.Decrypt = waiting => waiting[0].Merchant == slow ? answer.Task : Task.CompletedTask;
        rig.Watch.Extend(T0 + TimeSpan.FromMinutes(15), T0 + TimeSpan.FromDays(1));
        var state = await rig.Listener.LoadAsync(CancellationToken.None);
        state.Pending.AddRange([Waiting(slow), Waiting()]);
        async Task Turn(TimeSpan later)
        {
            rig.Clock.Now += later;
            rig.Node.Newest += 9;
            Assert.Equal(ZamaListener.Fast, await rig.Listener.TurnAsync(state, CancellationToken.None));
            Assert.Equal(rig.Node.Newest - Settings.Confirmations, rig.Node.Asked[^1].To);
        }

        await Turn(ZamaListener.Fast);
        Assert.Equal(new[] { slow, Waiting().Merchant }, rig.Payments.Decrypted.Select(waiting => Assert.Single(waiting).Merchant));
        await Turn(ZamaListener.Fast);
        Assert.Equal(slow, Assert.Single(state.Pending).Merchant);
        Assert.Equal(slow, Assert.Single((await NewRig(rig.Node, rig.Settings).Listener.LoadAsync(CancellationToken.None)).Pending).Merchant);
        // However long it takes, it is asked for once.
        await Turn(TimeSpan.FromMinutes(2));
        Assert.Equal(2, rig.Payments.Decrypted.Count);

        // It fails in an unforeseen way: the payment waits on, and is tried again half a minute later.
        answer.SetException(new InvalidOperationException("The helper is gone."));
        rig.Payments.Decrypt = _ => Task.CompletedTask;
        await Turn(ZamaListener.Fast);
        Assert.Single(rig.Log.Lines, line => line.Contains("cannot be recorded yet: The helper is gone."));
        await Turn(Decryptions.TryEvery - TimeSpan.FromSeconds(1));
        Assert.Equal(2, rig.Payments.Decrypted.Count);
        await Turn(TimeSpan.FromSeconds(1));
        Assert.Equal(3, rig.Payments.Decrypted.Count);
        await Turn(ZamaListener.Fast);
        Assert.Empty(state.Pending);
    }

    [Fact]
    public async Task Has_amounts_decrypted_while_the_node_is_out_of_reach()
    {
        var rig = NewRig(new Node { Down = true });
        var state = await rig.Listener.LoadAsync(CancellationToken.None);
        state.Pending.Add(Waiting());
        await Assert.ThrowsAsync<RpcException>(() => rig.Listener.TurnAsync(state, CancellationToken.None));
        Assert.Single(rig.Payments.Recorded);
        await Assert.ThrowsAsync<RpcException>(() => rig.Listener.TurnAsync(state, CancellationToken.None));
        Assert.Empty((await NewRig(rig.Node, rig.Settings).Listener.LoadAsync(CancellationToken.None)).Pending);
    }

    [Fact]
    public void Decrypts_for_eight_merchants_at_a_time_and_new_payments_before_those_that_failed()
    {
        var desk = new Desk();
        var answers = new List<TaskCompletionSource>();
        desk.Payments.Decrypt = _ =>
        {
            answers.Add(new TaskCompletionSource());
            return answers[^1].Task;
        };
        desk.Pending.AddRange(Enumerable.Range(1, 10).Select(number => Waiting(Merchant(number), number)));
        Assert.False(desk.Step());
        Assert.False(desk.Step());
        Assert.Equal(new[] { "1", "2", "3", "4", "5", "6", "7", "8" }, desk.Asked());
        // One is done and one failed: the two others get their turn.
        answers[0].SetResult();
        answers[1].SetException(new HelperException(HelperFailureKind.RetryLater, "The relayer is busy."));
        Assert.True(desk.Step());
        Assert.Equal(new[] { "9", "10" }, desk.Asked());
        Assert.Equal(Enumerable.Range(2, 9).Select(number => (long)number), desk.Pending.Select(payment => payment.BlockNumber));

        // Half a minute on, that one is tried again; but a new payment goes first, also one to the same merchant.
        foreach (var answer in answers.Skip(2))
            answer.SetException(new HelperException(HelperFailureKind.RetryLater, "The relayer is busy."));
        desk.Pending.AddRange([Waiting(Merchant(11), 11), Waiting(Merchant(2), 12)]);
        Assert.False(desk.Step(Decryptions.TryEvery));
        Assert.Equal(new[] { "11", "12", "2" }, desk.Asked());
        // The eight others too, half a minute after they failed; with three under way, there are places for three of them.
        Assert.False(desk.Step(Decryptions.TryEvery));
        Assert.Equal(new[] { "3", "4", "5" }, desk.Asked());
        // The last two places are for new ones.
        desk.Pending.AddRange([Waiting(Merchant(13), 13), Waiting(Merchant(14), 14), Waiting(Merchant(15), 15)]);
        desk.Step(TimeSpan.FromSeconds(4));
        Assert.Equal(new[] { "13", "14" }, desk.Asked());
    }

    [Fact]
    public void Decrypts_the_amounts_of_one_merchant_together_fifty_at_a_time()
    {
        var desk = new Desk();
        const string merchant = "0xabababababababababababababababababababab";
        desk.Pending.AddRange(Enumerable.Range(1, 120).Select(number => Waiting(number % 2 == 0 ? merchant : EvmFormat.ToChecksumAddress(merchant), number)));
        desk.Step();
        Assert.Equal(new[] { 50, 50, 20 }, desk.Payments.Decrypted.Select(waiting => waiting.Count));
        Assert.True(desk.Step());
        Assert.Empty(desk.Pending);
        // Each with its own amount.
        Assert.Equal(Enumerable.Range(1, 120).Select(number => ((long)number, new BigInteger(number))), desk.Payments.Recorded.Order());
    }

    [Theory]
    [InlineData(HelperFailureKind.NotEntitled)]
    [InlineData(HelperFailureKind.RetryLater)]
    [InlineData(HelperFailureKind.Unavailable)]
    public void Holds_up_no_other_payment_to_the_same_merchant_for_an_amount_that_no_request_brings(HelperFailureKind kind)
    {
        var desk = new Desk();
        desk.Payments.Decrypt = some => some.Any(payment => payment.BlockNumber == 3) ? Fails(kind, "Not this one.") : Task.CompletedTask;
        desk.Pending.AddRange([Waiting(block: 1), Waiting(block: 2), Waiting(block: 3)]);
        Assert.False(desk.Step());
        Assert.False(desk.Step());
        Assert.Equal(new[] { "1 2 3" }, desk.Asked());
        // Each is asked for alone from then on, and the others are recorded.
        desk.Step(Decryptions.TryEvery);
        Assert.Equal(new[] { "1", "2", "3" }, desk.Asked());
        Assert.Equal(new long[] { 1, 2 }, desk.Payments.Recorded.Select(paid => paid.Block));
        Assert.True(desk.Step());
        desk.Pending.Add(Waiting(block: 4));
        desk.Step(Decryptions.TryEvery);
        Assert.Equal(new[] { "4", "3" }, desk.Asked());
        desk.Step();
        Assert.Equal(new long[] { 3 }, desk.Pending.Select(payment => payment.BlockNumber));
    }

    [Fact]
    public void Keeps_places_for_the_payments_to_others_that_failed_when_many_to_one_merchant_do()
    {
        var desk = new Desk();
        desk.Payments.Decrypt = some => some[0].Merchant != Merchant(2) ? Fails(HelperFailureKind.RetryLater, "The relayer is busy.") : Task.CompletedTask;
        desk.Payments.Record = _ => Task.FromException(new InvalidOperationException("The database is out of reach."));
        const string merchant = "0xabababababababababababababababababababab";
        desk.Pending.AddRange(Enumerable.Range(1, 10).Select(number => Waiting(number % 2 == 0 ? merchant : EvmFormat.ToChecksumAddress(merchant), number)));
        desk.Pending.Add(Waiting(Merchant(2), 11));
        desk.Step();
        desk.Step();
        Assert.Equal(new[] { "1 2 3 4 5 6 7 8 9 10", "11" }, desk.Asked());

        // From now on no request for the one merchant is answered; the payment to the other waited for the database alone.
        desk.Payments.Decrypt = some => some[0].Merchant != Merchant(2) ? new TaskCompletionSource().Task : Task.CompletedTask;
        desk.Payments.Record = _ => Task.CompletedTask;
        desk.Step(Decryptions.TryEvery);
        Assert.Equal(new[] { "1", "2", "3", "4", "11" }, desk.Asked());
        Assert.True(desk.Step());
        Assert.Equal(new long[] { 11 }, desk.Payments.Recorded.Select(paid => paid.Block));
        // A new payment finds a place whichever merchant it is to.
        desk.Pending.Add(Waiting(merchant, 12));
        desk.Step(TimeSpan.FromMinutes(5));
        Assert.Equal(new[] { "12" }, desk.Asked());
    }

    [Fact]
    public void Finds_a_place_for_a_new_payment_that_shares_its_request_with_one_that_failed()
    {
        var desk = new Desk();
        desk.Payments.Decrypt = _ => Fails(HelperFailureKind.NotDelegated, "The delegation expired.");
        desk.Pending.AddRange(Enumerable.Range(1, 7).Select(number => Waiting(Merchant(number), number)));
        desk.Step();
        desk.Step();
        desk.Asked();
        // Six requests stay without an answer, so that none begins for the seventh, which failed before.
        desk.Payments.Decrypt = _ => new TaskCompletionSource().Task;
        desk.Step(Decryptions.TryEvery);
        Assert.Equal(new[] { "1", "2", "3", "4", "5", "6" }, desk.Asked());
        desk.Pending.Add(Waiting(Merchant(7), 8));
        desk.Step(TimeSpan.FromSeconds(4));
        Assert.Equal(new[] { "8 7" }, desk.Asked());
    }

    [Fact]
    public void Asks_once_for_all_payments_to_a_merchant_whose_delegation_lapsed()
    {
        var desk = new Desk();
        desk.Payments.Decrypt = _ => Fails(HelperFailureKind.NotDelegated, "The delegation expired.");
        desk.Pending.AddRange(Enumerable.Range(1, 20).Select(number => Waiting(block: number)));
        desk.Step();
        for (var again = 0; again < 3; again++)
        {
            Assert.False(desk.Step());
            Assert.Single(desk.Asked());
            // One that comes meanwhile joins them.
            desk.Pending.Add(Waiting(block: 100 + again));
            desk.Step(Decryptions.TryEvery);
        }
        // Alone since the helper was away for a while, and together again.
        desk.Payments.Decrypt = _ => Fails(HelperFailureKind.Unavailable, "The helper cannot be reached.");
        desk.Step();
        desk.Step(Decryptions.TryEvery);
        desk.Asked();
        desk.Payments.Decrypt = _ => Fails(HelperFailureKind.NotDelegated, "The delegation expired.");
        for (var turn = 0; turn < 40; turn++)
            desk.Step(TimeSpan.FromSeconds(4));
        desk.Asked();
        desk.Payments.Decrypt = _ => Task.CompletedTask;
        for (var turn = 0; turn < 10; turn++)
            desk.Step(TimeSpan.FromSeconds(4));
        Assert.InRange(desk.Asked().Count, 1, 6);
        Assert.Equal(23, desk.Payments.Recorded.Count);
        Assert.Empty(desk.Pending);
    }

    [Fact]
    public void Records_the_others_when_BTCPay_fails_to_store_one()
    {
        var desk = new Desk();
        desk.Payments.Record = paid => paid.BlockNumber == 2 ? Task.FromException(new InvalidOperationException("The database is out of reach.")) : Task.CompletedTask;
        desk.Pending.AddRange([Waiting(block: 1), Waiting(block: 2), Waiting(block: 3)]);
        desk.Step();
        Assert.True(desk.Step());
        Assert.Equal(new long[] { 1, 3 }, desk.Payments.Recorded.Select(paid => paid.Block));
        Assert.Equal(("The database is out of reach.", 2L), (Assert.Single(desk.Pending).LastProblem, desk.Pending[0].BlockNumber));

        desk.Payments.Record = _ => Task.CompletedTask;
        desk.Step(Decryptions.TryEvery);
        Assert.True(desk.Step());
        Assert.Equal((2L, new BigInteger(2)), desk.Payments.Recorded[^1]);
        Assert.Empty(desk.Pending);
    }

    [Fact]
    public void Gives_a_payment_up_after_thirty_days_and_says_why_it_waited_once_for_each_reason()
    {
        var desk = new Desk();
        desk.Payments.Decrypt = _ => Fails(HelperFailureKind.NotDelegated, "The delegation expired.");
        desk.Pending.Add(Waiting());
        void Try(TimeSpan later)
        {
            desk.Step(later);
            desk.Step();
        }

        Try(TimeSpan.Zero);
        Try(Decryptions.TryEvery);
        Assert.EndsWith("cannot be recorded yet: The delegation expired.", Assert.Single(desk.Log.Lines));
        desk.Payments.Decrypt = _ => Fails(HelperFailureKind.Unavailable, "The helper cannot be reached.");
        Try(TimeSpan.FromDays(30) - Decryptions.TryEvery);
        Assert.Single(desk.Pending);
        Assert.Equal(2, desk.Log.Lines.Count);
        Try(Decryptions.TryEvery);
        Assert.Empty(desk.Pending);
        Assert.Contains("waited 30 days for its decryption and is given up; last problem: The helper cannot be reached.", desk.Log.Lines[^1]);
        Assert.Empty(desk.Payments.Recorded);

        // Likewise one that BTCPay never stores; but a server that was off for that month tries for a day more.
        desk.Payments.Decrypt = _ => Task.CompletedTask;
        desk.Payments.Record = _ => Task.FromException(new InvalidOperationException("The database is out of reach."));
        desk.Pending.Add(Waiting());
        Try(TimeSpan.Zero);
        Try(TimeSpan.FromDays(1) - Decryptions.TryEvery);
        Assert.Single(desk.Pending);
        Try(Decryptions.TryEvery);
        Assert.Empty(desk.Pending);
        Assert.Contains("waited 31 days for its decryption and is given up; last problem: The database is out of reach.", desk.Log.Lines[^1]);
    }

    [Fact]
    public async Task Waits_at_its_end_for_a_payment_that_is_being_recorded()
    {
        var stored = new FakeSettings();
        await stored.UpdateSetting(new ZamaListenerState { ChainId = 97, Checkout = Checkout, NextBlock = 9_000, WatchUntil = T0.AddDays(1), Pending = [Waiting()] },
            ZamaListener.StateKey);
        var rig = NewRig(stored: stored);
        var recording = new TaskCompletionSource();
        var isAsked = new TaskCompletionSource();
        rig.Payments.Record = _ =>
        {
            isAsked.SetResult();
            return recording.Task;
        };
        await rig.Listener.StartAsync(CancellationToken.None);
        await isAsked.Task;
        var stop = rig.Listener.StopAsync(CancellationToken.None);
        await Task.Delay(200);
        Assert.False(stop.IsCompleted);
        // A recording that fails ends the wait too.
        recording.SetException(new InvalidOperationException("The database is out of reach."));
        await stop.WaitAsync(TimeSpan.FromSeconds(10));
    }
}
