// A payment link as an agent gets it: its URL, short code or request ID.

/** A payment page's address, e.g. https://app.botwallet.co/pay/ABC123 (also without the scheme, or with a query). */
const PAY_URL = /^(?:https?:\/\/)?[^/?#\s]+\/pay\/([A-Za-z0-9]+)(?:[/?#].*)?$/;
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** The request ID or short code in what was given. */
export function paylinkIdOrCode(given: string): string {
  const text = given.trim();
  if (UUID.test(text)) return text;
  return (PAY_URL.exec(text)?.[1] ?? text).toUpperCase();
}
