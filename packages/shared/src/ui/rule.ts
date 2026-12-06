/** One horizontal rule of exactly `width` columns, painted by `paint` (for example a theme colour). */
export function rule(width: number, paint: (text: string) => string = (text) => text): string {
 return paint("─".repeat(Math.max(0, width)));
}
