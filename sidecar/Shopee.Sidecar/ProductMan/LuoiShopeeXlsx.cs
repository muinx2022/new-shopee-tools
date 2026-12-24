using System.Globalization;
using System.Text.RegularExpressions;
using ClosedXML.Excel;
using Shopee.Sidecar.Hub;

namespace Shopee.Sidecar.ProductMan;

public sealed record ExportGridColumnsDto(
    bool Status,
    bool ViolationCompact,
    bool ViolationDetail,
    bool Price,
    bool Stock,
    bool Sales,
    bool Created,
    bool Modified);

public sealed record ExportGridRowDto(
    long ItemId,
    string? Name,
    string? Sku,
    string? SourceItemId = null,
    string? DuplicateText = null,
    string? StatusText = null,
    string? ViolationCompact = null,
    string? ViolationTypeText = null,
    string? ViolationKindText = null,
    string? ViolationReason = null,
    DateTimeOffset? ViolationDeadline = null,
    long? PriceMin = null,
    long? PriceMax = null,
    long? Stock = null,
    DateTimeOffset? FirstSeenAt = null,
    DateTimeOffset? LastSoldAt = null,
    string? LastSoldText = null,
    int? OrderCount = null,
    DateTimeOffset? CreatedAt = null,
    DateTimeOffset? ModifiedAt = null,
    DateTimeOffset? SyncedAt = null);

public enum KieuCotXuat
{
    Chu,
    So,
    NgayGio,
    Ngay,
}

public sealed record CotXuat(string TieuDe, KieuCotXuat Kieu, Func<ExportGridRowDto, object?> Lay);

/// <summary>
/// Exports visible Product Man grid rows to a formatted <c>.xlsx</c> workbook using ClosedXML.
/// Ported from <c>Shopee.Upload.Services.LuoiShopeeXlsx</c>.
/// </summary>
public static class LuoiShopeeXlsx
{
    private const string FmtNgayGio = "dd/MM/yyyy HH:mm";
    private const string FmtNgay = "dd/MM/yyyy";
    private const double RongToiDa = 60;
    private const double RongToiThieu = 8;
    public const int ToiDaKyTuO = 32_767;

    public static IReadOnlyList<CotXuat> CotCho(ExportGridColumnsDto cot, bool coGiaKhacNhau)
    {
        var ds = new List<CotXuat>
        {
            new("itemId mới", KieuCotXuat.Chu, r => r.ItemId.ToString(CultureInfo.InvariantCulture)),
            new("Tên", KieuCotXuat.Chu, r => r.Name),
            new("SKU", KieuCotXuat.Chu, r => r.Sku),
            new("itemId gốc", KieuCotXuat.Chu, r => r.SourceItemId),
            new("SKU trùng", KieuCotXuat.Chu, r => r.DuplicateText),
        };

        if (cot.Status)
        {
            ds.Add(new("Trạng thái", KieuCotXuat.Chu, r => r.StatusText));
        }

        if (cot.ViolationCompact)
        {
            ds.Add(new("Vi phạm", KieuCotXuat.Chu, r => r.ViolationCompact));
        }

        if (cot.ViolationDetail)
        {
            ds.Add(new("Loại", KieuCotXuat.Chu, r => r.ViolationTypeText));
            ds.Add(new("Loại vi phạm", KieuCotXuat.Chu, r => r.ViolationKindText));
            ds.Add(new("Lý do vi phạm", KieuCotXuat.Chu, r => SellerShopViolation.Split(r.ViolationReason).Short));
            ds.Add(new("Hướng dẫn", KieuCotXuat.Chu, r => SellerShopViolation.Split(r.ViolationReason).Detail));
            ds.Add(new("Hạn sửa / khiếu nại", KieuCotXuat.Ngay, r => r.ViolationDeadline));
        }

        if (cot.Price)
        {
            ds.Add(new("Giá", KieuCotXuat.So, r => r.PriceMin));
            if (coGiaKhacNhau)
            {
                ds.Add(new("Giá cao nhất", KieuCotXuat.So, r => r.PriceMax));
            }
        }

        if (cot.Stock)
        {
            ds.Add(new("Tồn", KieuCotXuat.So, r => r.Stock));
        }

        if (cot.Sales)
        {
            ds.Add(new("Về app", KieuCotXuat.NgayGio, r => r.FirstSeenAt));
            ds.Add(new("Bán gần nhất", KieuCotXuat.NgayGio, r => r.LastSoldAt is { } at ? at : r.LastSoldText));
            ds.Add(new("Số đơn", KieuCotXuat.So, r => r.OrderCount));
        }

        if (cot.Created)
        {
            ds.Add(new("Tạo", KieuCotXuat.NgayGio, r => r.CreatedAt));
        }

        if (cot.Modified)
        {
            ds.Add(new("Sửa", KieuCotXuat.NgayGio, r => r.ModifiedAt));
        }

        ds.Add(new("Đồng bộ", KieuCotXuat.NgayGio, r => r.SyncedAt));
        return ds;
    }

    public static XLWorkbook Dung(IReadOnlyList<ExportGridRowDto> rows, IReadOnlyList<CotXuat> columns, string sheetName)
    {
        var wb = new XLWorkbook();
        var ws = wb.Worksheets.Add(TenSheet(sheetName));
        var rong = new double[columns.Count];

        for (var c = 0; c < columns.Count; c++)
        {
            var h = ws.Cell(1, c + 1);
            h.Value = columns[c].TieuDe;
            h.Style.Font.Bold = true;
            rong[c] = columns[c].TieuDe.Length;
        }

        for (var r = 0; r < rows.Count; r++)
        {
            for (var c = 0; c < columns.Count; c++)
            {
                var v = columns[c].Lay(rows[r]);
                if (v is null)
                {
                    continue;
                }

                var cell = ws.Cell(r + 2, c + 1);
                var len = Ghi(cell, columns[c].Kieu, v);
                if (len > rong[c])
                {
                    rong[c] = len;
                }
            }
        }

        for (var c = 0; c < columns.Count; c++)
        {
            ws.Column(c + 1).Width = Math.Clamp(rong[c] + 2, RongToiThieu, RongToiDa);
        }

        ws.SheetView.FreezeRows(1);
        if (columns.Count > 0)
        {
            ws.Range(1, 1, Math.Max(1, rows.Count + 1), columns.Count).SetAutoFilter();
        }

        return wb;
    }

    public static string Ghi(string outputPath, IReadOnlyList<ExportGridRowDto> rows, ExportGridColumnsDto columns, string sheetName)
    {
        var normalizedPath = ChuanHoaDuoiXlsx(outputPath);
        var fullPath = Path.GetFullPath(normalizedPath);
        var parentDir = Path.GetDirectoryName(fullPath);
        if (!string.IsNullOrEmpty(parentDir))
        {
            Directory.CreateDirectory(parentDir);
        }

        var coGiaKhacNhau = columns.Price && rows.Any(r => r.PriceMax is not null && r.PriceMin != r.PriceMax);
        var cols = CotCho(columns, coGiaKhacNhau);
        using var wb = Dung(rows, cols, sheetName);
        wb.SaveAs(fullPath);
        return fullPath;
    }

    public static void Ghi(string outputPath, IReadOnlyList<ExportGridRowDto> rows, IReadOnlyList<CotXuat> columns, string sheetName)
    {
        var normalizedPath = ChuanHoaDuoiXlsx(outputPath);
        var fullPath = Path.GetFullPath(normalizedPath);
        var parentDir = Path.GetDirectoryName(fullPath);
        if (!string.IsNullOrEmpty(parentDir))
        {
            Directory.CreateDirectory(parentDir);
        }

        using var wb = Dung(rows, columns, sheetName);
        wb.SaveAs(fullPath);
    }

    public static string ChuanHoaDuoiXlsx(string duongDan)
    {
        var ext = Path.GetExtension(duongDan);
        if (string.Equals(ext, ".xlsx", StringComparison.OrdinalIgnoreCase))
        {
            return duongDan;
        }

        if (string.Equals(ext, ".xls", StringComparison.OrdinalIgnoreCase))
        {
            return duongDan[..^ext.Length] + ".xlsx";
        }

        return duongDan + ".xlsx";
    }

    public static string TenSheet(string? ten)
    {
        var s = new string((ten ?? "").Where(ch => !"\\/?*[]:".Contains(ch) && !char.IsControl(ch)).ToArray())
            .Trim()
            .Trim('\'')
            .Trim();
        if (s.Length > 31)
        {
            s = s[..(char.IsHighSurrogate(s[30]) ? 30 : 31)].Trim().Trim('\'').Trim();
        }

        return s.Length == 0 ? "SP Shopee" : s;
    }

    public static string TenFileMacDinh(string? tenShop, string? boLoc, DateTime luc)
    {
        var goc = $"{Sach(tenShop, "shop")}-{Sach(boLoc, "tat-ca")}";
        if (goc.Length > 120)
        {
            goc = goc[..120].TrimEnd(' ', '.', '-', '_');
        }

        return $"{goc}-{luc:yyyyMMdd-HHmm}.xlsx";

        static string Sach(string? s, string macDinh)
        {
            var cam = Path.GetInvalidFileNameChars();
            var t = new string((s ?? "").Select(ch => cam.Contains(ch) || char.IsControl(ch) ? '_' : ch).ToArray());
            t = Regex.Replace(t, @"\s+", " ").Trim().TrimEnd('.');
            return t.Length == 0 ? macDinh : t;
        }
    }

    private static int Ghi(IXLCell cell, KieuCotXuat kieu, object v)
    {
        switch (v)
        {
            case DateTimeOffset at:
                cell.Value = at.ToLocalTime().DateTime;
                cell.Style.DateFormat.Format = kieu == KieuCotXuat.Ngay ? FmtNgay : FmtNgayGio;
                return kieu == KieuCotXuat.Ngay ? FmtNgay.Length : FmtNgayGio.Length;

            case long n:
                cell.Value = n;
                cell.Style.NumberFormat.Format = "#,##0";
                return n.ToString("N0", CultureInfo.InvariantCulture).Length;

            case int n:
                cell.Value = n;
                cell.Style.NumberFormat.Format = "#,##0";
                return n.ToString("N0", CultureInfo.InvariantCulture).Length;

            default:
                var s = Convert.ToString(v, CultureInfo.InvariantCulture) ?? "";
                if (s.Length == 0)
                {
                    return 0;
                }

                if (s.Length > ToiDaKyTuO)
                {
                    s = s[..(char.IsHighSurrogate(s[ToiDaKyTuO - 1]) ? ToiDaKyTuO - 1 : ToiDaKyTuO)];
                }

                cell.Style.NumberFormat.Format = "@";
                cell.Value = s;
                return s.Contains('\n') ? s[..s.IndexOf('\n')].Length : s.Length;
        }
    }
}
