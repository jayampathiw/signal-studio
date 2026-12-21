/** `10000` → `"10,000"`; decimals kept as given. `grouping: false` for a year (`1998`). */
export function formatCount(value: number, grouping = true): string {
  return value.toLocaleString('en-US', { maximumFractionDigits: 20, useGrouping: grouping });
}
