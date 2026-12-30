import { describe, expect, test } from "bun:test";
import {
  applyTheme,
  clearTheme,
  contrastRatio,
  isValidCssColor,
  parseCssRgb,
  parseThemeParams,
  pickAccessibleForeground,
  relativeLuminance,
  THEME_PRESETS,
  type ThemeTokens,
} from "./lib/theme";

function createMockRoot() {
  const styles = new Map<string, string>();
  const classes = new Set<string>();
  const dataset: Record<string, string> = {};

  return {
    style: {
      setProperty(name: string, value: string) {
        styles.set(name, value);
      },
      getPropertyValue(name: string) {
        return styles.get(name) ?? "";
      },
      removeProperty(name: string) {
        const prev = styles.get(name) ?? "";
        styles.delete(name);
        return prev;
      },
    },
    classList: {
      toggle(name: string, force?: boolean) {
        if (force === undefined) {
          if (classes.has(name)) {
            classes.delete(name);
            return false;
          }
          classes.add(name);
          return true;
        }
        if (force) classes.add(name);
        else classes.delete(name);
        return force;
      },
      contains(name: string) {
        return classes.has(name);
      },
    },
    dataset,
    _styles: styles,
  } as unknown as HTMLElement & { _styles: Map<string, string> };
}

const SAMPLE_THEME: ThemeTokens = {
  bg: "#101216",
  surface: "#181c22",
  surfaceHover: "#222730",
  border: "#2e3440",
  text: "#eceff4",
  textMuted: "#9aa4b2",
  accent: "#5d9cff",
  success: "#30a46c",
  danger: "#e5484d",
  warn: "#f5a524",
  isDark: true,
};

function encodeTheme(payload: unknown): string {
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

describe("theme", () => {
  test("parseThemeParams decodes base64url terminalTheme and strips unknown fields", () => {
    const encoded = encodeTheme({ ...SAMPLE_THEME, extraField: "ignored" });
    const parsed = parseThemeParams(`?token=abc&terminalTheme=${encoded}`);
    expect(parsed).toEqual(SAMPLE_THEME);
  });

  test("parseThemeParams prefers named themePreset over terminalTheme, except auto", () => {
    const sample = THEME_PRESETS["github-light"]!;
    const encoded = encodeTheme(sample);

    const preset = parseThemeParams(`?terminalTheme=${encoded}&themePreset=tokyo-night`);
    expect(preset).toEqual(THEME_PRESETS["tokyo-night"]!);

    const autoPreset = parseThemeParams(`?terminalTheme=${encoded}&themePreset=auto`);
    expect(autoPreset).toEqual(sample);

    const invalid = parseThemeParams("?terminalTheme=not-valid-b64");
    expect(invalid).toBeNull();
  });

  test("parseThemeParams handles case-insensitive presets and empty themePreset fallback", () => {
    expect(parseThemeParams("?themePreset=Tokyo-Night")).toEqual(THEME_PRESETS["tokyo-night"]!);
    expect(parseThemeParams("?theme=DARK")).toEqual(THEME_PRESETS.dark!);
    expect(parseThemeParams("?themePreset=&theme=nord")).toEqual(THEME_PRESETS.nord!);

    const encoded = encodeTheme(SAMPLE_THEME);
    expect(parseThemeParams(`?themePreset=unknown&terminalTheme=${encoded}`)).toEqual(SAMPLE_THEME);
    expect(parseThemeParams("?themePreset=unknown")).toBeNull();
    expect(parseThemeParams("")).toBeNull();
  });

  test("parseThemeParams ignores Object.prototype keys used as preset names", () => {
    for (const key of ["toString", "constructor", "__proto__", "hasOwnProperty", "valueOf"]) {
      expect(parseThemeParams(`?themePreset=${key}`)).toBeNull();
      expect(parseThemeParams(`?theme=${key}`)).toBeNull();
    }
  });

  test("parseThemeParams rejects malformed, incomplete, oversized, or CSS-injection tokens", () => {
    expect(parseThemeParams(`?terminalTheme=${encodeTheme(null)}`)).toBeNull();
    expect(parseThemeParams(`?terminalTheme=${encodeTheme([SAMPLE_THEME])}`)).toBeNull();
    expect(
      parseThemeParams(`?terminalTheme=${encodeTheme({ ...SAMPLE_THEME, isDark: "true" })}`),
    ).toBeNull();
    expect(
      parseThemeParams(`?terminalTheme=${encodeTheme({ ...SAMPLE_THEME, bg: "   " })}`),
    ).toBeNull();
    expect(
      parseThemeParams(
        `?terminalTheme=${encodeTheme({ ...SAMPLE_THEME, bg: "#101216; background: url(https://evil)" })}`,
      ),
    ).toBeNull();
    expect(
      parseThemeParams(
        `?terminalTheme=${encodeTheme({ ...SAMPLE_THEME, accent: "url(javascript:alert(1))" })}`,
      ),
    ).toBeNull();
    expect(
      parseThemeParams(
        `?terminalTheme=${encodeTheme({ ...SAMPLE_THEME, text: "var(--evil)" })}`,
      ),
    ).toBeNull();
    expect(parseThemeParams(`?terminalTheme=${"a".repeat(4097)}`)).toBeNull();
  });

  test("isValidCssColor validates safe CSS color syntaxes and blocks unsafe inputs", () => {
    expect(isValidCssColor("#fff")).toBe(true);
    expect(isValidCssColor("#ffff")).toBe(true);
    expect(isValidCssColor("#1a1b26")).toBe(true);
    expect(isValidCssColor("#1a1b26cc")).toBe(true);
    expect(isValidCssColor("rgb(24, 28, 34)")).toBe(true);
    expect(isValidCssColor("rgba(24, 28, 34, 0.8)")).toBe(true);
    expect(isValidCssColor("oklch(0.64 0.19 252 / 0.45)")).toBe(true);
    expect(isValidCssColor("hsl(220 15% 20%)")).toBe(true);

    expect(isValidCssColor("")).toBe(false);
    expect(isValidCssColor("   ")).toBe(false);
    expect(isValidCssColor("#12345")).toBe(false);
    expect(isValidCssColor("red; color: blue")).toBe(false);
    expect(isValidCssColor("url(https://example.com)")).toBe(false);
    expect(isValidCssColor("expression(alert(1))")).toBe(false);
    expect(isValidCssColor("var(--bg)")).toBe(false);
  });

  test("parseCssRgb, relativeLuminance, contrastRatio, and pickAccessibleForeground follow WCAG 2.1", () => {
    expect(parseCssRgb("#fff")).toEqual([255, 255, 255]);
    expect(parseCssRgb("#000000")).toEqual([0, 0, 0]);
    expect(parseCssRgb("#1a2b3cff")).toEqual([0x1a, 0x2b, 0x3c]);
    expect(parseCssRgb("rgb(10, 20, 30)")).toEqual([10, 20, 30]);
    expect(parseCssRgb("rgba(10 20 30 / 50%)")).toEqual([10, 20, 30]);
    expect(parseCssRgb("rgb(256, 0, 0)")).toBeNull();
    expect(parseCssRgb("oklch(0.5 0.1 200)")).toBeNull();

    expect(relativeLuminance([0, 0, 0])).toBeCloseTo(0, 6);
    expect(relativeLuminance([255, 255, 255])).toBeCloseTo(1, 6);
    expect(contrastRatio("#ffffff", "#000000")).toBeCloseTo(21, 5);
    expect(contrastRatio("#123456", "#123456")).toBeCloseTo(1, 5);
    expect(contrastRatio("oklch(0.5 0.1 200)", "#000000")).toBeNull();

    expect(pickAccessibleForeground("#89b4fa")).toBe("#000000");
    expect(pickAccessibleForeground("#88c0d0")).toBe("#000000");
    expect(pickAccessibleForeground("#0969da")).toBe("#ffffff");
    expect(pickAccessibleForeground("#2563eb")).toBe("#ffffff");
    expect(pickAccessibleForeground("oklch(0.5 0.1 200)")).toBe("#ffffff");
    expect(pickAccessibleForeground("oklch(0.5 0.1 200)", "#000000")).toBe("#000000");
  });

  test("all built-in THEME_PRESETS satisfy WCAG AA contrast across text, muted, focus ring, and button foregrounds", () => {
    for (const [name, tokens] of Object.entries(THEME_PRESETS)) {
      if (!tokens) continue;

      expect(contrastRatio(tokens.text, tokens.bg), `${name} text/bg`).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(tokens.text, tokens.surface), `${name} text/surface`).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(tokens.textMuted, tokens.bg), `${name} textMuted/bg`).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(tokens.textMuted, tokens.surface), `${name} textMuted/surface`).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(tokens.accent, tokens.surface), `${name} focus ring/surface`).toBeGreaterThanOrEqual(3.0);

      const accentFg = pickAccessibleForeground(tokens.accent);
      expect(contrastRatio(accentFg, tokens.accent), `${name} primary-foreground/accent`).toBeGreaterThanOrEqual(4.5);

      const dangerFg = pickAccessibleForeground(tokens.danger);
      expect(contrastRatio(dangerFg, tokens.danger), `${name} destructive-foreground/danger`).toBeGreaterThanOrEqual(4.5);
    }
  });

  test("applyTheme sets CSS variables, accessible foregrounds, focus ring, color-scheme, and toggles .dark class", () => {
    const root = createMockRoot();
    const darkApplied = applyTheme(THEME_PRESETS["catppuccin-mocha"], root);
    expect(darkApplied).toBe(true);
    expect(root.classList.contains("dark")).toBe(true);
    expect(root.style.getPropertyValue("--bg")).toBe("#1e1e2e");
    expect(root.style.getPropertyValue("--background")).toBe("#1e1e2e");
    expect(root.style.getPropertyValue("--foreground")).toBe("#cdd6f4");
    expect(root.style.getPropertyValue("--primary")).toBe("#89b4fa");
    expect(root.style.getPropertyValue("--primary-foreground")).toBe("#000000");
    expect(root.style.getPropertyValue("--accent-foreground")).toBe("#000000");
    expect(root.style.getPropertyValue("--destructive-foreground")).toBe("#000000");
    expect(root.style.getPropertyValue("--ring")).toBe("#89b4fa");
    expect(root.style.getPropertyValue("color-scheme")).toBe("dark");
    expect(root.style.getPropertyValue("--glass-tint")).toBe("#262637");
    expect(root.style.getPropertyValue("--aurora-base")).toBe("#1e1e2e");
    expect(root.dataset.rexThemeActive).toBe("1");

    const lightApplied = applyTheme(THEME_PRESETS["github-light"], root);
    expect(lightApplied).toBe(true);
    expect(root.classList.contains("dark")).toBe(false);
    expect(root.style.getPropertyValue("--bg")).toBe("#ffffff");
    expect(root.style.getPropertyValue("--text")).toBe("#1f2328");
    expect(root.style.getPropertyValue("--primary-foreground")).toBe("#ffffff");
    expect(root.style.getPropertyValue("--accent-foreground")).toBe("#ffffff");
    expect(root.style.getPropertyValue("--destructive-foreground")).toBe("#ffffff");
    expect(root.style.getPropertyValue("--ring")).toBe("#0969da");
    expect(root.style.getPropertyValue("color-scheme")).toBe("light");

    expect(applyTheme(null, root)).toBe(false);
    expect(applyTheme(THEME_PRESETS.dark, null)).toBe(false);
  });

  test("clearTheme removes applied CSS properties and rexThemeActive marker", () => {
    const root = createMockRoot();
    applyTheme(THEME_PRESETS["tokyo-night"], root);
    expect(root.dataset.rexThemeActive).toBe("1");
    expect(root._styles.size).toBeGreaterThan(20);

    expect(clearTheme(root)).toBe(true);
    expect(root.dataset.rexThemeActive).toBeUndefined();
    expect(root._styles.size).toBe(0);
    expect(clearTheme(null)).toBe(false);
  });
});
