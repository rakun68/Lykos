//! The colours. Lykos's shipped palettes (`lykos/tui/theme/palettes.ts`, hex values checked there against
//! rose-pine/neovim and catppuccin/palette; gruvbox from morhetz/gruvbox), reduced to the roles this TUI draws with. One is current at a
//! time: OpenCode's `theme.switch` picks it, `theme.switch_mode` moves to its light or dark pair. `tui.colors` in a
//! config layer sets any role over every palette (#58 item 9); the palette in effect is resolved once, when either
//! changes, so a frame reads a pointer and never a lookup.
use std::cell::{Cell, RefCell};

use lykos_term::{Buffer, Color, Style};

const fn hex(v: u32) -> Color {
    Color::Rgb((v >> 16) as u8, (v >> 8) as u8, v as u8)
}

#[derive(Clone, Copy, Debug)]
pub struct Palette {
    pub name: &'static str,
    /// Theme family shown as one row in `/themes` (e.g. `catppuccin`, `gruvbox`, `rose-pine`, `sky`).
    pub family: &'static str,
    /// Variant label cycled with `←`/`→` in `/themes` (e.g. `mocha`, `dark-hard`, `medium contrast`).
    pub variant: &'static str,
    /// A light palette paints the terminal's own background too, so its dark text stays readable.
    pub base: Option<Color>,
    /// The palette `theme.switch_mode` moves to.
    pub pair: &'static str,
    pub surface: Color,
    pub overlay: Color,
    pub muted: Color,
    pub subtle: Color,
    pub text: Color,
    pub love: Color,
    pub gold: Color,
    pub pine: Color,
    pub accent: Color,
    /// Selected text's background: the accent part way into the surface, so it stands apart from both.
    pub selection: Color,
    /// A key binding beside its action's name (#58 item 12).
    pub keybind: Color,
    /// Expanded thought box background: darker than `surface` on dark themes, closer to `base` on light themes.
    pub thought: Color,
}

/// The roles `tui.colors` sets, by the name it uses.
pub const ROLES: [&str; 13] = ["background", "surface", "overlay", "muted", "subtle", "text", "error", "warning", "success", "accent", "selection", "keybind", "thought"];

impl Palette {
    pub fn light(&self) -> bool {
        self.base.is_some()
    }
}

/// Rose pine's roles: surface, overlay, muted, subtle, text, love, gold, pine; the accent is iris, or foam for sky.
const fn rose(name: &'static str, family: &'static str, variant: &'static str, pair: &'static str, base: Option<Color>, r: [u32; 9]) -> Palette {
    Palette {
        name,
        family,
        variant,
        base,
        pair,
        surface: hex(r[0]),
        overlay: hex(r[1]),
        muted: hex(r[2]),
        subtle: hex(r[3]),
        text: hex(r[4]),
        love: hex(r[5]),
        gold: hex(r[6]),
        pine: hex(r[7]),
        accent: hex(r[8]),
        // Filled in by `resolve`: they follow the palette.
        selection: Color::Reset,
        keybind: Color::Reset,
        thought: Color::Reset,
    }
}

/// Theme families in `/themes` order; each row cycles its variants with `←`/`→`.
pub const FAMILIES: [&str; 4] = ["catppuccin", "gruvbox", "rose-pine", "sky"];

/// Every palette variant, grouped by family.
pub const PALETTES: [Palette; 16] = [
    // Catppuccin: latte, frappe, macchiato, mocha (mantle, surface0, overlay0, subtext0, text, red, yellow, blue, mauve).
    rose("catppuccin-latte", "catppuccin", "latte", "catppuccin-mocha", Some(hex(0xeff1f5)), [0xe6e9ef, 0xccd0da, 0x9ca0b0, 0x6c6f85, 0x4c4f69, 0xd20f39, 0xdf8e1d, 0x1e66f5, 0x8839ef]),
    rose("catppuccin-frappe", "catppuccin", "frappe", "catppuccin-latte", None, [0x292c3c, 0x414559, 0x737994, 0xa5adce, 0xc6d0f5, 0xe78284, 0xe5c890, 0x8caaee, 0xca9ee6]),
    rose("catppuccin-macchiato", "catppuccin", "macchiato", "catppuccin-latte", None, [0x1e2030, 0x363a4f, 0x6e738d, 0xa5adcb, 0xcad3f5, 0xed8796, 0xeed49f, 0x8aadf4, 0xc6a0f6]),
    rose("catppuccin-mocha", "catppuccin", "mocha", "catppuccin-latte", None, [0x181825, 0x313244, 0x6c7086, 0xa6adc8, 0xcdd6f4, 0xf38ba8, 0xf9e2af, 0x89b4fa, 0xcba6f7]),
    // Gruvbox: dark-soft, dark-medium, dark-hard, light-soft, light-medium, light-hard.
    rose("gruvbox-dark-soft", "gruvbox", "dark-soft", "gruvbox-light-soft", None, [0x32302f, 0x504945, 0x928374, 0xa89984, 0xebdbb2, 0xfb4934, 0xfabd2f, 0x83a598, 0xfe8019]),
    rose("gruvbox-dark", "gruvbox", "dark-medium", "gruvbox-light", None, [0x282828, 0x3c3836, 0x928374, 0xa89984, 0xebdbb2, 0xfb4934, 0xfabd2f, 0x83a598, 0xfe8019]),
    rose("gruvbox-dark-hard", "gruvbox", "dark-hard", "gruvbox-light-hard", None, [0x1d2021, 0x3c3836, 0x928374, 0xbdae93, 0xfbf1c7, 0xfb4934, 0xfabd2f, 0x83a598, 0xfe8019]),
    rose("gruvbox-light-soft", "gruvbox", "light-soft", "gruvbox-dark-soft", Some(hex(0xf2e5bc)), [0xebdbb2, 0xd5c4a1, 0x928374, 0x7c6f64, 0x3c3836, 0x9d0006, 0xb57614, 0x076678, 0xaf3a03]),
    rose("gruvbox-light", "gruvbox", "light-medium", "gruvbox-dark", Some(hex(0xfbf1c7)), [0xf2e5bc, 0xd5c4a1, 0x928374, 0x7c6f64, 0x3c3836, 0x9d0006, 0xb57614, 0x076678, 0xaf3a03]),
    rose("gruvbox-light-hard", "gruvbox", "light-hard", "gruvbox-dark-hard", Some(hex(0xf9f5d7)), [0xf2e5bc, 0xd5c4a1, 0x7c6f64, 0x504945, 0x282828, 0x9d0006, 0xb57614, 0x076678, 0xaf3a03]),
    // Rosé Pine: main, moon, dawn.
    rose("rose-pine", "rose-pine", "main", "rose-pine-dawn", None, [0x1f1d2e, 0x26233a, 0x6e6a86, 0x908caa, 0xe0def4, 0xeb6f92, 0xf6c177, 0x31748f, 0xc4a7e7]),
    rose("rose-pine-moon", "rose-pine", "moon", "rose-pine-dawn", None, [0x2a273f, 0x393552, 0x6e6a86, 0x908caa, 0xe0def4, 0xeb6f92, 0xf6c177, 0x3e8fb0, 0xc4a7e7]),
    rose("rose-pine-dawn", "rose-pine", "dawn", "rose-pine-moon", Some(hex(0xfaf4ed)), [0xfffaf3, 0xf2e9e1, 0x9893a5, 0x797593, 0x464261, 0xb4637a, 0xea9d34, 0x286983, 0x907aa9]),
    // Sky (no upstream variants): low, medium (default), high contrast.
    rose("sky-low", "sky", "low contrast", "rose-pine-dawn", None, [0x272538, 0x333049, 0x65627b, 0x827f9b, 0xc9c7de, 0xd67492, 0xdfb479, 0x4688a4, 0x8db9c2]),
    rose("sky", "sky", "medium contrast", "rose-pine-dawn", None, [0x2a273f, 0x393552, 0x6e6a86, 0x908caa, 0xe0def4, 0xeb6f92, 0xf6c177, 0x3e8fb0, 0x9ccfd8]),
    rose("sky-high", "sky", "high contrast", "rose-pine-dawn", None, [0x1c1a2e, 0x2e2a47, 0x8884a6, 0xb5b1cf, 0xf6f5ff, 0xff7aa2, 0xffd28a, 0x52b2d6, 0xb4eaf3]),
];

/// Every variant belonging to `family`, in display order.
pub fn family_variants(family: &str) -> Vec<&'static Palette> {
    PALETTES.iter().filter(|p| p.family == family).collect()
}

/// Default variant index within `family` when opening `/themes` on another family.
pub fn default_variant(family: &str) -> usize {
    let vs = family_variants(family);
    let preferred = match family {
        "catppuccin" => "catppuccin-mocha",
        "gruvbox" => "gruvbox-dark",
        "rose-pine" => "rose-pine",
        "sky" => "sky",
        _ => "",
    };
    vs.iter().position(|p| p.name == preferred).unwrap_or(0)
}

thread_local! {
    /// Per thread, so tests that switch it run side by side; the TUI draws on one thread.
    static CURRENT: Cell<usize> = const { Cell::new(14) };
    static OVERRIDES: RefCell<Vec<(usize, Color)>> = const { RefCell::new(Vec::new()) };
    /// The palette in effect, leaked so `c()` hands out a reference and copies nothing.
    static RESOLVED: Cell<Option<&'static Palette>> = const { Cell::new(None) };
    /// Every palette leaked so far, by theme and colours: going back to one reuses it, so moving through `/themes`
    /// leaks one per theme at most, not one per move (Neon's TUI gaps, L2).
    static LEAKED: RefCell<Vec<((usize, Vec<(usize, Color)>), &'static Palette)>> = const { RefCell::new(Vec::new()) };
    static VERSION: Cell<u32> = const { Cell::new(0) };
}

pub fn index(name: &str) -> Option<usize> {
    PALETTES.iter().position(|p| p.name == name)
}

/// The palette in effect: the current one with `tui.colors` over it.
pub fn c() -> &'static Palette {
    if let Some(p) = RESOLVED.with(Cell::get) {
        return p;
    }
    let key = (CURRENT.with(Cell::get), OVERRIDES.with(|o| o.borrow().clone()));
    let p = LEAKED.with(|l| {
        let mut l = l.borrow_mut();
        if let Some((_, p)) = l.iter().find(|(k, _)| *k == key) {
            return *p;
        }
        let p: &'static Palette = Box::leak(Box::new(resolve()));
        l.push((key, p));
        p
    });
    RESOLVED.with(|r| r.set(Some(p)));
    p
}

fn resolve() -> Palette {
    let mut p = PALETTES[CURRENT.with(Cell::get).min(PALETTES.len() - 1)];
    // The derived roles follow the colours they come from, a configured one included: overrides first, then
    // derivation, then the derived roles' own overrides again so a configured `selection` still wins.
    apply_overrides(&mut p);
    if p.light() {
        // The upstream light palettes keep their greys and accents pale; on the darkest background they are drawn
        // on (the overlay) several fall to 1.7:1. Each text role the user did not set is darkened, once per
        // resolve, to WCAG AA (4.5:1) against every light background: a terminal's `minimum-contrast`, done ahead.
        let configured: Vec<usize> = OVERRIDES.with(|o| o.borrow().iter().map(|(r, _)| *r).collect());
        let backs = [p.base.unwrap_or(p.surface), p.surface, p.overlay];
        for (role, color) in [(3, &mut p.muted), (4, &mut p.subtle), (5, &mut p.text), (6, &mut p.love), (7, &mut p.gold), (8, &mut p.pine), (9, &mut p.accent)] {
            if !configured.contains(&role) {
                *color = legible(*color, &backs);
            }
        }
    }
    // Selected text's background: the accent 45% into the surface, less where the text on it would read under 4.5:1.
    let mut t = 0.45;
    p.selection = mix(p.surface, p.accent, t);
    while contrast(p.text, p.selection) < 4.5 && t > 0.0 {
        t -= 0.05;
        p.selection = mix(p.surface, p.accent, t);
    }
    p.keybind = p.gold;
    p.thought = match p.base {
        Some(base) => mix(p.surface, base, 0.45),
        None => mix(p.surface, Color::Rgb(0, 0, 0), 0.35),
    };
    apply_overrides(&mut p);
    p
}

fn apply_overrides(p: &mut Palette) {
    OVERRIDES.with(|o| {
        for (role, color) in o.borrow().iter() {
            let c = *color;
            match *role {
                0 => p.base = Some(c),
                1 => p.surface = c,
                2 => p.overlay = c,
                3 => p.muted = c,
                4 => p.subtle = c,
                5 => p.text = c,
                6 => p.love = c,
                7 => p.gold = c,
                8 => p.pine = c,
                9 => p.accent = c,
                10 => p.selection = c,
                11 => p.keybind = c,
                _ => p.thought = c,
            }
        }
    });
}

fn changed() {
    RESOLVED.with(|r| r.set(None));
    VERSION.with(|v| v.set(v.get().wrapping_add(1)));
}

/// Changes with every theme switch or colour change: what a cache of drawn rows keys on.
pub fn version() -> u32 {
    VERSION.with(Cell::get)
}

/// Makes `name` current; false when there is no such palette.
pub fn set(name: &str) -> bool {
    match index(name) {
        Some(i) => {
            CURRENT.with(|c| c.set(i));
            changed();
            true
        }
        None => false,
    }
}

/// `#rrggbb` (or `rrggbb`, `#rgb`) as a colour.
pub fn parse(text: &str) -> Option<Color> {
    let h = text.trim().trim_start_matches('#');
    let v = u32::from_str_radix(h, 16).ok()?;
    match h.len() {
        6 => Some(hex(v)),
        3 => Some(Color::Rgb(((v >> 8) & 0xf) as u8 * 17, ((v >> 4) & 0xf) as u8 * 17, (v & 0xf) as u8 * 17)),
        _ => None,
    }
}

/// `tui.colors`: each role a config layer sets, over every palette. Returns what could not be read.
pub fn set_colors(colors: &serde_json::Value) -> Vec<String> {
    let mut set = Vec::new();
    let mut problems = Vec::new();
    if let Some(map) = colors.as_object() {
        for (name, v) in map {
            // `config.keybinds` answers each as `{ value, source }`; a bare string is accepted too.
            let value = v.get("value").unwrap_or(v).as_str().unwrap_or_default();
            match (ROLES.iter().position(|r| r == name), parse(value)) {
                (Some(role), Some(color)) => set.push((role, color)),
                (None, _) => problems.push(format!("tui.colors.{name}: not a colour role ({})", ROLES.join(", "))),
                (_, None) => problems.push(format!("tui.colors.{name}: {value:?} is not #rrggbb")),
            }
        }
    }
    OVERRIDES.with(|o| *o.borrow_mut() = set);
    changed();
    problems
}

/// A light palette's background under every cell drawn on the terminal's own.
pub fn paint_base(buf: &mut Buffer) {
    let p = c();
    let Some(base) = p.base else { return };
    for cell in &mut buf.cells {
        if cell.style.bg == Color::Reset {
            cell.style.bg = base;
        }
        if cell.style.fg == Color::Reset {
            cell.style.fg = p.text;
        }
    }
}

/// The screen behind an overlay, darker (OpenCode's `RGBA.fromInts(0, 0, 0, 70)` backdrop): what a dialog and the
/// sidebar drawn over the session sit on.
pub fn dim(buf: &mut Buffer) {
    let darker = |col: Color| match col {
        Color::Rgb(..) => mix(col, Color::Rgb(0, 0, 0), 0.45),
        other => other,
    };
    for cell in buf.cells.iter_mut() {
        cell.style = Style { fg: darker(cell.style.fg), bg: darker(cell.style.bg), attr: cell.style.attr.with(lykos_term::Attr::DIM) };
    }
}

/// WCAG 2 contrast ratio between two colours, 1 to 21; a colour that is not RGB counts as 21 (nothing to adjust).
pub fn contrast(a: Color, b: Color) -> f32 {
    let lum = |c: Color| match c {
        Color::Rgb(r, g, b) => {
            let ch = |v: u8| {
                let v = v as f32 / 255.0;
                if v <= 0.039_28 { v / 12.92 } else { ((v + 0.055) / 1.055).powf(2.4) }
            };
            Some(0.2126 * ch(r) + 0.7152 * ch(g) + 0.0722 * ch(b))
        }
        _ => None,
    };
    match (lum(a), lum(b)) {
        (Some(x), Some(y)) => (x.max(y) + 0.05) / (x.min(y) + 0.05),
        _ => 21.0,
    }
}

/// `fg` darkened toward black, in small steps, until it reads at 4.5:1 on every one of the light `backs`.
fn legible(fg: Color, backs: &[Color]) -> Color {
    let reads = |c: Color| backs.iter().all(|&b| contrast(c, b) >= 4.5);
    let mut t = 0.0;
    let mut c = fg;
    while !reads(c) && t < 1.0 {
        t += 0.02;
        c = mix(fg, Color::Rgb(0, 0, 0), t);
    }
    c
}

/// `a` moved toward `b` by `t` (0 to 1); a colour that is not RGB gives `b`.
pub fn mix(a: Color, b: Color, t: f32) -> Color {
    match (a, b) {
        (Color::Rgb(r0, g0, b0), Color::Rgb(r1, g1, b1)) => {
            let m = |x: u8, y: u8| (x as f32 + (y as f32 - x as f32) * t).round() as u8;
            Color::Rgb(m(r0, r1), m(g0, g1), m(b0, b1))
        }
        _ => b,
    }
}

pub fn text() -> Style {
    Style::fg(c().text)
}

pub fn muted() -> Style {
    Style::fg(c().muted)
}

pub fn subtle() -> Style {
    Style::fg(c().subtle)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_pair_names_a_palette_of_the_other_mode() {
        for p in &PALETTES {
            let pair = &PALETTES[index(p.pair).expect(p.pair)];
            assert_ne!(p.light(), pair.light(), "{} pairs with {}", p.name, pair.name);
        }
        assert_eq!(c().name, "sky", "the default");
    }

    #[test]
    fn a_configured_colour_sets_its_role_over_every_palette_and_a_bad_one_is_named() {
        let before = version();
        let problems = set_colors(&serde_json::json!({ "accent": { "value": "#ff0000", "source": "global" }, "keybind": "0f0", "nope": "#000000", "text": "red" }));
        assert_eq!(problems.len(), 2, "{problems:?}");
        assert_eq!(c().accent, Color::Rgb(255, 0, 0));
        assert_eq!(c().keybind, Color::Rgb(0, 255, 0));
        assert_ne!(version(), before, "drawn rows are drawn again");
        set("rose-pine");
        assert_eq!(c().accent, Color::Rgb(255, 0, 0), "a theme switch keeps it");
        set_colors(&serde_json::Value::Null);
        set("sky");
        assert_eq!(c().accent, hex(0x9ccfd8));
    }

    #[test]
    fn derived_roles_follow_a_configured_colour_unless_set_themselves() {
        set_colors(&serde_json::json!({ "accent": "#ff8800", "warning": "#00ff00" }));
        assert_ne!(c().selection, PALETTES[index("sky").unwrap()].surface, "selection is tinted");
        assert!(contrast(c().text, c().selection) >= 4.5);
        assert_eq!(c().keybind, hex(0x00ff00), "keybind follows the configured warning");
        set_colors(&serde_json::json!({ "accent": "#ffffff" }));
        let white = c().selection;
        set_colors(&serde_json::json!({ "accent": "#ff0000" }));
        assert_ne!(c().selection, white, "selection follows the configured accent");
        set_colors(&serde_json::json!({ "accent": "#ff8800", "selection": "#123456" }));
        assert_eq!(c().selection, hex(0x123456), "a configured selection wins");
        set_colors(&serde_json::Value::Null);
    }

    #[test]
    fn every_text_role_reads_at_aa_on_every_light_background_and_selected_text_everywhere() {
        for p in &PALETTES {
            set(p.name);
            let r = c();
            assert!(contrast(r.text, r.selection) >= 4.5, "{}: selected text {:.2}", p.name, contrast(r.text, r.selection));
            if !r.light() {
                continue;
            }
            for back in [r.base.unwrap(), r.surface, r.overlay] {
                for (role, fg) in [("muted", r.muted), ("subtle", r.subtle), ("text", r.text), ("error", r.love), ("warning", r.gold), ("success", r.pine), ("accent", r.accent), ("keybind", r.keybind)] {
                    assert!(contrast(fg, back) >= 4.5, "{}: {role} {:.2}", p.name, contrast(fg, back));
                }
            }
        }
        set_colors(&serde_json::json!({ "muted": "#eeeeee" }));
        set("catppuccin-latte");
        assert_eq!(c().muted, hex(0xeeeeee), "a configured colour is never adjusted");
        set_colors(&serde_json::Value::Null);
        set("sky");
        assert_eq!(c().muted, hex(0x6e6a86), "a dark palette is left as it ships");
    }
}
