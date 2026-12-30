using System.Globalization;
using System.Text.Json;

namespace Shopee.Sidecar.Marketing;

/// <summary>
/// Three Marketing program types matching <c>XuLyDonShopee.Core.Services.LoaiChuongTrinh</c>.
/// Numeric values are persisted in SQLite — do not reorder.
/// </summary>
public enum LoaiChuongTrinh
{
    ChuongTrinhShop = 0,
    Combo = 1,
    FlashSale = 2,
}

/// <summary>
/// Per-profile Marketing configuration (KM của Shop · Combo Khuyến Mãi · Flash Sale)
/// matching <c>XuLyDonShopee.Core.Data.KmConfig</c>, extended with UI selection flags
/// and daily auto-attempt counters.
/// </summary>
public sealed record KmConfig(
    long ProfileId,
    bool TuDong,
    int SoNgay,
    int PhanTram,
    string GioBatDau,
    string GioKetThuc,
    DateTime? LanChayCuoi,
    DateTime? LanThuTuDong = null)
{
    public const int MacDinhSoNgay = 3;
    public const int MacDinhPhanTram = 5;
    public const string MacDinhGioBatDau = "09:30";
    public const string MacDinhGioKetThuc = "10:30";

    public const string MacDinhComboGioBatDau = "11:00";
    public const string MacDinhComboGioKetThuc = "12:00";
    public const int MacDinhComboLoai = 3;
    public const int MacDinhComboMuaSl = 2;
    public const int MacDinhComboGiam = 2000;
    public const int MacDinhComboGioiHan = 3;

    public const int MacDinhFlashPhanTramGiam = 5;
    public const int MacDinhFlashSoLuongThamGia = 10;

    public const int FlashCheDoDoanhSo = 0;
    public const int FlashCheDoSku = 1;
    public const int MacDinhFlashCheDo = FlashCheDoDoanhSo;

    public DateTime? CfgUpdatedAt { get; init; }

    public bool ComboBat { get; init; }
    public string ComboGioBatDau { get; init; } = MacDinhComboGioBatDau;
    public string ComboGioKetThuc { get; init; } = MacDinhComboGioKetThuc;
    public int ComboLoai { get; init; } = MacDinhComboLoai;
    public int ComboMuaSl { get; init; } = MacDinhComboMuaSl;
    public int ComboGiam { get; init; } = MacDinhComboGiam;
    public int ComboGioiHan { get; init; } = MacDinhComboGioiHan;
    public DateTime? ComboLanChayCuoi { get; init; }
    public DateTime? ComboLanThuTuDong { get; init; }

    public bool FlashBat { get; init; }
    public DateTime? FlashLanChayCuoi { get; init; }
    public DateTime? FlashLanThuTuDong { get; init; }
    public int FlashPhanTramGiam { get; init; } = MacDinhFlashPhanTramGiam;
    public int FlashSoLuongThamGia { get; init; } = MacDinhFlashSoLuongThamGia;
    public int FlashCheDo { get; init; } = MacDinhFlashCheDo;

    // Local UI program selection flags (not synced to Hub).
    public bool ChonKm { get; init; } = true;
    public bool ChonCombo { get; init; }
    public bool ChonFlash { get; init; }

    // Daily auto-attempt counters (local only).
    public string? AutoAttemptDay { get; init; }
    public int AutoAttemptsKm { get; init; }
    public int AutoAttemptsCombo { get; init; }
    public int AutoAttemptsFlash { get; init; }

    public static KmConfig MacDinh(long profileId) => new(
        profileId,
        TuDong: false,
        SoNgay: MacDinhSoNgay,
        PhanTram: MacDinhPhanTram,
        GioBatDau: MacDinhGioBatDau,
        GioKetThuc: MacDinhGioKetThuc,
        LanChayCuoi: null);

    public static int NormalizeSoNgay(int soNgay) => soNgay < 1 ? 1 : soNgay;

    public static int NormalizeFlashCheDo(int cheDo)
        => cheDo == FlashCheDoSku ? FlashCheDoSku : FlashCheDoDoanhSo;

    /// <summary>
    /// Compares only user-intent config fields.
    /// Deliberately ignores <see cref="CfgUpdatedAt"/>, the 6 run timestamps, UI selection flags,
    /// and daily attempt counters so opening/closing unchanged settings never bumps timestamps.
    /// </summary>
    public static bool CungCauHinh(KmConfig a, KmConfig b)
        => a.TuDong == b.TuDong
           && a.SoNgay == b.SoNgay
           && a.PhanTram == b.PhanTram
           && string.Equals(a.GioBatDau ?? string.Empty, b.GioBatDau ?? string.Empty, StringComparison.Ordinal)
           && string.Equals(a.GioKetThuc ?? string.Empty, b.GioKetThuc ?? string.Empty, StringComparison.Ordinal)
           && a.ComboBat == b.ComboBat
           && string.Equals(a.ComboGioBatDau ?? string.Empty, b.ComboGioBatDau ?? string.Empty, StringComparison.Ordinal)
           && string.Equals(a.ComboGioKetThuc ?? string.Empty, b.ComboGioKetThuc ?? string.Empty, StringComparison.Ordinal)
           && a.ComboLoai == b.ComboLoai
           && a.ComboMuaSl == b.ComboMuaSl
           && a.ComboGiam == b.ComboGiam
           && a.ComboGioiHan == b.ComboGioiHan
           && a.FlashBat == b.FlashBat
           && a.FlashPhanTramGiam == b.FlashPhanTramGiam
           && a.FlashSoLuongThamGia == b.FlashSoLuongThamGia
           && a.FlashCheDo == b.FlashCheDo;
}

/// <summary>
/// Four-field date payload matching <c>KhuonNgayGoi</c> in <c>OrdersBridgeSession.cs</c>
/// and <c>docMocNgay</c> in <c>flow-chung.js</c>.
/// </summary>
public sealed record KhuonNgayGoi(
    int NgayTrongThang,
    int Thang,
    int Nam,
    string NgayDayDu)
{
    public static KhuonNgayGoi FromDate(DateTime ngay) => new(
        NgayTrongThang: ngay.Day,
        Thang: ngay.Month,
        Nam: ngay.Year,
        NgayDayDu: ngay.ToString("dd-MM-yyyy", CultureInfo.InvariantCulture));
}

public sealed record KetQuaKmShop(
    string ShopKey,
    string ShopName = "",
    string ShopLogin = "",
    bool DaTao = false,
    int SoSanPham = 0,
    string? BoQua = null,
    string? Loi = null,
    IReadOnlyList<string>? CanhBao = null,
    bool Captcha = false,
    bool NgayMaiKhongDo = false,
    int SoKhungDaTao = 0,
    int SoTaiChe = 0,
    IReadOnlyList<string>? ItemIdsDaChay = null,
    bool SkuDaResetChuKy = false);

public sealed record KetQuaKm(
    IReadOnlyList<KetQuaKmShop> Shops,
    bool Captcha,
    string? Loi,
    bool HetKhung = false,
    int SoShopChuaChay = 0,
    int TranThuDaCham = 0,
    DateTime? MocBatDauDaTroiQua = null,
    bool NgayMaiKhongDo = false,
    DateTime? HanChotDaCham = null,
    bool NhuongChoCheckDon = false)
{
    public int SoTao => Shops.Count(s => s.DaTao);
    public int SoBoQua => Shops.Count(s => !string.IsNullOrWhiteSpace(s.BoQua));
    public int SoHong => Shops.Count(s => !string.IsNullOrWhiteSpace(s.Loi));
    public int TongShop => Shops.Count + SoShopChuaChay;
}

public sealed record MktGlobalSettingsDto(
    int ParallelCount = 1,
    int RestMinSeconds = 180,
    int RestMaxSeconds = 300,
    bool AutoScheduleEnabled = false,
    List<long>? AutoScheduleProfileIds = null);

public sealed record MktProfileSummaryDto(
    long ProfileId,
    string Name,
    string Lane,
    string LoginType,
    string? SubaccountUser,
    string? ProxyUrl,
    string? Notes,
    string PartitionKey,
    int ShopCount,
    KmConfig Config,
    string CreatedAt,
    string UpdatedAt);

public sealed record MktImportProfilesResultDto(
    int ImportedCount,
    int SkippedCount,
    List<MktProfileSummaryDto> Profiles);

public sealed record MktProgramCellDto(
    string Status,
    int SoSanPham,
    int SoKhungDaTao,
    int SoTaiChe,
    bool DaTao,
    string? BoQua,
    bool NgayMaiKhongDo,
    string? Loi,
    List<string> CanhBao,
    string UpdatedAt);

public sealed record MktShopDayRowDto(
    string ShopKey,
    string ShopName,
    string ShopLogin,
    long? ShopId,
    MktProgramCellDto? Km,
    MktProgramCellDto? Combo,
    MktProgramCellDto? Flash);

public sealed record MktShopResultsByDayResponseDto(
    long ProfileId,
    string DayKey,
    List<MktShopDayRowDto> Rows);

public sealed record MktShopInputDto(
    string? RowKey = null,
    long? ShopId = null,
    string? ShopName = null,
    string? ShopLogin = null);

public sealed record MktPlanShopItemDto(
    string ShopKey,
    string ShopName,
    string ShopLogin,
    long? ShopId,
    string RowKey,
    JsonElement ThamSo);

public sealed record MktProgramPlanDto(
    bool Ok,
    string? Error,
    long ProfileId,
    int Loai,
    string LoaiName,
    string DayKey,
    string? NgayDichFlash,
    string? HanChotIso,
    string MoTa,
    int TotalShops,
    int SkippedDoneCount,
    List<string> SkippedDoneShopKeys,
    int FlashSoShopTungThay,
    List<MktPlanShopItemDto> Shops);

public sealed record MktDueScheduleItemDto(
    long ProfileId,
    string ProfileName,
    string? SubaccountUser,
    int Loai,
    string LoaiName,
    int AttemptsToday,
    int DailyCap,
    bool Claimed,
    string? HanChotIso,
    string MoTa,
    MktProgramPlanDto? Plan);

public sealed record MktCheckDueSchedulesResponseDto(
    bool AutoScheduleEnabled,
    string MachineCode,
    string NowLocal,
    List<MktDueScheduleItemDto> Items);

public sealed record MktSaveConfigRequest(
    long ProfileId,
    bool? TuDong = null,
    int? SoNgay = null,
    int? PhanTram = null,
    string? GioBatDau = null,
    string? GioKetThuc = null,
    bool? ComboBat = null,
    string? ComboGioBatDau = null,
    string? ComboGioKetThuc = null,
    int? ComboLoai = null,
    int? ComboMuaSl = null,
    int? ComboGiam = null,
    int? ComboGioiHan = null,
    bool? FlashBat = null,
    int? FlashPhanTramGiam = null,
    int? FlashSoLuongThamGia = null,
    int? FlashCheDo = null,
    bool? ChonKm = null,
    bool? ChonCombo = null,
    bool? ChonFlash = null,
    DateTime? NowLocal = null);

public sealed record MktSaveConfigResponseDto(
    KmConfig Config,
    bool Changed,
    bool CfgUpdatedAtBumped);

public sealed record MktBuildProgramPlanRequest(
    long ProfileId,
    int Loai,
    DateTime? NowLocal = null,
    List<MktShopInputDto>? Shops = null,
    string? CustomTenKm = null,
    string? CustomTenCombo = null,
    DateTime? CustomNgayBatDau = null);

public sealed record MktRecordShopResultRequest(
    long ProfileId,
    int Loai,
    string ShopKey,
    string? DayKey = null,
    string? NgayDich = null,
    string? ShopName = null,
    string? ShopLogin = null,
    string? Status = null,
    int SoSanPham = 0,
    int SoKhungDaTao = 0,
    int SoTaiChe = 0,
    bool DaTao = false,
    string? BoQua = null,
    bool NgayMaiKhongDo = false,
    bool Captcha = false,
    string? Loi = null,
    List<string>? CanhBao = null);

public sealed record MktRecordShopResultResponseDto(
    bool Ok,
    string DayKey,
    string ShopKey,
    int Loai,
    string Status,
    bool MarkedDone);

public sealed record MktUpdateFlashSkuProgressRequest(
    long ProfileId,
    string ShopKey,
    List<string>? ItemIdsDaChay = null,
    bool SkuDaResetChuKy = false);

public sealed record MktUpdateFlashSkuProgressResponseDto(
    bool Ok,
    long ProfileId,
    string ShopKey,
    List<string> DaChayItemIds);

public sealed record MktFinalizeProgramRunRequest(
    long ProfileId,
    int Loai,
    List<KetQuaKmShop>? Shops = null,
    bool Captcha = false,
    string? Loi = null,
    bool HetKhung = false,
    int SoShopChuaChay = 0,
    int TranThuDaCham = 0,
    DateTime? MocBatDauDaTroiQua = null,
    bool NgayMaiKhongDo = false,
    DateTime? HanChotDaCham = null,
    bool NhuongChoCheckDon = false,
    string? NgayDich = null,
    int? SoShopTungThay = null,
    DateTime? NowLocal = null,
    bool IsAutoRun = false);

public sealed record MktFinalizeProgramRunResponseDto(
    bool Ok,
    bool MilestoneRecorded,
    bool ProgressCleared,
    int DoneCount,
    int SeenCount,
    string? NgayDich,
    DateTime? LanChayCuoi);

public sealed record MktResetProgressRequest(
    long ProfileId,
    int? Loai = null,
    string? NgayDich = null,
    bool ResetFlashSku = false,
    string? ShopKey = null);

public sealed record MktResetProgressResponseDto(
    bool Ok,
    int DeletedRows);

public sealed record MktCheckDueSchedulesRequest(
    DateTime? NowLocal = null,
    bool? ClaimAttempt = null,
    bool? IncludePlan = null,
    int? MaxItems = null,
    bool OnePerProfile = false,
    IReadOnlyList<long>? ExcludeProfileIds = null,
    IReadOnlyList<long>? IncludeProfileIds = null);

public sealed record MktClaimAutoAttemptRequest(
    long ProfileId,
    int Loai,
    bool TouchCooldownOnly = false,
    DateTime? NowLocal = null);

public sealed record MktClaimAutoAttemptResponseDto(
    bool Claimed,
    int AttemptsToday,
    bool CooldownUpdated);

public sealed record MktSyncHubProfilesResponseDto(
    bool Ok,
    bool Skipped,
    int Pulled,
    int Merged,
    int Pushed,
    string? Error,
    List<string> Warnings,
    int Created = 0);
