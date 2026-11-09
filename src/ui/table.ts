export function rubles(kopecks: number): string {
  return new Intl.NumberFormat("ru-RU", { style: "currency", currency: "RUB", minimumFractionDigits: 2 }).format(kopecks / 100);
}
export function table(headers: string[], rows: string[][]): string {
  const clean = (s: string) => s.replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, " ");
  const cells = [headers, ...rows].map((row) => headers.map((_, i) => clean(row[i] ?? "")));
  const widths = headers.map((_, i) => Math.max(...cells.map((row) => [...row[i]!].length)));
  const border = (left: string, middle: string, right: string) => left + widths.map((w) => "─".repeat(w + 2)).join(middle) + right;
  const line = (row: string[]) => "│ " + row.map((cell, i) => cell + " ".repeat(widths[i]! - [...cell].length)).join(" │ ") + " │";
  return [border("┌", "┬", "┐"), line(cells[0]!), border("├", "┼", "┤"), ...cells.slice(1).map(line), border("└", "┴", "┘")].join("\n");
}
