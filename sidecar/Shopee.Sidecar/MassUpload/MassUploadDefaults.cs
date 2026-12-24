namespace Shopee.Core.MassUpload;

public sealed record MassUploadDefaults(
    int StockPerVariation,
    int WeightGrams,
    int LengthCm,
    int WidthCm,
    int HeightCm,
    string SizeChartImageKey);

public sealed class SellerDefaults
{
    public int StockPerVariation { get; set; } = 3369;
    public int WeightGrams { get; set; } = 200;
    public int LengthCm { get; set; } = 10;
    public int WidthCm { get; set; } = 10;
    public int HeightCm { get; set; } = 10;

    public const int MaxStock = 999_999;

    public IReadOnlyList<string> Validate()
    {
        var errors = new List<string>();
        if (StockPerVariation is < 0 or > MaxStock) errors.Add($"Tồn kho mỗi phân loại phải trong 0–{MaxStock:N0}.");
        if (WeightGrams <= 0) errors.Add("Cân nặng (g) phải > 0.");
        if (LengthCm <= 0 || WidthCm <= 0 || HeightCm <= 0) errors.Add("Dài/rộng/cao (cm) phải > 0.");
        return errors;
    }

    public MassUploadDefaults ToMassUploadDefaults(string sizeChartImageKey)
    {
        var errors = Validate();
        if (errors.Count > 0) throw new InvalidOperationException(string.Join(" ", errors));
        if (string.IsNullOrWhiteSpace(sizeChartImageKey)) throw new InvalidOperationException("Chưa có ảnh bảng size.");
        return new MassUploadDefaults(StockPerVariation, WeightGrams, LengthCm, WidthCm, HeightCm, sizeChartImageKey);
    }
}
