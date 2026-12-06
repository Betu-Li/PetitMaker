/** Creates opaque ids for provider session headers; the value contains no map or user data. */
const SESSION_ID = /^ses_[A-Za-z0-9_-]{16,128}$/;

export function createProviderSessionId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  const suffix = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
  return `ses_${suffix}`;
}

export function isProviderSessionId(value: unknown): value is string {
  return typeof value === 'string' && SESSION_ID.test(value);
}
