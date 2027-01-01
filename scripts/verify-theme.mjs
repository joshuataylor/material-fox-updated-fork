#!/usr/bin/env node
//
// Marionette-controlled Firefox in CHROME context (not Google Chrome, Firefox chrome context),
// it loads the compiled theme via an temporary profile, in tmp/, with chrome/ symlinked and a generated user.js.
//
// Usage:
//
//   mise run verify-theme                          # all channels, all scenarios
//   mise run verify-theme -- --channels nightly    # one channel
//   mise run verify-theme -- --no-headless         # visible window (debugging)

import { Builder } from "selenium-webdriver";
import * as firefox from "selenium-webdriver/firefox.js";
import { existsSync, rmSync } from "node:fs";
import { findBinary, NOVA_DEFAULT } from "./lib/firefox-bin.mjs";
import { makeThemedProfile } from "./lib/profile.mjs";

// Local page for the feature probe: a file:// URL, so no network is needed, and
// it still gives the address bar a valid page with the Trust Panel chip shown.
const TESTBED_URL = new URL("./input-test.html", import.meta.url).href;

// Scenarios that also run the (slower) feature probe.
const FEATURE_SCENARIOS = new Set([
    "themed",
    "themed-proton",
    "chrome-refresh",
]);

const BINARIES = {
    nightly: findBinary("nightly"),
    beta: findBinary("beta"),
    stable: findBinary("stable"),
};

// Scenarios are (theme prefs) applied to a profile. `themed` decides whether the compiled chrome/ is loaded.
// `clean` (themed:false) reads Firefox's own defaults.
const SCENARIOS = [
    {
        id: "themed",
        themed: true,
        // Light scheme pinned (0 = light) so the light-only contracts below are
        // deterministic regardless of the host's appearance setting.
        prefs: {
            "userChrome.theme-material": true,
            "ui.systemUsesDarkTheme": 0,
            // 0 = motion allowed, whatever the host's accessibility setting
            "ui.prefersReducedMotion": 0,
        },
    },
    // The same contracts with Nova off: every channel defaults to Nova since 157,
    // but users can still turn it off, and the Proton branches must keep working.
    {
        id: "themed-proton",
        themed: true,
        nova: false,
        prefs: {
            "userChrome.theme-material": true,
            "ui.systemUsesDarkTheme": 0,
            "ui.prefersReducedMotion": 0,
        },
    },
    // Reduced motion: the theme's loading ring still replaces Firefox's
    // throbber (not Firefox's static hourglass), it just doesn't rotate.
    {
        id: "reduced-motion",
        themed: true,
        prefs: {
            "userChrome.theme-material": true,
            "ui.systemUsesDarkTheme": 0,
            "ui.prefersReducedMotion": 1,
        },
    },
    // A lightweight theme active, as with most users' installed themes: Firefox
    // 157 then outlines the selected tab with
    // `:root[lwtheme] { --tab-border-color-selected: currentColor }` unless the
    // theme sets `tab_line`. Alpenglow is the built-in theme that still counts
    // as one; Light and Dark are "in-app" themes and never set [lwtheme].
    {
        id: "themed-lwt",
        themed: true,
        lwt: "firefox-alpenglow@mozilla.org",
        prefs: {
            "userChrome.theme-material": true,
            "ui.systemUsesDarkTheme": 0,
            "ui.prefersReducedMotion": 0,
        },
    },
    // White open address bar: the open colour differs from the resting one, so a
    // direct paint on .urlbar-background (which would win over Firefox's
    // focused/open variable) shows up here.
    {
        id: "white-urlbar",
        themed: true,
        prefs: {
            "userChrome.theme-material": true,
            "userChrome.ui-white-urlbar-results": true,
            "ui.systemUsesDarkTheme": 0,
        },
    },
    {
        id: "white-toolbox",
        themed: true,
        prefs: {
            "userChrome.theme-material": true,
            "userChrome.ui-white-toolbox": true,
        },
    },
    // Chrome-refresh tab strip and toolbar (userChrome.ui-chrome-refresh).
    {
        id: "chrome-refresh",
        themed: true,
        prefs: {
            "userChrome.theme-material": true,
            "userChrome.ui-chrome-refresh": true,
            "ui.systemUsesDarkTheme": 0,
        },
    },
    { id: "clean", themed: false, prefs: {} },
];

function parseArgs(argv) {
    const args = {};
    for (let i = 0; i < argv.length; i++) {
        const t = argv[i];
        if (!t.startsWith("--")) continue;
        const key = t.slice(2);
        if (key.startsWith("no-")) args[key.slice(3)] = false;
        else if (i + 1 < argv.length && !argv[i + 1].startsWith("--"))
            args[key] = argv[++i];
        else args[key] = true;
    }
    return args;
}

const list = (v) =>
    String(v)
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);

// Parse a computed colour (element backgrounds resolve to `color(srgb r g b)`, `rgb(...)` or `rgba(...)`) to {r,g,b,a} with r/g/b in 0-255, a in 0-1.
//
// Returns null for values that stay symbolic (e.g. a custom property still holding `color-mix(...)`), which the checks treat as "not a concrete colour".
function parseColor(s) {
    if (!s || typeof s !== "string") return null;
    let m = s.match(
        /^color\(srgb\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)(?:\s*\/\s*([\d.]+))?\)$/i,
    );
    if (m)
        return {
            r: +m[1] * 255,
            g: +m[2] * 255,
            b: +m[3] * 255,
            a: m[4] === undefined ? 1 : +m[4],
        };
    m = s.match(
        /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*(?:,\s*([\d.]+))?\)$/i,
    );
    if (m)
        return {
            r: +m[1],
            g: +m[2],
            b: +m[3],
            a: m[4] === undefined ? 1 : +m[4],
        };
    return null;
}

const opaque = (c) => !!c && c.a === 1;
// Same colour within a small per-channel tolerance (colour-mix rounding).
const sameColor = (a, b) =>
    !!a &&
    !!b &&
    ["r", "g", "b"].every((k) => Math.abs(a[k] - b[k]) <= 2) &&
    Math.abs(a.a - b.a) <= 0.02;
const nearWhite = (c) => !!c && c.r >= 235 && c.g >= 235 && c.b >= 235;
const opaqueWhite = (c) => opaque(c) && nearWhite(c);
// WCAG contrast ratio of two opaque colours, or null if either is missing.
const contrast = (a, b) => {
    if (!a || !b) return null;
    const lum = ({ r, g, b }) =>
        [r, g, b]
            .map((v) => v / 255)
            .map((v) =>
                v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4),
            )
            .reduce((s, v, i) => s + v * [0.2126, 0.7152, 0.0722][i], 0);
    const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
    return (hi + 0.05) / (lo + 0.05);
};

// Runs in the chrome window (selenium serialises the source), so Services and document are the chrome globals.
// Returns only serialisable data.
// Whether the profile's userChrome.css is applied to the browser window. Now and
// then a launch comes up with no theme at all, and without this every contract in
// the scenario fails on Firefox's defaults. The chrome dir listing is for the log.
function themeSheetScript() {
    const dir = Services.dirsvc.get("UChrm", Ci.nsIFile);
    const files = [];
    try {
        const entries = dir.directoryEntries;
        while (entries.hasMoreElements()) files.push(entries.nextFile.leafName);
    } catch (e) {
        files.push(`(unreadable: ${e})`);
    }
    return {
        loaded: InspectorUtils.getAllStyleSheets(document, false).some((s) =>
            /\/chrome\/userChrome\.css$/i.test(s.href || ""),
        ),
        chromeDir: dir.path,
        files: files.join(", "),
        stylesheetsPref: Services.prefs.getBoolPref(
            "toolkit.legacyUserProfileCustomizations.stylesheets",
            false,
        ),
    };
}

function probeScript() {
    const root = getComputedStyle(document.documentElement);
    const v = (n) => root.getPropertyValue(n).trim();
    const bg = (sel) => {
        const e = document.querySelector(sel);
        return e ? getComputedStyle(e).backgroundColor : null;
    };
    const bgOn = (host, sel) => {
        const h = document.querySelector(host);
        if (!h) return null;
        const scoped = getComputedStyle(h).getPropertyValue(sel).trim();
        return scoped || null;
    };
    const has = (sel) => !!document.querySelector(sel);
    // Resolve a colour expression against the theme's variables by painting it
    // on a throwaway element under the root.
    const resolveColor = (expr) => {
        const e = document.createElement("div");
        e.style.backgroundColor = expr;
        document.documentElement.append(e);
        const out = getComputedStyle(e).backgroundColor;
        e.remove();
        return out;
    };
    return {
        version: Services.appinfo.version,
        os: Services.appinfo.OS,
        nova: Services.prefs.getBoolPref("browser.nova.enabled", false),
        // Firefox 162 locks the pref on (Bug 2082898), so Nova can't be
        // turned off there.
        novaLocked: Services.prefs.prefIsLocked("browser.nova.enabled"),
        // Firefox CSS variables the theme overrides / relies on (drift guard).
        vars: {
            toolbarBackground: v("--toolbar-background-color"),
            toolbarText: v("--toolbar-text-color"),
            tabSelected: v("--tab-background-color-selected"),
            panelBackground: v("--panel-background-color"),
            panelText: v("--panel-text-color"),
            toolbarFieldText: bgOn("#urlbar", "--toolbar-field-text-color"),
            // Legacy names Firefox renamed away -- should be empty on a clean profile.
            legacyToolbarBgcolor: v("--toolbar-bgcolor"),
            legacyTabSelectedBgcolor: v("--tab-selected-bgcolor"),
            legacyArrowpanelBackground: v("--arrowpanel-background"),
        },
        bg: {
            navbar: bg("#nav-bar"),
            toolbox: bg("#navigator-toolbox"),
            tabsToolbar: bg("#TabsToolbar"),
            personalToolbar: bg("#PersonalToolbar"),
        },
        // Whether a lightweight theme is active, and the selected tab's outline
        // colour (Firefox 157 draws it from --tab-border-color-selected).
        lwtheme: document.documentElement.hasAttribute("lwtheme"),
        selectedTabOutline: (() => {
            const e = gBrowser.selectedTab?.querySelector(".tab-background");
            return e ? getComputedStyle(e).outlineColor : null;
        })(),
        // Nav bar height.
        navbarHeight: (() => {
            const e = document.getElementById("nav-bar");
            return e ? e.getBoundingClientRect().height : null;
        })(),
        // Rendered size of the reload and account icons, and the account
        // icon's image. Up to 162 the icon is <image class="toolbarbutton-icon">
        // (the account one #fxa-avatar-image), so its content box is the
        // picture. From 163 (Bug 2084655) it is a box around
        // .toolbarbutton-icon-image. The rect includes the account icon's
        // scale(1.25).
        toolbarIcons: (() => {
            const picture = (button, oldSel) => {
                const img = button?.querySelector(".toolbarbutton-icon-image");
                if (img) return img;
                return button?.querySelector(oldSel) || null;
            };
            const size = (e) => {
                if (!e) return null;
                const r = e.getBoundingClientRect();
                const s = getComputedStyle(e);
                const scale =
                    s.transform === "none" ? 1 : new DOMMatrix(s.transform).a;
                const px = (n) => parseFloat(s[n]) || 0;
                const w =
                    r.width -
                    scale *
                        (px("paddingLeft") +
                            px("paddingRight") +
                            px("borderLeftWidth") +
                            px("borderRightWidth"));
                const h =
                    r.height -
                    scale *
                        (px("paddingTop") +
                            px("paddingBottom") +
                            px("borderTopWidth") +
                            px("borderBottomWidth"));
                return `${Math.round(w)}x${Math.round(h)}`;
            };
            const reload = picture(
                document.getElementById("reload-button"),
                ".toolbarbutton-icon",
            );
            const fxa =
                document.getElementById("fxa-avatar-image") ||
                picture(document.getElementById("fxa-toolbar-menu-button"));
            return {
                reload: size(reload),
                account: size(fxa),
                accountImage: fxa ? getComputedStyle(fxa).listStyleImage : null,
            };
        })(),
        // A menu row's icon, drawn from one of the theme's 24px SVGs. Built in
        // the nav bar for the layout, then removed. Up to 162 the icon is the
        // <image>, from 163 (Bug 2084655) the box's .toolbarbutton-icon-image.
        menuIcon: (() => {
            const ref = document.querySelector(
                "#reload-button .toolbarbutton-icon-image, #reload-button .toolbarbutton-icon",
            );
            const base = (getComputedStyle(ref).listStyleImage.match(
                /url\("(.*\/icons\/)/,
            ) || [])[1];
            const nav = document.getElementById("nav-bar");
            if (!base || !nav) return null;
            const b = document.createXULElement("toolbarbutton");
            b.className = "subviewbutton subviewbutton-iconic";
            b.setAttribute("image", `${base}history.svg`);
            b.setAttribute("label", "probe");
            nav.append(b);
            const img =
                b.querySelector(".toolbarbutton-icon-image") ||
                b.querySelector(".toolbarbutton-icon");
            const r = img.getBoundingClientRect();
            b.remove();
            return `${Math.round(r.width)}x${Math.round(r.height)}`;
        })(),
        // The mask of 163's bookmark save animation (Bug 2084639), null before.
        starAnimationMask: (() => {
            const e = document.getElementById("star-button-animatable-box");
            return e ? getComputedStyle(e).maskImage : null;
        })(),
        // The text selection actions panel (a pill of buttons from 163,
        // Bug 2091863). Computed while closed, null where it doesn't exist.
        selectionPanel: (() => {
            const e = document.getElementById(
                "selection-shortcut-action-panel",
            );
            if (!e) return null;
            const s = getComputedStyle(e);
            return { minWidth: s.minWidth, radius: s.borderRadius };
        })(),
        // A tab group row in List All Tabs has no src, like a tab without a
        // favicon, but shows Firefox's group chicklet. Built off-screen:
        // list-style-image computes without layout.
        groupRowIcon: (() => {
            const set = document.getElementById("mainPopupSet");
            if (!set) return null;
            const b = document.createXULElement("toolbarbutton");
            b.className =
                "all-tabs-button all-tabs-group-button subviewbutton subviewbutton-iconic tab-group-icon";
            // Every variable Firefox may colour the chicklet from.
            for (const v of [
                "--tab-group-color",
                "--tab-group-color-invert",
                "--tab-group-background-color",
            ])
                b.style.setProperty(v, "rgb(1, 2, 3)");
            set.append(b);
            const icon =
                b.querySelector(".toolbarbutton-icon-image") ||
                b.querySelector(".toolbarbutton-icon");
            const out = {
                image: getComputedStyle(b).listStyleImage,
                fill: icon ? getComputedStyle(icon).fill : null,
            };
            b.remove();
            return out;
        })(),
        // Background of the search-mode switcher's inner button (moz-button).
        switcherBackground: (() => {
            const sw = document.querySelector(".searchmode-switcher");
            const part = sw?.shadowRoot?.querySelector('[part="button"]');
            return part ? getComputedStyle(part).backgroundColor : null;
        })(),
        scheme: matchMedia("(prefers-color-scheme: dark)").matches
            ? "dark"
            : "light",
        // Address bar (Firefox 157+). The bar is briefly marked open, and the
        // identity box as a chrome-UI page (about:config's brand chip), so the
        // rendered open surface and chip can be read, then both are restored.
        urlbar: (() => {
            const urlbar = document.getElementById("urlbar");
            const idBox = document.getElementById("identity-box");
            const top = document.querySelector(".urlbar-background");
            const view = document.querySelector(".urlbarView-background");
            const chip = document.getElementById("identity-icon-box");
            if (!urlbar || !idBox || !top || !view || !chip) return null;
            const saved = {
                open: urlbar.getAttribute("open"),
                popover: urlbar.getAttribute("popover-open"),
                cls: idBox.className,
                pps: idBox.getAttribute("pageproxystate"),
            };
            urlbar.setAttribute("open", "true");
            urlbar.setAttribute("popover-open", "true");
            idBox.className = "chromeUI";
            idBox.setAttribute("pageproxystate", "valid");
            const topCs = getComputedStyle(top);
            const viewCs = getComputedStyle(view);
            const out = {
                topBackground: topCs.backgroundColor,
                topShadow: topCs.boxShadow,
                viewBackground: viewCs.backgroundColor,
                viewShadow: viewCs.boxShadow,
                openColor: resolveColor(
                    "var(--md-urlbar-background-color-open)",
                ),
                whiteColor: resolveColor("var(--md-background-color-100)"),
                chipBackground: getComputedStyle(chip).backgroundColor,
            };
            // While the results collapse (164+), [open] is gone and
            // [popover-open] is not: the top half keeps its open shadow.
            const focused = urlbar.getAttribute("focused");
            urlbar.removeAttribute("open");
            // Firefox drops [popover-open] with [open] when no view is up.
            urlbar.setAttribute("popover-open", "true");
            urlbar.setAttribute("focused", "true");
            out.closingTopShadow = getComputedStyle(top).boxShadow;
            if (focused === null) urlbar.removeAttribute("focused");
            else urlbar.setAttribute("focused", focused);
            const restore = (el, name, val) =>
                val === null
                    ? el.removeAttribute(name)
                    : el.setAttribute(name, val);
            restore(urlbar, "open", saved.open);
            restore(urlbar, "popover-open", saved.popover);
            idBox.className = saved.cls;
            restore(idBox, "pageproxystate", saved.pps);
            return out;
        })(),
        // Loading ring: mark a tab busy for the read, then restore it.
        throbber: (() => {
            const tab = gBrowser.tabs[0];
            const t = tab && tab.querySelector(".tab-throbber");
            if (!t) return null;
            const wasBusy = tab.hasAttribute("busy");
            tab.setAttribute("busy", "true");
            const cs = getComputedStyle(t);
            const out = {
                reduced: matchMedia("(prefers-reduced-motion: reduce)").matches,
                backgroundImage: cs.backgroundImage,
                animationName: cs.animationName,
            };
            if (!wasBusy) tab.removeAttribute("busy");
            return out;
        })(),
        // The light-mode accent tint a dormant _titlebar.scss rule applied to the
        // tab strip once the moz-pref-media `or` branch started working. It
        // must not come back.
        accentTint: resolveColor(
            "color-mix(in srgb, var(--md-accent-color) 40%, var(--md-background-color-50))",
        ),
        // Arrow panels keep a one-length --panel-padding (issue #17, #2): the
        // theme's two-value menu padding zeroed the bookmark editor and
        // permission prompts on Windows and Linux. Menus keep the pair.
        panelPadding: (() => {
            StarUI.panel;
            const eb = document.getElementById("editBookmarkPanelContent");
            const menu = document.getElementById("contentAreaContextMenu");
            return {
                editBookmark: eb
                    ? parseFloat(getComputedStyle(eb).paddingInlineStart)
                    : null,
                notification: getComputedStyle(
                    document.getElementById("notification-popup"),
                )
                    .getPropertyValue("--panel-padding")
                    .trim(),
                menu: getComputedStyle(menu)
                    .getPropertyValue("--panel-padding")
                    .trim(),
                menuThemed: matchMedia(
                    "(-moz-platform: windows), (-moz-platform: linux)",
                ).matches,
            };
        })(),
        exists: {
            urlbar: has("#urlbar"),
            navbar: has("#nav-bar"),
            toolbox: has("#navigator-toolbox"),
            tabs: has("#tabbrowser-tabs"),
            urlbarBackground: has(".urlbar-background"),
        },
    };
}

// Drives real UI and measures it, for fixes that need a loaded page or an
// interaction: the results view opened by a click, the find bar, a split view,
// a tab group and the chrome-refresh icons. Runs after probeScript, in the
// chrome window, via executeAsyncScript (`done` is the callback).
function featureProbeScript(url, done) {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    // Wait for a condition rather than a fixed delay. Resolves with the first
    // truthy value, or with the last value once `timeout` ms have passed, so a
    // contract still reports what it saw.
    const waitFor = async (cond, timeout = 3000) => {
        const end = performance.now() + timeout;
        let v = cond();
        while (!v && performance.now() < end) {
            await sleep(20);
            v = cond();
        }
        return v;
    };
    // Wait until a measurement stops changing (an animation or a relayout has
    // finished): the same value on two reads 50ms apart.
    const settled = async (read, timeout = 3000) => {
        const end = performance.now() + timeout;
        let prev = JSON.stringify(read());
        while (performance.now() < end) {
            await sleep(50);
            const cur = JSON.stringify(read());
            if (cur === prev) return;
            prev = cur;
        }
    };
    // Turn a boolean pref on or off and wait for its -moz-pref() media query
    // to follow, at which point the theme's rules for it have applied (in
    // `win`, for a page's own document).
    const setPref = (name, value = true, win = window) => {
        const mq = win.matchMedia(`-moz-pref("${name}")`);
        if (value) Services.prefs.setBoolPref(name, true);
        else Services.prefs.clearUserPref(name);
        return waitFor(() => mq.matches === value, 2000);
    };
    const clearPref = (name, win) => setPref(name, false, win);
    const event = (target, type, timeout = 3000) =>
        Promise.race([
            new Promise((r) =>
                target.addEventListener(type, r, { once: true }),
            ),
            sleep(timeout),
        ]);
    const system = Services.scriptSecurityManager.getSystemPrincipal();
    const addTab = () =>
        gBrowser.addTab("about:blank", {
            triggeringPrincipal: system,
            skipAnimation: true,
        });
    const height = (sel) =>
        document.querySelector(sel)?.getBoundingClientRect().height ?? null;
    const width = (sel) =>
        document.querySelector(sel)?.getBoundingClientRect().width ?? null;
    (async () => {
        const out = {};
        window.resizeTo(1280, 800);
        openTrustedLinkIn(url, "current");
        await waitFor(
            () =>
                gBrowser.selectedBrowser.currentURI.spec === url &&
                !gBrowser.selectedTab.hasAttribute("busy"),
            5000,
        );

        // A mouse-down focus opens the results (157+); the URL text must not
        // move, so the leading Trust Panel chip stays shown (issue #15).
        const urlbar = document.getElementById("urlbar");
        const input = gURLBar.inputField;
        const trust = document.getElementById("trust-icon-container");
        const display = (e) => (e ? getComputedStyle(e).display : null);
        gBrowser.selectedBrowser.focus();
        await waitFor(() => !urlbar.hasAttribute("focused"));
        const x0 = input.getBoundingClientRect().x;
        const trustClosed = display(trust);
        // The URL text's vertical centre, which must hold from rest through
        // focus to the open results: the breakout the open bar enters can
        // move or stretch the input row.
        const textY = () => {
            const r = input.getBoundingClientRect();
            return r.y + r.height / 2;
        };
        const textYAt = async () => {
            await settled(textY);
            return textY();
        };
        const yRest = await textYAt();
        // The empty search lists only top sites, read from the New Tab feed's
        // cache, and Firefox keeps the view shut with no rows. A fresh profile
        // fills that cache some time after startup, on Windows runners
        // sometimes after the wait below, so wait for it first, as Firefox's
        // own urlbar tests do (updateTopSites in head-common.js).
        const { AboutNewTab } = ChromeUtils.importESModule(
            "resource:///modules/AboutNewTab.sys.mjs",
        );
        const topSites = await waitFor(
            () => AboutNewTab.getTopSites()?.length || 0,
            30000,
        );
        gURLBar.focus();
        await waitFor(() => urlbar.hasAttribute("focused"));
        const yFocused = await textYAt();
        gURLBar.startQuery({
            event: new MouseEvent("mousedown"),
            searchString: "",
        });
        // The empty search only opens the view once Firefox has suggestions
        // to show, which on a CI runner's first launch can take a while, so
        // wait for the query (as Firefox's own tests do) and then the view.
        await Promise.race([gURLBar.lastQueryContextPromise, sleep(10000)]);
        await waitFor(() => urlbar.hasAttribute("open"), 10000);
        out.urlbarClick = {
            open: urlbar.hasAttribute("open"),
            shift: input.getBoundingClientRect().x - x0,
            trustClosed,
            trustOpen: display(trust),
            // Why it stayed shut, if it did.
            focused: gURLBar.focused,
            viewOpen: gURLBar.view.isOpen,
            rows: gURLBar.view.visibleRowCount,
            topSites,
        };
        const yClickOpen = await textYAt();
        // How far the open surface reaches past the bar, by default and with
        // userChrome.ui-no-urlbar-overhang (fork #19).
        const overhang = () => {
            const u = urlbar.getBoundingClientRect();
            const s = urlbar
                .querySelector(".urlbar-background")
                .getBoundingClientRect();
            // The result rows (and the selection bar) stay inside it.
            const row = urlbar
                .querySelector(".urlbarView-row")
                ?.getBoundingClientRect();
            return {
                left: u.left - s.left,
                top: u.top - s.top,
                right: s.right - u.right,
                rowInset: row ? row.left - s.left : null,
            };
        };
        // Open the results directly if the click did not, so a slow click
        // only fails the click check above.
        if (!urlbar.hasAttribute("open")) {
            gURLBar.focus();
            gURLBar.search("example");
            await waitFor(() => urlbar.hasAttribute("open"));
        }
        const overhangDefault = overhang();
        // The selected row keeps readable text on the theme's grey highlight
        // (Linux's system theme gave it white SelectedItemText).
        await waitFor(() => urlbar.querySelector(".urlbarView-row"));
        if (gURLBar.view.selectedRowIndex < 0)
            gURLBar.view.selectedRowIndex = 0;
        const selRow = urlbar.querySelector(".urlbarView-row[selected]");
        out.urlbarSelectedRow = selRow
            ? {
                  text: getComputedStyle(
                      selRow.querySelector(".urlbarView-title") || selRow,
                  ).color,
                  background: getComputedStyle(selRow).backgroundColor,
              }
            : null;
        await setPref("userChrome.ui-no-urlbar-overhang");
        out.urlbarOverhang = {
            open: urlbar.hasAttribute("open"),
            default: overhangDefault,
            pref: overhang(),
        };
        await clearPref("userChrome.ui-no-urlbar-overhang");
        // Typed text opens the results too, with a different set of rows.
        gURLBar.search("example");
        await waitFor(
            () =>
                urlbar.hasAttribute("open") &&
                gURLBar.value === "example" &&
                urlbar.querySelector(".urlbarView-row"),
        );
        out.urlbarTextY = {
            rest: yRest,
            focused: yFocused,
            clickOpen: yClickOpen,
            typedOpen: await textYAt(),
            typedIsOpen: urlbar.hasAttribute("open"),
        };
        gURLBar.view.close();
        gURLBar.value = "";
        gBrowser.selectedBrowser.focus();
        await waitFor(() => !urlbar.hasAttribute("open"));

        // A XUL <dialog> keeps Firefox's own buttons. They sit in its shadow
        // root, and with the theme's button padding macOS draws the taller
        // cancel button of a prompt as a square bezel. A real prompt
        // (commonDialog.xhtml) would interrupt this script, as WebDriver
        // treats it as a user prompt, so load another dialog document, which
        // gets the same widget and the same sheets.
        const dialogFrame = document.createXULElement("iframe");
        dialogFrame.setAttribute(
            "style",
            "position: fixed; inset: 0 auto auto 0; width: 480px; height: 360px;",
        );
        dialogFrame.setAttribute(
            "src",
            "chrome://browser/content/preferences/dialogs/colors.xhtml",
        );
        document.documentElement.appendChild(dialogFrame);
        const dialogButton = (type) =>
            dialogFrame.contentDocument
                ?.querySelector("dialog")
                ?.shadowRoot?.querySelector(`[dlgtype="${type}"]`);
        await waitFor(
            () => dialogButton("cancel")?.getBoundingClientRect().height,
            5000,
        );
        const buttonStyle = (type) => {
            const b = dialogButton(type);
            if (!b) return null;
            const cs = getComputedStyle(b);
            return {
                paddingBlock: cs.paddingBlockStart,
                paddingInline: cs.paddingInlineStart,
                radius: cs.borderStartStartRadius,
                height: b.getBoundingClientRect().height,
            };
        };
        out.dialogButtons = {
            accept: buttonStyle("accept"),
            cancel: buttonStyle("cancel"),
        };
        dialogFrame.remove();

        // A panel's list row that is a <button> with an accesskey (the
        // downloads panel's "Show all downloads") is not a push button, so it
        // keeps the row's padding.
        const rowHost = document.createXULElement("vbox");
        const rowButton = document.createXULElement("button");
        rowButton.className = "subviewbutton";
        rowButton.setAttribute("accesskey", "S");
        rowHost.appendChild(rowButton);
        document.documentElement.appendChild(rowHost);
        out.subviewButton = {
            padding: getComputedStyle(rowButton).paddingInlineStart,
        };

        // The account panel's rows with their own icon (sync status, Monitor,
        // Relay) use the theme's icon gutter, like the plain icon rows.
        const ctaLogo = document.createXULElement("image");
        ctaLogo.className = "ctaMenuLogo";
        rowButton.appendChild(ctaLogo);
        out.accountRowIcon = {
            gap: getComputedStyle(ctaLogo).marginInlineEnd,
            gutter: getComputedStyle(document.documentElement)
                .getPropertyValue("--md-menuicon-margin-inline")
                .trim(),
        };

        rowHost.remove();

        // The dialogs Settings opens in a frame are chrome: documents in a
        // content frame, which only the content sheet reaches. They carry
        // the theme's palette, so their accent matches the page behind.
        const contentDialog = document.createXULElement("browser");
        contentDialog.setAttribute("type", "content");
        contentDialog.setAttribute(
            "style",
            "position: fixed; inset: 0 auto auto 0; width: 480px; height: 360px;",
        );
        contentDialog.setAttribute(
            "src",
            "chrome://browser/content/preferences/dialogs/colors.xhtml",
        );
        document.documentElement.appendChild(contentDialog);
        const contentDialogRoot = () =>
            contentDialog.contentDocument?.querySelector("dialog")
                ? contentDialog.contentDocument.documentElement
                : null;
        await waitFor(contentDialogRoot, 5000);
        const cdRoot = contentDialogRoot();
        out.settingsDialog = cdRoot
            ? {
                  palette: getComputedStyle(cdRoot)
                      .getPropertyValue("--md-accent-color")
                      .trim(),
                  accent: getComputedStyle(cdRoot)
                      .getPropertyValue("--color-accent-primary")
                      .trim(),
              }
            : null;
        contentDialog.remove();

        // The app menu's update banner takes the theme's accent, not Nova's
        // violet promo colours.
        const { AppMenuNotifications } = ChromeUtils.importESModule(
            "resource://gre/modules/AppMenuNotifications.sys.mjs",
        );
        AppMenuNotifications.showNotification(
            "update-available",
            { callback() {} },
            null,
            { dismissed: true },
        );
        PanelUI.show();
        const updateBanner = () =>
            document.getElementById("appMenu-update-banner");
        await waitFor(
            () =>
                updateBanner() &&
                !updateBanner().hidden &&
                updateBanner().getBoundingClientRect().height,
            5000,
        );
        const ubanner = updateBanner();
        if (ubanner?.getBoundingClientRect().height) {
            const tint = document.createElement("div");
            tint.style.backgroundColor =
                "color-mix(in srgb, var(--md-accent-color) 12%, transparent)";
            tint.style.color = "var(--md-accent-color)";
            document.documentElement.append(tint);
            out.updateBanner = {
                background: getComputedStyle(ubanner).backgroundColor,
                icon: getComputedStyle(
                    ubanner.querySelector(".toolbarbutton-icon"),
                ).fill,
                wantBackground: getComputedStyle(tint).backgroundColor,
                accent: getComputedStyle(tint).color,
            };
            tint.remove();
        }
        // Every row of the main view that shows an icon box has an image for
        // it. A row Firefox adds under a new id comes up with an empty box.
        const mainView =
            document.getElementById("appMenu-mainView") ||
            document.getElementById("appMenu-protonMainView");
        if (mainView) {
            const iconless = [];
            let iconRows = 0;
            for (const row of mainView.querySelectorAll("toolbarbutton")) {
                const icon = row.querySelector(".toolbarbutton-icon");
                if (
                    !row.getBoundingClientRect().height ||
                    !icon?.getBoundingClientRect().width
                ) {
                    continue;
                }
                iconRows++;
                if (getComputedStyle(row).listStyleImage === "none") {
                    iconless.push(row.id || row.className);
                }
            }
            out.appMenuIcons = { rows: iconRows, iconless };
        }
        PanelUI.hide();
        AppMenuNotifications.removeNotification("update-available");
        await waitFor(
            () => document.getElementById("appMenu-popup")?.state !== "open",
        );

        // userChrome.ui-no-animation cuts Firefox's cross-fade between a
        // panel's views (163+) to 1ms, and the switch still completes: the
        // panel code waits for a transitionend, which a 0ms duration never
        // fires.
        const drillToken = () =>
            getComputedStyle(document.documentElement)
                .getPropertyValue("--panel-subview-motion-duration-enter")
                .trim();
        const drillDefault = drillToken();
        if (drillDefault) {
            await setPref("userChrome.ui-no-animation");
            await waitFor(() => drillToken() !== drillDefault, 2000);
            PanelUI.show();
            await waitFor(
                () =>
                    document.getElementById("appMenu-popup")?.state === "open",
                5000,
            );
            const multiView = document.getElementById("appMenu-multiView");
            document.getElementById("appMenu-history-button").click();
            const historyView = () =>
                document.getElementById("PanelUI-history");
            const settledDrill = await waitFor(
                () =>
                    historyView()?.hasAttribute("visible") &&
                    !multiView.hasAttribute("drilling"),
                3000,
            );
            out.noAnimationDrill = {
                default: drillDefault,
                pref: drillToken(),
                settled: !!settledDrill,
                opacity:
                    historyView() && getComputedStyle(historyView()).opacity,
            };
            PanelUI.hide();
            await clearPref("userChrome.ui-no-animation");
            await waitFor(
                () =>
                    document.getElementById("appMenu-popup")?.state !== "open",
            );
        }

        // userChrome.ui-no-animation also stops Firefox's own motion: panels,
        // the sidebar, the confirmation hint (163+), the address bar's results
        // and the hover fade of buttons and menu items (164+). Firefox zeroes
        // some of it under reduced motion, so ask for motion while reading.
        const motionTokens = () => {
            const read = (el, name) =>
                getComputedStyle(el).getPropertyValue(name).trim();
            const bar = document.getElementById("urlbar");
            const tokens = {
                "urlbar-enter": read(bar, "--urlbar-motion-duration-enter"),
                "urlbar-exit": read(bar, "--urlbar-motion-duration-exit"),
            };
            for (const name of [
                "toolbarbutton-motion-duration-hover",
                "panel-menuitem-motion-duration-hover",
                "panel-motion-duration-enter",
                "panel-motion-duration-exit",
                "panel-motion-duration-fade",
                "tab-preview-motion-duration-enter",
                "confirmation-hint-motion-duration-enter",
                "confirmation-hint-motion-checkmark-draw-duration",
                "sidebar-motion-duration-enter",
                "sidebar-motion-duration-exit",
                "sidebar-panel-motion-duration-enter",
                "sidebar-panel-motion-duration-exit",
                "sidebar-panel-content-motion-duration-fade",
            ])
                tokens[name] = read(document.documentElement, `--${name}`);
            return tokens;
        };
        {
            const reducedMq = matchMedia("(prefers-reduced-motion: reduce)");
            const reducedPref = Services.prefs.prefHasUserValue(
                "ui.prefersReducedMotion",
            )
                ? Services.prefs.getIntPref("ui.prefersReducedMotion")
                : null;
            Services.prefs.setIntPref("ui.prefersReducedMotion", 0);
            await waitFor(() => !reducedMq.matches);
            const motionDefault = motionTokens();
            await setPref("userChrome.ui-no-animation");
            await waitFor(
                () =>
                    motionTokens()["panel-motion-duration-enter"] !==
                    motionDefault["panel-motion-duration-enter"],
                2000,
            );
            out.noAnimationMotion = {
                default: motionDefault,
                pref: motionTokens(),
            };
            await clearPref("userChrome.ui-no-animation");
            if (reducedPref === null)
                Services.prefs.clearUserPref("ui.prefersReducedMotion");
            else
                Services.prefs.setIntPref(
                    "ui.prefersReducedMotion",
                    reducedPref,
                );
        }

        // The form autocomplete popup (form history, logins, addresses, a
        // <datalist>) highlights the rounded <autocomplete-row-item> inside
        // the selected row, not the square row itself, and keeps the row's
        // second line readable on the highlight.
        const acBox = document.getElementById("PopupAutoComplete")?.richlistbox;
        if (acBox) {
            const acRow = (selected) => {
                const row = document.createXULElement("richlistitem");
                row.className = "autocomplete-row-item";
                if (selected) row.setAttribute("selected", "true");
                const inner = document.createElementNS(
                    "http://www.w3.org/1999/xhtml",
                    "autocomplete-row-item",
                );
                row.appendChild(inner);
                acBox.appendChild(row);
                const read = {
                    row: getComputedStyle(row).backgroundColor,
                    inner: getComputedStyle(inner).backgroundColor,
                    text: getComputedStyle(inner).color,
                    dimmed: getComputedStyle(inner).getPropertyValue(
                        "--text-color-deemphasized",
                    ),
                };
                row.remove();
                return read;
            };
            out.autocompleteRow = { selected: acRow(true), rest: acRow(false) };
        }

        // The find bar clips both axes (no scrollbar), and the top-right bar
        // stays inside a narrow window (issue #8).
        const fb = await gBrowser.getFindBar();
        fb.open();
        await waitFor(() => !fb.hidden && fb.getBoundingClientRect().height);
        const navBar = getComputedStyle(document.getElementById("nav-bar"));
        out.findbar = {
            overflow: getComputedStyle(fb).overflow,
            background: getComputedStyle(fb).backgroundColor,
            color: getComputedStyle(fb).color,
            toolbarBackground: navBar.backgroundColor,
            toolbarColor: navBar.color,
        };

        // userChrome.ui-material-findbar: the theme's material bar with Nova
        // on, which Firefox 162 locks (Bug 2082898). Its checkboxes become
        // chips.
        const fbFace = () => ({
            radius: getComputedStyle(fb).borderTopLeftRadius,
            chip: getComputedStyle(fb.querySelector("checkbox"))
                .borderTopLeftRadius,
        });
        const fbDefault = fbFace();
        await setPref("userChrome.ui-material-findbar");
        await settled(fbFace);
        out.materialFindbar = { default: fbDefault, pref: fbFace() };
        // Its ticked options stand out under userChrome.theme-default too,
        // where the theme sets none of its own button colours.
        await setPref("userChrome.theme-default");
        const option = fb.querySelector("checkbox");
        const wasTicked = option.hasAttribute("checked");
        const optionFace = (ticked) => {
            option.toggleAttribute("checked", ticked);
            const style = getComputedStyle(option);
            return { text: style.color, background: style.backgroundColor };
        };
        out.findbarTicked = { on: optionFace(true), off: optionFace(false) };
        option.toggleAttribute("checked", wasTicked);
        await clearPref("userChrome.theme-default");
        await clearPref("userChrome.ui-material-findbar");
        await settled(fbFace);

        await setPref("userChrome.ui-findbar-top-right");
        window.resizeTo(700, 600);
        await waitFor(() => window.outerWidth === 700);
        await settled(() => fb.getBoundingClientRect().toJSON());
        const fr = fb.getBoundingClientRect();
        out.findbarTopRight = {
            position: getComputedStyle(fb).position,
            overflow: getComputedStyle(fb).overflow,
            left: fr.left,
            right: fr.right,
            windowWidth: window.innerWidth,
        };
        // With DevTools docked to the right the bar stays over the page. A
        // stand-in with the toolbox's class takes its place in the grid.
        window.resizeTo(1280, 800);
        await waitFor(() => window.outerWidth === 1280);
        const container = gBrowser.getBrowserContainer();
        const toolbox = document.createXULElement("box");
        toolbox.className = "devtools-toolbox-iframe docked-right";
        toolbox.style.width = "400px";
        container.append(toolbox);
        await settled(() => fb.getBoundingClientRect().toJSON());
        out.findbarDevTools = {
            right: fb.getBoundingClientRect().right,
            page: container
                .querySelector(".browserStack")
                .getBoundingClientRect().right,
            toolbox: toolbox.getBoundingClientRect().width,
        };
        toolbox.remove();
        await clearPref("userChrome.ui-findbar-top-right");
        fb.close(true);
        window.resizeTo(1280, 800);
        await waitFor(() => window.outerWidth === 1280 && fb.hidden);

        // The app menu's "restart to update" banner has its pulse centred on
        // the icon.
        AppMenuNotifications.showNotification(
            "update-restart",
            { callback() {} },
            null,
            { dismissed: true },
        );
        const appMenu = document.getElementById("appMenu-popup");
        PanelUI.show();
        await waitFor(() => appMenu.state === "open", 5000);
        const restartBanner = document.getElementById("appMenu-update-banner");
        const middleOf = (el) => {
            const { x, y, width: w, height: h } = el.getBoundingClientRect();
            return [x + w / 2, y + h / 2];
        };
        const pulse = restartBanner.querySelector(
            ".appMenu-update-banner-pulse-ring",
        );
        const restartIcon = restartBanner.querySelector(".toolbarbutton-icon");
        await settled(() => middleOf(restartIcon));
        out.restartBanner = {
            open: appMenu.state === "open",
            icon: middleOf(restartIcon),
            ring: middleOf(pulse),
        };
        // userChrome.ui-pre-nova-look: no pulse, one line of text, and the
        // smaller corners on panel buttons and the tab preview.
        const badgeProbe = document.createElement("div");
        badgeProbe.style.color = "var(--toolbarbutton-badge-background-color)";
        document.documentElement.append(badgeProbe);
        const panelLook = () => {
            const variable = (id, name) =>
                getComputedStyle(document.getElementById(id))
                    .getPropertyValue(name)
                    .trim();
            return {
                pulse: getComputedStyle(pulse).display,
                label: getComputedStyle(
                    restartBanner.querySelector(".toolbarbutton-text"),
                ).display,
                button: variable("appMenu-popup", "--button-border-radius"),
                preview: variable("tab-preview-panel", "--panel-border-radius"),
                fullscreen: getComputedStyle(
                    document.querySelector(
                        "#appMenu-fullscreen-button2 > .toolbarbutton-icon",
                    ),
                ).backgroundColor,
                signInCard: getComputedStyle(
                    document.getElementById("appMenu-fxa-sign-in-promo"),
                ).borderTopLeftRadius,
                badge: getComputedStyle(badgeProbe).color,
            };
        };
        out.preNovaPanels = {
            macos: AppConstants.platform === "macosx",
            default: panelLook(),
        };
        await setPref("userChrome.ui-pre-nova-look");
        out.preNovaPanels.pref = panelLook();
        await clearPref("userChrome.ui-pre-nova-look");
        badgeProbe.remove();
        const restartMenuHidden = event(appMenu, "popuphidden");
        PanelUI.hide();
        await restartMenuHidden;
        AppMenuNotifications.removeNotification("update-restart");

        // An unselected tab's text takes the theme's inactive colour from the
        // tab. Nova's --tab-text-color (the toolbar text colour) on
        // .tab-content blocked it.
        const bgTab = addTab();
        await waitFor(() => bgTab.querySelector(".tab-content"));
        out.inactiveTabText = {
            tab: getComputedStyle(bgTab).color,
            content: getComputedStyle(bgTab.querySelector(".tab-content"))
                .color,
        };
        gBrowser.removeTab(bgTab);

        // userChrome.ui-pre-nova-look: the em dash result separator, the
        // notification bar as a card with its icon centred, the sidebar as a
        // floating card and the address bar's boxes at their pre-Nova height.
        const pnBox = gBrowser.getNotificationBox();
        const pnNote = await pnBox.appendNotification(
            "verify-theme-pre-nova",
            { label: "verify-theme", priority: pnBox.PRIORITY_INFO_MEDIUM },
            [{ label: "Secondary", callback: () => true }],
        );
        await pnNote.updateComplete;
        // A window-level bar. Both it and the tab's bar above sit in
        // #notifications-toolbar, which sets the bars' background and first
        // top margin variables from 164 (Bug 2075638).
        const pnWindowNote = await gNotificationBox.appendNotification(
            "verify-theme-pre-nova-window",
            {
                label: "verify-theme",
                priority: gNotificationBox.PRIORITY_INFO_MEDIUM,
            },
            [],
        );
        await pnWindowNote.updateComplete;
        // The bar's secondary button: a moz-button from 162, whose face is in
        // its shadow root, and a plain button before.
        const pnButton = pnNote.querySelector(".notification-button");
        await pnButton?.updateComplete;
        const pnButtonFace = () => {
            const face =
                pnButton?.shadowRoot?.querySelector(".button-background") ??
                pnButton;
            const cs = face && getComputedStyle(face);
            return cs
                ? { background: cs.backgroundColor, border: cs.borderTopColor }
                : null;
        };
        const pnIcon = pnNote.shadowRoot?.querySelector(
            ".icon-container > .icon",
        );
        const buttonRadius = (button) => {
            const face =
                button?.shadowRoot?.querySelector(".button-background");
            return face && getComputedStyle(face).borderTopLeftRadius;
        };
        // The height urlbar.css gives the address bar's boxes without Nova.
        const pnSwatch = document.createElement("div");
        pnSwatch.style.cssText =
            "position: fixed; width: 1px; height: calc(var(--urlbar-height) - 2 * (var(--urlbar-input-container-border-width) + var(--urlbar-input-container-padding)))";
        document.documentElement.append(pnSwatch);
        const preNova = () => ({
            separator: getComputedStyle(document.querySelector(".urlbarView"))
                .getPropertyValue("--urlbarview-separator-char")
                .trim(),
            noteRadius: getComputedStyle(pnNote).borderTopLeftRadius,
            noteClose: buttonRadius(pnNote.shadowRoot?.querySelector(".close")),
            noteIcons: ["warning", "critical", "success"].map((name) =>
                getComputedStyle(pnNote).getPropertyValue(
                    `--icon-color-${name}`,
                ),
            ),
            // Its box and paint: display alone reads "block" even when the
            // pseudo-element has no content and draws nothing (164).
            noteStripe: (({ content, width, backgroundImage }) =>
                content !== "none" && backgroundImage !== "none"
                    ? width
                    : `none (content ${content}, image ${backgroundImage})`)(
                getComputedStyle(pnNote, "::before"),
            ),
            noteShadow: getComputedStyle(pnNote).boxShadow,
            noteBackground: getComputedStyle(pnNote).backgroundColor,
            windowNoteBackground:
                getComputedStyle(pnWindowNote).backgroundColor,
            windowNoteMargin: getComputedStyle(pnWindowNote).marginTop,
            sidebarRadius: getComputedStyle(
                document.querySelector("#sidebar-box #sidebar"),
            ).borderTopLeftRadius,
            sidebarBoxBackground: getComputedStyle(
                document.getElementById("sidebar-box"),
            ).backgroundColor,
            // The icon's centre against the bar's, in px (0 when centred).
            noteIconOffset: pnIcon
                ? Math.round(
                      (pnIcon.getBoundingClientRect().top +
                          pnIcon.getBoundingClientRect().height / 2 -
                          (pnNote.getBoundingClientRect().top +
                              pnNote.getBoundingClientRect().height / 2)) *
                          10,
                  ) / 10
                : null,
            switcherHeight: document
                .querySelector(".searchmode-switcher")
                ?.getBoundingClientRect().height,
            switcherHeightProton: pnSwatch.getBoundingClientRect().height,
            frameImage: getComputedStyle(document.body).backgroundImage.slice(
                0,
                24,
            ),
            lwtheme: document.documentElement.hasAttribute("lwtheme"),
        });
        // The bookmarks sidebar's search field, in whichever sidebar the
        // build uses (the older bookmarksSidebar.xhtml on 160/161, the
        // sidebar-bookmarks panel on 162).
        await SidebarController.show("viewBookmarksSidebar");
        const sbDoc = () => document.getElementById("sidebar").contentDocument;
        await waitFor(() => {
            const d = sbDoc();
            return (
                d?.readyState === "complete" &&
                (d.getElementById("search-box") ||
                    d
                        .querySelector("sidebar-bookmarks")
                        ?.shadowRoot?.querySelector("moz-input-search"))
            );
        });
        const sbSearch = () => {
            const d = sbDoc();
            const host = d.querySelector("sidebar-bookmarks");
            const field = host
                ? host.shadowRoot.querySelector("moz-input-search")
                : d.getElementById("search-box");
            const input = field?.shadowRoot?.querySelector("input");
            return {
                panel: !!host,
                top: field && Math.round(field.getBoundingClientRect().top),
                radius:
                    input &&
                    d.defaultView.getComputedStyle(input).borderTopLeftRadius,
                border:
                    input &&
                    d.defaultView.getComputedStyle(input).borderTopColor,
            };
        };
        const sbSearchDefault = sbSearch();
        const preNovaDefault = preNova();
        const pnButtonDefault = pnButtonFace();
        await setPref("userChrome.ui-pre-nova-look");
        await settled(preNova);
        await settled(sbSearch);
        await settled(pnButtonFace);
        const acRadius = () =>
            getComputedStyle(
                document.getElementById("PopupAutoComplete"),
            ).getPropertyValue("--panel-border-radius");
        out.preNovaLook = {
            default: preNovaDefault,
            pref: preNova(),
            autocompleteRadius: acRadius(),
            buttonDefault: pnButtonDefault,
            button: pnButtonFace(),
            macos: AppConstants.platform === "macosx",
            searchDefault: sbSearchDefault,
            search: sbSearch(),
        };
        await clearPref("userChrome.ui-pre-nova-look");
        SidebarController.hide();
        pnBox.removeNotification(pnNote, true);
        gNotificationBox.removeNotification(pnWindowNote, true);
        pnSwatch.remove();

        // The bookmarks toolbar's drop indicator. Firefox moves it by the
        // distance from #PlacesToolbarItems' outer edge, so its holder has to
        // start there or the indicator lands inside a bookmark (fork #24).
        CustomizableUI.setToolbarVisibility("PersonalToolbar", true);
        await waitFor(
            () =>
                document
                    .getElementById("PlacesToolbarItems")
                    ?.getBoundingClientRect().width > 0,
        );
        const dropHolder = document.getElementById(
            "PlacesToolbarDropIndicatorHolder",
        );
        const dropWasCollapsed = dropHolder.collapsed;
        dropHolder.collapsed = false;
        out.bookmarksDropIndicator = {
            holderLeft: dropHolder.getBoundingClientRect().left,
            itemsLeft: document
                .getElementById("PlacesToolbarItems")
                .getBoundingClientRect().left,
        };
        dropHolder.collapsed = dropWasCollapsed;
        CustomizableUI.setToolbarVisibility("PersonalToolbar", false);

        // A split view keeps the tab strip height (issue #6).
        const stripBefore = height("#TabsToolbar");
        const [s1, s2] = [addTab(), addTab()];
        gBrowser.addTabSplitView([s1, s2], {});
        gBrowser.selectedTab = s1;
        await waitFor(() => document.querySelector("tab-split-view-wrapper"));
        await settled(() => [
            height("#TabsToolbar"),
            s1.getBoundingClientRect().height,
        ]);
        out.splitView = {
            stripBefore,
            stripAfter: height("#TabsToolbar"),
            wrapper: height("tab-split-view-wrapper"),
            tab: s1.getBoundingClientRect().height,
        };
        gBrowser.removeTabs([s1, s2]);
        await waitFor(() => !s1.isConnected && !s2.isConnected);

        // The group line shows under an unselected grouped tab, the label is a
        // chip, the label line is drawn over the selected tab's corners, and a
        // collapsed group clips its hidden tabs and drops their line (issue #16).
        const [g1, g2] = [addTab(), addTab()];
        const group = gBrowser.addTabGroup([g1, g2], { label: "verify" });
        gBrowser.selectedTab = gBrowser.tabs[0];
        await settled(() => group.getBoundingClientRect().toJSON());
        // userChrome.ui-pre-nova-look: the group editor's colours as squares.
        const groupEditor = document.getElementById("tab-group-editor");
        groupEditor.openEditModal(group);
        const groupPanel = groupEditor.panel;
        await waitFor(() => groupPanel.state === "open", 5000);
        const swatchLook = () => {
            const cs = getComputedStyle(
                groupEditor.querySelector(".tab-group-editor-swatch"),
            );
            return `${cs.width} ${cs.borderTopLeftRadius}`;
        };
        out.preNovaSwatch = { default: swatchLook() };
        await setPref("userChrome.ui-pre-nova-look");
        await settled(swatchLook);
        out.preNovaSwatch.pref = swatchLook();
        await clearPref("userChrome.ui-pre-nova-look");
        const groupPanelHidden = event(groupPanel, "popuphidden");
        groupPanel.hidePopup();
        await groupPanelHidden;
        out.tabGroup = {
            line: getComputedStyle(g2.querySelector(".tab-stack"), "::after")
                .backgroundColor,
            label:
                group.querySelector(".tab-group-label")?.getBoundingClientRect()
                    .height ?? null,
        };
        gBrowser.selectedTab = g1;
        out.tabGroup.labelLineZ = getComputedStyle(
            group.querySelector(".tab-group-label-container"),
            "::after",
        ).zIndex;
        out.tabGroup.selectedBackgroundZ = getComputedStyle(
            g1.querySelector(".tab-background"),
        ).zIndex;
        gBrowser.selectedTab = gBrowser.tabs[0];
        group.collapsed = true;
        await waitFor(() => group.hasAttribute("collapsed"));
        await settled(() => g2.getBoundingClientRect().toJSON());
        out.tabGroup.collapsedOverflow = getComputedStyle(g2).overflow;
        out.tabGroup.collapsedLine = getComputedStyle(
            g2.querySelector(".tab-stack"),
            "::after",
        ).display;
        gBrowser.removeTabs([g1, g2]);
        await waitFor(() => !g1.isConnected && !g2.isConnected);

        // A selected container tab has no outline in its container colour
        // (Firefox 161 sets --tab-border-color-selected on the tab, issue #62).
        const ct = gBrowser.addTab("about:blank", {
            triggeringPrincipal: system,
            skipAnimation: true,
            userContextId: 1,
        });
        gBrowser.selectedTab = ct;
        await waitFor(() => ct.selected);
        const ctBg = getComputedStyle(ct.querySelector(".tab-background"));
        out.containerTab = {
            outline: `${ctBg.outlineStyle} ${ctBg.outlineWidth} ${ctBg.outlineColor}`,
            color: ctBg.outlineColor,
            style: ctBg.outlineStyle,
        };
        gBrowser.selectedTab = gBrowser.tabs[0];
        gBrowser.removeTab(ct);
        await waitFor(() => !ct.isConnected);

        // The downloads info badge is the theme accent, not Nova violet
        // (Firefox 161 moved it to --icon-color-information).
        const dl = document.getElementById("downloads-button");
        const dlBadge = dl?.querySelector(".toolbarbutton-badge");
        if (dlBadge) {
            dl.setAttribute("attention", "info");
            out.downloadsInfoBadge = {
                fill: getComputedStyle(dlBadge).fill,
                accent: getComputedStyle(document.documentElement).accentColor,
            };
            dl.removeAttribute("attention");
        }

        // Notification bar buttons keep the theme's 4px shape and accent
        // hover. Firefox 162 made them moz-buttons (Bug 2005078), whose
        // <button> sits in a shadow root and paints from --button-* tokens.
        const nbox = gBrowser.getNotificationBox();
        const note = await nbox.appendNotification(
            "verify-theme-buttons",
            { label: "verify-theme", priority: nbox.PRIORITY_INFO_MEDIUM },
            [
                {
                    label: "Primary",
                    accessKey: "P",
                    primary: true,
                    callback: () => true,
                },
                { label: "Secondary", accessKey: "S", callback: () => true },
            ],
        );
        const nBtns = [...note.querySelectorAll(".notification-button")];
        const isPrimary = (b) =>
            b.classList.contains("primary") ||
            b.getAttribute("type") === "primary";
        const nBtn = nBtns.find(isPrimary) ?? nBtns[0];
        const nSecondary = nBtns.find((b) => b !== nBtn);
        const nSecondaryFace =
            nSecondary?.shadowRoot?.querySelector(".button-background") ??
            nSecondary;
        const nFace =
            nBtn?.shadowRoot?.querySelector(".button-background") ?? nBtn;
        await note.updateComplete;
        const nIcon = note.shadowRoot?.querySelector(".icon");
        let nHover = null;
        if (nBtn?.localName === "moz-button") {
            // A light-DOM child of moz-button isn't rendered, so resolve the
            // token's value on a swatch in the document instead.
            const swatch = document.createElement("div");
            swatch.style.backgroundColor = getComputedStyle(nBtn)
                .getPropertyValue("--button-background-color-primary-hover")
                .trim();
            document.documentElement.append(swatch);
            nHover = getComputedStyle(swatch).backgroundColor;
            swatch.remove();
        }
        out.notificationButton = {
            tag: nBtn?.localName,
            radius: nFace && getComputedStyle(nFace).borderTopLeftRadius,
            bg: nFace && getComputedStyle(nFace).backgroundColor,
            hover: nHover,
            accent: getComputedStyle(document.documentElement).accentColor,
            secondaryBorder:
                nSecondaryFace &&
                getComputedStyle(nSecondaryFace).borderTopColor,
            infoIcon: nIcon && getComputedStyle(nIcon).fill,
        };
        nbox.removeNotification(note, true);

        // userChrome.ui-high-contrast-text: with the OS asking for more
        // contrast, the theme's grey --text-color-deemphasized steps aside
        // for Firefox's own value; without the pref it stays.
        const contrastMq = window.matchMedia("(prefers-contrast)");
        const deemphasized = () =>
            getComputedStyle(document.documentElement)
                .getPropertyValue("--text-color-deemphasized")
                .trim();
        const rest = deemphasized();
        Services.prefs.setIntPref("ui.useAccessibilityTheme", 1);
        await waitFor(() => contrastMq.matches);
        await settled(deemphasized);
        const contrastOff = deemphasized();
        await setPref("userChrome.ui-high-contrast-text");
        await settled(deemphasized);
        const contrastOn = deemphasized();
        await clearPref("userChrome.ui-high-contrast-text");
        Services.prefs.clearUserPref("ui.useAccessibilityTheme");
        await waitFor(() => !contrastMq.matches);
        out.highContrastText = {
            rest,
            contrastOff,
            contrastOn,
        };

        // Toolbar and new-tab icon boxes and a pinned tab's icon centring;
        // asserted only in the chrome-refresh scenario (issue #12).
        // The first tab's start margin applies only without pinned tabs, so
        // the gap after the last pinned tab matches the gap between other
        // tabs (fork #21).
        const bgOf = (tab) =>
            tab.querySelector(".tab-background").getBoundingClientRect();
        const spare = addTab();
        await waitFor(() => spare.getBoundingClientRect().width);
        const firstMarginNoPinned = parseFloat(
            getComputedStyle(gBrowser.tabs[0]).marginLeft,
        );
        const pinned = addTab();
        gBrowser.pinTab(pinned);
        await waitFor(() => pinned.pinned);
        await settled(() => [
            pinned
                .querySelector(".tab-background")
                .getBoundingClientRect()
                .toJSON(),
            pinned
                .querySelector(".tab-icon-stack")
                .getBoundingClientRect()
                .toJSON(),
        ]);
        const pb = pinned
            .querySelector(".tab-background")
            .getBoundingClientRect();
        const pi = pinned
            .querySelector(".tab-icon-stack")
            .getBoundingClientRect();
        const stripTabs = gBrowser.tabs.filter((tab) => !tab.pinned);
        out.pinnedGap = {
            firstMarginNoPinned,
            afterPinned: Math.round(
                bgOf(stripTabs[0]).left - bgOf(pinned).right,
            ),
            between: Math.round(
                bgOf(stripTabs[1]).left - bgOf(stripTabs[0]).right,
            ),
        };
        out.icons = {
            back: width("#back-button > .toolbarbutton-icon"),
            extensions: width(
                "#unified-extensions-button > .toolbarbutton-icon",
            ),
            newtab: width("#tabs-newtab-button > .toolbarbutton-icon"),
            pinnedOffset: pi.x + pi.width / 2 - (pb.x + pb.width / 2),
        };

        // Opt-in prefs on the (unselected) pinned tab: no title-changed dot,
        // and the audio button lets clicks through to the tab (issue #16).
        const content = pinned.querySelector(".tab-content");
        const overlay = pinned.querySelector(".tab-icon-overlay");
        content.toggleAttribute("titlechanged", true);
        const dotDefault = getComputedStyle(content).backgroundImage;
        await setPref("userChrome.ui-no-tab-title-changed-dot");
        await setPref("userChrome.ui-no-pinned-tab-mute-click");
        out.pinnedPrefs = {
            dotDefault,
            dot: getComputedStyle(content).backgroundImage,
            overlay: getComputedStyle(overlay).pointerEvents,
        };
        await clearPref("userChrome.ui-no-tab-title-changed-dot");
        await clearPref("userChrome.ui-no-pinned-tab-mute-click");
        // ui-no-tab-audio-background drops the ring round a muted pinned
        // tab's audio button: a border up to 157, an outline from 158
        // (fork #21).
        pinned.toggleAttribute("muted", true);
        overlay.toggleAttribute("muted", true);
        overlay.toggleAttribute("pinned", true);
        const ring = () => {
            const cs = getComputedStyle(overlay);
            const outline =
                cs.outlineStyle !== "none" && parseFloat(cs.outlineWidth) > 0;
            const border =
                parseFloat(cs.borderTopWidth) > 0 &&
                cs.borderTopColor !== "rgba(0, 0, 0, 0)";
            return {
                any: outline || border || cs.boxShadow !== "none",
                outline: `${cs.outlineStyle} ${cs.outlineWidth}`,
                border: `${cs.borderTopWidth} ${cs.borderTopColor}`,
                shadow: cs.boxShadow,
            };
        };
        const ringDefault = ring();
        await setPref("userChrome.ui-no-tab-audio-background");
        out.pinnedPrefs.ringDefault = ringDefault;
        out.pinnedPrefs.ring = ring();
        await clearPref("userChrome.ui-no-tab-audio-background");
        // macOS fades unselected tab labels and background favicons;
        // ui-no-tab-dimming keeps both at full strength.
        const dimming = () => ({
            label: getComputedStyle(spare.querySelector(".tab-label-container"))
                .opacity,
            pinnedIcon: getComputedStyle(
                pinned.querySelector(".tab-icon-image"),
            ).opacity,
        });
        out.tabDimming = {
            platform: AppConstants.platform,
            default: dimming(),
        };
        await setPref("userChrome.ui-no-tab-dimming");
        out.tabDimming.pref = dimming();
        await clearPref("userChrome.ui-no-tab-dimming");
        gBrowser.removeTab(pinned);
        gBrowser.removeTab(spare);

        // The nav bar's start corner is square while the first tab is selected and rounded otherwise.
        const nav = document.getElementById("nav-bar");
        const other = addTab();
        gBrowser.selectedTab = gBrowser.tabs[0];
        const cornerFirst = getComputedStyle(nav).borderStartStartRadius;
        gBrowser.selectedTab = other;
        out.navCorner = {
            first: cornerFirst,
            other: getComputedStyle(nav).borderStartStartRadius,
        };
        gBrowser.selectedTab = gBrowser.tabs[0];
        gBrowser.removeTab(other);

        // Opt-in history badge pref on a stand-in result row: Firefox's
        // badge-history rule keys on the row type only (issue #18).
        const row = document.createElement("div");
        row.className = "urlbarView-row";
        row.setAttribute("type", "history");
        row.innerHTML =
            '<div class="urlbarView-row-inner"><img class="urlbarView-favicon"/><span class="urlbarView-type-icon"></span></div>';
        document.documentElement.append(row);
        const fav = row.querySelector(".urlbarView-favicon");
        const badge = row.querySelector(".urlbarView-type-icon");
        const maskDefault = getComputedStyle(fav).maskImage;
        await setPref("userChrome.ui-no-urlbar-history-badge");
        out.historyBadge = {
            maskDefault,
            mask: getComputedStyle(fav).maskImage,
            badge: getComputedStyle(badge).display,
        };
        await clearPref("userChrome.ui-no-urlbar-history-badge");
        // The row whose result menu is open ([menu-trigger]) is filled like a
        // selected row, edge to edge. Rows take no pointer events while the
        // menu is open (162+), so :hover can't do it.
        const rowFill = () => {
            const cs = getComputedStyle(row);
            return `${cs.backgroundColor} ${cs.backgroundClip}`;
        };
        row.setAttribute("selected", "");
        const selectedFill = rowFill();
        row.removeAttribute("selected");
        const restFill = rowFill();
        row.setAttribute("menu-trigger", "");
        out.menuTriggerRow = {
            selected: selectedFill,
            rest: restFill,
            trigger: rowFill(),
        };
        row.remove();

        // Opt-in Chromium tab hover timing on an unselected tab: 300ms out,
        // 100ms in (edelvarden/material-fox-updated#147).
        const hoverTab = addTab();
        gBrowser.selectedTab = gBrowser.tabs[0];
        const hoverBg = hoverTab.querySelector(".tab-background");
        const duration = () => getComputedStyle(hoverBg).transitionDuration;
        const hoverDefault = duration();
        await setPref("userChrome.ui-chromium-tab-hover");
        const hoverRest = duration();
        const hr = hoverTab.getBoundingClientRect();
        window.synthesizeMouseEvent(
            "mousemove",
            hr.left + hr.width / 2,
            hr.top + hr.height / 2,
            {},
        );
        await waitFor(() => hoverTab.matches(":hover"));
        out.tabHover = {
            hovered: hoverTab.matches(":hover"),
            default: hoverDefault,
            rest: hoverRest,
            hover: duration(),
        };
        window.synthesizeMouseEvent("mousemove", 5, window.innerHeight - 5, {});
        await clearPref("userChrome.ui-chromium-tab-hover");
        gBrowser.removeTab(hoverTab);
        await waitFor(() => !hoverTab.isConnected);

        // The tab hover preview is centred under a full-width tab (fork #21).
        // It only opens headful, so read its margin against the tab's maximum
        // width and the panel's width.
        const preview = document.getElementById("tab-preview-panel");
        if (preview) {
            const ps = getComputedStyle(preview);
            out.tabPreview = {
                marginStart: parseFloat(ps.marginInlineStart),
                shadowMargin:
                    parseFloat(
                        ps.getPropertyValue("--panel-box-shadow-margin"),
                    ) || 0,
                width: parseFloat(ps.getPropertyValue("--panel-width")),
                tabMax: parseFloat(
                    getComputedStyle(
                        document.getElementById("tabbrowser-tabs"),
                    ).getPropertyValue("--tab-max-width"),
                ),
            };
        }

        // Opt-in ui-themed-pages: Settings' canvas on the theme palette
        // (edelvarden/material-fox-updated#124). about:preferences runs in
        // the parent process, so its window is readable from here.
        const prefsTab = gBrowser.addTab("about:preferences", {
            triggeringPrincipal: system,
            skipAnimation: true,
        });
        gBrowser.selectedTab = prefsTab;
        // The tab starts on about:blank, which is already complete.
        await waitFor(() => {
            const doc = prefsTab.linkedBrowser.contentDocument;
            return (
                doc?.documentURI.startsWith("about:preferences") &&
                doc.readyState === "complete"
            );
        }, 5000);
        const pageStyle = () =>
            prefsTab.linkedBrowser.contentWindow.getComputedStyle(
                prefsTab.linkedBrowser.contentDocument.documentElement,
            );
        const canvasDefault = pageStyle()
            .getPropertyValue("--background-color-canvas")
            .trim();
        await setPref(
            "userChrome.ui-themed-pages",
            true,
            prefsTab.linkedBrowser.contentWindow,
        );
        out.themedPages = {
            default: canvasDefault,
            pref: pageStyle()
                .getPropertyValue("--background-color-canvas")
                .trim(),
            palette: pageStyle()
                .getPropertyValue("--md-background-color-50")
                .trim(),
        };
        await clearPref("userChrome.ui-themed-pages");
        // userChrome.ui-no-animation on Firefox's own pages: their menus
        // (panel-list) open and close with the panel tokens from 164.
        const pageMotion = () =>
            Object.fromEntries(
                ["enter", "exit", "fade"].map((k) => [
                    k,
                    pageStyle()
                        .getPropertyValue(`--panel-motion-duration-${k}`)
                        .trim(),
                ]),
            );
        const pageMotionDefault = pageMotion();
        await setPref(
            "userChrome.ui-no-animation",
            true,
            prefsTab.linkedBrowser.contentWindow,
        );
        out.noAnimationPageMenus = {
            default: pageMotionDefault,
            pref: pageMotion(),
        };
        await clearPref("userChrome.ui-no-animation");
        gBrowser.removeTab(prefsTab);
        gBrowser.selectedTab = gBrowser.tabs[0];
        await waitFor(() => !prefsTab.isConnected);

        // Opt-in tab counter on the "List all tabs" button
        // (edelvarden/material-fox-updated#86).
        const stack = document.querySelector(
            "#alltabs-button > .toolbarbutton-badge-stack",
        );
        const counter = () => ({
            content: getComputedStyle(stack, "::after").content,
            icon: getComputedStyle(stack.querySelector(".toolbarbutton-icon"))
                .opacity,
        });
        // The number as drawn: the text of the ::after generated content on the
        // button, or on #tabbrowser-tabs when the button sits before the tabs.
        const drawnCount = () => {
            const text = (el) =>
                InspectorUtils.getChildrenForNode(el, true, false).find(
                    (k) => k.nodeName === "_moz_generated_content_after",
                )?.textContent ?? null;
            return {
                button: text(stack),
                strip: text(document.getElementById("tabbrowser-tabs")),
            };
        };
        const counterDefault = counter();
        await setPref("userChrome.ui-tab-counter");
        const counterPref = counter();
        const drawnDefault = drawnCount();
        // Where the tab strip starts, and whether Firefox's divider before the
        // tabs shows (fork #21).
        const stripStart = () => ({
            firstTab: Math.round(gBrowser.tabs[0].getBoundingClientRect().left),
            separator: getComputedStyle(
                document.getElementById("tabbrowser-tabs"),
                "::before",
            ).borderInlineStartStyle,
            separatorDisplay: getComputedStyle(
                document.getElementById("tabbrowser-tabs"),
                "::before",
            ).display,
        });
        const startDefault = stripStart();
        // Moved to the start of the tab strip in Customise (fork #21), where the
        // button's own counter has seen no tabs.
        const allTabsPos =
            CustomizableUI.getPlacementOfWidget("alltabs-button").position;
        CustomizableUI.moveWidgetWithinArea("alltabs-button", 0);
        await settled(() => [drawnCount(), stripStart()]);
        const drawnFirst = drawnCount();
        const startFirst = stripStart();
        CustomizableUI.moveWidgetWithinArea("alltabs-button", allTabsPos);
        await settled(() => stripStart());
        out.tabCounter = {
            default: counterDefault,
            pref: counterPref,
            tabs: gBrowser.tabs.length,
            drawnDefault,
            drawnFirst,
        };
        out.tabStripStart = {
            platform: AppConstants.platform,
            default: startDefault,
            first: startFirst,
        };
        await clearPref("userChrome.ui-tab-counter");

        // Opt-in ui-no-inactive-titlebar: with another window in front, the
        // toolbox keeps its active colour instead of the theme's grey
        // (edelvarden/material-fox-updated#140).
        const toolboxBg = () =>
            getComputedStyle(document.getElementById("navigator-toolbox"))
                .backgroundColor;
        // Firefox also fades the tab strip (.browser-titlebar) when inactive
        // (fork #21).
        const stripOpacity = () =>
            getComputedStyle(document.getElementById("TabsToolbar")).opacity;
        // Chrome still fades the new tab button (fork #21).
        const newTabOpacity = () =>
            getComputedStyle(document.getElementById("tabs-newtab-button"))
                .opacity;
        const activeToolbox = toolboxBg();
        const otherWindow = OpenBrowserWindow();
        await waitFor(
            () => document.documentElement.matches(":-moz-window-inactive"),
            5000,
        );
        // Both fade over --inactive-window-transition.
        await settled(() => [toolboxBg(), stripOpacity()]);
        const inactiveDefault = toolboxBg();
        const opacityDefault = stripOpacity();
        await setPref("userChrome.ui-no-inactive-titlebar");
        await settled(() => [toolboxBg(), stripOpacity(), newTabOpacity()]);
        out.inactiveTitlebar = {
            inactive: document.documentElement.matches(":-moz-window-inactive"),
            customTitlebar:
                document.documentElement.hasAttribute("customtitlebar"),
            active: activeToolbox,
            default: inactiveDefault,
            pref: toolboxBg(),
            opacityDefault,
            opacityPref: stripOpacity(),
            newTabOpacityPref: newTabOpacity(),
            platform: AppConstants.platform,
        };
        await clearPref("userChrome.ui-no-inactive-titlebar");
        otherWindow.close();

        // about:privatebrowsing, which Firefox always draws dark: its info
        // card and link stay readable under a light system theme, and the
        // search bar (<moz-urlbar> on Nightly 164+, else the handoff box) has
        // the theme's colours. A content-process page, so a frame script
        // reads it.
        const privateWindow = OpenBrowserWindow({ private: true });
        await event(privateWindow, "load", 10000);
        const readPrivatePage = () =>
            new Promise((resolve) => {
                const name = "verify-theme:private-page";
                const mm =
                    privateWindow.gBrowser?.selectedBrowser?.messageManager;
                if (!mm) return resolve(null);
                const timer = setTimeout(() => resolve(null), 1000);
                mm.addMessageListener(name, function listener(m) {
                    mm.removeMessageListener(name, listener);
                    clearTimeout(timer);
                    resolve(m.data);
                });
                const read = (content, send) => {
                    const doc = content.document;
                    const style = (sel) => {
                        const el = doc.querySelector(sel);
                        return el && content.getComputedStyle(el);
                    };
                    const info = style(".info");
                    const link = style("#private-browsing-myths");
                    const root = content.getComputedStyle(doc.documentElement);
                    const bar = style("moz-urlbar");
                    const inPage = !!bar && bar.display !== "none";
                    const probe = doc.createElement("span");
                    probe.style.color = "var(--md-input-background-color)";
                    doc.body?.append(probe);
                    const themeInput =
                        doc.body && content.getComputedStyle(probe).color;
                    probe.remove();
                    send({
                        ready:
                            doc.readyState === "complete" && !!info && !!link,
                        canvas: root.backgroundColor,
                        info: info?.backgroundColor,
                        infoText: info?.color,
                        link: link?.color,
                        inPage,
                        themeInput,
                        bar: inPage
                            ? style("moz-urlbar .urlbar-background")
                                  ?.backgroundColor
                            : null,
                        barText: inPage
                            ? style("moz-urlbar .urlbar-input")?.color
                            : null,
                    });
                };
                mm.loadFrameScript(
                    `data:,${encodeURIComponent(`(${read})(content, (data) => sendAsyncMessage("${name}", data))`)}`,
                    false,
                );
            });
        for (let i = 0; i < 40; i++) {
            out.privatePage = await readPrivatePage();
            if (
                out.privatePage?.ready &&
                (!out.privatePage.inPage || out.privatePage.bar)
            )
                break;
            await new Promise((r) => setTimeout(r, 250));
        }
        privateWindow.close();
        window.focus();
        await waitFor(
            () => !document.documentElement.matches(":-moz-window-inactive"),
            5000,
        );

        // Menus, opened by a synthesised right-click and measured row by row
        // (edelvarden/material-fox-updated#150, #145, #135). Windows and Linux
        // only: macOS menus are native and the theme leaves them alone.
        if (AppConstants.platform !== "macosx") {
            const mouse = (type, x, y) =>
                window.synthesizeMouseEvent(type, x, y, {
                    button: 2,
                    buttons: 2,
                    clickCount: 1,
                });
            const openMenu = async (popupId, el, dx, dy) => {
                const popup = document.getElementById(popupId);
                const r = el.getBoundingClientRect();
                const x = r.left + (dx ?? r.width / 2);
                const y = r.top + (dy ?? r.height / 2);
                const shown = event(popup, "popupshown");
                for (const type of ["mousedown", "contextmenu", "mouseup"])
                    mouse(type, x, y);
                await shown;
                await settled(() => popup.getBoundingClientRect().toJSON());
                const pr = popup.getBoundingClientRect();
                // Firefox's row padding, resolved in this popup.
                const pad = document.createElement("div");
                pad.style.paddingInlineStart = "var(--menuitem-padding-inline)";
                popup.append(pad);
                const fxPadding = parseFloat(
                    getComputedStyle(pad).paddingInlineStart,
                );
                pad.remove();
                const rows = [
                    ...popup.querySelectorAll(
                        ":scope > menuitem, :scope > menu, :scope > menugroup > menuitem",
                    ),
                ]
                    .filter((i) => !i.hidden && i.getBoundingClientRect().width)
                    .map((item) => {
                        const icon = item.querySelector(":scope > .menu-icon");
                        const text = item.querySelector(":scope > .menu-text");
                        const ir = icon?.getBoundingClientRect();
                        const tr = text?.getBoundingClientRect();
                        const ics = icon && getComputedStyle(icon);
                        const column =
                            ics && ics.display !== "none"
                                ? ir.width + parseFloat(ics.marginInlineEnd)
                                : 0;
                        // Text start past Firefox's row padding and icon
                        // column: 0 when the text sits where Firefox puts it.
                        const inset = tr?.width
                            ? Math.round(
                                  tr.left -
                                      item.getBoundingClientRect().left -
                                      fxPadding -
                                      column,
                              )
                            : null;
                        return {
                            inset,
                            id: item.id,
                            h: Math.round(item.getBoundingClientRect().height),
                            icon:
                                !!ir?.width &&
                                getComputedStyle(icon).visibility !== "hidden",
                            bgIcon:
                                getComputedStyle(item).backgroundImage !==
                                "none",
                            textX: tr?.width
                                ? Math.round(tr.left - pr.left)
                                : null,
                            // The nav rows draw their label in ::after, right
                            // after the icon's margin box.
                            labelX:
                                !tr?.width && ir?.width
                                    ? Math.round(
                                          ir.right +
                                              parseFloat(ics.marginInlineEnd) -
                                              pr.left,
                                      )
                                    : null,
                        };
                    });
                const hidden = event(popup, "popuphidden");
                popup.hidePopup();
                await hidden;
                return { gutter: popup.hasAttribute("needsgutter"), rows };
            };
            const page = gBrowser.selectedBrowser;
            const pageWidth = page.getBoundingClientRect().width;
            out.menus = {
                page: await openMenu(
                    "contentAreaContextMenu",
                    page,
                    pageWidth - 20,
                ),
                tab: await openMenu("tabContextMenu", gBrowser.selectedTab),
            };
            // A checked item (Menu Bar) makes Firefox add the gutter.
            CustomizableUI.setToolbarVisibility("toolbar-menubar", true);
            await waitFor(
                () =>
                    document
                        .getElementById("toolbar-menubar")
                        .getBoundingClientRect().height,
            );
            out.menus.toolbar = await openMenu(
                "toolbar-context-menu",
                document.getElementById("reload-button"),
            );
            CustomizableUI.setToolbarVisibility("toolbar-menubar", false);
            await setPref("userChrome.ui-context-menu-icons");
            out.menus.tabIcons = await openMenu(
                "tabContextMenu",
                gBrowser.selectedTab,
            );
            out.menus.pageIcons = await openMenu(
                "contentAreaContextMenu",
                page,
                pageWidth - 20,
            );
            await clearPref("userChrome.ui-context-menu-icons");
            // userChrome.ui-menu-icon-column: every row gets the icon column,
            // so the labels line up with the nav rows' (fork #21).
            await setPref("userChrome.ui-menu-icon-column");
            out.menus.pageColumn = await openMenu(
                "contentAreaContextMenu",
                page,
                pageWidth - 20,
            );
            await clearPref("userChrome.ui-menu-icon-column");

            // The Library window's menus get the theme's background too. Its
            // root is a XUL <window>, not the browser's <html> (fork #22).
            const libLoaded = new Promise((resolve) => {
                const obs = (subject) => {
                    subject.addEventListener(
                        "load",
                        () => {
                            if (
                                subject.document.documentElement.id === "places"
                            ) {
                                Services.ww.unregisterNotification(obs);
                                resolve(subject);
                            }
                        },
                        { once: true },
                    );
                };
                Services.ww.registerNotification(obs);
            });
            PlacesCommandHook.showPlacesOrganizer("AllBookmarks");
            const lib = await Promise.race([
                libLoaded,
                new Promise((r) => setTimeout(() => r(null), 8000)),
            ]);
            if (lib) {
                const lpop = lib.document.getElementById("placesContext");
                const lshown = event(lpop, "popupshown");
                lpop.openPopup(
                    lib.document.getElementById("placesList"),
                    "overlap",
                    20,
                    20,
                );
                await lshown;
                const lbox = lpop.shadowRoot?.querySelector(
                    ".menupopup-arrowscrollbox",
                );
                out.libraryMenu = {
                    root: lib.document.documentElement.localName,
                    background:
                        lbox && lib.getComputedStyle(lbox).backgroundColor,
                    color: lib.getComputedStyle(lpop).color,
                };
                const lhidden = event(lpop, "popuphidden");
                lpop.hidePopup();
                await lhidden;
                lib.close();
            } else {
                out.libraryMenu = { error: "Library window did not open" };
            }
        }

        // Vertical tabs: no corner flares, all corners rounded
        // (edelvarden/material-fox-updated#141).
        Services.prefs.setBoolPref("sidebar.revamp", true);
        Services.prefs.setBoolPref("sidebar.verticalTabs", true);
        const tabsOrient = () =>
            document.getElementById("tabbrowser-tabs").getAttribute("orient");
        await waitFor(() => tabsOrient() === "vertical");
        await settled(() =>
            gBrowser.selectedTab.getBoundingClientRect().toJSON(),
        );
        const vbg = gBrowser.selectedTab.querySelector(".tab-background");
        out.verticalTab = {
            orient: document
                .getElementById("tabbrowser-tabs")
                .getAttribute("orient"),
            flare: getComputedStyle(vbg, "::before").display,
            bottomRadius: getComputedStyle(vbg).borderBottomLeftRadius,
        };
        // Where the toolbar is the title bar here (macOS and Windows), it is
        // transparent over the frame, so the address bar's field must not be
        // the frame's colour.
        out.verticalTab.field = getComputedStyle(
            urlbar.querySelector(".urlbar-background"),
        ).backgroundColor;
        out.verticalTab.frame = getComputedStyle(
            document.documentElement,
        ).backgroundColor;
        out.verticalTab.navbar = getComputedStyle(
            document.getElementById("nav-bar"),
        ).backgroundColor;
        // A container tab's dot stays inside the tab's inset background.
        const vContainer = gBrowser.addTab("about:blank", {
            triggeringPrincipal: system,
            skipAnimation: true,
            userContextId: 1,
        });
        await settled(() => vContainer.getBoundingClientRect().toJSON());
        const vStack = vContainer.querySelector(".tab-stack");
        const vDot = getComputedStyle(vStack, "::before");
        const vDotLeft =
            vStack.getBoundingClientRect().x + parseFloat(vDot.left);
        const vTabBg = vContainer
            .querySelector(".tab-background")
            .getBoundingClientRect();
        out.verticalTab.containerDot = {
            start: vDotLeft,
            end: vDotLeft + parseFloat(vDot.width),
            tab: [vTabBg.left, vTabBg.right],
        };
        gBrowser.removeTab(vContainer);
        // The rest of the strip (edelvarden/material-fox-updated#134):
        // expanded rows share one text start with no separators, and pinned
        // tabs fill their grid cells; collapsed favicons are centred with no
        // close button.
        const [v1, v2] = [addTab(), addTab()];
        const vpin = addTab();
        gBrowser.pinTab(vpin);
        gBrowser.selectedTab = gBrowser.tabs[1];
        await settled(() => [
            vpin.getBoundingClientRect().toJSON(),
            v2.getBoundingClientRect().toJSON(),
        ]);
        const unpinned = gBrowser.tabs.filter((t) => !t.pinned);
        const centre = (e) => {
            const r = e.getBoundingClientRect();
            return r.left + r.width / 2;
        };
        const strip = document.getElementById("vertical-tabs");
        // Tab titles and the New Tab label.
        out.verticalTab.labelX = [
            ...new Set(
                [
                    ...unpinned.map((t) =>
                        t.querySelector(".tab-label-container"),
                    ),
                    document.querySelector(
                        "#tabs-newtab-button > .toolbarbutton-text",
                    ),
                ].map((e) => Math.round(e.getBoundingClientRect().left)),
            ),
        ];
        // The New Tab label at the tab titles' size.
        out.verticalTab.fontSizes = [
            getComputedStyle(unpinned[0].querySelector(".tab-label")).fontSize,
            getComputedStyle(
                document.querySelector(
                    "#tabs-newtab-button > .toolbarbutton-text",
                ),
            ).fontSize,
        ];
        out.verticalTab.separator = getComputedStyle(
            v2.querySelector(".tab-content"),
            "::before",
        ).display;
        out.verticalTab.pinnedWidth = vpin.getBoundingClientRect().width;
        SidebarController._state.launcherExpanded = false;
        await waitFor(
            () =>
                !document
                    .getElementById("tabbrowser-tabs")
                    .hasAttribute("expanded"),
        );
        await settled(() => strip.getBoundingClientRect().toJSON());
        out.verticalTab.collapsed = {
            expanded: document
                .getElementById("tabbrowser-tabs")
                .hasAttribute("expanded"),
            iconOffsets: unpinned.map((t) =>
                Math.round(
                    centre(t.querySelector(".tab-icon-stack")) - centre(strip),
                ),
            ),
            close: getComputedStyle(
                unpinned[0].querySelector(".tab-close-button"),
            ).display,
        };
        SidebarController._state.launcherExpanded = true;
        // Firefox 162 animates a closing vertical tab's height (Bug 1932997);
        // the theme's fixed tab height must not hold it at full size.
        let closeMin = Infinity;
        let closeAnimated = false;
        gBrowser.removeTab(v1, { animate: true });
        await new Promise((resolve) => {
            const step = () => {
                if (!v1.isConnected) return resolve();
                closeAnimated ||= v1.hasAttribute("height-animating");
                closeMin = Math.min(
                    closeMin,
                    v1.getBoundingClientRect().height,
                );
                requestAnimationFrame(step);
            };
            requestAnimationFrame(step);
            setTimeout(resolve, 2000);
        });
        out.verticalTab.close = {
            animated: closeAnimated,
            minHeight: closeMin === Infinity ? null : Math.round(closeMin),
        };
        // A collapsed vertical group hides its tabs: display: none up to 163,
        // a 0fr row with visibility: hidden from 164 (Bug 2084596), which the
        // theme's fixed tab height and forced-visible parts held open.
        const gTabs = [1, 2].map(() =>
            gBrowser.addTrustedTab("about:blank", {
                inBackground: true,
                skipAnimation: true,
            }),
        );
        const vGroup = gBrowser.addTabGroup(gTabs, { label: "verify-v" });
        await waitFor(() => gTabs.every((t) => t.group === vGroup));
        vGroup.collapsed = true;
        await settled(() =>
            gTabs.map((t) => t.getBoundingClientRect().height).join(),
        );
        out.verticalTab.groupCollapsed = gTabs.map((t) => ({
            height: Math.round(t.getBoundingClientRect().height),
            display: getComputedStyle(t).display,
            icon: getComputedStyle(t.querySelector(".tab-icon-image"))
                .visibility,
            close: getComputedStyle(t.querySelector(".tab-close-button"))
                .visibility,
        }));
        gBrowser.removeTabs(gTabs);
        gBrowser.removeTabs([v1, v2, vpin].filter((t) => t.isConnected));
        await waitFor(() => !v1.isConnected && !vpin.isConnected);
        Services.prefs.clearUserPref("sidebar.verticalTabs");
        Services.prefs.clearUserPref("sidebar.revamp");
        await waitFor(() => tabsOrient() === "horizontal");
        await settled(() =>
            gBrowser.selectedTab.getBoundingClientRect().toJSON(),
        );

        // Toolbar spacing (fork issue #12), last because it rearranges the
        // nav bar: the all-tabs circle is centred on an unselected tab (the
        // selected tab's background runs into the toolbar, fork #21), the
        // first and last buttons and the URL bar sit as far from their
        // neighbours as the buttons sit from the top of the bar, and grouped
        // buttons (zoom, cut/copy/paste) keep the 4px gap of single ones.
        const circle = (b) =>
            (
                b.querySelector(":scope > .toolbarbutton-badge-stack") ||
                b.querySelector(":scope > .toolbarbutton-icon")
            ).getBoundingClientRect();
        const allTabs = document.querySelector(
            "#alltabs-button > .toolbarbutton-badge-stack",
        );
        const spareTab = addTab();
        await settled(() => spareTab.getBoundingClientRect().toJSON());
        const tabBg = spareTab
            .querySelector(".tab-background")
            .getBoundingClientRect();
        const atr = allTabs?.getBoundingClientRect();
        gBrowser.removeTab(spareTab);
        await waitFor(() => !spareTab.isConnected);
        for (const id of CustomizableUI.getWidgetIdsInArea("nav-bar"))
            if (id.includes("spring")) CustomizableUI.removeWidgetFromArea(id);
        CustomizableUI.addWidgetToArea(
            "zoom-controls",
            "nav-bar",
            CustomizableUI.getWidgetIdsInArea("nav-bar").indexOf(
                "urlbar-container",
            ) + 1,
        );
        CustomizableUI.addWidgetToArea("edit-controls", "nav-bar");
        await waitFor(() => document.getElementById("paste-button"));
        await settled(() =>
            document.getElementById("nav-bar").getBoundingClientRect().toJSON(),
        );
        const navR = document.getElementById("nav-bar").getBoundingClientRect();
        const urlR = document.getElementById("urlbar").getBoundingClientRect();
        const buttons = [
            ...document.querySelectorAll(
                "#nav-bar toolbarbutton.toolbarbutton-1",
            ),
        ]
            .filter((b) => b.getBoundingClientRect().width)
            .map(circle);
        const round = (v) => Math.round(v * 10) / 10;
        const id = (x) => circle(document.getElementById(x));
        // On Windows without Chrome Refresh the button is drawn like a
        // caption button, the full height of the strip, so it centres on the
        // strip rather than on the tab.
        const stripR = document
            .getElementById("TabsToolbar")
            .getBoundingClientRect();
        const captionStyle = atr && atr.height >= stripR.height - 1;
        const target = captionStyle ? stripR : tabBg;
        out.toolbarSpacing = {
            allTabsCaption: captionStyle,
            allTabsOffset: atr
                ? round(
                      atr.top +
                          atr.height / 2 -
                          (target.top + target.height / 2),
                  )
                : null,
            top: round(id("back-button").top - navR.top),
            first: round(buttons[0].left - navR.left),
            last: round(navR.right - buttons.at(-1).right),
            beforeUrlbar: round(urlR.left - id("reload-button").right),
            afterUrlbar: round(id("zoom-out-button").left - urlR.right),
            between: round(id("forward-button").left - id("back-button").right),
            afterZoom: round(
                buttons.find((r) => r.left > id("zoom-in-button").right).left -
                    id("zoom-in-button").right,
            ),
            afterEdit: round(
                buttons.find((r) => r.left > id("paste-button").right).left -
                    id("paste-button").right,
            ),
        };
        await PlacesUIUtils.maybeAddImportButton();
        await waitFor(() => document.getElementById("import-button"), 1000);
        const importButton = document.getElementById("import-button");
        out.toolbarSpacing.importTransition = importButton
            ? getComputedStyle(importButton).transitionProperty
            : null;

        // Text on the accent colour, in dark mode, where the theme's accent is
        // light: the "Saved to bookmarks" hint (its own text and background,
        // which the Windows/Linux menu text colour used to override) and
        // primary buttons (Firefox's text is AccentColorText on Linux).
        const darkMq = matchMedia("(prefers-color-scheme: dark)");
        const wasDark = Services.prefs.prefHasUserValue(
            "ui.systemUsesDarkTheme",
        )
            ? Services.prefs.getIntPref("ui.systemUsesDarkTheme")
            : null;
        Services.prefs.setIntPref("ui.systemUsesDarkTheme", 1);
        await waitFor(() => darkMq.matches);
        ConfirmationHint.show(
            document.getElementById("PanelUI-menu-button"),
            "confirmation-hint-page-bookmarked",
            {},
        );
        const hint = await waitFor(() => {
            const h = document.getElementById("confirmation-hint");
            return h?.state === "open" && h;
        });
        const accentColor = (prop) => {
            const e = document.createElement("div");
            e.style.backgroundColor = `var(${prop})`;
            document.documentElement.append(e);
            const c = getComputedStyle(e).backgroundColor;
            e.remove();
            return c;
        };
        out.accentText = {
            dark: darkMq.matches,
            hintText: hint
                ? getComputedStyle(
                      document.getElementById("confirmation-hint-message"),
                  ).color
                : null,
            hintBackground: hint
                ? getComputedStyle(
                      hint.shadowRoot.querySelector("[part=content]"),
                  ).backgroundColor
                : null,
            buttonText: accentColor("--button-text-color-primary"),
            buttonBackground: accentColor("--button-background-color-primary"),
        };
        hint?.hidePopup();

        // The other contracts run light only. In dark, the toolbar is the
        // theme's colour and the find bar matches it (Firefox 163 moved the
        // find bar to the box colours, Bug 2075485, near-black in dark).
        const darkFb = await gBrowser.getFindBar();
        darkFb.open();
        await waitFor(
            () => !darkFb.hidden && darkFb.getBoundingClientRect().height,
        );
        const darkNav = getComputedStyle(document.getElementById("nav-bar"));
        out.darkChrome = {
            dark: darkMq.matches,
            toolbarBackground: darkNav.backgroundColor,
            toolbarColor: darkNav.color,
            themeToolbar: accentColor("--md-background-color-100"),
            findbarBackground: getComputedStyle(darkFb).backgroundColor,
            findbarColor: getComputedStyle(darkFb).color,
        };
        if (wasDark === null)
            Services.prefs.clearUserPref("ui.systemUsesDarkTheme");
        else Services.prefs.setIntPref("ui.systemUsesDarkTheme", wasDark);
        await waitFor(
            () => wasDark === null || darkMq.matches === (wasDark === 1),
        );

        // The hovered item of a menu the theme draws (a page's <select>
        // dropdown, a menulist in a panel; on macOS the only non-native
        // menus): the theme's hover background with readable text.
        const menu = document.createXULElement("menupopup");
        const item = document.createXULElement("menuitem");
        item.setAttribute("label", "Hovered item");
        menu.append(item);
        document.getElementById("mainPopupSet").append(menu);
        const menuShown = event(menu, "popupshown");
        menu.openPopup(document.getElementById("PanelUI-menu-button"));
        await menuShown;
        item.setAttribute("_moz-menuactive", "true");
        // 164+ fades the highlight in: read where it ends up.
        getComputedStyle(item).backgroundColor;
        item.getAnimations().forEach((a) => a.finish());
        const itemLabel = item.querySelector(".menu-text") || item;
        out.menuHover = {
            open: menu.state === "open",
            text: getComputedStyle(itemLabel).color,
            background: getComputedStyle(item).backgroundColor,
        };
        menu.hidePopup();
        menu.remove();

        // A page's <select> dropdown keeps the colours the page set, on the
        // <select> itself or on its options, and a plain one gets the
        // theme's. Only Windows honours page colours by default, so turn that
        // on. (Our menu rules used to clear an option's background and leave
        // its text colour: white on white.)
        const styling = "dom.forms.select.customstyling";
        Services.prefs.setBoolPref(styling, true);
        const colours =
            "background: rgb(34, 34, 34); color: rgb(255, 255, 255)";
        const selectPage = `data:text/html,${encodeURIComponent(
            `<!doctype html><title>selects</title>
            <select id="plain"><option>a<option>b</select>
            <select id="select" style="${colours}"><option>a<option>b</select>
            <select id="options"><option style="${colours}">a<option style="${colours}">b</select>`,
        )}`;
        const selectTab = gBrowser.addTab(selectPage, {
            triggeringPrincipal: system,
            skipAnimation: true,
        });
        gBrowser.selectedTab = selectTab;
        await waitFor(() => gBrowser.contentTitle === "selects", 5000);
        out.selects = {};
        for (const id of ["plain", "select", "options"]) {
            const popup = () =>
                document.getElementById("ContentSelectDropdown")?.menupopup;
            selectTab.linkedBrowser.messageManager.loadFrameScript(
                `data:,${encodeURIComponent(`{
                    const el = content.document.getElementById("${id}");
                    el.focus();
                    content.document.notifyUserGestureActivation();
                    el.showPicker();
                }`)}`,
                false,
            );
            if (!(await waitFor(() => popup()?.state === "open", 5000)))
                continue;
            const option = popup().lastElementChild;
            const read = () => {
                getComputedStyle(option).backgroundColor;
                option.getAnimations().forEach((a) => a.finish());
                const style = getComputedStyle(option);
                return { text: style.color, background: style.backgroundColor };
            };
            // the option that isn't selected, so it starts unhighlighted
            option.removeAttribute("_moz-menuactive");
            const rest = read();
            const box = getComputedStyle(
                popup().shadowRoot.querySelector("arrowscrollbox"),
            );
            option.setAttribute("_moz-menuactive", "true");
            out.selects[id] = {
                rest,
                active: read(),
                box: box.backgroundColor,
                image: box.backgroundImage,
            };
            popup().hidePopup();
            await waitFor(() => popup().state === "closed");
        }
        gBrowser.removeTab(selectTab);
        Services.prefs.clearUserPref(styling);

        // The theme's tab tooltip (hover previews off) keeps a background
        // under userChrome.theme-default, where --arrowpanel-* is unset.
        await setPref("userChrome.theme-default");
        const previewMq = matchMedia(
            '-moz-pref("browser.tabs.hoverPreview.enabled")',
        );
        Services.prefs.setBoolPref("browser.tabs.hoverPreview.enabled", false);
        await waitFor(() => !previewMq.matches);
        const tipTab = gBrowser.selectedTab;
        InspectorUtils.addPseudoClassLock(tipTab, ":hover");
        const tip = getComputedStyle(tipTab, "::after");
        out.tabTooltip = {
            themeDefault: matchMedia('-moz-pref("userChrome.theme-default")')
                .matches,
            display: tip.display,
            text: tip.color,
            background: tip.backgroundColor,
        };
        InspectorUtils.removePseudoClassLock(tipTab, ":hover");
        Services.prefs.clearUserPref("browser.tabs.hoverPreview.enabled");
        await clearPref("userChrome.theme-default");
        done(out);
    })().catch((e) => done({ error: String(e) }));
}

async function probe({
    binary,
    nova,
    profileDir,
    headless,
    lwt,
    features,
    themed,
}) {
    const options = new firefox.Options();
    options.addArguments("-no-remote", "-new-instance");
    if (headless) options.addArguments("-headless");
    options.setBinary(binary);
    options.setProfile(profileDir);
    options.setPreference("marionette.allow-system-access", true);
    options.setPreference("remote.allow-system-access", true);
    options.setPreference("devtools.chrome.enabled", true);
    // Skip onboarding / the 158+ pre-onboarding Terms-of-Use splash so it can't
    // block the headless probe.
    options.setPreference("browser.aboutwelcome.enabled", false);
    options.setPreference("browser.preonboarding.enabled", false);
    options.setPreference("termsofuse.bypassNotification", true);
    options.setPreference("browser.nova.enabled", nova);
    options.setPreference(
        "browser.newtabpage.activity-stream.nova.enabled",
        nova,
    );
    const service = new firefox.ServiceBuilder().addArguments(
        "--allow-system-access",
    );
    const driver = await new Builder()
        .forBrowser("firefox")
        .setFirefoxOptions(options)
        .setFirefoxService(service)
        .build();
    try {
        await driver.setContext("chrome");
        if (lwt) {
            // Enable a built-in lightweight theme (same approach as the
            // screenshot harness), then wait for the window to pick it up.
            const res = await driver.executeAsyncScript((id, done) => {
                const { AddonManager } = ChromeUtils.importESModule(
                    "resource://gre/modules/AddonManager.sys.mjs",
                );
                AddonManager.getAddonByID(id)
                    .then((addon) => (addon ? addon.enable() : "missing"))
                    .then(
                        (r) => {
                            const t0 = Date.now();
                            const wait = () =>
                                document.documentElement.hasAttribute(
                                    "lwtheme",
                                ) || Date.now() - t0 > 3000
                                    ? done(r === "missing" ? r : "ok")
                                    : setTimeout(wait, 100);
                            wait();
                        },
                        (e) => done(String(e)),
                    );
            }, lwt);
            if (res !== "ok") console.error(`  lwt ${lwt}: ${res}`);
        }
        await new Promise((r) => setTimeout(r, 600)); // let chrome settle
        if (themed) {
            const sheet = await driver.executeScript(themeSheetScript);
            if (!sheet.loaded) return { themeMissing: sheet };
        }
        const p = await driver.executeScript(probeScript);
        if (features) {
            await driver.manage().setTimeouts({ script: 60000 });
            p.features = await driver.executeAsyncScript(
                featureProbeScript,
                TESTBED_URL,
            );
        }
        return p;
    } finally {
        await driver.quit().catch(() => {});
    }
}

// What I'm calling "contracts", for lack of a better term.
// Each returns { pass, got } given (scenario, probe).
// `channels` (optional) restricts a check to specific channels.
function contractsFor(scenarioId, p) {
    const c = [];
    const add = (name, pass, got) => c.push({ name, pass: !!pass, got });

    if (scenarioId === "themed" || scenarioId === "themed-proton") {
        // The scenario really ran with the Nova state it claims.
        const wantNova = scenarioId === "themed";
        add(wantNova ? "nova-on" : "nova-off", p.nova === wantNova, p.nova);
        // Markup the theme targets still exists.
        for (const k of Object.keys(p.exists))
            add(`exists:${k}`, p.exists[k], p.exists[k]);
        // The URL-bar row must be an opaque light surface -- NOT Firefox's
        // translucent lwtheme default (rgba(255,255,255,0.4)) that reads as grey.
        const nav = parseColor(p.bg.navbar);
        add("navbar-opaque-light", opaqueWhite(nav), p.bg.navbar);
        const pt = parseColor(p.bg.personalToolbar);
        add("bookmarks-opaque-light", opaqueWhite(pt), p.bg.personalToolbar);
        // Toolbox is tinted (default, ui-white-toolbox off): must NOT be white,
        // so the pref A/B below is meaningful.
        const tb = parseColor(p.bg.toolbox);
        add("toolbox-not-white-by-default", !opaqueWhite(tb), p.bg.toolbox);
        // The theme's 38px nav bar (34px pill + 2px above and below), which
        // Firefox 157 would otherwise make 42px.
        add(
            "navbar-height-38",
            p.navbarHeight !== null && Math.abs(p.navbarHeight - 38) <= 1,
            p.navbarHeight,
        );
        // The theme draws the reload and account icons at 20px in the 28px
        // button, and the account icon is its own, not Firefox's avatar.
        // 163 moved the picture into .toolbarbutton-icon-image (Bug 2084655),
        // which shrank both to 16px and dropped the account icon.
        const ti = p.toolbarIcons || {};
        add(
            "toolbar-icons-sized",
            ti.reload === "20x20" && ti.account === "20x20",
            `reload ${ti.reload}, account ${ti.account}`,
        );
        add(
            "account-icon-themed",
            /\/icons\/account\.svg"\)$/.test(ti.accountImage || ""),
            ti.accountImage,
        );
        // Menu icons at 16px, though the theme's SVGs are 24px (163 drew them
        // at 24px in a 16px box).
        add("menu-icon-16px", p.menuIcon === "16x16", p.menuIcon);
        // The bookmark save animation hides the star and plays a masked
        // sweep, so the mask is the theme's star, not Firefox's.
        if (p.starAnimationMask !== null)
            add(
                "star-animation-theme-shape",
                /\/icons\/star\.svg"\)$/.test(p.starAnimationMask || ""),
                p.starAnimationMask,
            );
        // The theme's no-favicon globe is for tab rows only, not group rows.
        const gr = p.groupRowIcon || {};
        add(
            "group-row-keeps-chicklet",
            /tab-group-chicklet\.svg"\)$/.test(gr.image || "") &&
                gr.fill === "rgb(1, 2, 3)",
            `${gr.image} fill ${gr.fill}`,
        );
        // The theme's 220px menu min-width (Windows, Linux) stretched the
        // selection actions strip and squared its pill corners.
        if (p.selectionPanel)
            add(
                "selection-panel-own-size",
                p.selectionPanel.minWidth !== "220px" &&
                    p.selectionPanel.radius !== "12px",
                `min-width ${p.selectionPanel.minWidth}, radius ${p.selectionPanel.radius}`,
            );
        // The search-mode switcher is transparent, as the theme intends.
        const sb = parseColor(p.switcherBackground);
        add(
            "searchmode-switcher-transparent",
            p.switcherBackground === "transparent" || (!!sb && sb.a === 0),
            p.switcherBackground,
        );
        // The tab strip keeps the theme's own colour, not the 40% accent tint.
        add("scheme-light", p.scheme === "light", p.scheme);
        // The open bar is one surface: both halves use the theme colour (via
        // --urlbar-background-color-focus) and the same shadow, and the blur
        // fits the joint-background seam (< 24px overlap).
        const u = p.urlbar || {};
        add(
            "urlbar-halves-themed",
            sameColor(parseColor(u.viewBackground), parseColor(u.openColor)) &&
                sameColor(parseColor(u.topBackground), parseColor(u.openColor)),
            `top ${u.topBackground}, results ${u.viewBackground} (want ${u.openColor})`,
        );
        add(
            "urlbar-halves-same-shadow",
            !!u.viewShadow && u.topShadow === u.viewShadow,
            `top ${u.topShadow} | results ${u.viewShadow}`,
        );
        add(
            "urlbar-closing-keeps-shadow",
            !!u.viewShadow && u.closingTopShadow === u.viewShadow,
            `top ${u.closingTopShadow} | results ${u.viewShadow}`,
        );
        const blurs = [
            ...String(u.viewShadow).matchAll(
                /(-?[\d.]+)px\s+(-?[\d.]+)px\s+([\d.]+)px/g,
            ),
        ].map((m) => +m[3]);
        add(
            "urlbar-shadow-fits-seam",
            blurs.length > 0 && blurs.every((b) => b < 24),
            u.viewShadow,
        );
        // The about: brand chip ("Nightly"/"Firefox") has a visible fill.
        const chip = parseColor(u.chipBackground);
        add("urlbar-chip-filled", !!chip && chip.a > 0, u.chipBackground);
        const tint = parseColor(p.accentTint);
        add("accent-tint-resolves", !!tint, p.accentTint);
        for (const [k, val] of [
            ["toolbox", p.bg.toolbox],
            ["tabsToolbar", p.bg.tabsToolbar],
        ])
            add(
                `tabstrip-not-accent-tinted:${k}`,
                tint && !sameColor(parseColor(val), tint),
                `${val} (tint ${p.accentTint})`,
            );
    }

    if (scenarioId === "themed" || scenarioId === "themed-proton") {
        const f = p.features || {};
        add("feature-probe", !f.error, f.error);
        // A click into the address bar opens the results without moving the
        // URL text: the Trust Panel chip stays shown (issue #15).
        const uc = f.urlbarClick || {};
        add(
            "urlbar-click-opens-results",
            uc.open === true,
            `open ${uc.open}, focused ${uc.focused}, view ${uc.viewOpen}, rows ${uc.rows}, top sites ${uc.topSites}`,
        );
        add(
            "urlbar-click-text-still",
            typeof uc.shift === "number" &&
                Math.abs(uc.shift) < 1 &&
                uc.trustClosed !== "none" &&
                uc.trustOpen !== "none",
            `shift ${uc.shift}px, chip ${uc.trustClosed} -> ${uc.trustOpen}`,
        );
        // The URL text stays at the same height at rest, focused, and with
        // the results open from a click or from typing.
        const ty = f.urlbarTextY || {};
        const tys = [ty.rest, ty.focused, ty.clickOpen, ty.typedOpen];
        add(
            "urlbar-text-vertical-still",
            ty.typedIsOpen === true &&
                tys.every((y) => typeof y === "number") &&
                Math.max(...tys) - Math.min(...tys) <= 0.5,
            `rest ${ty.rest}, focused ${ty.focused}, click-open ${ty.clickOpen}, typed-open ${ty.typedOpen}`,
        );
        // A XUL dialog's buttons stay Firefox's own, without the theme's
        // button padding (8px 16px).
        const dlg = f.dialogButtons || {};
        const themedButton = (b) =>
            !b || (b.paddingBlock === "8px" && b.paddingInline === "16px");
        add(
            "dialog-buttons-native",
            !themedButton(dlg.accept) && !themedButton(dlg.cancel),
            JSON.stringify(dlg),
        );
        // The form autocomplete popup's selected row: the fill is on the
        // rounded inner element, and the dimmed second line follows the
        // text on it.
        const ac = f.autocompleteRow || {};
        const acSel = ac.selected || {};
        add(
            "autocomplete-selected-row-rounded",
            parseColor(acSel.row)?.a === 0 && parseColor(acSel.inner)?.a > 0,
            `row ${acSel.row}, inner ${acSel.inner}`,
        );
        add(
            "autocomplete-selected-row-second-line",
            !!acSel.dimmed && acSel.dimmed !== ac.rest?.dimmed,
            `selected ${acSel.dimmed} on ${acSel.inner}, rest ${ac.rest?.dimmed}`,
        );
        // A <button> used as a panel row keeps the row's look, not the
        // theme's outlined button with its 16px side padding. Windows and
        // Linux give a bare XUL button a border of their own, so only the
        // padding is compared.
        const sb = f.subviewButton || {};
        add(
            "panel-row-button-not-outlined",
            !!sb.padding && sb.padding !== "16px",
            `padding ${sb.padding}`,
        );
        // Every icon row in the account panel has the same gap before its
        // label.
        const ar = f.accountRowIcon || {};
        add(
            "account-panel-rows-aligned",
            !!ar.gutter && ar.gap === ar.gutter,
            `icon gap ${ar.gap}, gutter ${ar.gutter}`,
        );
        // A Settings dialog uses the theme's accent, not Firefox's.
        const sd = f.settingsDialog || {};
        add(
            "settings-dialog-accent",
            !!sd.palette && sd.accent === sd.palette,
            `accent ${sd.accent}, theme ${sd.palette}`,
        );
        // Under Nova the app menu's update banner is tinted with the theme's
        // accent and its icon is the accent. Without Nova Firefox draws a
        // plain grey banner.
        if (p.nova) {
            const ub = f.updateBanner || {};
            add(
                "app-menu-update-banner-accent",
                !!ub.background &&
                    ub.background === ub.wantBackground &&
                    ub.icon === ub.accent,
                `background ${ub.background} (want ${ub.wantBackground}), icon ${ub.icon} (accent ${ub.accent})`,
            );
        }
        // No row of the app menu's main view has an empty icon box (163 adds
        // Report Broken Site there, Bug 2091207).
        const ai = f.appMenuIcons;
        if (ai) {
            add(
                "app-menu-rows-have-icons",
                ai.rows > 0 && ai.iconless.length === 0,
                `${ai.rows} rows, without an icon: ${ai.iconless.join(", ") || "none"}`,
            );
        }
        // userChrome.ui-no-animation also stops Firefox's fade between a
        // panel's views, where Firefox has one (163+), and the panel still
        // lands on the new view.
        const nd = f.noAnimationDrill;
        if (nd) {
            add(
                "pref:no-animation-panel-views",
                nd.pref === "1ms" &&
                    nd.default !== "1ms" &&
                    nd.settled === true &&
                    nd.opacity === "1",
                `duration ${nd.default} -> ${nd.pref}, settled ${nd.settled}, opacity ${nd.opacity}`,
            );
        }
        // about:privatebrowsing is always dark, whatever the palette.
        const page = f.privatePage;
        const over = (top, bottom) => {
            const [t, b] = [parseColor(top), parseColor(bottom)];
            if (!t || !b) return null;
            const mix = (x, y) => Math.round(x * t.a + y * (1 - t.a));
            const out = {
                r: mix(t.r, b.r),
                g: mix(t.g, b.g),
                b: mix(t.b, b.b),
            };
            return `rgb(${out.r}, ${out.g}, ${out.b})`;
        };
        const ppCard = over(page?.info, page?.canvas);
        const ppRatio = (fg) =>
            contrast(parseColor(over(fg, ppCard)), parseColor(ppCard));
        add(
            "private-page-info-contrast",
            !!page?.ready &&
                ppRatio(page.infoText) >= 4.5 &&
                ppRatio(page.link) >= 4.5,
            `text ${ppRatio(page?.infoText)?.toFixed(2)}:1, link ${ppRatio(page?.link)?.toFixed(2)}:1, card ${page?.info} on ${page?.canvas}`,
        );
        if (page?.inPage) {
            add(
                "private-page-searchbar-themed",
                sameColor(parseColor(page.bar), parseColor(page.themeInput)) &&
                    contrast(parseColor(page.barText), parseColor(page.bar)) >=
                        4.5,
                `bar ${page.bar} (want ${page.themeInput}), text ${page.barText}`,
            );
        }
        const nm = f.noAnimationMotion;
        if (nm) {
            // At most 1ms, where Firefox waits for a transitionend. A token
            // the build doesn't have reads as "".
            const still = (v) =>
                !v || parseFloat(v) * (v.endsWith("ms") ? 1 : 1000) <= 1;
            const moving = Object.keys(nm.pref).filter(
                (k) => !still(nm.pref[k]),
            );
            add(
                "pref:no-animation-motion",
                !still(nm.default["panel-motion-duration-enter"]) &&
                    !still(nm.default["sidebar-motion-duration-enter"]) &&
                    moving.length === 0,
                `still moving: ${moving.map((k) => `${k} ${nm.pref[k]}`).join(", ") || "none"}, default ${JSON.stringify(nm.default)}`,
            );
        }
        const npm = f.noAnimationPageMenus;
        if (npm) {
            const stopped = (v) => parseFloat(v) === 0;
            add(
                "pref:no-animation-page-menus",
                Object.values(npm.default).every((v) => v && !stopped(v)) &&
                    Object.values(npm.pref).every(stopped),
                `default ${JSON.stringify(npm.default)}, pref ${JSON.stringify(npm.pref)}`,
            );
        }
        // userChrome.ui-no-urlbar-overhang keeps the open surface flush with
        // the bar. Nova grows it by 8px by default (fork #19).
        const oh = f.urlbarOverhang || {};
        const flush = (o) =>
            !!o && [o.left, o.top, o.right].every((v) => Math.abs(v) < 0.5);
        add(
            "urlbar-overhang-pref-flush",
            oh.open === true &&
                flush(oh.pref) &&
                oh.pref.rowInset >= 0 &&
                (scenarioId !== "themed" || oh.default?.left > 0),
            `default ${JSON.stringify(oh.default)}, pref ${JSON.stringify(oh.pref)}`,
        );
        // The selected result's text is readable on the theme's highlight.
        const sr = f.urlbarSelectedRow || {};
        const srContrast = contrast(
            parseColor(sr.text),
            parseColor(sr.background),
        );
        add(
            "urlbar-selected-row-contrast",
            srContrast >= 4.5,
            `${sr.text} on ${sr.background}, ${srContrast?.toFixed(2)}:1`,
        );
        // The find bar clips both axes, so it never shows a scrollbar, and the
        // top-right bar fits a 700px window (issue #8).
        add(
            "findbar-overflow-hidden",
            f.findbar?.overflow === "hidden",
            f.findbar?.overflow,
        );
        // Nova's find bar is the toolbar's colour. Firefox 163 (Bug 2075485)
        // moved it to the box colours, which the theme doesn't map. With Nova
        // off the theme's material bar draws its own colours.
        if (p.nova) {
            const fbc = f.findbar || {};
            add(
                "findbar-matches-toolbar",
                !!fbc.background &&
                    fbc.background === fbc.toolbarBackground &&
                    fbc.color === fbc.toolbarColor,
                `findbar ${fbc.background} / ${fbc.color}, toolbar ${fbc.toolbarBackground} / ${fbc.toolbarColor}`,
            );
            const dc = f.darkChrome || {};
            add(
                "dark:toolbar-is-theme-colour",
                dc.dark === true &&
                    !!dc.toolbarBackground &&
                    dc.toolbarBackground === dc.themeToolbar,
                `dark ${dc.dark}, toolbar ${dc.toolbarBackground}, theme ${dc.themeToolbar}`,
            );
            add(
                "dark:findbar-matches-toolbar",
                dc.dark === true &&
                    !!dc.findbarBackground &&
                    dc.findbarBackground === dc.toolbarBackground &&
                    dc.findbarColor === dc.toolbarColor,
                `findbar ${dc.findbarBackground} / ${dc.findbarColor}, toolbar ${dc.toolbarBackground} / ${dc.toolbarColor}`,
            );
        }
        const it = f.inactiveTabText || {};
        add(
            "inactive-tab-text-colour",
            !!it.tab && it.content === it.tab,
            `tab ${it.tab}, label ${it.content}`,
        );
        // The material find bar and the pre-Nova details under Nova (162 locks
        // it, Bug 2082898). With Nova off Firefox and the theme already draw
        // them, so only the Nova scenario checks the prefs make a difference.
        if (p.nova) {
            const mf = f.materialFindbar || {};
            add(
                "pref:material-findbar",
                mf.default?.chip === "0px" &&
                    mf.pref?.radius === "8px" &&
                    mf.pref?.chip !== "0px",
                `default ${JSON.stringify(mf.default)}, pref ${JSON.stringify(mf.pref)}`,
            );
            const pn = f.preNovaLook || {};
            const pnPref = pn.pref || {};
            add(
                "pref:pre-nova-look",
                pn.default?.separator !== pnPref.separator &&
                    pnPref.separator?.startsWith('"\\2014"') &&
                    pnPref.noteRadius === "4px" &&
                    pnPref.noteStripe === "2px" &&
                    pnPref.noteShadow !== "none" &&
                    pnPref.sidebarRadius === "8px" &&
                    parseColor(pnPref.sidebarBoxBackground)?.a === 0 &&
                    Math.abs(pnPref.noteIconOffset) <= 1 &&
                    (pnPref.lwtheme || pnPref.frameImage === "none") &&
                    pnPref.switcherHeight === pnPref.switcherHeightProton,
                `default ${JSON.stringify(pn.default)}, pref ${JSON.stringify(pnPref)}`,
            );
            // Both bars are painted cards, alike, and the first keeps its 4px
            // top margin.
            add(
                "pref:pre-nova-window-bar",
                parseColor(pnPref.windowNoteBackground)?.a > 0 &&
                    pnPref.windowNoteBackground === pnPref.noteBackground &&
                    pnPref.windowNoteMargin === "4px",
                `window ${pnPref.windowNoteBackground} ${pnPref.windowNoteMargin}, tab ${pnPref.noteBackground}`,
            );
            // A notification bar's secondary button is filled and has no
            // outline, as without Nova. By default it is an outlined button.
            const pb = pn.button || {};
            add(
                "pref:pre-nova-notification-button",
                parseColor(pb.background)?.a > 0 &&
                    parseColor(pb.border)?.a === 0 &&
                    parseColor(pn.buttonDefault?.background)?.a === 0,
                `default ${JSON.stringify(pn.buttonDefault)}, pref ${JSON.stringify(pb)}`,
            );
            // Close buttons with 8px corners, and the notification bar's
            // other icon colours changed along with the information one.
            add(
                "pref:pre-nova-notification-icons",
                pn.pref?.noteClose === "8px" &&
                    pn.pref.noteIcons.every(
                        (c, i) => c && c !== pn.default.noteIcons[i],
                    ),
                `default ${pn.default?.noteClose} ${pn.default?.noteIcons}, pref ${pn.pref?.noteClose} ${pn.pref?.noteIcons}`,
            );
            // The form autocomplete popup has the other panels' corners: 8px
            // on macOS, the theme's 12px menu radius on Windows and Linux.
            add(
                "pref:pre-nova-autocomplete-radius",
                pn.autocompleteRadius === (pn.macos ? "8px" : "12px"),
                `${pn.autocompleteRadius} (macOS ${pn.macos})`,
            );
            // The sidebar's search field: Proton's 8px corners, and moved down
            // only in the 162 panel, where Nova halves the top padding. The
            // older 160/161 sidebar has no such padding to restore.
            const ss = pn.search || {};
            const sd = pn.searchDefault || {};
            add(
                "pref:pre-nova-sidebar-search",
                ss.radius === "8px" &&
                    ss.border !== sd.border &&
                    (ss.panel ? ss.top > sd.top : ss.top === sd.top),
                `default ${JSON.stringify(sd)}, pref ${JSON.stringify(ss)}`,
            );
        }
        // The material find bar's ticked options stand out without the
        // theme's own colours.
        const ft = f.findbarTicked || {};
        add(
            "theme-default:findbar-ticked-option",
            opaque(parseColor(ft.on?.background)) &&
                ft.on.background !== ft.off?.background &&
                contrast(
                    parseColor(ft.on.text),
                    parseColor(ft.on.background),
                ) >= 4.5,
            `ticked ${ft.on?.text} on ${ft.on?.background}, unticked on ${ft.off?.background}`,
        );
        // The top-right find bar stays clear of DevTools docked to the right.
        const fd = f.findbarDevTools || {};
        add(
            "findbar-top-right-clears-devtools",
            fd.toolbox === 400 && fd.right <= fd.page,
            `bar ends at ${fd.right}, page at ${fd.page}, toolbox ${fd.toolbox}px`,
        );
        // The update banner's pulse is centred on its icon.
        const rb = f.restartBanner || {};
        add(
            "update-banner-pulse-centred",
            rb.open && rb.icon.every((v, i) => Math.abs(v - rb.ring[i]) <= 1),
            `icon ${rb.icon}, ring ${rb.ring}`,
        );
        // The pre-Nova panels: 8px previews on macOS, the theme's 12px menu
        // radius on Windows and Linux.
        const npl = f.preNovaPanels || {};
        if (p.nova)
            add(
                "pref:pre-nova-panels",
                npl.default?.pulse === "block" &&
                    npl.pref?.pulse === "none" &&
                    npl.pref.label !== "none" &&
                    npl.pref.button === "8px" &&
                    npl.pref.preview === (npl.macos ? "8px" : "12px"),
                `default ${JSON.stringify(npl.default)}, pref ${JSON.stringify(npl.pref)}`,
            );
        if (p.nova)
            add(
                "pref:pre-nova-app-menu",
                parseColor(npl.default?.fullscreen)?.a === 0 &&
                    parseColor(npl.pref?.fullscreen)?.a > 0 &&
                    npl.pref.signInCard === "8px" &&
                    npl.pref.badge !== npl.default.badge,
                `default ${JSON.stringify(npl.default)}, pref ${JSON.stringify(npl.pref)}`,
            );
        const nps = f.preNovaSwatch || {};
        if (p.nova)
            add(
                "pref:pre-nova-group-swatches",
                nps.pref === "16px 4px" && nps.default !== nps.pref,
                `default ${nps.default}, pref ${nps.pref}`,
            );
        const tr = f.findbarTopRight || {};
        add(
            "findbar-top-right-fits",
            tr.position === "absolute" &&
                tr.overflow === "hidden" &&
                tr.left >= 0 &&
                tr.right <= tr.windowWidth,
            `${tr.position}, ${tr.overflow}, ${tr.left}..${tr.right} of ${tr.windowWidth}`,
        );
        // A split view keeps the tab strip height and gives the wrapper a
        // tab's height (issue #6).
        const sv = f.splitView || {};
        add(
            "split-view-keeps-strip",
            sv.stripAfter !== null &&
                Math.abs(sv.stripAfter - sv.stripBefore) <= 1 &&
                Math.abs(sv.wrapper - sv.tab) <= 1,
            `strip ${sv.stripBefore} -> ${sv.stripAfter}, wrapper ${sv.wrapper} vs tab ${sv.tab}`,
        );
        // Tab groups: line under unselected tabs, a chip-sized label, and
        // collapsed tabs clipped (issue #16, edelvarden/material-fox-updated#129).
        const tg = f.tabGroup || {};
        // Nova off resolves the line colour to oklch(), which parseColor leaves
        // symbolic; any colour that is not transparent counts.
        const line = parseColor(tg.line);
        add(
            "tab-group-line-visible",
            !!tg.line &&
                tg.line !== "transparent" &&
                (line ? line.a > 0 : true),
            tg.line,
        );
        add(
            "tab-group-label-chip",
            tg.label !== null && tg.label <= 24,
            tg.label,
        );
        add(
            "tab-group-collapsed-clipped",
            tg.collapsedOverflow === "clip",
            tg.collapsedOverflow,
        );
        add(
            "tab-group-label-line-over-corners",
            Number(tg.labelLineZ) > Number(tg.selectedBackgroundZ),
            `label line z ${tg.labelLineZ}, selected tab z ${tg.selectedBackgroundZ}`,
        );
        add(
            "tab-group-collapsed-line-hidden",
            tg.collapsedLine === "none",
            tg.collapsedLine,
        );
        // Selected container tab: no outline in the container colour (161).
        const ct = f.containerTab || {};
        const ctColor = parseColor(ct.color);
        add(
            "container-tab-no-outline",
            ct.style === "none" || (ctColor !== null && ctColor.a === 0),
            ct.outline,
        );
        // userChrome.ui-high-contrast-text (Firefox 161, Bug 2083711).
        const hc = f.highContrastText || {};
        add(
            "high-contrast-text-pref",
            !!hc.rest &&
                hc.contrastOff === hc.rest &&
                hc.contrastOn !== hc.rest,
            `rest ${hc.rest}, contrast ${hc.contrastOff}, contrast + pref ${hc.contrastOn || "(unset)"}`,
        );
        // Downloads info badge in the theme accent (161).
        const db = f.downloadsInfoBadge || {};
        add(
            "downloads-info-badge-accent",
            sameColor(parseColor(db.fill), parseColor(db.accent)),
            `fill ${db.fill}, accent ${db.accent}`,
        );
        // Notification bar buttons: 4px, accent fill, accent hover (moz-button
        // on 162, Bug 2005078; the hover is checked only there).
        const nb = f.notificationButton || {};
        const nbAccent = parseColor(nb.accent);
        const nbHover = parseColor(nb.hover);
        add(
            "notification-button-theme",
            nb.radius === "4px" &&
                sameColor(parseColor(nb.bg), nbAccent) &&
                (nb.tag !== "moz-button" ||
                    (!!nbHover && sameColor({ ...nbHover, a: 1 }, nbAccent))),
            `${nb.tag}: radius ${nb.radius}, bg ${nb.bg}, hover ${nb.hover}, accent ${nb.accent}`,
        );
        // Secondary buttons keep the theme's outline, a 41% tint of their own
        // text colour. Firefox dropped the variable it came from (Bug 1988865),
        // which left the full text colour or Nova's accent.
        const nbBorder = parseColor(nb.secondaryBorder);
        add(
            "secondary-button-border",
            !!nbBorder && nbBorder.a > 0.2 && nbBorder.a < 0.6,
            `${nb.tag}: border ${nb.secondaryBorder}`,
        );
        // The notification bar's info icon is the accent under Nova, not
        // Nova's violet.
        if (p.nova) {
            add(
                "notification-info-icon-accent",
                sameColor(parseColor(nb.infoIcon), nbAccent),
                `fill ${nb.infoIcon}, accent ${nb.accent}`,
            );
        }
        // Opt-in pinned-tab prefs (issue #16).
        const pp = f.pinnedPrefs || {};
        add(
            "pref:no-tab-title-changed-dot",
            !!pp.dotDefault && pp.dotDefault !== "none" && pp.dot === "none",
            `${String(pp.dotDefault).slice(0, 24)} -> ${pp.dot}`,
        );
        add("pref:no-pinned-tab-mute-click", pp.overlay === "none", pp.overlay);
        // The gap after the last pinned tab is the gap between other tabs,
        // and the first tab keeps its start margin without pinned tabs
        // (fork #21).
        const pg = f.pinnedGap || {};
        add(
            "pinned-tabs-gap-matches",
            pg.firstMarginNoPinned === 8 &&
                typeof pg.afterPinned === "number" &&
                Math.abs(pg.afterPinned - pg.between) <= 1,
            `no pinned: first margin ${pg.firstMarginNoPinned}, after pinned ${pg.afterPinned} vs between ${pg.between}`,
        );
        add(
            "pref:no-tab-audio-background-ring",
            pp.ringDefault?.any === true && pp.ring?.any === false,
            `default ${JSON.stringify(pp.ringDefault)}, pref ${JSON.stringify(pp.ring)}`,
        );
        // macOS only: background tab labels keep the pre-160 0.7 by default
        // (Firefox 160 made it 0.6), full strength with the pref, and pinned
        // favicons stay at 1 (Firefox 160 fades them to 0.8).
        const td = f.tabDimming;
        if (td?.platform === "macosx") {
            add(
                "pref:no-tab-dimming",
                td.default.label === "0.7" &&
                    td.default.pinnedIcon === "1" &&
                    td.pref.label === "1" &&
                    td.pref.pinnedIcon === "1",
                `default ${JSON.stringify(td.default)}, pref ${JSON.stringify(td.pref)}`,
            );
        }
        // Panel padding (issue #17 and #2).
        const pad = p.panelPadding || {};
        add(
            "panel:bookmark-editor-padded",
            pad.editBookmark > 0,
            pad.editBookmark,
        );
        add(
            "panel:notification-single-padding",
            !!pad.notification && !/\s/.test(pad.notification),
            pad.notification,
        );
        add(
            "panel:menu-padding-pair",
            !pad.menuThemed || pad.menu === "8px 0",
            pad.menu,
        );
        // Opt-in history badge pref (issue #18).
        const hb = f.historyBadge || {};
        add(
            "pref:no-urlbar-history-badge",
            // The badge is Nova-only; Proton has no mask to remove.
            (!p.nova || (!!hb.maskDefault && hb.maskDefault !== "none")) &&
                hb.mask === "none" &&
                hb.badge === "none",
            `${String(hb.maskDefault).slice(0, 28)} -> ${hb.mask}, badge ${hb.badge}`,
        );
        // The row whose result menu is open is filled like a selected row.
        const mt = f.menuTriggerRow || {};
        add(
            "urlbar-menu-trigger-row-fill",
            !!mt.trigger &&
                mt.trigger === mt.selected &&
                mt.rest !== mt.selected,
            `trigger ${mt.trigger}, selected ${mt.selected}, rest ${mt.rest}`,
        );
    }

    if (scenarioId === "themed" || scenarioId === "themed-proton") {
        // Opt-in Chromium tab hover timing (edelvarden/material-fox-updated#147).
        const th = (p.features || {}).tabHover || {};
        add(
            "tab-hover-chromium-timing",
            th.hovered &&
                th.default !== "0.3s" &&
                th.rest === "0.3s" &&
                th.hover === "0.1s",
            `default ${th.default}, pref ${th.rest} -> hover ${th.hover} (hovered ${th.hovered})`,
        );
    }

    if (scenarioId === "themed" || scenarioId === "themed-proton") {
        // Opt-in themed Firefox pages (edelvarden/material-fox-updated#124).
        const tp = (p.features || {}).themedPages || {};
        add(
            "themed-pages-pref",
            !!tp.palette && tp.default !== tp.palette && tp.pref === tp.palette,
            `canvas ${tp.default} -> ${tp.pref} (palette ${tp.palette})`,
        );
    }

    if (
        scenarioId === "themed" ||
        scenarioId === "themed-proton" ||
        scenarioId === "chrome-refresh"
    ) {
        // With the List all tabs button moved before the tabs, Firefox's
        // divider before the tabs stays off, and under ui-chrome-refresh on
        // Windows/Linux (which orders the strip) the tabs start where they do
        // by default (fork #21).
        const ts = (p.features || {}).tabStripStart || {};
        const ordered =
            scenarioId === "chrome-refresh" && ts.platform !== "macosx";
        add(
            "tab-strip-start-button-first",
            !!ts.first &&
                (ts.first.separator === "none" ||
                    ts.first.separatorDisplay === "none") &&
                (!ordered || ts.first.firstTab === ts.default.firstTab),
            `first tab ${ts.default?.firstTab} -> ${ts.first?.firstTab}, divider ${ts.first?.separator}/${ts.first?.separatorDisplay}`,
        );
    }

    if (scenarioId === "themed" || scenarioId === "themed-proton") {
        // Opt-in tab counter (edelvarden/material-fox-updated#86).
        const tc = (p.features || {}).tabCounter || {};
        add(
            "tab-counter-pref",
            tc.default?.icon === "1" &&
                !String(tc.default?.content).includes("counter(") &&
                String(tc.pref?.content).includes("counter(mfox-tabs") &&
                tc.pref?.icon === "0",
            `default ${tc.default?.content} icon ${tc.default?.icon}, pref ${tc.pref?.content} icon ${tc.pref?.icon}`,
        );
        // The drawn number matches the open tabs wherever the button sits,
        // and only one copy shows (fork #21).
        const want = String(tc.tabs);
        add(
            "tab-counter-counts-tabs",
            tc.drawnDefault?.button === want &&
                tc.drawnDefault?.strip === null &&
                tc.drawnFirst?.button === null &&
                tc.drawnFirst?.strip === want,
            `${want} tabs: default button ${tc.drawnDefault?.button} strip ${tc.drawnDefault?.strip}, button first: button ${tc.drawnFirst?.button} strip ${tc.drawnFirst?.strip}`,
        );
    }

    if (scenarioId === "themed" || scenarioId === "themed-proton") {
        // Opt-in inactive titlebar colour (edelvarden/material-fox-updated#140).
        const it = (p.features || {}).inactiveTitlebar || {};
        add(
            "inactive-titlebar-pref-keeps-colour",
            it.inactive && it.default !== it.active && it.pref === it.active,
            `active ${it.active}, inactive ${it.default} -> pref ${it.pref}`,
        );
        // Firefox only fades the strip with tabs in the titlebar.
        if (it.customTitlebar)
            add(
                "inactive-titlebar-pref-keeps-opacity",
                it.inactive &&
                    Number(it.opacityDefault) < 1 &&
                    it.opacityPref === "1",
                `tab strip opacity inactive ${it.opacityDefault} -> pref ${it.opacityPref}`,
            );
        // Windows and Linux: macOS fades every toolbar button itself.
        if (it.customTitlebar && it.platform !== "macosx")
            add(
                "inactive-titlebar-pref-dims-new-tab",
                it.inactive &&
                    it.opacityPref === "1" &&
                    Number(it.newTabOpacityPref) < 1,
                `new tab button opacity ${it.newTabOpacityPref} (strip ${it.opacityPref})`,
            );
    }

    // Menus (Windows/Linux only, the probe skips them on macOS): one text
    // column and one row height per popup, one icon per nav item, and the
    // icons pref uses Firefox's gutter instead of adding its own
    // (edelvarden/material-fox-updated#150, #145, #135).
    const drop = (p.features || {}).bookmarksDropIndicator;
    if (drop) {
        add(
            "bookmarks-drop-indicator-origin",
            Math.abs(drop.holderLeft - drop.itemsLeft) < 1,
            `holder ${drop.holderLeft}, items ${drop.itemsLeft}`,
        );
    }
    const libMenu = (p.features || {}).libraryMenu;
    if (
        (scenarioId === "themed" || scenarioId === "themed-proton") &&
        libMenu
    ) {
        add(
            "library-menu-background",
            parseColor(libMenu.background)?.a === 1,
            JSON.stringify(libMenu),
        );
    }
    const menus = (p.features || {}).menus;
    if ((scenarioId === "themed" || scenarioId === "themed-proton") && menus) {
        const textX = (m) => [
            ...new Set(m.rows.map((r) => r.textX).filter((x) => x !== null)),
        ];
        const heights = (m) => [...new Set(m.rows.map((r) => r.h))];
        // Rows off the popup's most common height, so a failure names them.
        const oddRows = (m) => {
            const count = {};
            for (const r of m.rows) count[r.h] = (count[r.h] || 0) + 1;
            const common = Object.keys(count).sort(
                (a, b) => count[b] - count[a],
            )[0];
            return m.rows
                .filter((r) => String(r.h) !== common)
                .map((r) => `${r.id || "?"}=${r.h}`);
        };
        for (const [name, m] of Object.entries(menus)) {
            const odd = oddRows(m);
            add(
                `menu-${name}-aligned`,
                m.rows.length > 0 &&
                    textX(m).length === 1 &&
                    heights(m).length === 1,
                `${m.rows.length} rows, text x ${textX(m)}, heights ${heights(m)}` +
                    (odd.length ? ` (${odd.join(", ")})` : ""),
            );
        }
        // One row height across popups, with or without the icon column.
        const allHeights = [
            ...new Set(Object.values(menus).flatMap((m) => heights(m))),
        ];
        add("menu-rows-one-height", allHeights.length === 1, allHeights);
        // Text starts at Firefox's padding, plus its icon column when the
        // popup has one: no extra indent of the theme's own.
        for (const [name, m] of Object.entries(menus)) {
            const insets = [
                ...new Set(
                    m.rows.map((r) => r.inset).filter((x) => x !== null),
                ),
            ];
            add(
                `menu-${name}-firefox-inset`,
                insets.length === 1 && insets[0] === 0,
                `extra indent ${insets}`,
            );
        }
        for (const name of ["page", "pageIcons"]) {
            const nav = menus[name].rows.filter((r) =>
                /^context-(back|forward|reload)/.test(r.id),
            );
            add(
                `menu-${name}-nav-one-icon`,
                nav.length === 3 && nav.every((r) => r.icon && !r.bgIcon),
                nav
                    .map((r) => `${r.id} icon ${r.icon} bg ${r.bgIcon}`)
                    .join(", "),
            );
        }
        const [plain] = textX(menus.tab);
        const [gutter] = textX(menus.toolbar);
        const [icons] = textX(menus.tabIcons);
        add(
            "menu-gutter-when-checked",
            menus.toolbar.gutter && gutter > plain,
            `needsgutter ${menus.toolbar.gutter}, text ${plain} -> ${gutter}`,
        );
        // With userChrome.ui-menu-icon-column the nav labels start where
        // the other rows' text does, which is where it starts with the icons
        // pref. Without it they don't (fork #21).
        const navLabels = (m) => [
            ...new Set(
                m.rows
                    .filter((r) => /^context-(back|forward|reload)/.test(r.id))
                    .map((r) => r.labelX),
            ),
        ];
        const [columnText] = textX(menus.pageColumn);
        const [iconsText] = textX(menus.pageIcons);
        const columnNav = navLabels(menus.pageColumn);
        add(
            "menu-icon-column-pref-aligns-labels",
            textX(menus.pageColumn).length === 1 &&
                columnText === iconsText &&
                columnNav.length === 1 &&
                Math.abs(columnNav[0] - columnText) <= 1,
            `text ${textX(menus.pageColumn)} (icons pref ${iconsText}), nav labels ${columnNav}, default nav ${navLabels(menus.page)} vs text ${textX(menus.page)}`,
        );
        add(
            "menu-icons-pref-uses-gutter",
            icons === gutter &&
                menus.tabIcons.rows.some((r) => r.icon) &&
                menus.tabIcons.rows.every((r) => !r.bgIcon),
            `text ${icons} (gutter ${gutter}), icons ${menus.tabIcons.rows.filter((r) => r.icon).length}`,
        );
    }

    if (["themed", "themed-proton", "chrome-refresh"].includes(scenarioId)) {
        // Vertical tabs drop the corner flares (upstream #141).
        const vt = (p.features || {}).verticalTab || {};
        add(
            "vertical-tab-no-flares",
            vt.orient === "vertical" &&
                vt.flare === "none" &&
                vt.bottomRadius !== "0px",
            `${vt.orient} flare ${vt.flare} radius ${vt.bottomRadius}`,
        );
        // With vertical tabs the address bar's field stands out from the
        // title bar it sits in.
        // What is behind the field: the toolbar's own colour, or the frame
        // where the toolbar is transparent.
        const vBackdrop = parseColor(vt.navbar)?.a > 0 ? vt.navbar : vt.frame;
        add(
            "vertical-urlbar-field-visible",
            !!vt.field && vt.field !== vBackdrop,
            `field ${vt.field}, toolbar ${vt.navbar}, frame ${vt.frame}`,
        );
        // A container tab's dot is inside the tab's background.
        const vd = vt.containerDot || {};
        add(
            "vertical-container-dot-inside-tab",
            vd.start >= vd.tab?.[0] && vd.end <= vd.tab?.[1],
            `dot ${vd.start}..${vd.end}, tab ${vd.tab}`,
        );
        // The rest of the vertical strip (upstream #134).
        add(
            "vertical-tab-rows-aligned",
            vt.labelX?.length === 1 &&
                vt.separator === "none" &&
                vt.fontSizes?.[0] === vt.fontSizes?.[1],
            `label x ${vt.labelX}, separator ${vt.separator}, title / New Tab ${vt.fontSizes}`,
        );
        // A closing vertical tab shrinks when Firefox animates it (162+).
        const vClose = vt.close || {};
        add(
            "vertical-tab-close-shrinks",
            vClose.animated === false ||
                (vClose.minHeight !== null && vClose.minHeight < 20),
            `animated ${vClose.animated}, smallest height ${vClose.minHeight}`,
        );
        // A collapsed vertical group's tabs take no room and paint nothing.
        const vGroup = vt.groupCollapsed || [];
        add(
            "vertical-group-collapses",
            vGroup.length > 0 &&
                vGroup.every(
                    (t) =>
                        t.height === 0 &&
                        (t.display === "none" ||
                            (t.icon !== "visible" && t.close !== "visible")),
                ),
            vGroup
                .map(
                    (t) =>
                        `${t.height}px ${t.display} icon ${t.icon} close ${t.close}`,
                )
                .join(", "),
        );
        add(
            "vertical-pinned-fills-cell",
            vt.pinnedWidth > 40,
            `pinned tab ${vt.pinnedWidth}px`,
        );
        const vc = vt.collapsed || {};
        add(
            "vertical-collapsed-icons-centred",
            vc.expanded === false &&
                vc.iconOffsets?.every((o) => Math.abs(o) <= 1) &&
                vc.close === "none",
            `expanded ${vc.expanded}, offsets ${vc.iconOffsets}, close ${vc.close}`,
        );
    }

    if (["themed", "themed-proton", "chrome-refresh"].includes(scenarioId)) {
        // Toolbar spacing (fork issue #12).
        const ts = (p.features || {}).toolbarSpacing || {};
        add(
            "alltabs-centred-on-tab",
            typeof ts.allTabsOffset === "number" &&
                Math.abs(ts.allTabsOffset) <= 0.25,
            `${ts.allTabsOffset}${ts.allTabsCaption ? " (caption style, against the strip)" : ""}`,
        );
        add(
            "toolbar-edges-match-top",
            ts.top > 0 && ts.first === ts.top && ts.last === ts.top,
            `top ${ts.top}, first ${ts.first}, last ${ts.last}`,
        );
        add(
            "urlbar-gaps-match-top",
            ts.beforeUrlbar === ts.top && ts.afterUrlbar === ts.top,
            `top ${ts.top}, before ${ts.beforeUrlbar}, after ${ts.afterUrlbar}`,
        );
        add(
            "button-groups-keep-gap",
            ts.between > 0 &&
                ts.afterZoom === ts.between &&
                ts.afterEdit === ts.between,
            `between ${ts.between}, after zoom ${ts.afterZoom}, after edit ${ts.afterEdit}`,
        );
        add(
            "import-button-transition",
            String(ts.importTransition).includes("background-color"),
            ts.importTransition,
        );
        // Readable text on the accent colour in dark mode: the confirmation
        // hint and primary buttons (both were light on the light accent on
        // Windows/Linux, about 2:1).
        const at = (p.features || {}).accentText || {};
        const describe = (fg, bg) =>
            `${fg} on ${bg}, ${contrast(parseColor(fg), parseColor(bg))?.toFixed(2)}:1${at.dark ? "" : " (not dark)"}`;
        add(
            "dark:confirmation-hint-contrast",
            at.dark &&
                contrast(
                    parseColor(at.hintText),
                    parseColor(at.hintBackground),
                ) >= 4.5,
            describe(at.hintText, at.hintBackground),
        );
        add(
            "dark:primary-button-contrast",
            at.dark &&
                contrast(
                    parseColor(at.buttonText),
                    parseColor(at.buttonBackground),
                ) >= 4.5,
            describe(at.buttonText, at.buttonBackground),
        );
        // The hovered menu item keeps readable text on the theme's hover
        // background (macOS kept Firefox's white hover text, 1.3:1).
        const mh = (p.features || {}).menuHover || {};
        add(
            "menu-hover-contrast",
            mh.open &&
                contrast(parseColor(mh.text), parseColor(mh.background)) >= 4.5,
            `${mh.text} on ${mh.background}, ${contrast(parseColor(mh.text), parseColor(mh.background))?.toFixed(2)}:1${mh.open ? "" : " (menu not open)"}`,
        );
        // A page's <select> dropdown draws the page's colours where it set
        // them and the theme's where it didn't, readable at rest and
        // highlighted. The <select>'s own background arrives as a gradient on
        // the popup's box, and an option's own as its background colour.
        const selects = (p.features || {}).selects || {};
        const page = { r: 34, g: 34, b: 34, a: 1 };
        const pageText = { r: 255, g: 255, b: 255, a: 1 };
        for (const id of ["plain", "select", "options"]) {
            const s = selects[id];
            const own = parseColor(s?.rest.background);
            const drawn = opaque(own)
                ? own
                : parseColor(
                      /^linear-gradient\((rgb\([^)]*\))/.exec(s?.image)?.[1] ??
                          s?.box,
                  );
            const text = parseColor(s?.rest.text);
            const active = contrast(
                parseColor(s?.active.text),
                parseColor(s?.active.background),
            );
            const fromPage =
                sameColor(drawn, page) && sameColor(text, pageText);
            add(
                `select-page-colours:${id}`,
                !!s &&
                    fromPage === (id !== "plain") &&
                    contrast(text, drawn) >= 4.5 &&
                    active >= 4.5,
                s
                    ? `${s.rest.text} on ${JSON.stringify(drawn)}, highlighted ${s.active.text} on ${s.active.background} (${active?.toFixed(2)}:1)`
                    : "dropdown did not open",
            );
        }
        // The tab tooltip has a background under userChrome.theme-default.
        const tt = (p.features || {}).tabTooltip || {};
        add(
            "theme-default:tab-tooltip-opaque",
            tt.themeDefault &&
                tt.display === "block" &&
                opaque(parseColor(tt.background)) &&
                contrast(parseColor(tt.text), parseColor(tt.background)) >= 4.5,
            `${tt.text} on ${tt.background}${tt.themeDefault ? "" : " (theme-default not applied)"}`,
        );
    }

    if (scenarioId === "chrome-refresh") {
        // The pinned tab gap, under ui-chrome-refresh as well (fork #21).
        const f = p.features || {};
        // The tab hover preview is centred under a full-width tab (fork #21).
        const tp = f.tabPreview || {};
        const previewOffset =
            tp.marginStart + tp.shadowMargin + tp.width / 2 - tp.tabMax / 2;
        add(
            "refresh:tab-preview-centred",
            tp.width > 0 && tp.tabMax > 0 && Math.abs(previewOffset) <= 0.5,
            `centre ${previewOffset} from the tab's (margin ${tp.marginStart}, shadow margin ${tp.shadowMargin}, panel ${tp.width}, tab ${tp.tabMax})`,
        );
        const pg = f.pinnedGap || {};
        add(
            "pinned-tabs-gap-matches",
            pg.firstMarginNoPinned === 8 &&
                typeof pg.afterPinned === "number" &&
                Math.abs(pg.afterPinned - pg.between) <= 1,
            `no pinned: first margin ${pg.firstMarginNoPinned}, after pinned ${pg.afterPinned} vs between ${pg.between}`,
        );
    }

    if (scenarioId === "chrome-refresh") {
        // Toolbar, extensions and new-tab icon boxes match, and a pinned tab's
        // icon is centred (issue #12, edelvarden/material-fox-updated#117).
        const f = p.features || {};
        const ic = f.icons || {};
        add("feature-probe", !f.error, f.error);
        add(
            "refresh:extensions-icon-matches",
            ic.back !== null && Math.abs(ic.extensions - ic.back) <= 1,
            `extensions ${ic.extensions} vs back ${ic.back}`,
        );
        add(
            "refresh:newtab-icon-matches",
            ic.back !== null && Math.abs(ic.newtab - ic.back) <= 1,
            `new tab ${ic.newtab} vs back ${ic.back}`,
        );
        add(
            "refresh:pinned-icon-centred",
            typeof ic.pinnedOffset === "number" &&
                Math.abs(ic.pinnedOffset) <= 0.5,
            ic.pinnedOffset,
        );
        const nc = f.navCorner || {};
        add(
            "refresh:navbar-corner-square-on-first-tab",
            nc.first === "0px" && !!nc.other && nc.other !== "0px",
            `first ${nc.first}, other ${nc.other}`,
        );
    }

    if (scenarioId === "themed" || scenarioId === "reduced-motion") {
        const t = p.throbber || {};
        const wantReduced = scenarioId === "reduced-motion";
        add(
            wantReduced ? "motion-reduced" : "motion-allowed",
            t.reduced === wantReduced,
            t.reduced,
        );
        add(
            "throbber-theme-ring",
            /spinner-busy\.svg/.test(String(t.backgroundImage)),
            t.backgroundImage,
        );
        add(
            wantReduced ? "throbber-still" : "throbber-rotates",
            wantReduced
                ? t.animationName === "none"
                : t.animationName === "rotate-360",
            t.animationName,
        );
    }

    if (scenarioId === "themed-lwt") {
        add("lwtheme-active", p.lwtheme === true, p.lwtheme);
        const lo = parseColor(p.selectedTabOutline);
        add(
            "lwt:selected-tab-no-outline",
            p.selectedTabOutline === "transparent" || (!!lo && lo.a === 0),
            p.selectedTabOutline,
        );
    }

    if (scenarioId === "white-urlbar") {
        const u = p.urlbar || {};
        const want = parseColor(u.whiteColor);
        add(
            "white-urlbar:top-half",
            sameColor(parseColor(u.topBackground), want),
            `${u.topBackground} (want ${u.whiteColor})`,
        );
        add(
            "white-urlbar:results-half",
            sameColor(parseColor(u.viewBackground), want),
            `${u.viewBackground} (want ${u.whiteColor})`,
        );
    }

    if (scenarioId === "white-toolbox") {
        // The opt-in must whiten the toolbox band (active window).
        for (const [k, sel] of [
            ["toolbox", p.bg.toolbox],
            ["tabsToolbar", p.bg.tabsToolbar],
        ]) {
            const col = parseColor(sel);
            add(`white-toolbox:${k}`, opaqueWhite(col), sel);
        }
    }

    if (scenarioId === "clean") {
        // Drift guard: the Firefox variables the theme overrides must still exist
        // (non-empty on a clean profile), and the renamed-away legacy names must be
        // gone -- a legacy name reappearing means the override targets a dead token.
        for (const [k, val] of Object.entries(p.vars)) {
            if (k.startsWith("legacy"))
                add(`token-removed:${k}`, val === "", val || "(unset)");
            // Linux's native-theme tokens set --toolbar-field-text-color to
            // `inherit` on :root, which leaves it unset by design there.
            else if (k === "toolbarFieldText" && p.os === "Linux")
                add(`token-resolves:${k}`, true, val || "(unset, Linux)");
            else add(`token-resolves:${k}`, !!val, val || "(unset)");
        }
    }
    return c;
}

async function main() {
    const args = parseArgs(process.argv.slice(2));
    const channels = args.channels
        ? list(args.channels)
        : ["nightly", "beta", "stable"];
    const scenarios = args.scenarios
        ? SCENARIOS.filter((s) => list(args.scenarios).includes(s.id))
        : SCENARIOS;
    const headless = args.headless !== false;

    const rows = [];
    let failed = 0;

    for (const channel of channels) {
        const binary = BINARIES[channel];
        if (!binary || !existsSync(binary)) {
            rows.push({
                channel,
                scenario: "-",
                name: "binary-present",
                pass: false,
                got: binary
                    ? `missing ${binary}`
                    : `no binary -- run: mise run firefox-download --channel ${channel} (or set $FF_${channel.toUpperCase()})`,
            });
            failed++;
            continue;
        }
        for (const scenario of scenarios) {
            const nova = scenario.nova ?? NOVA_DEFAULT[channel];
            const themed = scenario.themed !== false;
            // A launch that comes up without the theme is retried once with a
            // fresh profile, so it reports as a launch problem rather than as
            // every contract in the scenario failing.
            let p;
            let launchError;
            const missing = [];
            for (let attempt = 1; attempt <= 2; attempt++) {
                const profileDir = makeThemedProfile({
                    themed,
                    prefs: scenario.prefs,
                    label: "verify",
                });
                try {
                    console.error(
                        `\n[${channel}/${scenario.id}] launching (nova=${nova})${attempt > 1 ? `, attempt ${attempt}` : ""}...`,
                    );
                    p = await probe({
                        binary,
                        nova,
                        profileDir,
                        headless,
                        lwt: scenario.lwt,
                        features: FEATURE_SCENARIOS.has(scenario.id),
                        themed,
                    });
                } catch (err) {
                    launchError = err;
                    break;
                } finally {
                    rmSync(profileDir, {
                        recursive: true,
                        force: true,
                        maxRetries: 5,
                    });
                }
                if (!p.themeMissing) break;
                missing.push(p.themeMissing);
                console.error(
                    `  userChrome.css not applied: ${JSON.stringify(p.themeMissing)}`,
                );
            }
            if (launchError) {
                rows.push({
                    channel,
                    scenario: scenario.id,
                    name: "launch",
                    pass: false,
                    got: launchError.message,
                });
                failed++;
                continue;
            }
            if (themed) {
                const loaded = !p.themeMissing;
                rows.push({
                    channel,
                    scenario: scenario.id,
                    name: "theme-loaded",
                    pass: loaded,
                    got: `not applied in ${missing.length} launch(es), chrome dir: ${missing.at(-1)?.files || "(empty)"}`,
                });
                if (missing.length && loaded)
                    console.error(
                        `  [${channel}/${scenario.id}] theme applied on retry`,
                    );
                if (!loaded) {
                    failed++;
                    continue;
                }
            }
            // A Nova-off scenario on a build that locks Nova on would only
            // repeat the Nova-on checks, so report it and move on.
            if (scenario.nova === false && p.novaLocked && p.nova) {
                console.error(
                    `  [${channel}/${scenario.id}] browser.nova.enabled is locked on in ${p.version}: scenario not applicable, no checks run`,
                );
                continue;
            }
            for (const ct of contractsFor(scenario.id, p)) {
                rows.push({ channel, scenario: scenario.id, ...ct });
                if (!ct.pass) failed++;
            }
        }
    }

    // Report (is there a better way to do this that uses an actual JS test suite or something? dunno.)
    console.log("");
    for (const r of rows) {
        const mark = r.pass ? "PASS" : "FAIL";
        console.log(
            `${mark}  ${r.channel.padEnd(7)} ${String(r.scenario).padEnd(13)} ${r.name.padEnd(30)} ${r.pass ? "" : "got=" + r.got}`,
        );
    }
    const total = rows.length;
    console.log(`\n${total - failed}/${total} checks passed.`);
    if (failed) {
        console.error(`FAILED: ${failed} check(s).`);
        process.exit(1);
    }
}

main().catch((err) => {
    console.error(err);
    process.exit(1);
});
