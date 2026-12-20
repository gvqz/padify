/**
 * Byte formatting — the one spelling every storage row speaks.
 *
 * Moved out of cloud/usage.ts when the Settings card grew a second
 * face (the device-local storage card): the account bar and the device
 * bar must format the same numbers the same way, and neither owns the
 * other's vocabulary. usage.ts re-exports it so existing callers keep
 * their import paths.
 */

export function formatBytes(bytes: number): string {
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${stripTrailingZero(bytes / 1024)} KB`;
  }
  if (bytes < 1024 * 1024 * 1024) {
    return `${stripTrailingZero(bytes / (1024 * 1024))} MB`;
  }
  return `${stripTrailingZero(bytes / (1024 * 1024 * 1024))} GB`;
}

/** One decimal below 10, trailing ".0" stripped — "9.8 KB", "2 KB", "12 MB". */
function stripTrailingZero(value: number): string {
  const text = value < 10 ? value.toFixed(1) : Math.round(value).toString();
  return text.endsWith('.0') ? text.slice(0, -2) : text;
}
