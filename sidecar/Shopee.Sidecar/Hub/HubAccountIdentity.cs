namespace Shopee.Sidecar.Hub;

public static class HubAccountIdentity
{
    public static string? ResolveHubLoginKey(string? loginType, string? subaccountUser, string? name)
    {
        if (!string.IsNullOrWhiteSpace(subaccountUser))
        {
            return subaccountUser.Trim();
        }

        if (string.Equals(loginType?.Trim(), "direct", StringComparison.OrdinalIgnoreCase)
            && !string.IsNullOrWhiteSpace(name))
        {
            return name.Trim();
        }

        return null;
    }

    public static string InferLoginTypeFromHub(string? login, int shopCount = 0, string? verifyEmail = null)
    {
        var trimmed = (login ?? string.Empty).Trim();
        if (shopCount > 1 || !string.IsNullOrWhiteSpace(verifyEmail))
        {
            return "subaccount";
        }

        var colonIdx = trimmed.IndexOf(':', StringComparison.Ordinal);
        if (trimmed.Contains('@', StringComparison.Ordinal)
            || (colonIdx > 0 && colonIdx < trimmed.Length - 1 && !trimmed.Any(char.IsWhiteSpace)))
        {
            return "subaccount";
        }

        return "direct";
    }

    public static string? ResolveSubaccountUserForNewHubProfile(string loginType, string login)
    {
        if (string.Equals(loginType, "subaccount", StringComparison.OrdinalIgnoreCase))
        {
            return login.Trim();
        }

        return null;
    }
}
