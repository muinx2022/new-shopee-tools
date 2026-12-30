import type { LoginType, TabStateDto } from '@new-shopee-tools/shared-contracts';

const DIRECT_BADGE_MAX_LEN = 8;

function extractSuffixAfterSeparator(
  raw: string | null | undefined,
  separator: ':' | '.'
): string | null {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return null;
  const idx = trimmed.lastIndexOf(separator);
  if (idx < 0) return null;
  const suffix = trimmed.slice(idx + 1).trim();
  return suffix || null;
}

export function formatTabProfileBadge(
  tab: Pick<TabStateDto, 'profileName' | 'loginType' | 'subaccountUser'>
): string {
  const profileName = (tab.profileName ?? '').trim();
  const loginType: LoginType | undefined = tab.loginType;
  const isSubaccount =
    loginType === 'subaccount' ||
    (loginType === undefined && Boolean(tab.subaccountUser?.trim()));

  if (isSubaccount) {
    const subSuffix =
      extractSuffixAfterSeparator(profileName, ':') ??
      extractSuffixAfterSeparator(tab.subaccountUser, ':') ??
      extractSuffixAfterSeparator(profileName, '.') ??
      extractSuffixAfterSeparator(tab.subaccountUser, '.');
    if (subSuffix) {
      return subSuffix;
    }
  }

  return profileName.slice(0, DIRECT_BADGE_MAX_LEN);
}
