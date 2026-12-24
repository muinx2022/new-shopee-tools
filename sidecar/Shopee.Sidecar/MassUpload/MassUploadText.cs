using System.Text;

namespace Shopee.Core.MassUpload;

internal static class MassUploadText
{
    public static string Clean(string? s)
    {
        if (string.IsNullOrEmpty(s)) return "";
        StringBuilder? sb = null;
        for (var i = 0; i < s.Length; i++)
        {
            var ch = s[i];
            var keep = true;
            string? replace = null;
            if (char.IsHighSurrogate(ch))
            {
                if (i + 1 < s.Length && char.IsLowSurrogate(s[i + 1]))
                {
                    sb?.Append(ch).Append(s[i + 1]);
                    i++;
                    continue;
                }
                keep = false;
            }
            else if (char.IsLowSurrogate(ch)) keep = false;
            else if (ch == '\r') replace = i + 1 < s.Length && s[i + 1] == '\n' ? "" : "\n";
            else if (ch is < ' ' and not ('\t' or '\n') or '\uFFFE' or '\uFFFF') keep = false;

            if (keep && replace is null)
            {
                sb?.Append(ch);
                continue;
            }
            sb ??= new StringBuilder(s, 0, i, s.Length);
            if (replace is not null) sb.Append(replace);
        }
        var result = sb?.ToString() ?? s;
        return result.IsNormalized(NormalizationForm.FormC) ? result : result.Normalize(NormalizationForm.FormC);
    }
}
