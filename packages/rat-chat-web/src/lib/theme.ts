export interface ThemeTokens {
  bg: string;
  surface: string;
  surfaceHover: string;
  border: string;
  text: string;
  textMuted: string;
  accent: string;
  success: string;
  danger: string;
  warn: string;
  isDark: boolean;
}

export type ThemePresetName =
  | "auto"
  | "dark"
  | "light"
  | "tokyo-night"
  | "catppuccin-mocha"
  | "gruvbox-dark"
  | "nord"
  | "rose-pine"
  | "solarized-dark"
  | "github-light";

export const THEME_PRESETS: Record<ThemePresetName, ThemeTokens | null> = {
  auto: null,
  dark: {
    bg: "#16181d",
    surface: "#1f2229",
    surfaceHover: "#2a2e38",
    border: "#343946",
    text: "#eef0f5",
    textMuted: "#98a0b3",
    accent: "#5d9cff",
    success: "#30a46c",
    danger: "#e5484d",
    warn: "#f5a524",
    isDark: true,
  },
  light: {
    bg: "#f7f8fa",
    surface: "#ffffff",
    surfaceHover: "#eef0f4",
    border: "#d8dce5",
    text: "#181b20",
    textMuted: "#5e6675",
    accent: "#2563eb",
    success: "#16a34a",
    danger: "#dc2626",
    warn: "#d97706",
    isDark: false,
  },
  "tokyo-night": {
    bg: "#1a1b26",
    surface: "#24283b",
    surfaceHover: "#2f3549",
    border: "#3b4261",
    text: "#c0caf5",
    textMuted: "#7aa2f7",
    accent: "#7aa2f7",
    success: "#9ece6a",
    danger: "#f7768e",
    warn: "#e0af68",
    isDark: true,
  },
  "catppuccin-mocha": {
    bg: "#1e1e2e",
    surface: "#262637",
    surfaceHover: "#313244",
    border: "#45475a",
    text: "#cdd6f4",
    textMuted: "#a6adc8",
    accent: "#89b4fa",
    success: "#a6e3a1",
    danger: "#f38ba8",
    warn: "#f9e2af",
    isDark: true,
  },
  "gruvbox-dark": {
    bg: "#282828",
    surface: "#32302f",
    surfaceHover: "#3c3836",
    border: "#504945",
    text: "#ebdbb2",
    textMuted: "#a89984",
    accent: "#83a598",
    success: "#b8bb26",
    danger: "#fb4934",
    warn: "#fabd2f",
    isDark: true,
  },
  nord: {
    bg: "#2e3440",
    surface: "#3b4252",
    surfaceHover: "#434c5e",
    border: "#4c566a",
    text: "#eceff4",
    textMuted: "#d8dee9",
    accent: "#88c0d0",
    success: "#a3be8c",
    danger: "#bf616a",
    warn: "#ebcb8b",
    isDark: true,
  },
  "rose-pine": {
    bg: "#191724",
    surface: "#1f1d2e",
    surfaceHover: "#26233a",
    border: "#403d52",
    text: "#e0def4",
    textMuted: "#908caa",
    accent: "#c4a7e7",
    success: "#9ccfd8",
    danger: "#eb6f92",
    warn: "#f6c177",
    isDark: true,
  },
  "solarized-dark": {
    bg: "#002b36",
    surface: "#073642",
    surfaceHover: "#0d4352",
    border: "#26535f",
    text: "#eee8d5",
    textMuted: "#93a1a1",
    accent: "#268bd2",
    success: "#859900",
    danger: "#dc322f",
    warn: "#b58900",
    isDark: true,
  },
  "github-light": {
    bg: "#ffffff",
    surface: "#f6f8fa",
    surfaceHover: "#eaeef2",
    border: "#d0d7de",
    text: "#1f2328",
    textMuted: "#656d76",
    accent: "#0969da",
    success: "#1a7f37",
    danger: "#cf222e",
    warn: "#9a6700",
    isDark: false,
  },
};

const MAX_ENCODED_THEME_LENGTH = 4096;

const HEX_COLOR_RE = /^#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;
const FUNC_COLOR_RE =
  /^(?:rgba?|hsla?|oklch|oklab|lab|lch|hwb|color)\(\s*[0-9a-z.%+\-/, \t]+\s*\)$/i;
const UNSAFE_CSS_CHARS_RE = /[;{}<>'"\\]|\/\*|\*\/|url\(|expression\(|var\(/i;

const THEME_TOKEN_STRING_KEYS = [
  "bg",
  "surface",
  "surfaceHover",
  "border",
  "text",
  "textMuted",
  "accent",
  "success",
  "danger",
  "warn",
] as const;

const APPLIED_CSS_PROPERTIES = [
  "--bg",
  "--surface",
  "--surface-hover",
  "--border",
  "--text",
  "--text-muted",
  "--accent",
  "--accent-foreground",
  "--success",
  "--danger",
  "--warn",
  "--background",
  "--foreground",
  "--card",
  "--card-foreground",
  "--popover",
  "--popover-foreground",
  "--secondary",
  "--secondary-foreground",
  "--muted",
  "--muted-foreground",
  "--input",
  "--ring",
  "--primary",
  "--primary-foreground",
  "--destructive",
  "--destructive-foreground",
  "--glass-tint",
  "--glass-label",
  "--glass-label-secondary",
  "--glass-border-color",
  "--aurora-base",
  "color-scheme",
] as const;

function decodeBase64Url(input: string): string {
  const normalized = input.replace(/-/g, "+").replace(/_/g, "/");
  const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
  if (typeof atob === "function") {
    const binary = atob(padded);
    const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
    return new TextDecoder().decode(bytes);
  }
  return Buffer.from(padded, "base64").toString("utf8");
}

export function isValidCssColor(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 128) return false;
  if (UNSAFE_CSS_CHARS_RE.test(trimmed)) return false;
  return HEX_COLOR_RE.test(trimmed) || FUNC_COLOR_RE.test(trimmed);
}

export function parseCssRgb(color: string): [number, number, number] | null {
  const trimmed = color.trim();
  if (HEX_COLOR_RE.test(trimmed)) {
    const hex = trimmed.slice(1);
    if (hex.length === 3 || hex.length === 4) {
      return [
        Number.parseInt(hex[0] + hex[0], 16),
        Number.parseInt(hex[1] + hex[1], 16),
        Number.parseInt(hex[2] + hex[2], 16),
      ];
    }
    return [
      Number.parseInt(hex.slice(0, 2), 16),
      Number.parseInt(hex.slice(2, 4), 16),
      Number.parseInt(hex.slice(4, 6), 16),
    ];
  }

  const rgbMatch = trimmed.match(
    /^rgba?\(\s*(\d{1,3}(?:\.\d+)?)\s*[,\s]\s*(\d{1,3}(?:\.\d+)?)\s*[,\s]\s*(\d{1,3}(?:\.\d+)?)(?:\s*[,/]\s*[0-9.%]+)?\s*\)$/i,
  );
  if (!rgbMatch) return null;
  const channels = [
    Number.parseFloat(rgbMatch[1]),
    Number.parseFloat(rgbMatch[2]),
    Number.parseFloat(rgbMatch[3]),
  ] as [number, number, number];
  if (channels.some((c) => Number.isNaN(c) || c < 0 || c > 255)) {
    return null;
  }
  return channels;
}

export function relativeLuminance(rgb: readonly [number, number, number]): number {
  const [r, g, b] = rgb.map((channel) => {
    const srgb = channel / 255;
    return srgb <= 0.03928 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function contrastRatio(foreground: string, background: string): number | null {
  const fg = parseCssRgb(foreground);
  const bg = parseCssRgb(background);
  if (!fg || !bg) return null;
  const l1 = relativeLuminance(fg);
  const l2 = relativeLuminance(bg);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

/**
 * Picks `#ffffff` or `#000000` for maximum WCAG 2.1 contrast against `background`.
 * For any parseable sRGB color this guarantees >= 4.58:1 contrast (WCAG AA).
 */
export function pickAccessibleForeground(
  background: string,
  fallback = "#ffffff",
): string {
  const whiteContrast = contrastRatio("#ffffff", background);
  const blackContrast = contrastRatio("#000000", background);
  if (whiteContrast === null || blackContrast === null) {
    return fallback;
  }
  return whiteContrast >= blackContrast ? "#ffffff" : "#000000";
}

function isValidThemeTokens(value: unknown): value is ThemeTokens {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return (
    THEME_TOKEN_STRING_KEYS.every(
      (key) => typeof record[key] === "string" && isValidCssColor(record[key]),
    ) && typeof record.isDark === "boolean"
  );
}

function sanitizeThemeTokens(value: ThemeTokens): ThemeTokens {
  return {
    bg: value.bg.trim(),
    surface: value.surface.trim(),
    surfaceHover: value.surfaceHover.trim(),
    border: value.border.trim(),
    text: value.text.trim(),
    textMuted: value.textMuted.trim(),
    accent: value.accent.trim(),
    success: value.success.trim(),
    danger: value.danger.trim(),
    warn: value.warn.trim(),
    isDark: value.isDark,
  };
}

export function parseThemeParams(search: string): ThemeTokens | null {
  const params = new URLSearchParams(search);
  const rawPreset = params.get("themePreset")?.trim() || params.get("theme")?.trim();
  const presetParam = rawPreset?.toLowerCase();
  if (presetParam && Object.prototype.hasOwnProperty.call(THEME_PRESETS, presetParam)) {
    const presetTheme = THEME_PRESETS[presetParam as ThemePresetName];
    if (presetTheme) {
      return presetTheme;
    }
  }

  const encoded = params.get("terminalTheme")?.trim();
  if (!encoded || encoded.length > MAX_ENCODED_THEME_LENGTH) return null;
  try {
    const parsed: unknown = JSON.parse(decodeBase64Url(encoded));
    return isValidThemeTokens(parsed) ? sanitizeThemeTokens(parsed) : null;
  } catch {
    return null;
  }
}

export function applyTheme(
  theme: ThemeTokens | null,
  root: HTMLElement | null = typeof document !== "undefined" ? document.documentElement : null,
): boolean {
  if (!theme || !root) return false;

  const accentForeground = pickAccessibleForeground(theme.accent);
  const destructiveForeground = pickAccessibleForeground(theme.danger);

  const vars: Record<(typeof APPLIED_CSS_PROPERTIES)[number], string> = {
    "--bg": theme.bg,
    "--surface": theme.surface,
    "--surface-hover": theme.surfaceHover,
    "--border": theme.border,
    "--text": theme.text,
    "--text-muted": theme.textMuted,
    "--accent": theme.accent,
    "--accent-foreground": accentForeground,
    "--success": theme.success,
    "--danger": theme.danger,
    "--warn": theme.warn,
    "--background": theme.bg,
    "--foreground": theme.text,
    "--card": theme.surface,
    "--card-foreground": theme.text,
    "--popover": theme.surface,
    "--popover-foreground": theme.text,
    "--secondary": theme.surface,
    "--secondary-foreground": theme.text,
    "--muted": theme.surfaceHover,
    "--muted-foreground": theme.textMuted,
    "--input": theme.border,
    "--ring": theme.accent,
    "--primary": theme.accent,
    "--primary-foreground": accentForeground,
    "--destructive": theme.danger,
    "--destructive-foreground": destructiveForeground,
    "--glass-tint": theme.surface,
    "--glass-label": theme.text,
    "--glass-label-secondary": theme.textMuted,
    "--glass-border-color": theme.border,
    "--aurora-base": theme.bg,
    "color-scheme": theme.isDark ? "dark" : "light",
  };

  for (const [key, value] of Object.entries(vars)) {
    root.style.setProperty(key, value);
  }
  root.classList.toggle("dark", theme.isDark);
  root.dataset.rexThemeActive = "1";
  return true;
}

export function clearTheme(
  root: HTMLElement | null = typeof document !== "undefined" ? document.documentElement : null,
): boolean {
  if (!root) return false;
  if (typeof root.style.removeProperty === "function") {
    for (const prop of APPLIED_CSS_PROPERTIES) {
      root.style.removeProperty(prop);
    }
  }
  delete root.dataset.rexThemeActive;
  return true;
}
