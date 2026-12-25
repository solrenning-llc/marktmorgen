/**
 * The address of a page a reviewer read a tax figure on: the source of a reviewed VAT currency-conversion allowance
 * (lib/eu-vat-collection-cost.ts), of each HMRC period-rate row (lib/hmrc-period-rates.ts), of an EU country's VAT rate
 * (lib/eu-vat-amount.ts), of the sterling rate of a UK sale (lib/uk-vat.ts) and of a rate between two currencies
 * (lib/other-country-snapshot.ts). One rule for all, so the checks cannot drift apart again (Claude 1's NIT on #5334,
 * 7098388657).
 *
 * A source counts only when it is written as "https://" and then a domain name, exactly as the page's own address:
 *   - "https:x" and "https:///x", which `new URL` reads as host "x", name no page (Claude 2's NIT on #5024, 7061724274);
 *   - a host with no dot ("https://x/y"), user information before the host, a backslash or a space anywhere, IPv6
 *     brackets, a trailing dot, or a label that starts or ends with a hyphen is refused;
 *   - an IP literal ("https://1.2.3.4/y") is dotted but names no domain to review, so it is refused too: a top-level
 *     domain is never all digits, and the URL parser turns any host ending in a number into an IPv4 address or refuses it
 *     (Claude 5's NIT on #5334, 7099077097).
 * A refused source makes the figure unknown, and unknown fails; it never becomes zero.
 * Pure: no IO.
 */
const LABEL = "[a-z0-9](?:[a-z0-9-]*[a-z0-9])?";
const ADDRESS = new RegExp(`^https://((?:${LABEL}\\.)+(?!\\d+(?:[/?#:]|$))${LABEL})(?::\\d{1,5})?(?:[/?#][^\\s\\\\]*)?$`, "i");

export function httpsSource(value: unknown): value is string {
  const host = typeof value === "string" ? ADDRESS.exec(value)?.[1] : undefined;
  if (!host) return false;
  try {
    return new URL(value as string).hostname === host.toLowerCase();
  } catch {
    return false;
  }
}
