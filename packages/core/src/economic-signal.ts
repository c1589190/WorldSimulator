/** 默认窗口保持原算式。可选近期加权对相同样本依次赋予 1..n 权重。 */
export function recentMean(values: number[], version?: "window-v1" | "weighted-v1"): number {
  if (!values.length) return 0;
  if (version !== "weighted-v1") return values.reduce((sum, n) => sum + n, 0) / values.length;
  return values.reduce((sum, n, index) => sum + (index + 1) * n, 0) / (values.length * (values.length + 1) / 2);
}
