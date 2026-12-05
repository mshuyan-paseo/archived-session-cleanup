// Session and agent IDs come from files on disk and are passed to CLIs or
// joined into filesystem paths. Accept only plain identifiers so a corrupted
// or crafted record can never become a path segment like "..", an option like
// "--force", or shell syntax.
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,199}$/;

export function assertSafeId(value: unknown, label: string): string {
  if (typeof value === "string" && SAFE_ID.test(value)) return value;
  throw new Error(`Refusing unsafe ${label} ID: ${JSON.stringify(String(value)).slice(0, 80)}`);
}
