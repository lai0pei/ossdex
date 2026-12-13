const UNITS: [Intl.RelativeTimeFormatUnit, number][] = [
  ["year", 365 * 86400],
  ["month", 30 * 86400],
  ["week", 7 * 86400],
  ["day", 86400],
  ["hour", 3600],
  ["minute", 60],
];
const rtf = new Intl.RelativeTimeFormat("en", { numeric: "auto" });

/** Clean relative timestamp ("3 days ago"); falls back to YYYY-MM-DD. */
export function agoWithDate(iso: string): string {
  const date = iso.slice(0, 10);
  const secs = (Date.now() - new Date(iso).getTime()) / 1000;
  if (!Number.isFinite(secs)) return date;
  if (secs < 60) return "just now";
  const [unit, size] = UNITS.find(([, s]) => secs >= s) ?? UNITS[UNITS.length - 1];
  return rtf.format(-Math.floor(secs / size), unit);
}

// Fixed colors for the languages in the Paper legend. Other languages reuse the same inks.
const PAPER_INKS = ["#a53f24", "#345e55", "#bf852d", "#506181", "#813e53", "#809063", "#8c6450", "#856b9c", "#61777c", "#c96738"];
const PAPER_LANGUAGES = ["rust", "go", "typescript", "c++", "python", "dart", "java", "php", "c"];

export function langColor(lang: string | null | undefined): string {
  if (!lang) return "var(--muted)";
  const key = lang.toLowerCase();
  const index = PAPER_LANGUAGES.indexOf(key);
  if (index >= 0) return PAPER_INKS[index];
  let hash = 0;
  for (let i = 0; i < key.length; i++) {
    hash = (key.charCodeAt(i) + ((hash << 5) - hash)) | 0;
  }
  return PAPER_INKS[Math.abs(hash) % PAPER_INKS.length];
}
