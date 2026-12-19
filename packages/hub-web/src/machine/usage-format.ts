const number = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 });

export function formatUsageShare(value: number | null) {
  if (value === null) return "No comparison";
  if (value > 0 && value < 0.01) return "<" + number.format(0.01) + "%";
  return number.format(value) + "%";
}
