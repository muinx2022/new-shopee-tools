using System.Globalization;
using System.Net;
using Shopee.Sidecar.Data;
using Shopee.Sidecar.Hub;

namespace Shopee.Sidecar.Harvest;

public sealed class HarvestOutboxWorkerOptions
{
    public TimeSpan Interval { get; init; } = TimeSpan.FromSeconds(10);
    public int MaxBatch { get; init; } = HarvestedProductLimits.MaxBatch;
    public TimeSpan BaseBackoff { get; init; } = TimeSpan.FromSeconds(10);
    public TimeSpan MaxBackoff { get; init; } = TimeSpan.FromMinutes(5);
    public int Suspect500Cap { get; init; } = 5;
}

internal enum HarvestPushOutcome
{
    Idle,
    NotDue,
    Sent,
    Split,
    Failed,
    Transient,
    Deferred,
}

public delegate Task<(HttpStatusCode Status, HarvestedProductBatchResponse? Body, string? RawError)> HarvestBatchPushDelegate(
    HarvestedProductBatchRequest request,
    CancellationToken cancellationToken);

/// <summary>
/// Background worker draining <c>harvest_pending</c> rows to Hub in batches &lt;= 50,
/// preserving exact outbox invariants: clientNow stamped immediately before HTTP call,
/// 0-based index result matching, (id, version) optimistic guard, 413/batch-too-large halving,
/// and evidenced-500 suspect isolation.
/// </summary>
public sealed class HarvestOutboxWorker : IAsyncDisposable
{
    private readonly SidecarDb _db;
    private readonly Func<HarvestBatchPushDelegate?> _pushFactory;
    private readonly Func<string?>? _machineIdFactory;
    private readonly Action<string>? _log;
    private readonly Func<DateTimeOffset> _clock;
    private readonly HarvestOutboxWorkerOptions _opt;
    private readonly Func<double> _random;

    private readonly SemaphoreSlim _pushGate = new(1, 1);
    private readonly SemaphoreSlim _wake = new(0, 1);
    private readonly object _life = new();
    private CancellationTokenSource? _cts;
    private Task? _loop;

    private sealed class Suspect
    {
        public long LastFailSeq { get; set; }
        public int Evidenced500 { get; set; }
        public int Attempts { get; set; }
        public long NextTryMs { get; set; }
    }

    private readonly SortedDictionary<long, Suspect> _suspects = [];
    private bool _lastWasNormal;
    private long _lastSuspectId = long.MinValue;
    private int _okAtCap;
    private int _failStreak;
    private long _globalNextTryMs;
    private int _batchCap;
    private long _responseSeq;
    private long _last200Seq = -1;
    private int _consec500;
    private readonly HashSet<long> _ids500Chain = [];
    private bool _disjoint500;
    private const int HubRecoveredAfter500s = 5;
    private HashSet<long>? _flushSkip;

    private long _sessionPushed;
    private long _sessionApplied;
    private int _passes;

    public string? LastError { get; private set; }
    public long SessionPushed => Interlocked.Read(ref _sessionPushed);
    public long SessionApplied => Interlocked.Read(ref _sessionApplied);
    internal int Passes => Volatile.Read(ref _passes);
    internal int SuspectCount => _suspects.Count;
    internal int CurrentBatchCap => _batchCap;
    internal IReadOnlyCollection<long> SuspectIds => _suspects.Keys.ToList();

    public HarvestOutboxWorker(
        SidecarDb db,
        HubSyncClient hubClient,
        Action<string>? log = null,
        HarvestOutboxWorkerOptions? options = null,
        Func<DateTimeOffset>? clock = null,
        Func<double>? random = null)
        : this(
            db,
            () =>
            {
                var cfg = db.GetHubConfigRecord();
                if (string.IsNullOrWhiteSpace(cfg.BaseUrl)) return null;
                return (req, ct) => hubClient.PushHarvestedProductsBatchAsync(cfg.BaseUrl, cfg.ApiToken, req, cfg.MachineCode, ct);
            },
            log,
            options,
            clock,
            random,
            () =>
            {
                var mc = db.GetHubConfigRecord().MachineCode;
                return string.IsNullOrWhiteSpace(mc) ? null : mc.Trim();
            })
    {
        ArgumentNullException.ThrowIfNull(hubClient);
    }

    public HarvestOutboxWorker(
        SidecarDb db,
        Func<HarvestBatchPushDelegate?> pushFactory,
        Action<string>? log = null,
        HarvestOutboxWorkerOptions? options = null,
        Func<DateTimeOffset>? clock = null,
        Func<double>? random = null,
        Func<string?>? machineIdFactory = null)
    {
        _db = db ?? throw new ArgumentNullException(nameof(db));
        _pushFactory = pushFactory ?? throw new ArgumentNullException(nameof(pushFactory));
        _machineIdFactory = machineIdFactory;
        _log = log;
        _opt = options ?? new HarvestOutboxWorkerOptions();
        _clock = clock ?? (() => DateTimeOffset.UtcNow);
        _random = random ?? Random.Shared.NextDouble;
        _batchCap = Math.Clamp(_opt.MaxBatch, 1, HarvestedProductLimits.MaxBatch);
    }

    public bool IsRunning { get { lock (_life) return _loop is not null; } }

    public void Start()
    {
        lock (_life)
        {
            if (_loop is not null) return;
            _cts = new CancellationTokenSource();
            var ct = _cts.Token;
            _loop = Task.Run(() => LoopAsync(ct));
        }
    }

    public async Task StopAsync()
    {
        Task? loop;
        lock (_life)
        {
            loop = _loop;
            _cts?.Cancel();
            _loop = null;
        }
        if (loop is not null)
        {
            try { await loop.ConfigureAwait(false); } catch (OperationCanceledException) { }
        }
        lock (_life)
        {
            _cts?.Dispose();
            _cts = null;
        }
    }

    public async ValueTask DisposeAsync() => await StopAsync().ConfigureAwait(false);

    public async Task<bool> FlushAsync(TimeSpan timeout, CancellationToken ct = default)
    {
        using var cts = CancellationTokenSource.CreateLinkedTokenSource(ct);
        cts.CancelAfter(timeout);

        await _pushGate.WaitAsync(CancellationToken.None).ConfigureAwait(false);
        _flushSkip = [];
        _pushGate.Release();
        try
        {
            var deferredRun = 0;
            while (true)
            {
                var o = await PushOnceAsync(ignoreBackoff: true, cts.Token).ConfigureAwait(false);
                if (o == HarvestPushOutcome.Deferred)
                {
                    if (++deferredRun >= 3) break;
                    continue;
                }
                if (o is not (HarvestPushOutcome.Sent or HarvestPushOutcome.Split or HarvestPushOutcome.Failed)) break;
                if (o == HarvestPushOutcome.Sent) deferredRun = 0;
            }
        }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested)
        {
            Log("Đẩy nốt dữ liệu lên Hub: hết thời gian chờ.");
        }
        finally
        {
            await _pushGate.WaitAsync(CancellationToken.None).ConfigureAwait(false);
            _flushSkip = null;
            _pushGate.Release();
        }
        return _db.GetHarvestOutboxStats().Pending == 0;
    }

    public int RequeueFailed()
    {
        var n = _db.RequeueHarvestFailed();
        if (n > 0)
        {
            Log($"Đưa {n} mục lỗi về hàng chờ đẩy Hub.");
            Nudge();
        }
        return n;
    }

    public async Task ResetBackoffAsync()
    {
        await _pushGate.WaitAsync().ConfigureAwait(false);
        try
        {
            _globalNextTryMs = 0;
            _failStreak = 0;
            _db.ClearHarvestPendingDeferrals();
        }
        finally { _pushGate.Release(); }
        Nudge();
    }

    public void Nudge()
    {
        try { _wake.Release(); }
        catch (SemaphoreFullException) { }
    }

    private async Task LoopAsync(CancellationToken ct)
    {
        while (!ct.IsCancellationRequested)
        {
            try
            {
                HarvestPushOutcome o;
                do
                {
                    o = await PushOnceAsync(ignoreBackoff: false, ct).ConfigureAwait(false);
                }
                while (o is (HarvestPushOutcome.Sent or HarvestPushOutcome.Split or HarvestPushOutcome.Failed or HarvestPushOutcome.Deferred)
                       && !ct.IsCancellationRequested);
            }
            catch (OperationCanceledException) when (ct.IsCancellationRequested) { break; }
            catch (Exception ex)
            {
                LastError = "outbox: " + ex.Message;
                Log("Đẩy Hub: lỗi outbox — " + ex.Message);
            }

            try { await _wake.WaitAsync(_opt.Interval, ct).ConfigureAwait(false); }
            catch (OperationCanceledException) { break; }
        }
    }

    internal async Task<HarvestPushOutcome> PushOnceAsync(bool ignoreBackoff, CancellationToken ct)
    {
        await _pushGate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            Interlocked.Increment(ref _passes);
            return await PushCoreAsync(ignoreBackoff, ct).ConfigureAwait(false);
        }
        finally { _pushGate.Release(); }
    }

    private async Task<HarvestPushOutcome> PushCoreAsync(bool ignoreBackoff, CancellationToken ct)
    {
        var nowMs = _clock().ToUnixTimeMilliseconds();
        if (!ignoreBackoff && nowMs < _globalNextTryMs) return HarvestPushOutcome.NotDue;

        List<HarvestPendingEntry> batch;
        var suspectTurn = _lastWasNormal;
        if (suspectTurn)
        {
            batch = TakeSuspect(nowMs, ignoreBackoff);
            if (batch.Count == 0) { batch = TakeNormal(nowMs, ignoreBackoff); suspectTurn = false; }
        }
        else
        {
            batch = TakeNormal(nowMs, ignoreBackoff);
            if (batch.Count == 0) { batch = TakeSuspect(nowMs, ignoreBackoff); suspectTurn = batch.Count > 0; }
        }

        if (batch.Count == 0) return _suspects.Count > 0 ? HarvestPushOutcome.NotDue : HarvestPushOutcome.Idle;
        var isSuspect = suspectTurn;
        _lastWasNormal = !isSuspect;

        var push = _pushFactory();
        if (push is null) return Transient(batch, "chưa kết nối Hub");

        var machineId = _machineIdFactory?.Invoke();
        var request = new HarvestedProductBatchRequest(machineId, null, batch.Select(e => e.Item).ToList());
        HttpStatusCode status;
        HarvestedProductBatchResponse? body;
        string? rawError;
        try
        {
            (status, body, rawError) = await push(request with { ClientNow = _clock() }, ct).ConfigureAwait(false);
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested) { throw; }
        catch (OperationCanceledException) { return Transient(batch, "Hub không phản hồi (timeout)"); }
        catch (HttpRequestException ex) { return Transient(batch, "mất kết nối Hub: " + ex.Message); }
        catch (ObjectDisposedException) { return Transient(batch, "kết nối Hub vừa đổi (đang nối lại)"); }
        _responseSeq++;

        var codeNo = (int)status;
        if (codeNo is >= 200 and < 300)
        {
            if (body?.Results is null) return Transient(batch, $"phản hồi Hub HTTP {codeNo} không đọc được");
            ApplyResults(batch, body.Results);
            foreach (var e in batch) _suspects.Remove(e.Id);
            if (_consec500 >= HubRecoveredAfter500s && _disjoint500)
            {
                var cleared = _suspects.Where(x => x.Value.Evidenced500 == 0).Select(x => x.Key).ToList();
                foreach (var id in cleared) _suspects.Remove(id);
                if (cleared.Count > 0) Log($"Đẩy Hub: Hub đã trả lời lại sau {_consec500} lần 500 — bỏ nghi vấn {cleared.Count} mục.");
            }
            _consec500 = 0;
            _ids500Chain.Clear();
            _disjoint500 = false;
            _failStreak = 0;
            _globalNextTryMs = 0;
            _last200Seq = _responseSeq;
            var maxCap = Math.Clamp(_opt.MaxBatch, 1, HarvestedProductLimits.MaxBatch);
            if (_batchCap < maxCap && ++_okAtCap >= 10)
            {
                _batchCap = Math.Min(maxCap, _batchCap * 2);
                _okAtCap = 0;
            }
            return HarvestPushOutcome.Sent;
        }

        if (status == HttpStatusCode.RequestEntityTooLarge
            || (status == HttpStatusCode.BadRequest && string.Equals(rawError, "batch-too-large", StringComparison.Ordinal)))
        {
            if (batch.Count > 1)
            {
                _batchCap = Math.Max(1, batch.Count / 2);
                _okAtCap = 0;
                Log($"Đẩy Hub: HTTP {codeNo} {rawError} — lô {batch.Count} mục quá lớn, giảm còn {_batchCap}.");
                return HarvestPushOutcome.Split;
            }
            return FailAll(batch, $"http-{codeNo} {rawError ?? "too-large"}: một SP vượt giới hạn body của Hub");
        }

        if (status == HttpStatusCode.BadRequest)
            return FailAll(batch, $"http-400 {rawError ?? "bad-request"}: Hub từ chối cả lô (lỗi code client)");

        if (status == HttpStatusCode.InternalServerError)
        {
            _consec500++;
            if (_ids500Chain.Count > 0 && !batch.Any(e => _ids500Chain.Contains(e.Id))) _disjoint500 = true;
            foreach (var e in batch) _ids500Chain.Add(e.Id);
            return On500(batch, isSuspect);
        }

        return Transient(batch, $"Hub trả HTTP {codeNo}{(string.IsNullOrEmpty(rawError) ? "" : " " + rawError)}");
    }

    private List<HarvestPendingEntry> TakeNormal(long nowMs, bool ignoreBackoff) =>
        _db.TakeDueHarvestPending(_batchCap, ignoreBackoff ? long.MaxValue : nowMs, _suspects.Keys.ToList());

    private List<HarvestPendingEntry> TakeSuspect(long nowMs, bool ignoreBackoff)
    {
        var all = _suspects.ToList();
        var order = all.Where(x => x.Key > _lastSuspectId).Concat(all.Where(x => x.Key <= _lastSuspectId));
        foreach (var (id, s) in order)
        {
            if (!ignoreBackoff && s.NextTryMs > nowMs) continue;
            if (_flushSkip?.Contains(id) == true) continue;
            var e = _db.TakeHarvestPendingByIds([id]);
            if (e.Count == 0) { _suspects.Remove(id); continue; }
            _lastSuspectId = id;
            return e;
        }
        return [];
    }

    private HarvestPushOutcome On500(List<HarvestPendingEntry> batch, bool isSuspect)
    {
        if (!isSuspect)
        {
            foreach (var e in batch)
                _suspects[e.Id] = new Suspect { LastFailSeq = _responseSeq, Attempts = 0, NextTryMs = 0 };
            Log($"Đẩy Hub: HTTP 500 với lô {batch.Count} mục — đánh dấu nghi vấn, sẽ gửi lẻ từng mục xen với lô thường.");
            return Transient(batch, "Hub lỗi HTTP 500");
        }

        var e1 = batch[0];
        var s = _suspects.TryGetValue(e1.Id, out var cur) ? cur : _suspects[e1.Id] = new Suspect();
        var evidence = _last200Seq > s.LastFailSeq;
        if (evidence) s.Evidenced500++;
        s.LastFailSeq = _responseSeq;
        s.Attempts++;
        if (s.Evidenced500 >= _opt.Suspect500Cap)
        {
            _suspects.Remove(e1.Id);
            return FailAll(batch, $"http-500 lặp {s.Evidenced500} lần với riêng SP này (SP khác vẫn vào)");
        }
        s.NextTryMs = Backoff(s.Attempts);
        _flushSkip?.Add(e1.Id);
        var msg = $"Hub lỗi HTTP 500 với SP nghi vấn {e1.Item.ItemId} ({s.Evidenced500}/{_opt.Suspect500Cap} lần có bằng chứng)";
        if (!evidence)
        {
            Transient(batch, msg, s.NextTryMs);
            return HarvestPushOutcome.Deferred;
        }

        _db.DeferHarvestPending(batch, s.NextTryMs, msg, _clock().ToUnixTimeMilliseconds());
        LastError = msg;
        Log($"Đẩy Hub: {msg} — hoãn riêng SP này {Secs(s.NextTryMs)} s, lô khác đi tiếp.");
        return HarvestPushOutcome.Deferred;
    }

    private void ApplyResults(List<HarvestPendingEntry> batch, List<HarvestedProductResult> results)
    {
        var done = new List<(HarvestPendingEntry, bool)>();
        var failed = new List<(HarvestPendingEntry, string)>();
        var seen = new bool[batch.Count];
        foreach (var r in results)
        {
            if (r is null || r.Index < 0 || r.Index >= batch.Count || seen[r.Index]) continue;
            var e = batch[r.Index];
            if (r.ItemId != e.Item.ItemId) continue;
            seen[r.Index] = true;
            if (r.Ok) done.Add((e, r.Applied));
            else failed.Add((e, "hub: " + (r.Reason ?? "từ chối")));
        }

        var nowMs = _clock().ToUnixTimeMilliseconds();
        _db.CompleteHarvestPending(done);
        _db.MarkHarvestPendingFailed(failed, nowMs);
        var orphan = batch.Where((_, i) => !seen[i]).ToList();
        foreach (var e in orphan)
            _db.DeferHarvestPending([e], Backoff(e.Attempts + 1), "Hub không trả kết quả cho mục này", nowMs);
        if (orphan.Count > 0)
            Log($"Đẩy Hub: {orphan.Count} mục không có kết quả khớp trong phản hồi — giữ lại gửi sau.");
        Interlocked.Add(ref _sessionPushed, done.Count);
        Interlocked.Add(ref _sessionApplied, done.Count(d => d.Item2));
        LastError = null;
        if (failed.Count > 0)
            Log($"Đẩy Hub: {failed.Count} mục bị Hub từ chối (vd {failed[0].Item1.Item.ItemId}: {failed[0].Item2}).");
    }

    private HarvestPushOutcome Transient(List<HarvestPendingEntry> batch, string error, long entryNextTryMs = 0)
    {
        _failStreak++;
        _globalNextTryMs = Backoff(_failStreak);
        _db.DeferHarvestPending(batch, Math.Max(_globalNextTryMs, entryNextTryMs), error, _clock().ToUnixTimeMilliseconds());
        LastError = error;
        Log($"Đẩy Hub: {error} — giữ {batch.Count} mục, mọi lô chờ {Secs(_globalNextTryMs)} s.");
        return HarvestPushOutcome.Transient;
    }

    private HarvestPushOutcome FailAll(List<HarvestPendingEntry> batch, string reason)
    {
        _db.MarkHarvestPendingFailed(batch.Select(e => (e, reason)).ToList(), _clock().ToUnixTimeMilliseconds());
        foreach (var e in batch) _suspects.Remove(e.Id);
        LastError = reason;
        Log($"Đẩy Hub: đánh lỗi {batch.Count} mục — {reason}.");
        return HarvestPushOutcome.Failed;
    }

    private long Backoff(int n)
    {
        var ms = _opt.BaseBackoff.TotalMilliseconds * Math.Pow(2, Math.Min(Math.Max(n, 1) - 1, 30));
        ms = Math.Min(ms, _opt.MaxBackoff.TotalMilliseconds);
        ms *= 0.8 + 0.4 * Math.Clamp(_random(), 0, 1);
        return _clock().ToUnixTimeMilliseconds() + (long)ms;
    }

    private string Secs(long atMs) =>
        Math.Max(0, (atMs - _clock().ToUnixTimeMilliseconds()) / 1000.0).ToString("0", CultureInfo.InvariantCulture);

    private void Log(string text)
    {
        try { _log?.Invoke(text); } catch { }
    }
}
