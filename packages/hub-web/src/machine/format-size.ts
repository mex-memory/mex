const number = new Intl.NumberFormat();
const decimal = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 });

/** Sizes in plain units, as people read them in a file manager. */
export function storageSize(bytes: number) {
  if (bytes >= 1_000_000_000) return decimal.format(bytes / 1_000_000_000) + " GB";
  if (bytes >= 1_000_000) return decimal.format(bytes / 1_000_000) + " MB";
  if (bytes >= 1_000) return decimal.format(bytes / 1_000) + " KB";
  return number.format(bytes) + " B";
}
