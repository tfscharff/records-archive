// Whether an email address belongs to the college's own email domain. Used by the service for
// both kinds of sign-in, and by the page to check an address before sending it.

/** The domain written as it is configured: lower case, no "@" in front, no spaces round it. */
export function cleanDomain(domain: string | undefined): string {
  return String(domain ?? '').trim().toLowerCase().replace(/^@/, '');
}

/**
 * True when `address` is one mailbox in exactly `domain`: one "@", something before it, and
 * the whole of what follows it equal to the domain, ignoring capitals and spaces at either
 * end. A subdomain (`a@mail.example.edu`), a longer name (`a@example.edu.evil.org`) and a
 * second "@" (`a@evil.org@example.edu`) are all refused. False when no domain is given.
 */
export function inDomain(address: string, domain: string | undefined): boolean {
  const wanted = cleanDomain(domain);
  const email = String(address ?? '').trim().toLowerCase();
  const parts = email.split('@');
  if (!wanted || parts.length !== 2) return false;
  const [local, host] = parts as [string, string];
  return local !== '' && !/\s/.test(email) && host === wanted;
}
