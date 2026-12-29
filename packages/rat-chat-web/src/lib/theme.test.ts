import { describe, expect, test } from "bun:test";
import {
  applyTheme,
  parseThemeParams,
  THEME_PRESETS,
  type ThemePresetName,
  type ThemeTokens,
} from "./theme";

const ALL_PRESET_NAMES: ThemePresetName[] = [
  "auto",
  "dark",
  "light",
  "tokyo-night",
  "catppuccin-mocha",
  "gruvbox-dark",
  "nord",
  "rose-pine",
  "solarized-dark",
  "github-light",
];

const DARK_PRESET_NAMES: ThemePresetName[] = [
  "dark",
  "tokyo-night",
  "catppuccin-mocha",
  "gruvbox-dark",
  "nord",
  "rose-pine",
  "solarized-dark",
];

const LIGHT_PRESET_NAMES: ThemePresetName[] = ["light", "github-light"];

const COLOR_TOKEN_KEYS = [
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

const HEX_COLOR_RE = /^#[0-9a-f]{6}$/i;

function hexToRgb(hex: string): [number, number, number] {
  const value = Number.parseInt(hex.slice(1), 16);
  return [(value >> 16) & 0xff, (value >> 8) & 0xff, value & 0xff];
}

function linearizeChannel(channel: number): number {
  const s = channel / 255;
  return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
}

/** WCAG 2.1 relative luminance in [0, 1]. */
function relativeLuminance(hex: string): number {
  const [r, g, b] = hexToRgb(hex);
  return (
    0.2126 * linearizeChannel(r) +
    0.7152 * linearizeChannel(g) +
    0.0722 * linearizeChannel(b)
  );
}

/** WCAG 2.1 contrast ratio in [1, 21]. */
function contrastRatio(hexA: string, hexB: string): number {
  const lumA = relativeLuminance(hexA);
  const lumB = relativeLuminance(hexB);
  const lighter = Math.max(lumA, lumB);
  const darker = Math.min(lumA, lumB);
  return (lighter + 0.05) / (darker + 0.05);
}

function encodeTheme(payload: unknown, options?: { keepPadding?: boolean }): string {
  const base64 = Buffer.from(JSON.stringify(payload), "utf8").toString("base64");
  const base64url = base64.replace(/\+/g, "-").replace(/\//g, "_");
  return options?.keepPadding ? base64url : base64url.replace(/=+$/g, "");
}

function createMockRoot() {
  const styles = new Map<string, string>();
  const classes = new Set<string>();
  const dataset: Record<string, string> = {};

  const root = {
    style: {
      setProperty(name: string, value: string) {
        styles.set(name, value);
      },
      getPropertyValue(name: string) {
        return styles.get(name) ?? "";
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
  };

  return {
    root: root as unknown as HTMLElement,
    styles,
    classes,
    dataset,
  };
}

function expectedCssVariables(theme: ThemeTokens): Record<string, string> {
  return {
    "--bg": theme.bg,
    "--surface": theme.surface,
    "--surface-hover": theme.surfaceHover,
    "--border": theme.border,
    "--text": theme.text,
    "--text-muted": theme.textMuted,
    "--accent": theme.accent,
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
    "--primary": theme.accent,
    "--destructive": theme.danger,
    "--glass-tint": theme.surface,
    "--glass-label": theme.text,
    "--glass-label-secondary": theme.textMuted,
    "--glass-border-color": theme.border,
    "--aurora-base": theme.bg,
  };
}

describe("THEME_PRESETS", () => {
  test("defines exactly the 10 expected theme presets with auto mapped to null", () => {
    const keys = Object.keys(THEME_PRESETS) as ThemePresetName[];
    expect(keys).toHaveLength(10);
    expect(keys.sort()).toEqual([...ALL_PRESET_NAMES].sort());
    expect(THEME_PRESETS.auto).toBeNull();
  });

  test("classifies dark and light presets consistently with background luminance", () => {
    for (const name of DARK_PRESET_NAMES) {
      const preset = THEME_PRESETS[name];
      expect(preset).not.toBeNull();
      expect(preset!.isDark).toBe(true);
      expect(relativeLuminance(preset!.bg)).toBeLessThan(0.1);
      expect(relativeLuminance(preset!.surface)).toBeLessThan(0.15);
      expect(relativeLuminance(preset!.text)).toBeGreaterThan(relativeLuminance(preset!.bg));
    }

    for (const name of LIGHT_PRESET_NAMES) {
      const preset = THEME_PRESETS[name];
      expect(preset).not.toBeNull();
      expect(preset!.isDark).toBe(false);
      expect(relativeLuminance(preset!.bg)).toBeGreaterThan(0.8);
      expect(relativeLuminance(preset!.surface)).toBeGreaterThan(0.8);
      expect(relativeLuminance(preset!.text)).toBeLessThan(relativeLuminance(preset!.bg));
    }
  });

  test("all 9 concrete presets use valid 6-digit hex tokens with accessible text contrast", () => {
    for (const name of ALL_PRESET_NAMES) {
      const preset = THEME_PRESETS[name];
      if (name === "auto") {
        expect(preset).toBeNull();
        continue;
      }
      expect(preset).not.toBeNull();
      const tokens = preset!;

      for (const key of COLOR_TOKEN_KEYS) {
        expect(tokens[key]).toMatch(HEX_COLOR_RE);
      }
      expect(typeof tokens.isDark).toBe("boolean");

      // Distinct layering tokens so surfaces, hover states, and borders remain distinguishable.
      expect(tokens.bg.toLowerCase()).not.toBe(tokens.surface.toLowerCase());
      expect(tokens.surface.toLowerCase()).not.toBe(tokens.surfaceHover.toLowerCase());
      expect(tokens.bg.toLowerCase()).not.toBe(tokens.border.toLowerCase());
      expect(tokens.bg.toLowerCase()).not.toBe(tokens.text.toLowerCase());
      expect(tokens.bg.toLowerCase()).not.toBe(tokens.accent.toLowerCase());

      // WCAG AA+ text contrast against primary canvas and surface backgrounds.
      expect(contrastRatio(tokens.text, tokens.bg)).toBeGreaterThanOrEqual(7);
      expect(contrastRatio(tokens.text, tokens.surface)).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(tokens.textMuted, tokens.bg)).toBeGreaterThanOrEqual(4.5);
    }
  });
});

describe("parseThemeParams", () => {
  test("resolves every concrete preset via both ?themePreset= and ?theme=", () => {
    for (const name of ALL_PRESET_NAMES) {
      if (name === "auto") continue;
      expect(parseThemeParams(`?themePreset=${name}`)).toEqual(THEME_PRESETS[name]);
      expect(parseThemeParams(`?theme=${name}`)).toEqual(THEME_PRESETS[name]);
      expect(parseThemeParams(`themePreset=${name}`)).toEqual(THEME_PRESETS[name]);
    }
  });

  test("trims whitespace around preset names", () => {
    expect(parseThemeParams("?themePreset=%20nord%20")).toEqual(THEME_PRESETS.nord);
    expect(parseThemeParams("?theme=%20rose-pine%20")).toEqual(THEME_PRESETS["rose-pine"]);
  });

  test("prefers themePreset over theme and terminalTheme", () => {
    const encoded = encodeTheme(THEME_PRESETS["github-light"]);
    expect(
      parseThemeParams(`?themePreset=solarized-dark&theme=nord&terminalTheme=${encoded}`),
    ).toEqual(THEME_PRESETS["solarized-dark"]);

    expect(parseThemeParams(`?theme=gruvbox-dark&terminalTheme=${encoded}`)).toEqual(
      THEME_PRESETS["gruvbox-dark"],
    );
  });

  test("falls back to terminalTheme when preset is auto or unknown, or null when absent", () => {
    const custom = THEME_PRESETS.nord!;
    const encoded = encodeTheme(custom);

    expect(parseThemeParams("?themePreset=auto")).toBeNull();
    expect(parseThemeParams("?theme=auto")).toBeNull();
    expect(parseThemeParams(`?themePreset=auto&terminalTheme=${encoded}`)).toEqual(custom);
    expect(parseThemeParams(`?theme=auto&terminalTheme=${encoded}`)).toEqual(custom);
    expect(parseThemeParams(`?themePreset=nonexistent&terminalTheme=${encoded}`)).toEqual(custom);
    expect(parseThemeParams("?themePreset=nonexistent")).toBeNull();
    expect(parseThemeParams("")).toBeNull();
  });

  test("ignores Object.prototype keys in themePreset/theme safely", () => {
    for (const key of ["toString", "constructor", "__proto__", "hasOwnProperty", "valueOf"]) {
      expect(parseThemeParams(`?themePreset=${key}`)).toBeNull();
      expect(parseThemeParams(`?theme=${key}`)).toBeNull();
    }
  });

  test("decodes base64url terminalTheme with URL-safe characters and optional padding", () => {
    const sample: ThemeTokens = {
      bg: "#0f111a",
      surface: "#181b28",
      surfaceHover: "#222638",
      border: "#32384f",
      text: "#f0f4ff",
      textMuted: "#9aa4c2",
      accent: "#6ea8fe",
      success: "#3fb950",
      danger: "#f85149",
      warn: "#d29922",
      isDark: true,
    };

    expect(parseThemeParams(`?terminalTheme=${encodeTheme(sample)}`)).toEqual(sample);
    expect(
      parseThemeParams(`?terminalTheme=${encodeTheme(sample, { keepPadding: true })}`),
    ).toEqual(sample);
  });

  test("rejects malformed or incomplete terminalTheme payloads", () => {
    const base = THEME_PRESETS.dark!;

    // Malformed base64 / JSON / primitive payloads
    expect(parseThemeParams("?terminalTheme=%%%not-base64%%%")).toBeNull();
    expect(parseThemeParams(`?terminalTheme=${encodeTheme(null)}`)).toBeNull();
    expect(parseThemeParams(`?terminalTheme=${encodeTheme("dark")}`)).toBeNull();
    expect(parseThemeParams(`?terminalTheme=${encodeTheme(42)}`)).toBeNull();
    expect(parseThemeParams(`?terminalTheme=${encodeTheme([])}`)).toBeNull();

    // Missing any required string color token
    for (const key of COLOR_TOKEN_KEYS) {
      const partial: Record<string, unknown> = { ...base };
      delete partial[key];
      expect(parseThemeParams(`?terminalTheme=${encodeTheme(partial)}`)).toBeNull();

      // Empty string token
      expect(
        parseThemeParams(`?terminalTheme=${encodeTheme({ ...base, [key]: "" })}`),
      ).toBeNull();

      // Non-string token
      expect(
        parseThemeParams(`?terminalTheme=${encodeTheme({ ...base, [key]: 123 })}`),
      ).toBeNull();
    }

    // Invalid or missing isDark boolean
    const withoutIsDark: Record<string, unknown> = { ...base };
    delete withoutIsDark.isDark;
    expect(parseThemeParams(`?terminalTheme=${encodeTheme(withoutIsDark)}`)).toBeNull();
    expect(
      parseThemeParams(`?terminalTheme=${encodeTheme({ ...base, isDark: "true" })}`),
    ).toBeNull();
    expect(
      parseThemeParams(`?terminalTheme=${encodeTheme({ ...base, isDark: 1 })}`),
    ).toBeNull();
  });
});

describe("applyTheme", () => {
  test("returns false without mutating root when theme or root is null", () => {
    const { root, styles, classes, dataset } = createMockRoot();
    expect(applyTheme(null, root)).toBe(false);
    expect(styles.size).toBe(0);
    expect(classes.size).toBe(0);
    expect(dataset.rexThemeActive).toBeUndefined();

    expect(applyTheme(THEME_PRESETS.dark, null)).toBe(false);
    expect(applyTheme(null, null)).toBe(false);
  });

  test("applies all 28 CSS variables, dark class state, and rexThemeActive flag for every preset", () => {
    for (const name of ALL_PRESET_NAMES) {
      const preset = THEME_PRESETS[name];
      if (!preset) continue;

      const { root, styles, dataset } = createMockRoot();
      expect(applyTheme(preset, root)).toBe(true);

      const expected = expectedCssVariables(preset);
      expect(styles.size).toBe(Object.keys(expected).length);
      for (const [cssVar, value] of Object.entries(expected)) {
        expect(root.style.getPropertyValue(cssVar)).toBe(value);
      }

      expect(root.classList.contains("dark")).toBe(preset.isDark);
      expect(dataset.rexThemeActive).toBe("1");
    }
  });

  test("switches cleanly between dark and light themes on the same root element", () => {
    const { root } = createMockRoot();

    expect(applyTheme(THEME_PRESETS["tokyo-night"], root)).toBe(true);
    expect(root.classList.contains("dark")).toBe(true);
    expect(root.style.getPropertyValue("--bg")).toBe(THEME_PRESETS["tokyo-night"]!.bg);

    expect(applyTheme(THEME_PRESETS.light, root)).toBe(true);
    expect(root.classList.contains("dark")).toBe(false);
    expect(root.style.getPropertyValue("--bg")).toBe(THEME_PRESETS.light!.bg);
    expect(root.style.getPropertyValue("--foreground")).toBe(THEME_PRESETS.light!.text);

    expect(applyTheme(THEME_PRESETS["rose-pine"], root)).toBe(true);
    expect(root.classList.contains("dark")).toBe(true);
    expect(root.style.getPropertyValue("--primary")).toBe(THEME_PRESETS["rose-pine"]!.accent);
    expect(root.dataset.rexThemeActive).toBe("1");
  });
});
