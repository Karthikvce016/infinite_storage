/**
 * app.js — Telegram Drive
 *
 * Features
 * - Four switchable appearances: terminal (green CRT), liquid glass light
 *   & dark, sakura "blood eclipse" (black / blood crimson / bone)
 * - 3-pane workspace: folder sidebar, browser (card grid + list table), details inspector
 * - Live search, category filters, sorting, drag & drop uploads
 * - Quick Look (Space) and a Google-Photos-style gallery viewer with side-by-side,
 *   slideshow, image zoom/pan/rotate and scrollable text/code previews
 */

// ══════════════════════════════════════════════
//  State
// ══════════════════════════════════════════════
let currentFolderId = null;        // null = root
let currentFolderName = "Root";
let breadcrumbs = [];              // [{id, name}, ...]
let allFiles = [];                 // Full file list for current folder
let allFolders = [];               // Full subfolder list for current folder
let selectedFile = null;           // Currently selected file object in inspector
let viewMode = "grid";             // "grid" | "list"
let currentCategory = "all";       // "all" | "images" | "video" | "docs" | "audio" | "archives"
let searchQuery = "";
let sortKey = "name";              // "name" | "size" | "type"
let sortAsc = true;

let contextMenuFolderId = null;
let contextMenuFolderName = null;

// ══════════════════════════════════════════════
//  DOM References
// ══════════════════════════════════════════════
const $ = (id) => document.getElementById(id);

const loginScreen = $("login-screen");
const driveScreen = $("drive-screen");
const passwordInput = $("password-input");
const loginBtn = $("login-btn");
const loginError = $("login-error");

const folderList = $("folder-list");
const folderTitle = $("current-folder-title");
const itemsCountLabel = $("items-count-label");
const rootCountBadge = $("root-count-badge");

const subfoldersContainer = $("subfolders-container");
const subfoldersGrid = $("subfolders-grid");

const filesCardGrid = $("files-card-grid");
const filesTableWrap = $("files-table-wrap");
const filesTbody = $("files-tbody");
const emptyState = $("empty-state");

const userInfo = $("user-info");
const dropZone = $("drop-zone");
const fileInput = $("file-input");

const progressCont = $("upload-progress-container");
const progressFill = $("upload-progress-fill");
const uploadFilename = $("upload-filename");
const uploadPercent = $("upload-percent");

const inspectorPane = $("inspector-pane");
const inspectorContent = $("inspector-content");
const inspectorToggleBtn = $("inspector-toggle-btn");

const modalOverlay = $("modal-overlay");
const modalInput = $("modal-input");
const modalTitle = $("modal-title");
const modalError = $("modal-error");
const modalConfirm = $("modal-confirm-btn");
const contextMenu = $("context-menu");
const breadcrumbBar = $("breadcrumb-bar");
const searchInput = $("search-input");
const searchClearBtn = $("search-clear-btn");

// ══════════════════════════════════════════════
//  Init — check auth on load
// ══════════════════════════════════════════════
document.addEventListener("DOMContentLoaded", async () => {
    initAppearance();
    initAmbientField();
    bindInteractiveEffects();
    try {
        const res = await fetch("/api/auth/check");
        if (res.ok) {
            const data = await res.json();
            if (data.authenticated) {
                showDriveScreen(data.user);
                return;
            }
        }
    } catch (_) { }
    showLoginScreen();
});

// ══════════════════════════════════════════════
//  Appearance — terminal · liquid light · liquid dark · sakura
//  (the same preference drives <html data-ui> + <html data-mode>,
//   which the stylesheet maps onto its design tokens)
// ══════════════════════════════════════════════
const APPEARANCE_KEY = "td.appearance";
const APPEARANCES = ["terminal", "liquid-light", "liquid-dark", "sakura"];
const APPEARANCE_TINT = {
    "terminal": "#070a08",
    "liquid-light": "#f4f7f5",
    "liquid-dark": "#070204",
    "sakura": "#050103",
};

function readStoredAppearance() {
    let saved = "liquid-light";
    try {
        saved = localStorage.getItem("tg_theme_v2") || localStorage.getItem(APPEARANCE_KEY) || saved;
    } catch (_) { }
    return APPEARANCES.includes(saved) ? saved : "liquid-light";
}

function switchToEditorial() {
    try { localStorage.setItem("tg_theme_v2", "editorial-light"); } catch (_) { }
    location.replace("/" + location.search + location.hash);
}
window.switchToEditorial = switchToEditorial;

function applyAppearance(name) {
    const appearance = APPEARANCES.includes(name) ? name : "liquid-light";
    const root = document.documentElement;

    root.dataset.ui =
        appearance === "terminal" ? "terminal" :
        appearance === "sakura" ? "sakura" : "liquid";
    root.dataset.mode = appearance === "liquid-light" ? "light" : "dark";

    try {
        localStorage.setItem(APPEARANCE_KEY, appearance);
        localStorage.setItem("tg_theme_v2", appearance);
    } catch (_) { }

    document.querySelectorAll(".appearance-btn").forEach(btn => {
        const isActive = btn.dataset.appearance === appearance;
        btn.classList.toggle("active", isActive);
        btn.setAttribute("aria-pressed", String(isActive));
    });

    const meta = $("meta-theme-color");
    if (meta) meta.setAttribute("content", APPEARANCE_TINT[appearance]);

    // WebGL rainbow only breathes in light liquid mode
    const bd = window.__liquidBackdrop;
    if (bd) {
        if (root.dataset.ui === "liquid" && root.dataset.mode === "light") {
            bd.play();
            root.dataset.liquidBackdrop = "on";
        } else {
            bd.pause();
            root.dataset.liquidBackdrop = "off";
        }
    }
}

function initAppearance() {
    applyAppearance(readStoredAppearance());
}

/** Called by the switcher buttons in the markup. */
function setAppearance(name) {
    applyAppearance(name);
}

function bindInteractiveEffects() {
    document.addEventListener("mousemove", (event) => {
        document.documentElement.style.setProperty("--mx", `${event.clientX}px`);
        document.documentElement.style.setProperty("--my", `${event.clientY}px`);
    });
}

// ══════════════════════════════════════════════
//  Ambient layers (light mode)
//  - Injects .ambient-field (animated oily washes) into <body>.
//  - Sakura petal engine on a dedicated fixed canvas.
//  Petals stay ambient: they never sit above panels or intercept
//  pointer input, and they honour prefers-reduced-motion.
// ══════════════════════════════════════════════

function initAmbientField() {
    const field = document.createElement("div");
    field.className = "ambient-field";
    field.setAttribute("aria-hidden", "true");
    document.body.prepend(field);

    // Depth order: oily/smoke field → wind ribbons → petals
    const svg = document.getElementById("wind-ribbons");
    if (svg) document.body.insertBefore(svg, field.nextSibling);

    if (document.querySelector("#sakura-layer")) return;
    const canvas = document.createElement("canvas");
    canvas.id = "sakura-layer";
    canvas.setAttribute("aria-hidden", "true");
    document.body.insertBefore(canvas, svg ? svg.nextSibling : field.nextSibling);

    // The blood moon sits between the fog and the petal layer, so
    // petals drift across its face (sakura theme only).
    const moon = document.getElementById("sakura-moon");
    if (moon) document.body.insertBefore(moon, canvas);

    initSakuraPetals(canvas);
    initLiquidBackdrop();
}

// ══════════════════════════════════════════════
//  WebGL rainbow backdrop (light liquid mode)
//  Vendors gradient-backdrops (MIT, dependency-free): a live
//  mesh-gradient rainbow — the "whole bucket" of colour the light
//  theme was missing. Mounted below every layer and below the
//  panels' films; the CSS oily field steps aside when it runs.
// ══════════════════════════════════════════════
function initLiquidBackdrop() {
    const mk = window.GradientBackdrop && window.GradientBackdrop.createBackdrop;
    if (!mk) return;
    const root = document.documentElement;
    const light = root.dataset.ui === "liquid" && root.dataset.mode === "light";

    const host = document.createElement("div");
    host.id = "liquid-backdrop";
    host.setAttribute("aria-hidden", "true");
    // Static pale rainbow first paint, so WebGL boot never flashes blank
    host.style.background =
        "radial-gradient(42vw 36vw at 12% 8%, rgba(245, 198, 216, .8), transparent 70%)," +
        "radial-gradient(40vw 34vw at 88% 14%, rgba(243, 230, 168, .75), transparent 70%)," +
        "radial-gradient(44vw 40vw at 10% 60%, rgba(191, 232, 198, .75), transparent 72%)," +
        "radial-gradient(42vw 38vw at 92% 80%, rgba(216, 194, 238, .75), transparent 72%)," +
        "radial-gradient(40vw 36vw at 38% 92%, rgba(185, 220, 242, .75), transparent 70%)," +
        "radial-gradient(38vw 34vw at 60% 42%, rgba(246, 217, 176, .7), transparent 72%)," +
        "linear-gradient(180deg, #f7f4ec, #f2efe6)";
    document.body.insertBefore(host, document.body.firstChild);

    try {
        const bd = mk(host, {
            style: "liquid",
            colors: ["#f5c6d8", "#f6d9b0", "#f3e6a8", "#bfe8c6", "#b9dcf2", "#d8c2ee"],
            params: {
                scale: 0.7,
                flow: 1.0,
                mx: 0.5, my: 0.5,
                energy: 0,
                rx: 0.5, ry: 0.5,
                age: 99,
            },
            speed: 0.65,         // calm current while idle, hand stirs on top
            grain: 0.10,
            animate: light,      // starts paused until light mode is on
        });
        window.__liquidBackdrop = bd;
        if (light) root.dataset.liquidBackdrop = "on";
        wireLiquidDye(bd);
    } catch (_err) {
        host.remove();           // engine refused: CSS oily field keeps the job
    }
}

// ── Interaction: the dye is wet ──
// Hovering stirs a local swirl that follows the hand and settles when
// you rest; every click drops a damped ripple through the pool.
const dye = { mx: .5, my: .5, tmx: .5, tmy: .5, energy: 0, click: null, L: null };

function onDyeMove(e) {
    const L = dye.L;
    if (!L) return;
    const x = Math.min(1, Math.max(0, e.clientX / L.innerWidth));
    const y = Math.min(1, Math.max(0, e.clientY / L.innerHeight));
    const dx = x - dye.tmx, dy = y - dye.tmy;
    dye.energy = Math.min(0.62, dye.energy + Math.hypot(dx, dy) * 3);
    dye.tmx = x; dye.tmy = y;
}

function onDyeDown(e) {
    const L = dye.L;
    if (!L) return;
    dye.click = {
        x: Math.min(1, Math.max(0, e.clientX / L.innerWidth)),
        y: Math.min(1, Math.max(0, e.clientY / L.innerHeight)),
        t: 0,
    };
}

function driveDye() {
    const root = document.documentElement;
    const bd = window.__liquidBackdrop;
    if (bd && root.dataset.liquidBackdrop === "on" && !document.hidden) {
        dye.mx += (dye.tmx - dye.mx) * 0.085;
        dye.my += (dye.tmy - dye.my) * 0.085;
        dye.energy *= 0.955;
        bd.params.mx = dye.mx;
        bd.params.my = dye.my;
        bd.params.energy = dye.energy;
        if (dye.click) {
            dye.click.t = Math.min(4, dye.click.t + 0.0167);
            bd.params.rx = dye.click.x;
            bd.params.ry = dye.click.y;
            bd.params.age = dye.click.t;
        }
    }
    requestAnimationFrame(driveDye);
}

function wireLiquidDye() {
    if (dye.L) return;
    dye.L = window;
    window.addEventListener("pointermove", onDyeMove, { passive: true });
    window.addEventListener("pointerdown", onDyeDown, { passive: true });
    requestAnimationFrame(driveDye);
}

/**
 * Petal engine: soft rounded petals with two-tone fill, spin, sway
 * and slow fall. Transform-free (direct canvas painting), pauses on
 * hidden tabs, disables fully under reduced motion.
 */
function initSakuraPetals(canvas) {
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)");
    if (reduced.matches) return;

    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    const DPR = Math.min(window.devicePixelRatio || 1, 2);

    function resize() {
        canvas.width = Math.floor(innerWidth * DPR);
        canvas.height = Math.floor(innerHeight * DPR);
        canvas.style.width = `${innerWidth}px`;
        canvas.style.height = `${innerHeight}px`;
        ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
    }
    resize();

    // ── Palettes ──
    // dark : BLOOD RED ONLY — deep crimson to hot scarlet, white-hot
    //        rim lights, baked glow. No pink, no pale.
    // light: rose sakura against porcelain, with a vivid red share.
    const PALETTES = {
        dark: {
            base: ["#9c0a16", "#c80c1e", "#e60f24", "#ff2c3c", "#d40d20", "#ff4a52"],
            hi:   "rgba(255, 196, 200, 0.92)",
            rim:  "rgba(255, 110, 122, 0.80)",
            vein: "rgba(96, 4, 14, 0.65)",
            glow: true,
        },
        light: {
            base: ["#f2a7bb", "#f7c4c4", "#e4637f", "#e81430", "#ff4646", "#c21022"],
            hi:   "rgba(255, 238, 238, 0.9)",
            rim:  "rgba(160, 30, 52, 0.40)",
            vein: "rgba(190, 60, 90, 0.50)",
            glow: false,
        },
    };

    // ── Sakura geometry ──
    // Matched to the reference: a near-circular fan (width ≈ 0.88 ×
    // height) whose two big rounded lobes meet a deep, narrow heart
    // notch that cuts in PAST the vertical middle. That deep V is
    // what makes it sakura instead of rose.
    function tracePetal(c, w, h) {
        c.beginPath();
        c.moveTo(0, h * 0.48);
        c.bezierCurveTo(w * 0.36, h * 0.44, w * 0.50, h * 0.24, w * 0.50, h * 0.02);
        c.bezierCurveTo(w * 0.50, -h * 0.18, w * 0.42, -h * 0.34, w * 0.30, -h * 0.40);
        c.bezierCurveTo(w * 0.21, -h * 0.45, w * 0.09, -h * 0.44, w * 0.045, -h * 0.34);
        c.bezierCurveTo(w * 0.018, -h * 0.265, w * 0.004, -h * 0.08, 0, h * 0.02);
        c.bezierCurveTo(w * -0.004, -h * 0.08, -w * 0.018, -h * 0.265, -w * 0.045, -h * 0.34);
        c.bezierCurveTo(-w * 0.09, -h * 0.44, -w * 0.21, -h * 0.45, -w * 0.30, -h * 0.40);
        c.bezierCurveTo(-w * 0.42, -h * 0.34, -w * 0.50, -h * 0.18, -w * 0.50, h * 0.02);
        c.bezierCurveTo(-w * 0.50, h * 0.24, -w * 0.36, h * 0.44, 0, h * 0.48);
        c.closePath();
    }

    const SPRITE = 128;
    function petalSprite(base, pal) {
        const s = document.createElement("canvas");
        s.width = SPRITE; s.height = SPRITE;
        const c = s.getContext("2d");
        c.translate(SPRITE / 2, SPRITE / 2);

        const w = SPRITE * 0.70, h = SPRITE * 0.80;
        if (pal.glow) {                 // baked glow: free per frame
            c.shadowColor = "rgba(255, 22, 44, 0.60)";
            c.shadowBlur = 13;
        }

        // Body: deep blood at the base, hot scarlet mid, translucent
        // light-red toward the lobes.
        const grad = c.createLinearGradient(0, h * 0.5, 0, -h * 0.5);
        grad.addColorStop(0, shade(base, -0.34));
        grad.addColorStop(0.38, shade(base, -0.06));
        grad.addColorStop(0.72, base);
        grad.addColorStop(1, tint(base, 0.46));
        c.fillStyle = grad;
        tracePetal(c, w, h);
        c.fill();

        c.shadowColor = "transparent";
        c.shadowBlur = 0;

        // Translucent highlights, one catch per lobe + diagonal sheen
        c.globalAlpha = 0.32;
        c.fillStyle = tint(base, 0.62);
        c.beginPath();
        c.ellipse(w * 0.24, -h * 0.28, w * 0.16, h * 0.13, 0, 0, Math.PI * 2);
        c.fill();
        c.beginPath();
        c.ellipse(-w * 0.24, -h * 0.28, w * 0.16, h * 0.13, 0, 0, Math.PI * 2);
        c.fill();
        c.globalAlpha = 0.16;
        c.fillStyle = "rgba(255, 255, 255, 0.9)";
        c.beginPath();
        c.ellipse(w * 0.28, h * 0.10, w * 0.10, h * 0.22, 0.4, 0, Math.PI * 2);
        c.fill();
        c.globalAlpha = 1;

        // Center vein (lower half only — the notch owns the top)
        c.strokeStyle = pal.vein;
        c.lineWidth = 1.7;
        c.beginPath();
        c.moveTo(0, h * 0.40);
        c.bezierCurveTo(-w * 0.03, h * 0.22, -w * 0.03, h * 0.12, 0, h * 0.06);
        c.stroke();
        c.globalAlpha = 0.55;
        c.lineWidth = 1.1;
        c.beginPath();
        c.moveTo(0, h * 0.34);
        c.quadraticCurveTo(-w * 0.16, h * 0.10, -w * 0.26, -h * 0.06);
        c.stroke();
        c.beginPath();
        c.moveTo(0, h * 0.34);
        c.quadraticCurveTo(w * 0.16, h * 0.10, w * 0.26, -h * 0.06);
        c.stroke();
        c.globalAlpha = 1;

        // Cup shading toward the base (clears the notch floor)
        c.globalAlpha = 0.25;
        const cup = c.createLinearGradient(0, h * 0.45, 0, -h * 0.2);
        cup.addColorStop(0, shade(base, -0.45).replace("rgb(", "rgba(").replace(")", ", 0.9)"));
        cup.addColorStop(1, "rgba(0,0,0,0)");
        c.fillStyle = cup;
        c.beginPath();
        c.ellipse(0, h * 0.24, w * 0.11, h * 0.13, 0, 0, Math.PI * 2);
        c.fill();
        c.globalAlpha = 1;

        // Outline + white-hot rim light tracing both lobes and the V
        c.strokeStyle = pal.rim;
        c.lineWidth = pal.glow ? 2.2 : 2.6;
        if (pal.glow) {
            c.shadowColor = "rgba(255, 40, 60, 0.55)";
            c.shadowBlur = 9;
        }
        tracePetal(c, w, h);
        c.stroke();
        c.shadowColor = "transparent";
        c.shadowBlur = 0;
        c.strokeStyle = pal.hi;
        c.lineWidth = 1.9;
        c.globalAlpha = 0.85;
        c.beginPath();
        c.moveTo(w * 0.30, -h * 0.40);
        c.bezierCurveTo(w * 0.21, -h * 0.45, w * 0.09, -h * 0.44, w * 0.045, -h * 0.34);
        c.bezierCurveTo(w * 0.018, -h * 0.265, w * 0.004, -h * 0.08, 0, h * 0.02);
        c.bezierCurveTo(-w * 0.004, -h * 0.08, -w * 0.018, -h * 0.265, -w * 0.045, -h * 0.34);
        c.bezierCurveTo(-w * 0.09, -h * 0.44, -w * 0.21, -h * 0.45, -w * 0.30, -h * 0.40);
        c.stroke();
        c.globalAlpha = 1;

        return s;
    }

    function shade(hex, amt) {
        const n = parseInt(hex.slice(1), 16);
        const f = Math.max(0, 1 + amt);
        const to = (v) => Math.min(255, Math.max(0, Math.round(v * f)));
        return `rgb(${to((n >> 16) & 255)},${to((n >> 8) & 255)},${to(n & 255)})`;
    }
    function tint(hex, amt) {
        const n = parseInt(hex.slice(1), 16);
        const mix = (v) => Math.round(v + (255 - v) * amt);
        return `rgb(${mix((n >> 16) & 255)},${mix((n >> 8) & 255)},${mix(n & 255)})`;
    }

    // Depth-of-field variant: stamp into a tiny canvas, upscale with
    // smoothing — a soft blur that needs no ctx.filter, cross-platform.
    function makeBlurry(normalSet) {
        return normalSet.map(spr => {
            const b = document.createElement("canvas");
            b.width = 30; b.height = 30;
            const c = b.getContext("2d");
            c.smoothingEnabled = true;
            c.drawImage(spr, 0, 0, 30, 30);
            return b;
        });
    }

    const sets = { light: {}, dark: {} };
    for (const mode of Object.keys(PALETTES)) {
        const pal = PALETTES[mode];
        sets[mode].normal = pal.base.map(col => petalSprite(col, pal));
        sets[mode].blurry = makeBlurry(sets[mode].normal);
    }
    const setFor = (dark) => dark ? sets.dark : sets.light;

    // ── Population: three parallax depths + DOF heroes + sparks ──
    const rand = (a, b) => a + Math.random() * (b - a);
    const LAYERS = [
        { count: 64, size: [5, 9],   fall: [0.16, 0.38], spin: [0.004, 0.010], alpha: 0.55, dof: false },
        { count: 52, size: [8, 14],  fall: [0.34, 0.72], spin: [0.007, 0.016], alpha: 0.95, dof: false },
        { count: 24, size: [15, 24], fall: [0.70, 1.30], spin: [0.010, 0.022], alpha: 1,    dof: true  },
    ];
    const petals = [];
    let heroes = [];
    let sparks = [];

    function spawn(x, y, layer) {
        return {
            x: x ?? rand(innerWidth + 30, innerWidth + 140),
            y: y ?? rand(-140, innerHeight * 0.9),
            px: 0, py: 0,
            size: rand(...layer.size),
            fall: rand(...layer.fall),
            spin: rand(...layer.spin) * (Math.random() < 0.5 ? -1 : 1),
            angle: rand(0, Math.PI * 2),
            spriteIdx: Math.floor(rand(0, 6)),
            layer,
            alphaBoost: rand(0.85, 1),
        };
    }

    function populate() {
        petals.length = 0;
        let budget = 140;                // hard cap for laptops
        for (const layer of LAYERS)
            for (let i = 0; i < layer.count && budget > 0; i++, budget--)
                petals.push(spawn(rand(-40, innerWidth + 140), rand(-innerHeight, innerHeight), layer));
        heroes = Array.from({ length: 6 }, () => ({
            x: rand(innerWidth * 0.15, innerWidth + 120),
            y: rand(0, innerHeight),
            size: rand(52, 96),
            vx: rand(0.06, 0.16),
            angle: rand(0, Math.PI * 2),
            spin: rand(0.0012, 0.0032) * (Math.random() < 0.5 ? -1 : 1),
            spriteIdx: Math.floor(rand(0, 6)),
        }));
        sparks = Array.from({ length: 110 }, () => ({
            x: rand(0, innerWidth),
            y: rand(0, innerHeight),
            r: rand(0.6, 1.9),
            tw: rand(0, Math.PI * 2),
            ts: rand(0.02, 0.11),
        }));
    }

    // ── Spiral current ──
    // Curl of a slowly-drifting scalar field, so petals ride elegant
    // vortices instead of raining straight down.
    let frame = 0;
    function flow(x, y, s) {
        const sx = x * s + frame * 0.00022;
        const sy = y * s - frame * 0.00009;
        return {
            x: -Math.sin(sx) * Math.sin(sy),
            y: -Math.cos(sx) * Math.cos(sy),
        };
    }

    // ── Cursor ──
    const mouse = { x: -9999, y: -9999, tx: -9999, ty: -9999, on: false };
    addEventListener("pointermove", (e) => {
        if (!mouse.on) {           // prime so the first move doesn't sweep a wake
            mouse.x = e.clientX; mouse.y = e.clientY;
        }
        mouse.tx = e.clientX; mouse.ty = e.clientY; mouse.on = true;
    }, { passive: true });
    addEventListener("pointerleave", () => { mouse.on = false; });

    let raf = 0, running = true, gust = 0;

    function drawTumble(spr, x, y, angle, size, alpha) {
        const k = size / SPRITE;
        ctx.save();
        ctx.globalAlpha = alpha;
        ctx.translate(x, y);
        ctx.rotate(angle);
        ctx.scale(k, k);
        ctx.drawImage(spr, -SPRITE / 2, -SPRITE / 2);
        ctx.restore();
    }

    function tick() {
        if (!running) return;
        const root = document.documentElement;
        const ui = root.dataset.ui;
        const dark = ui === "sakura" || (ui === "liquid" && root.dataset.mode === "dark");
        if (ui !== "liquid" && ui !== "sakura") {
            raf = requestAnimationFrame(tick);
            return;
        }
        frame++;
        gust = Math.sin(frame * 0.0021) * 0.6 + Math.sin(frame * 0.0007) * 0.4;

        // Smoothed cursor
        mouse.x += (mouse.tx - mouse.x) * 0.08;
        mouse.y += (mouse.ty - mouse.y) * 0.08;

        const set = setFor(dark);
        ctx.clearRect(0, 0, innerWidth, innerHeight);

        // Petals: spiral current + wind + cursor swirl
        const spiralS = dark ? 0.0012 : 0.0016;
        const spiralK = dark ? 1.55 : 0.85;
        const wind = dark ? -0.10 - gust * 0.08 : -(0.26 + gust * 0.26);
        for (const p of petals) {
            p.px = p.x; p.py = p.y;
            p.angle += p.spin;

            const f = flow(p.x, p.y, spiralS);
            const layer = p.layer;
            const depth = layer.dof ? 1.15 : layer === LAYERS[1] ? 0.85 : 0.5;
            p.x += f.x * spiralK * depth + wind * depth;
            p.y += f.y * spiralK * depth * 0.8 + p.fall;

            if (mouse.on) {
                const dx = p.x - mouse.x, dy = p.y - mouse.y;
                const d2 = dx * dx + dy * dy;
                if (d2 < 67600 && d2 > 0.01) {          // within 260px
                    const d = Math.sqrt(d2);
                    const e = 1 - d / 260;
                    const push = e * e * 1.7 * depth;
                    const twist = e * 0.9 * depth;
                    p.x += (dx / d) * push + (-dy / d) * twist;
                    p.y += (dy / d) * push + (dx / d) * twist;
                }
            }

            if (p.y > innerHeight + 70) Object.assign(p, spawn(null, rand(-180, -40), layer));
            if (p.x < -80) Object.assign(p, spawn(rand(innerWidth + 30, innerWidth + 140), rand(-120, innerHeight), layer));
            if (p.x > innerWidth + 150) p.x = -70;

            // Motion-blur ghost for the near layer, then the body
            if (layer.dof) drawTumble(set.blurry[p.spriteIdx], p.x, p.y, p.angle, p.size, 0.16 * p.alphaBoost);
            drawTumble(set.normal[p.spriteIdx], p.x, p.y, p.angle, p.size, layer.alpha * p.alphaBoost);
        }

        // Foreground DOF petals + crimson sparkles (dark mode)
        if (dark) {
            for (const h of heroes) {
                h.x -= h.vx * (1 + gust * 0.4);
                h.y += Math.sin(frame * 0.008 + h.size) * 0.18;
                h.angle += h.spin;
                if (h.x < -140) { h.x = innerWidth + 100; h.y = rand(0, innerHeight); }
                drawTumble(set.blurry[h.spriteIdx], h.x, h.y, h.angle, h.size, 0.42);
            }
            for (const s of sparks) {
                s.tw += s.ts;
                s.x -= 0.05; s.y += 0.03;
                if (s.x < -4) s.x = innerWidth + 4;
                if (s.y > innerHeight + 4) s.y = -4;
                const a = 0.18 + 0.72 * Math.abs(Math.sin(s.tw));
                ctx.globalAlpha = a;
                ctx.fillStyle = s.r > 1.4 ? "rgba(255, 220, 224, 0.95)" : "rgba(255, 70, 86, 0.9)";
                ctx.beginPath();
                ctx.arc(s.x, s.y, s.r, 0, Math.PI * 2);
                ctx.fill();
            }
            ctx.globalAlpha = 1;
        }

        raf = requestAnimationFrame(tick);
    }

    document.addEventListener("visibilitychange", () => {
        if (document.hidden) {
            running = false;
            cancelAnimationFrame(raf);
        } else if (!running) {
            running = true;
            tick();
        }
    });

    addEventListener("resize", () => {
        resize();
        populate();
    });

    populate();
    tick();
}



//  Auth Flow (Password)
// ══════════════════════════════════════════════
function showLoginScreen() {
    loginScreen.classList.add("active");
    driveScreen.classList.remove("active");
}

function showDriveScreen(user) {
    loginScreen.classList.remove("active");
    driveScreen.classList.add("active");

    if (user && userInfo) {
        userInfo.textContent = user.username || "Admin";
    }

    // Narrow windows get the details panel as a slide-over, closed by default.
    if (window.matchMedia && window.matchMedia("(max-width: 1080px)").matches) {
        closeInspector();
    }

    navigateToFolder(null, "Root");
    setupDragDrop();
}

async function login() {
    const password = passwordInput.value.trim();
    if (!password) return showLoginError("Enter your password");

    setButtonLoading(loginBtn, true);
    hideLoginError();

    try {
        const res = await fetch("/api/auth/login", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ password }),
        });
        const data = await res.json();

        if (!res.ok) throw new Error(data.detail || "Login failed");

        showDriveScreen(data.user);
    } catch (err) {
        showLoginError(err.message);
    } finally {
        setButtonLoading(loginBtn, false);
    }
}

async function logout() {
    try {
        await fetch("/api/auth/logout", { method: "POST" });
    } catch (_) { }
    passwordInput.value = "";
    showLoginScreen();
}

function showLoginError(msg) {
    loginError.textContent = msg;
    loginError.classList.remove("hidden");
}

function hideLoginError() {
    loginError.classList.add("hidden");
}

function setButtonLoading(btn, loading) {
    const text = btn.querySelector(".btn-text");
    const loader = btn.querySelector(".btn-loader");
    const arrow = btn.querySelector(".btn-arrow");
    if (loading) {
        if (text) text.classList.add("hidden");
        if (arrow) arrow.classList.add("hidden");
        if (loader) loader.classList.remove("hidden");
        btn.disabled = true;
    } else {
        if (text) text.classList.remove("hidden");
        if (arrow) arrow.classList.remove("hidden");
        if (loader) loader.classList.add("hidden");
        btn.disabled = false;
    }
}

passwordInput?.addEventListener("keydown", (e) => { if (e.key === "Enter") login(); });

// ══════════════════════════════════════════════
//  Navigation — Hierarchical Folder Browsing
// ══════════════════════════════════════════════
async function navigateToFolder(folderId, folderName) {
    currentFolderId = folderId;
    currentFolderName = folderName || "Root";
    selectedFile = null;
    searchQuery = "";
    if (searchInput) searchInput.value = "";
    if (searchClearBtn) searchClearBtn.classList.add("hidden");

    // Quick root indicator
    const quickRoot = $("quick-root-item");
    if (quickRoot) {
        if (folderId === null) quickRoot.classList.add("active");
        else quickRoot.classList.remove("active");
    }

    // Breadcrumbs
    if (folderId === null) {
        breadcrumbs = [];
    } else {
        try {
            const res = await fetch(`/api/folders/${folderId}/path`);
            if (res.ok) {
                const path = await res.json();
                breadcrumbs = path.map(f => ({ id: f.id, name: f.name }));
            }
        } catch (err) {
            console.error("Failed to fetch folder path:", err);
        }
    }

    renderBreadcrumbs();
    if (folderTitle) folderTitle.textContent = currentFolderName;
    await loadFolders();
    updateInspector();
}

function renderBreadcrumbs() {
    if (!breadcrumbBar) return;
    breadcrumbBar.innerHTML = "";

    const rootCrumb = document.createElement("span");
    rootCrumb.className = `breadcrumb-item${breadcrumbs.length === 0 ? " active" : ""}`;
    rootCrumb.innerHTML = `
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <path d="M3 9l9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>
        </svg>
        Root
    `;
    rootCrumb.addEventListener("click", () => navigateToFolder(null, "Root"));
    breadcrumbBar.appendChild(rootCrumb);

    breadcrumbs.forEach((crumb, i) => {
        const sep = document.createElement("span");
        sep.className = "breadcrumb-sep";
        sep.textContent = "›";
        breadcrumbBar.appendChild(sep);

        const crumbEl = document.createElement("span");
        const isLast = i === breadcrumbs.length - 1;
        crumbEl.className = `breadcrumb-item${isLast ? " active" : ""}`;
        crumbEl.textContent = crumb.name;
        if (!isLast) {
            crumbEl.addEventListener("click", () => navigateToFolder(crumb.id, crumb.name));
        }
        breadcrumbBar.appendChild(crumbEl);
    });
}

// ══════════════════════════════════════════════
//  Folders
// ══════════════════════════════════════════════
async function loadFolders() {
    try {
        const url = currentFolderId !== null
            ? `/api/folders?parent_id=${currentFolderId}`
            : `/api/folders`;
        const res = await fetch(url);
        if (res.status === 401) return showLoginScreen();
        allFolders = await res.json();

        // Render Sidebar tree
        if (folderList) {
            folderList.innerHTML = "";
            if (allFolders.length === 0 && currentFolderId === null) {
                const li = document.createElement("li");
                li.className = "folder-item no-folders";
                li.innerHTML = `
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                        <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/>
                    </svg>
                    <span class="folder-name">No folders created</span>
                `;
                folderList.appendChild(li);
            } else {
                allFolders.forEach(f => {
                    const li = document.createElement("li");
                    li.className = `folder-item${currentFolderId === f.id ? " active" : ""}`;
                    li.innerHTML = `
                        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                            <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/>
                        </svg>
                        <span class="folder-name">${escapeHtml(f.name)}</span>
                        <button class="folder-more" onclick="event.stopPropagation(); showFolderMenu(event, ${f.id}, ${jsStr(f.name)})" title="Options">
                            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                                <circle cx="12" cy="5" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="12" cy="19" r="1"/>
                            </svg>
                        </button>
                    `;
                    li.addEventListener("click", () => navigateToFolder(f.id, f.name));
                    folderList.appendChild(li);
                });
            }
        }

        // Render Sub-folders Grid on canvas
        if (subfoldersContainer && subfoldersGrid) {
            if (allFolders.length > 0) {
                subfoldersContainer.classList.remove("hidden");
                subfoldersGrid.innerHTML = "";
                allFolders.forEach(f => {
                    const card = document.createElement("div");
                    card.className = "folder-card";
                    card.innerHTML = `
                        <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                            <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/>
                        </svg>
                        <span class="folder-card-title">${escapeHtml(f.name)}</span>
                    `;
                    card.addEventListener("click", () => navigateToFolder(f.id, f.name));
                    subfoldersGrid.appendChild(card);
                });
            } else {
                subfoldersContainer.classList.add("hidden");
            }
        }

        await loadFiles();
    } catch (err) {
        console.error("Failed to load folders:", err);
    }
}

// ── Folder context menu ──
function showFolderMenu(event, folderId, folderName) {
    contextMenuFolderId = folderId;
    contextMenuFolderName = folderName;
    contextMenu.classList.remove("hidden");
    contextMenu.style.top = event.clientY + "px";
    contextMenu.style.left = event.clientX + "px";
}

document.addEventListener("click", () => {
    if (contextMenu) contextMenu.classList.add("hidden");
});

function renameFolderAction() {
    contextMenu.classList.add("hidden");
    const folderId = contextMenuFolderId;
    const original = contextMenuFolderName;

    openModal({
        title: "Rename folder",
        input: { label: "Folder name", value: original },
        confirmLabel: "Rename",
        onSubmit: async (newName) => {
            if (!newName || newName === original) return false;
            const res = await fetch(`/api/folders/${folderId}`, {
                method: "PUT",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ name: newName }),
            });
            const data = await res.json().catch(() => ({}));
            if (!res.ok) throw new Error(data.detail || "Rename failed");
            loadFolders();
        },
    });
}

async function deleteFolderAction() {
    contextMenu.classList.add("hidden");
    const folderId = contextMenuFolderId;
    const name = contextMenuFolderName;

    const ok = await confirmDialog({
        title: "Delete folder",
        message: `“${name}” and every file inside it will be removed from Telegram storage. This cannot be undone.`,
        confirmLabel: "Delete folder",
    });
    if (!ok) return;

    try {
        const res = await fetch(`/api/folders/${folderId}`, { method: "DELETE" });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.detail || "Delete failed");
        loadFolders();
    } catch (err) {
        showErrorToast(err.message);
    }
}

// ── Dialog (create / rename / confirm) ──
let modalSubmit = null;
let modalOnClose = null;

/**
 * openModal({ title, message?, input?, confirmLabel?, danger?, onSubmit })
 * `input: null` hides the text field (confirm dialogs); `onSubmit` may be async
 * and should throw to display an inline error instead of closing.
 */
function openModal({ title, message = "", input = null, confirmLabel = "Create", danger = false, onSubmit }) {
    modalTitle.textContent = title;

    const messageEl = $("modal-message");
    if (messageEl) {
        messageEl.textContent = message;
        messageEl.classList.toggle("hidden", !message);
    }

    const field = $("modal-field");
    const fieldLabel = field ? field.querySelector(".field-label") : null;
    if (fieldLabel && input && input.label) fieldLabel.textContent = input.label;
    if (field) field.classList.toggle("hidden", !input);
    modalInput.value = input ? (input.value || "") : "";

    modalError.classList.add("hidden");
    modalConfirm.textContent = confirmLabel;
    modalConfirm.classList.toggle("btn-danger", !!danger);

    modalSubmit = onSubmit || null;
    modalOnClose = null;
    modalOverlay.classList.remove("hidden");
    if (input) modalInput.focus();
}

function closeModal() {
    modalOverlay.classList.add("hidden");
    modalSubmit = null;
    const onClose = modalOnClose;
    modalOnClose = null;
    if (onClose) onClose();
}

async function confirmModal() {
    if (!modalSubmit) return closeModal();

    const field = $("modal-field");
    const needsInput = field ? !field.classList.contains("hidden") : false;
    const value = modalInput.value.trim();
    if (needsInput && !value) {
        modalError.textContent = "This field is required";
        modalError.classList.remove("hidden");
        return;
    }

    modalConfirm.disabled = true;
    try {
        const keepOpen = await modalSubmit(value);
        if (keepOpen !== false) closeModal();
    } catch (err) {
        modalError.textContent = err.message || "Something went wrong";
        modalError.classList.remove("hidden");
    } finally {
        modalConfirm.disabled = false;
    }
}

/** Styled replacement for window.confirm(). */
function confirmDialog({ title, message, confirmLabel = "Confirm", danger = true }) {
    return new Promise(resolve => {
        let answered = false;
        openModal({
            title, message, input: null, confirmLabel, danger,
            onSubmit: () => { answered = true; resolve(true); return true; },
        });
        modalOnClose = () => { if (!answered) resolve(false); };
    });
}

modalInput?.addEventListener("keydown", (e) => { if (e.key === "Enter") confirmModal(); });

window.addEventListener("keydown", (e) => {
    if (modalOverlay.classList.contains("hidden")) return;
    if (e.key === "Escape") { e.preventDefault(); closeModal(); }
    else if (e.key === "Enter") { e.preventDefault(); confirmModal(); }
});

function showCreateFolderModal() {
    const inFolder = currentFolderId !== null;
    openModal({
        title: inFolder ? `New sub-folder in “${currentFolderName}”` : "New vault folder",
        input: { label: "Folder name", value: "" },
        confirmLabel: "Create",
        onSubmit: async (name) => {
            const body = { name };
            if (inFolder) body.parent_id = currentFolderId;

            const res = await fetch("/api/folders", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(body),
            });
            const data = await res.json().catch(() => ({}));
            if (!res.ok) throw new Error(data.detail || "Failed to create folder");
            loadFolders();
        },
    });
}

// ══════════════════════════════════════════════
//  Files Rendering & View Modes
// ══════════════════════════════════════════════
async function loadFiles() {
    if (currentFolderId === null) {
        allFiles = [];
        renderFilesView();
        if (rootCountBadge) rootCountBadge.textContent = allFolders.length;
        return;
    }

    try {
        const res = await fetch(`/api/folders/${currentFolderId}/files`);
        if (res.status === 401) return showLoginScreen();
        allFiles = await res.json();
        renderFilesView();
    } catch (err) {
        console.error("Failed to load files:", err);
    }
}

function getFilteredFiles() {
    return allFiles.filter(file => {
        // Search filter
        if (searchQuery && !file.name.toLowerCase().includes(searchQuery.toLowerCase())) {
            return false;
        }
        // Category filter
        if (currentCategory === "all") return true;
        const ext = getFileExt(file.name);
        if (currentCategory === "images") return IMAGE_EXTS.includes(ext);
        if (currentCategory === "video") return VIDEO_EXTS.includes(ext) || ['.avi', '.flv', '.wmv', '.mpeg', '.mpg', '.3gp'].includes(ext);
        if (currentCategory === "docs") return ext === '.pdf' || TEXT_EXTS.includes(ext)
            || ['.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx', '.odt', '.ods', '.odp', '.rtf', '.epub'].includes(ext);
        if (currentCategory === "audio") return AUDIO_EXTS.includes(ext);
        if (currentCategory === "archives") return ['.zip', '.rar', '.7z', '.tar', '.gz', '.bz2', '.xz', '.iso', '.dmg'].includes(ext);
        return true;
    }).sort((a, b) => {
        let valA = a[sortKey];
        let valB = b[sortKey];
        if (sortKey === "type") {
            valA = getFileExt(a.name);
            valB = getFileExt(b.name);
        }
        if (typeof valA === "string") {
            return sortAsc ? valA.localeCompare(valB) : valB.localeCompare(valA);
        }
        return sortAsc ? valA - valB : valB - valA;
    });
}

function renderFilesView() {
    const filtered = getFilteredFiles();
    if (itemsCountLabel) itemsCountLabel.textContent = `${filtered.length} item${filtered.length === 1 ? '' : 's'}`;

    if (filtered.length === 0 && currentFolderId !== null && allFolders.length === 0) {
        emptyState.classList.remove("hidden");
        filesCardGrid.classList.add("hidden");
        filesTableWrap.classList.add("hidden");
        return;
    } else {
        emptyState.classList.add("hidden");
    }

    if (viewMode === "grid") {
        filesCardGrid.classList.remove("hidden");
        filesTableWrap.classList.add("hidden");
        renderCardGrid(filtered);
    } else {
        filesCardGrid.classList.add("hidden");
        filesTableWrap.classList.remove("hidden");
        renderListTable(filtered);
    }
}

const legacyPeekCache = new Map();
let legacyPeekActive = 0;
const legacyPeekQueue = [];

function enqueueLegacyPeek(fn) {
    return new Promise((resolve) => {
        const run = () => {
            legacyPeekActive++;
            Promise.resolve()
                .then(fn)
                .then(resolve, () => resolve(null))
                .finally(() => {
                    legacyPeekActive = Math.max(0, legacyPeekActive - 1);
                    if (legacyPeekQueue.length) {
                        const nxt = legacyPeekQueue.shift();
                        setTimeout(nxt, 45);
                    }
                });
        };
        if (legacyPeekActive < 2) run();
        else legacyPeekQueue.push(run);
    });
}

function fetchLegacyPeek(fileId) {
    const key = `${currentFolderId}:${fileId}`;
    if (legacyPeekCache.has(key)) return Promise.resolve(legacyPeekCache.get(key));
    return enqueueLegacyPeek(() =>
        fetch(`/api/folders/${currentFolderId}/peek/${encodeURIComponent(fileId)}`)
            .then(r => (r.ok ? r.json() : null))
            .then(data => {
                if (data) legacyPeekCache.set(key, data);
                return data;
            })
            .catch(() => null)
    );
}

const legacyBlobCache = new Map();
const legacyBlobInFlight = new Map();

function fetchLegacyCoverBlob(url) {
    if (legacyBlobCache.has(url)) {
        const c = legacyBlobCache.get(url);
        return Promise.resolve(c === "FAIL" ? null : c);
    }
    if (legacyBlobInFlight.has(url)) return legacyBlobInFlight.get(url);
    const p = enqueueLegacyPeek(async () => {
        for (let i = 0; i < 2; i++) {
            try {
                const res = await fetch(url, { credentials: "same-origin" });
                if (res.status === 204 || res.status === 404) return null;
                if (res.ok) {
                    const ct = (res.headers.get("content-type") || "").toLowerCase();
                    if (!ct.startsWith("image/") && ct.includes("text/html")) {
                        await new Promise(r => setTimeout(r, 800 * (i + 1)));
                        continue;
                    }
                    const blob = await res.blob();
                    if (blob && blob.size > 0) {
                        const obj = URL.createObjectURL(blob);
                        legacyBlobCache.set(url, obj);
                        return obj;
                    }
                    return null;
                }
                if (res.status === 403 || res.status === 429 || res.status >= 500) {
                    await new Promise(r => setTimeout(r, 800 * (i + 1)));
                    continue;
                }
                return null;
            } catch {
                await new Promise(r => setTimeout(r, 600 * (i + 1)));
            }
        }
        return null;
    }).then(obj => {
        if (!obj) legacyBlobCache.set(url, "FAIL");
        return obj;
    }).finally(() => legacyBlobInFlight.delete(url));
    legacyBlobInFlight.set(url, p);
    return p;
}

function buildLegacyCoverHtml(file, ext, iconSvg) {
    if (IMAGE_EXTS.includes(ext)) {
        return `<div class="thumb-doc-mini" data-legacy-img="1">${iconSvg}</div>`;
    }
    if (VIDEO_EXTS.includes(ext)) {
        return `
            <div data-legacy-video="1" style="width:100%;height:100%;"></div>
            <div class="thumb-play-overlay"><span class="thumb-play-circle"><svg viewBox="0 0 16 16" fill="currentColor"><path d="M5 3.4 13 8l-8 4.6V3.4Z"/></svg></span></div>
            <span class="thumb-duration-badge" data-legacy-dur="${escapeAttr(file.id)}">${escapeHtml(file.duration_str || "Video")}</span>
        `;
    }
    if (ext === ".pdf" || (typeof isOfficeExt === "function" && isOfficeExt(ext) && !(typeof isSpreadsheetExt === "function" && isSpreadsheetExt(ext)))) {
        return `<div class="thumb-doc-mini" data-legacy-doc-img="1"><div class="thumb-doc-mini-title">${escapeHtml((file.name || "Document").replace(/\.[^.]+$/, ""))}</div><div class="thumb-doc-mini-lines"></div></div>`;
    }
    if ((typeof isSpreadsheetExt === "function" && isSpreadsheetExt(ext)) || ext === ".csv" || ext === ".tsv") {
        const title = escapeHtml((file.name || "Sheet").replace(/\.[^.]+$/, ""));
        return `<div class="thumb-sheet-mini" data-legacy-sheet="${escapeAttr(file.id)}"><div class="thumb-doc-mini-title">${title}</div><div class="thumb-doc-mini-lines">Loading sheet…</div></div>`;
    }
    if (TEXT_EXTS.includes(ext)) {
        const title = escapeHtml((file.name || "Document").replace(/\.[^.]+$/, ""));
        return `<div class="thumb-doc-mini" data-legacy-doc="${escapeAttr(file.id)}"><div class="thumb-doc-mini-title">${title}</div><div class="thumb-doc-mini-lines"></div></div>`;
    }
    return iconSvg;
}

function hydrateLegacyCardCover(card, file, ext) {
    const thumbUrl = `/api/folders/${currentFolderId}/thumbnail/${encodeURIComponent(file.id)}`;
    const imgSlot = card.querySelector("[data-legacy-img]");
    if (imgSlot) {
        (async () => {
            const u = (await fetchLegacyCoverBlob(thumbUrl)) || (await fetchLegacyCoverBlob(previewSrc(file)));
            if (!u || !card.isConnected || !imgSlot.parentElement) return;
            const im = document.createElement("img");
            im.className = "thumb-cover-img";
            im.src = u;
            im.alt = file.name;
            imgSlot.replaceWith(im);
        })();
    }
    const vidSlot = card.querySelector("[data-legacy-video]");
    if (vidSlot) {
        fetchLegacyCoverBlob(thumbUrl).then(u => {
            if (!u || !card.isConnected || !vidSlot.isConnected) return;
            const im = document.createElement("img");
            im.className = "thumb-cover-img";
            im.src = u;
            im.alt = file.name;
            vidSlot.appendChild(im);
        });
    }
    const docSlot = card.querySelector("[data-legacy-doc-img]");
    if (docSlot) {
        fetchLegacyCoverBlob(thumbUrl).then(u => {
            if (!card.isConnected || !docSlot.parentElement) return;
            if (u) {
                const im = document.createElement("img");
                im.className = "thumb-cover-img";
                im.src = u;
                im.alt = file.name;
                docSlot.replaceWith(im);
            } else {
                hydrateLegacyPeekTarget(card, file);
            }
        });
    }
    if (VIDEO_EXTS.includes(ext) && !file.duration_str) {
        fetchLegacyPeek(file.id).then(data => {
            if (!data || !data.duration_str || !card.isConnected) return;
            const b = card.querySelector(`[data-legacy-dur="${CSS.escape(file.id)}"]`);
            if (b) b.textContent = data.duration_str;
        });
    } else if (
        (typeof isSpreadsheetExt === "function" && isSpreadsheetExt(ext)) ||
        ext === ".csv" || ext === ".tsv" || TEXT_EXTS.includes(ext)
    ) {
        hydrateLegacyPeekTarget(card, file);
    }
}

function hydrateLegacyPeekTarget(card, file) {
    fetchLegacyPeek(file.id).then(data => {
        if (!data || !card.isConnected) return;
        const sheetEl = card.querySelector(`[data-legacy-sheet="${CSS.escape(file.id)}"] .thumb-doc-mini-lines`);
        if (sheetEl) {
            const rows = data.kind === "sheet" && Array.isArray(data.rows)
                ? data.rows
                : Array.isArray(data.lines) ? data.lines.slice(0, 5).map(l => l.split(l.includes("\t") ? "\t" : ",")) : null;
            if (rows && rows.length) {
                const cols = Math.min(3, rows[0].length);
                const th = rows[0].slice(0, cols).map(c => `<th>${escapeHtml(c)}</th>`).join("");
                const tb = rows.slice(1, 5).map(r => `<tr>${rows[0].slice(0, cols).map((_, i) => `<td>${escapeHtml(r[i] ?? "")}</td>`).join("")}</tr>`).join("");
                sheetEl.innerHTML = `<table><thead><tr>${th}</tr></thead><tbody>${tb}</tbody></table>`;
            }
            return;
        }
        const docEl = card.querySelector(`[data-legacy-doc="${CSS.escape(file.id)}"] .thumb-doc-mini-lines`);
        if (docEl) {
            const lines = Array.isArray(data.lines) && data.lines.length ? data.lines : (data.slides?.[0]?.texts || []);
            if (lines.length) {
                docEl.innerHTML = lines.filter(Boolean).slice(0, 4).map(l => `<div>${escapeHtml(l)}</div>`).join("");
            }
        }
    });
}

function renderCardGrid(files) {
    filesCardGrid.innerHTML = "";
    files.forEach(file => {
        const card = document.createElement("div");
        const isSelected = selectedFile && selectedFile.id === file.id;
        card.className = `file-grid-card${isSelected ? " selected" : ""}`;

        const ext = getFileExt(file.name);
        const iconSvg = getFileIconSvg(ext);
        const previewable = isPreviewable(file.id);

        card.innerHTML = `
            <div class="card-thumb-box">
                ${buildLegacyCoverHtml(file, ext, iconSvg)}
            </div>
            <div class="card-meta">
                <span class="card-filename" title="${escapeAttr(file.name)}">${escapeHtml(file.name)}</span>
                <div class="card-sub-info">
                    <span>${ext.toUpperCase().replace('.', '') || 'FILE'}</span>
                    <span>${formatBytes(file.size)}</span>
                </div>
            </div>
            <div class="card-actions-row" onclick="event.stopPropagation()">
                ${previewable ? `<button class="card-btn" onclick="previewFile(${jsStr(file.id)})" title="Preview">View</button>` : ''}
                <button class="card-btn" onclick="downloadFile(${jsStr(file.id)})" title="Download">Get</button>
                <button class="card-btn delete-btn" onclick="deleteFile(${jsStr(file.id)})" title="Delete">✕</button>
            </div>
        `;

        hydrateLegacyCardCover(card, file, ext);

        card.addEventListener("click", () => {
            selectFile(file);
            document.querySelectorAll(".file-grid-card").forEach(c => c.classList.remove("selected"));
            card.classList.add("selected");
        });

        card.addEventListener("dblclick", () => {
            if (previewable) previewFile(file.id);
            else downloadFile(file.id);
        });

        filesCardGrid.appendChild(card);
    });
}

function renderListTable(files) {
    filesTbody.innerHTML = "";
    files.forEach(file => {
        const tr = document.createElement("tr");
        const isSelected = selectedFile && selectedFile.id === file.id;
        if (isSelected) tr.classList.add("selected");

        const ext = getFileExt(file.name);
        const iconSvg = getFileIconSvg(ext);
        const previewable = isPreviewable(file.id);

        tr.innerHTML = `
            <td>
                <div class="file-name-cell">
                    <div class="file-icon-small">${iconSvg}</div>
                    <span class="file-name" title="${escapeAttr(file.name)}">${escapeHtml(file.name)}</span>
                </div>
            </td>
            <td class="col-type">${ext.toUpperCase().replace('.', '') || 'FILE'}</td>
            <td class="col-size">${formatBytes(file.size)}</td>
            <td>
                <div class="actions" onclick="event.stopPropagation()">
                    ${previewable ? `<button class="btn-action preview" onclick="previewFile(${jsStr(file.id)})" title="Preview">Preview</button>` : ''}
                    <button class="btn-action download" onclick="downloadFile(${jsStr(file.id)})">Download</button>
                    <button class="btn-action delete" onclick="deleteFile(${jsStr(file.id)})">Delete</button>
                </div>
            </td>
        `;

        tr.addEventListener("click", () => {
            selectFile(file);
            document.querySelectorAll("#files-tbody tr").forEach(r => r.classList.remove("selected"));
            tr.classList.add("selected");
        });

        tr.addEventListener("dblclick", () => {
            if (previewable) previewFile(file.id);
            else downloadFile(file.id);
        });

        filesTbody.appendChild(tr);
    });
}

// ══════════════════════════════════════════════
//  Inspector Details Sidebar
// ══════════════════════════════════════════════
function selectFile(file) {
    selectedFile = file;
    updateInspector();
    // Auto-open inspector if collapsed
    if (inspectorPane.classList.contains("collapsed")) {
        inspectorPane.classList.remove("collapsed");
        inspectorToggleBtn.classList.add("active");
    }
}

function updateInspector() {
    if (!inspectorContent) return;

    if (!selectedFile) {
        inspectorContent.innerHTML = `
            <div class="inspector-empty">
                <svg width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1"><rect x="3" y="3" width="18" height="18" rx="2" ry="2"/><line x1="9" y1="3" x2="9" y2="21"/></svg>
                <p>Select any file to inspect metadata, storage chunks, and actions.</p>
            </div>
        `;
        return;
    }

    const ext = getFileExt(selectedFile.name);
    const iconSvg = getFileIconSvg(ext);
    const previewable = isPreviewable(selectedFile.id);

    inspectorContent.innerHTML = `
        <div class="inspector-card-active">
            <div class="inspector-preview-box">
                ${iconSvg}
            </div>

            <div class="inspector-details-list">
                <div class="detail-row">
                    <span class="detail-k">Filename</span>
                    <span class="detail-v" title="${escapeAttr(selectedFile.name)}">${escapeHtml(selectedFile.name)}</span>
                </div>
                <div class="detail-row">
                    <span class="detail-k">File Size</span>
                    <span class="detail-v">${formatBytes(selectedFile.size)}</span>
                </div>
                <div class="detail-row">
                    <span class="detail-k">Extension</span>
                    <span class="detail-v">${ext.toUpperCase() || 'NONE'}</span>
                </div>
                <div class="detail-row">
                    <span class="detail-k">Storage</span>
                    <span class="detail-v" style="color:var(--accent)">Telegram Doc (Raw)</span>
                </div>
                <div class="detail-row">
                    <span class="detail-k">Compression</span>
                    <span class="detail-v">0% (Lossless)</span>
                </div>
            </div>

            <div class="inspector-actions-box">
                ${previewable ? `
                    <button class="inspector-action-btn primary" onclick="previewFile(${jsStr(selectedFile.id)})">
                        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>
                        Full Preview
                    </button>
                ` : ''}
                <button class="inspector-action-btn secondary" onclick="downloadFile(${jsStr(selectedFile.id)})">
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg>
                    Download File
                </button>
                <button class="inspector-action-btn danger" onclick="deleteFile(${jsStr(selectedFile.id)})">
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>
                    Delete from Vault
                </button>
            </div>
        </div>
    `;
}

function toggleInspector() {
    inspectorPane.classList.toggle("collapsed");
    inspectorToggleBtn.classList.toggle("active");
}

function closeInspector() {
    inspectorPane.classList.add("collapsed");
    inspectorToggleBtn.classList.remove("active");
}

// ══════════════════════════════════════════════
//  Search & Filter Controls
// ══════════════════════════════════════════════
function handleSearch(val) {
    searchQuery = val.trim();
    if (searchClearBtn) {
        if (searchQuery) searchClearBtn.classList.remove("hidden");
        else searchClearBtn.classList.add("hidden");
    }
    renderFilesView();
}

function clearSearch() {
    if (searchInput) searchInput.value = "";
    handleSearch("");
}

function setCategoryFilter(category) {
    currentCategory = category;
    document.querySelectorAll(".category-filter-chips .chip").forEach(c => {
        if (c.textContent.toLowerCase() === category.toLowerCase() ||
            (category === "all" && c.textContent.toLowerCase() === "all") ||
            (category === "video" && c.textContent.toLowerCase() === "videos") ||
            (category === "docs" && c.textContent.toLowerCase() === "documents")) {
            c.classList.add("active");
        } else {
            c.classList.remove("active");
        }
    });
    renderFilesView();
}

function setViewMode(mode) {
    viewMode = mode;
    $("view-grid-btn")?.classList.toggle("active", mode === "grid");
    $("view-list-btn")?.classList.toggle("active", mode === "list");
    renderFilesView();
}

function sortFiles(key) {
    if (sortKey === key) {
        sortAsc = !sortAsc;
    } else {
        sortKey = key;
        sortAsc = true;
    }
    renderFilesView();
}

// ══════════════════════════════════════════════
//  File Uploading
// ══════════════════════════════════════════════
function triggerUpload() {
    if (currentFolderId === null) {
        showErrorToast("Open a folder first: uploads are stored inside folders.");
        return;
    }
    fileInput.click();
}

fileInput?.addEventListener("change", (e) => {
    if (e.target.files.length > 0) handleFiles(e.target.files);
    fileInput.value = "";
});

function setupDragDrop() {
    const mainContent = document.querySelector(".browser-pane");
    if (!mainContent) return;

    mainContent.addEventListener("dragover", (e) => {
        e.preventDefault();
        if (currentFolderId !== null) {
            dropZone.classList.add("drag-over");
        }
    });

    mainContent.addEventListener("dragleave", (e) => {
        if (!mainContent.contains(e.relatedTarget)) {
            dropZone.classList.remove("drag-over");
        }
    });

    mainContent.addEventListener("drop", (e) => {
        e.preventDefault();
        dropZone.classList.remove("drag-over");
        if (currentFolderId === null) {
            showErrorToast("Open a folder first: uploads are stored inside folders.");
            return;
        }
        if (e.dataTransfer.files.length > 0) handleFiles(e.dataTransfer.files);
    });
}

async function handleFiles(files) {
    for (let i = 0; i < files.length; i++) {
        await uploadFile(files[i]);
    }
}

// Active upload XHR and upload ID — stored globally so the cancel button can abort it
let currentUploadXHR = null;
let currentUploadId = null;

function cancelUpload() {
    if (currentUploadId) {
        fetch(`/api/upload/cancel/${currentUploadId}`, { method: "POST" }).catch(() => {});
    }
    if (currentUploadXHR) {
        currentUploadXHR.abort();
        currentUploadXHR = null;
    }
}

async function uploadFile(file) {
    progressCont.classList.remove("hidden");
    uploadFilename.textContent = `Preparing ${file.name}…`;
    uploadPercent.textContent = "0%";
    progressFill.style.width = "0%";
    progressFill.style.background = "";

    // Show cancel button
    const cancelBtn = document.getElementById("upload-cancel-btn");
    if (cancelBtn) cancelBtn.classList.remove("hidden");

    const uploadId = "up_" + Math.random().toString(36).substring(2, 10) + "_" + Date.now().toString(36);
    currentUploadId = uploadId;

    const formData = new FormData();
    formData.append("file", file);

    try {
        await new Promise((resolve, reject) => {
            const xhr = new XMLHttpRequest();
            currentUploadXHR = xhr;
            let ndjsonOffset = 0;       // how far we've parsed in responseText
            let serverPhaseBegan = false;

            let lastBytes = 0;
            let lastTime = Date.now();
            let currentSpeed = "";

            // ── Phase 1: Browser → Server ──
            xhr.upload.addEventListener("progress", (e) => {
                if (e.lengthComputable && !serverPhaseBegan) {
                    uploadFilename.textContent = `Sending to server (${formatBytes(e.loaded)} / ${formatBytes(e.total)})…`;
                    uploadPercent.textContent = "0%";
                    progressFill.style.width = "0%";
                }
            });

            // ── Phase 2: Server processing & Telegram upload (0% – 100%) ──
            xhr.onprogress = () => {
                const text = xhr.responseText;
                if (!text || text.length <= ndjsonOffset) return;

                const newData = text.substring(ndjsonOffset);
                ndjsonOffset = text.length;

                const lines = newData.split("\n");
                for (const line of lines) {
                    if (!line.trim()) continue;
                    let ev;
                    try { ev = JSON.parse(line); } catch (_) { continue; }
                    serverPhaseBegan = true;

                    if (ev.stage === "hashing") {
                        progressFill.style.width = "0%";
                        uploadPercent.textContent = "0%";
                        uploadFilename.textContent = `Verifying hash…`;
                    } else if (ev.stage === "splitting") {
                        progressFill.style.width = "0%";
                        uploadPercent.textContent = "0%";
                        uploadFilename.textContent = `Preparing chunks…`;
                    } else if (ev.stage === "uploading") {
                        const pct = Math.max(0, Math.min(99, ev.progress ?? 0));
                        progressFill.style.width = pct + "%";
                        uploadPercent.textContent = pct + "%";
                        if (ev.bytes_uploaded != null && ev.total_bytes != null) {
                            const now = Date.now();
                            const dt = (now - lastTime) / 1000;
                            if (dt >= 0.5) {
                                const db = ev.bytes_uploaded - lastBytes;
                                if (db > 0) {
                                    currentSpeed = " • " + formatBytes(Math.round(db / dt)) + "/s";
                                }
                                lastBytes = ev.bytes_uploaded;
                                lastTime = now;
                            }
                            const partInfo = ev.total_chunks > 1 ? `part ${ev.chunk}/${ev.total_chunks} • ` : "";
                            uploadFilename.textContent = `Uploading to Telegram (${partInfo}${formatBytes(ev.bytes_uploaded)} / ${formatBytes(ev.total_bytes)}${currentSpeed})…`;
                        } else {
                            uploadFilename.textContent = `Uploading ${file.name} to Telegram…`;
                        }
                    } else if (ev.stage === "replacing") {
                        uploadFilename.textContent = `Updating file record…`;
                    } else if (ev.stage === "done") {
                        progressFill.style.width = "100%";
                        uploadPercent.textContent = "100%";
                        uploadFilename.textContent = `Uploaded ${file.name} ✓`;
                    } else if (ev.stage === "error") {
                        reject(new Error(ev.detail || "Upload failed"));
                        return;
                    }
                }
            };

            xhr.addEventListener("load", () => {
                currentUploadXHR = null;
                currentUploadId = null;
                xhr.onprogress();
                if (xhr.status >= 200 && xhr.status < 300) {
                    progressFill.style.width = "100%";
                    uploadPercent.textContent = "100%";
                    uploadFilename.textContent = `Uploaded ${file.name} ✓`;
                    resolve();
                } else {
                    try {
                        const err = JSON.parse(xhr.responseText);
                        reject(new Error(err.detail || "Upload failed"));
                    } catch (_) {
                        reject(new Error("Upload failed"));
                    }
                }
            });

            xhr.addEventListener("error", () => {
                currentUploadXHR = null;
                currentUploadId = null;
                reject(new Error("Network error"));
            });

            xhr.addEventListener("abort", () => {
                currentUploadXHR = null;
                currentUploadId = null;
                reject(new Error("Upload cancelled"));
            });

            xhr.open("POST", `/api/folders/${currentFolderId}/upload`);
            xhr.setRequestHeader("X-Upload-ID", uploadId);
            xhr.send(formData);
        });

        // Hide cancel button
        if (cancelBtn) cancelBtn.classList.add("hidden");

        setTimeout(() => {
            progressCont.classList.add("hidden");
            progressFill.style.width = "0%";
        }, 2000);

        loadFiles();
    } catch (err) {
        currentUploadXHR = null;
        currentUploadId = null;
        const cancelBtn = document.getElementById("upload-cancel-btn");
        if (cancelBtn) cancelBtn.classList.add("hidden");

        if (err.message === "Upload cancelled") {
            uploadFilename.textContent = `Cancelled: ${file.name}`;
            uploadPercent.textContent = "—";
            progressFill.style.background = "var(--txt-3, #888)";
        } else {
            uploadFilename.textContent = `Error: ${err.message}`;
            progressFill.style.background = "var(--danger)";
        }
        setTimeout(() => {
            progressCont.classList.add("hidden");
            progressFill.style.background = "";
            progressFill.style.width = "0%";
            uploadPercent.textContent = "0%";
        }, 3000);
    }
}

/** Format bytes into a human-readable string */
function formatBytes(bytes) {
    if (bytes === 0) return "0 B";
    const k = 1024;
    const sizes = ["B", "KB", "MB", "GB"];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return parseFloat((bytes / Math.pow(k, i)).toFixed(1)) + " " + sizes[i];
}

// ══════════════════════════════════════════════
//  File Download & Delete
// ══════════════════════════════════════════════
async function downloadFile(fileId) {
    const url = `/api/folders/${currentFolderId}/download/${encodeURIComponent(fileId)}`;
    const toast = showToast(`Downloading ${fileId}…`);

    try {
        const res = await fetch(url);
        if (!res.ok) {
            const text = await res.text();
            throw new Error(`Download failed: ${res.status} - ${text}`);
        }
        const blob = await res.blob();
        const a = document.createElement("a");
        a.href = URL.createObjectURL(blob);
        a.download = fileId;
        document.body.appendChild(a);
        a.click();
        a.remove();
        URL.revokeObjectURL(a.href);
        setToast(toast, `Saved ${fileId}`);
    } catch (err) {
        setToast(toast, `Error: ${err.message}`, true);
    }
    dismissToast(toast);
}

async function deleteFile(fileId) {
    const ok = await confirmDialog({
        title: "Delete file",
        message: `“${fileId}” will be removed from Telegram storage. This cannot be undone.`,
        confirmLabel: "Delete file",
    });
    if (!ok) return;

    try {
        const res = await fetch(`/api/folders/${currentFolderId}/files/${encodeURIComponent(fileId)}`, {
            method: "DELETE",
        });
        if (!res.ok) {
            const data = await res.json().catch(() => ({}));
            throw new Error(data.detail || "Delete failed");
        }
        if (selectedFile && selectedFile.id === fileId) {
            selectedFile = null;
            updateInspector();
        }
        loadFiles();
    } catch (err) {
        showErrorToast(`Delete failed: ${err.message}`);
    }
}

// ══════════════════════════════════════════════
//  Preview Lightbox
// ══════════════════════════════════════════════
//  Google Photos Style Multi-File Gallery Previewer
// ══════════════════════════════════════════════
let galleryQueue = [];
let galleryIndex = 0;
let gallerySideBySide = false;
let gallerySlideshowActive = false;
let gallerySlideshowTimer = null;
let gallerySlideshowProgressTimer = null;
let gallerySlideshowDuration = 4000;
let activeGalleryModal = null;
let galleryZoomCleanup = null;

// ── Extension groups (keep in sync with api/routes.py) ──
const IMAGE_EXTS = ['.jpg', '.jpeg', '.png', '.gif', '.webp', '.avif', '.bmp', '.svg', '.ico'];
const VIDEO_EXTS = ['.mp4', '.webm', '.mov', '.mkv', '.m4v'];
const AUDIO_EXTS = ['.mp3', '.wav', '.ogg', '.oga', '.m4a', '.flac', '.aac', '.opus'];
const TEXT_EXTS = [
    '.txt', '.text', '.md', '.markdown', '.rst', '.log', '.csv', '.tsv', '.json', '.jsonl',
    '.xml', '.yaml', '.yml', '.toml', '.ini', '.cfg', '.conf', '.env', '.properties',
    '.html', '.htm', '.xhtml', '.css', '.scss', '.sass', '.less', '.js', '.mjs', '.cjs',
    '.jsx', '.ts', '.tsx', '.vue', '.svelte', '.py', '.pyw', '.rb', '.php', '.pl', '.lua',
    '.r', '.go', '.rs', '.java', '.kt', '.kts', '.swift', '.c', '.h', '.cpp', '.cc', '.cxx',
    '.hpp', '.cs', '.m', '.mm', '.sql', '.sh', '.bash', '.zsh', '.fish', '.bat', '.cmd',
    '.ps1', '.dockerfile', '.makefile', '.gitignore', '.editorconfig', '.diff', '.patch',
    '.tex', '.graphql', '.gql', '.proto', '.tf', '.gradle', '.rake', '.asm', '.v', '.ex',
    '.exs', '.clj', '.hs', '.scala', '.dart', '.groovy', '.vb', '.pas', '.nim', '.zig'
];

function isPreviewable(fileId) {
    const ext = getFileExt(fileId);
    if (!ext) return true; // extension-less files (README, .env …) preview as text
    return ext === '.pdf'
        || IMAGE_EXTS.includes(ext)
        || VIDEO_EXTS.includes(ext)
        || AUDIO_EXTS.includes(ext)
        || TEXT_EXTS.includes(ext)
        || (typeof isOfficeExt === 'function' && isOfficeExt(ext))
        || (typeof isArchiveFilename === 'function' && isArchiveFilename(fileId));
}

/**
 * Preview URL for a file. The `v` query carries the content hash so a
 * re-uploaded file always gets a fresh response instead of a cached preview.
 */
function previewSrc(file) {
    const id = (file && typeof file === 'object') ? file.id : file;
    const version = (file && typeof file === 'object' && file.hash) ? `?v=${encodeURIComponent(file.hash)}` : '';
    return `/api/folders/${currentFolderId}/preview/${encodeURIComponent(id)}${version}`;
}

function isImageExt(ext) { return IMAGE_EXTS.includes(ext); }
function isVideoExt(ext) { return VIDEO_EXTS.includes(ext); }
function isAudioExt(ext) { return AUDIO_EXTS.includes(ext); }

// ══════════════════════════════════════════════
//  Text / code preview (shared by Quick Look and the gallery)
// ══════════════════════════════════════════════
function buildTextPreviewShell(label) {
    return `
        <div class="preview-text-shell">
            <div class="preview-text-bar">
                <span class="preview-text-label">${escapeHtml(label || 'Text preview')}</span>
                <span class="preview-text-meta" data-text-meta></span>
                <button class="btn btn-quiet" type="button" data-text-wrap title="Toggle line wrapping">Wrap: on</button>
                <button class="btn btn-quiet" type="button" data-text-copy title="Copy the whole file">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>
                    <span data-text-copy-label>Copy</span>
                </button>
            </div>
            <pre class="preview-code-container" tabindex="0"><code></code></pre>
        </div>
    `;
}

/**
 * Fetch a text file into a preview shell and wire up wrap / copy controls.
 * The <pre> owns the scrolling so long files are always reachable.
 */
function hydrateTextPreview(scope, url, loaderSelector = null) {
    const shell = scope.querySelector(".preview-text-shell");
    const removeLoader = () => { if (loaderSelector) scope.querySelector(loaderSelector)?.remove(); };
    if (!shell) { removeLoader(); return; }

    const pre = shell.querySelector(".preview-code-container");
    const code = shell.querySelector("code");
    const meta = shell.querySelector("[data-text-meta]");
    const wrapBtn = shell.querySelector("[data-text-wrap]");
    const copyBtn = shell.querySelector("[data-text-copy]");
    const copyLabel = shell.querySelector("[data-text-copy-label]");

    if (pre) {
        // Space scrolls the reader (Shift+Space goes back up). Native PageUp/
        // PageDown/arrows keep working, and no overlay steals the keys.
        pre.addEventListener("keydown", (e) => {
            if (e.key === " " || e.key === "Spacebar") {
                e.preventDefault();
                pre.scrollBy({
                    top: (e.shiftKey ? -1 : 1) * Math.round(pre.clientHeight * 0.9),
                    behavior: "smooth",
                });
            }
        });
    }

    if (wrapBtn && pre) {
        wrapBtn.onclick = () => {
            const nowWrapped = !pre.classList.toggle("no-wrap");
            wrapBtn.textContent = nowWrapped ? "Wrap: on" : "Wrap: off";
        };
    }

    if (copyBtn) {
        copyBtn.onclick = async () => {
            try {
                await navigator.clipboard.writeText(code ? code.textContent : "");
                if (copyLabel) copyLabel.textContent = "Copied";
            } catch (_) {
                if (copyLabel) copyLabel.textContent = "Copy failed";
            }
            setTimeout(() => { if (copyLabel) copyLabel.textContent = "Copy"; }, 1600);
        };
    }

    fetch(url)
        .then(res => {
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            return res.text();
        })
        .then(text => {
            removeLoader();
            if (code) code.textContent = text;
            if (meta) {
                const lines = text.length ? text.split("\n").length : 0;
                meta.textContent = `${lines} line${lines === 1 ? '' : 's'} · ${formatBytes(new Blob([text]).size)}`;
            }
        })
        .catch(err => {
            removeLoader();
            shell.remove();
            const box = document.createElement("div");
            box.className = "preview-error-box";
            box.innerHTML = `
                <svg class="preview-error-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="9"/><path d="M12 8v5M12 16.5h.01"/></svg>
                <h4>Couldn't load this preview</h4>
                <p>${escapeHtml(err.message)}</p>
            `;
            scope.appendChild(box);
        });
}

/** True for keys a focused scroll container should handle natively. */
function isScrollingKey(e) {
    return [" ", "Spacebar", "PageUp", "PageDown", "ArrowUp", "ArrowDown", "Home", "End"].includes(e.key)
        && !e.metaKey && !e.ctrlKey && !e.altKey;
}

/** Swap a media element that failed to load for a friendly error card. */
function handlePreviewLoadError(el) {
    if (!el || !el.parentElement) return;
    const box = document.createElement("div");
    box.className = "preview-error-box";
    box.innerHTML = `
        <svg class="preview-error-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="9"/><path d="M12 8v5M12 16.5h.01"/></svg>
        <h4>Preview unavailable</h4>
        <p>This file could not be fetched from Telegram. Try downloading it instead.</p>
    `;
    el.replaceWith(box);
    document.getElementById("gallery-loader")?.remove();
}

function closePreviewModal(modal) {
    if (modal && modal.classList.contains("gallery-overlay")) closeGalleryModal();
    else closeQuickLook();
}

// ══════════════════════════════════════════════
//  Toasts
// ══════════════════════════════════════════════
function showToast(message) {
    const toast = document.createElement("div");
    toast.className = "td-toast";
    toast.innerHTML = `<span class="td-toast-dot"></span><span class="td-toast-text"></span>`;
    toast.querySelector(".td-toast-text").textContent = message;
    document.body.appendChild(toast);
    return toast;
}

function setToast(toast, message, isError = false) {
    if (!toast) return;
    toast.classList.toggle("error", !!isError);
    const text = toast.querySelector(".td-toast-text");
    if (text) text.textContent = message;
}

function dismissToast(toast, delay = 4200) {
    if (toast) setTimeout(() => toast.remove(), delay);
}

function showErrorToast(message) {
    const toast = showToast(message);
    setToast(toast, message, true);
    dismissToast(toast, 5600);
    return toast;
}

function toggleGalleryMenu(e) {
    if (e) e.stopPropagation();
    const menu = $("gallery-menu");
    if (!menu) return;
    menu.classList.toggle("hidden");
}

// Close gallery dropdown on outside click
document.addEventListener("click", (e) => {
    const wrap = $("gallery-trigger-wrap");
    const menu = $("gallery-menu");
    if (menu && !menu.classList.contains("hidden") && wrap && !wrap.contains(e.target)) {
        menu.classList.add("hidden");
    }
});

function applyCustomGalleryPreview(e) {
    if (e) e.stopPropagation();
    const input = $("custom-preview-count");
    const val = parseInt(input ? input.value : "10", 10);
    const count = isNaN(val) || val < 1 ? 10 : val;
    $("gallery-menu")?.classList.add("hidden");
    startGalleryPreview(count, 0);
}

function startGalleryPreview(limit = 10, startIndex = 0, customFiles = null) {
    $("gallery-menu")?.classList.add("hidden");

    // Update label on trigger button
    const label = $("gallery-btn-label");
    if (label) {
        if (typeof limit === 'number') label.textContent = `Preview Top ${limit}`;
        else if (limit === 'all') label.textContent = `Preview All`;
    }

    // Determine previewable file pool from currently visible / filtered files
    let pool = customFiles || (allFiles && allFiles.length ? allFiles : []);
    let previewableList = pool.filter(f => isPreviewable(f.id));

    if (!previewableList.length) {
        showErrorToast("Nothing to preview here: no images, media, PDFs or text files in this folder.");
        return;
    }

    if (limit === 'all') {
        galleryQueue = [...previewableList];
    } else {
        const count = typeof limit === 'number' ? limit : 10;
        galleryQueue = previewableList.slice(0, count);
    }

    galleryIndex = Math.max(0, Math.min(startIndex, galleryQueue.length - 1));
    gallerySideBySide = false;
    stopGallerySlideshow();
    openGalleryModal();
}

function previewFile(fileId) {
    if (!isPreviewable(fileId)) {
        showErrorToast('This file type can’t be previewed: download it instead.');
        return;
    }
    const ext = getFileExt(fileId);
    const matched = (allFiles || []).find(f => f.id === fileId) || { id: fileId, name: fileId, size: 0 };
    if ((typeof isOfficeExt === 'function' && isOfficeExt(ext)) ||
        (typeof isArchiveFilename === 'function' && isArchiveFilename(fileId))) {
        openQuickLook(matched);
        return;
    }
    const previewableList = (allFiles || []).filter(f => isPreviewable(f.id));
    const idx = previewableList.findIndex(f => f.id === fileId);
    if (idx !== -1) {
        startGalleryPreview('all', idx);
    } else {
        startGalleryPreview(1, 0, [matched]);
    }
}

// ══════════════════════════════════════════════
//  Finder Quick Look
// ══════════════════════════════════════════════
let quickLookModal = null;

function quickLookSelected() {
    if (!selectedFile) {
        showErrorToast('Select a file first, then press Space for Quick Look.');
        return;
    }
    openQuickLook(selectedFile);
}

function openQuickLook(file) {
    if (!file || !isPreviewable(file.id)) {
        showErrorToast('This file type can’t be previewed: download it instead.');
        return;
    }
    closeQuickLook();

    const queue = (allFiles || []).filter(f => isPreviewable(f.id));
    const start = Math.max(0, queue.findIndex(f => f.id === file.id));
    const modal = document.createElement('div');
    modal.className = 'quick-look-overlay';
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    modal.setAttribute('aria-label', `Quick Look ${file.name || file.id}`);
    quickLookModal = modal;
    modal.innerHTML = `
        <div class="quick-look-card">
            <header class="quick-look-header">
                <div class="quick-look-file-heading">
                    <span class="quick-look-icon">${getFileIconSvg(getFileExt(file.id))}</span>
                    <div>
                        <strong class="quick-look-title"></strong>
                        <span class="quick-look-meta"></span>
                    </div>
                </div>
                <div class="quick-look-actions">
                    <button class="quick-look-download" title="Download file">Download</button>
                    <button class="quick-look-close" title="Close Quick Look (Space or Esc)" aria-label="Close Quick Look">✕</button>
                </div>
            </header>
            <main class="quick-look-stage">
                <button class="quick-look-nav prev" title="Previous file (←)" aria-label="Previous file">‹</button>
                <div class="quick-look-content"></div>
                <button class="quick-look-nav next" title="Next file (→)" aria-label="Next file">›</button>
            </main>
            <footer class="quick-look-footer"><span class="ql-hint-space"><kbd>Space</kbd> Close</span><span><kbd>←</kbd> <kbd>→</kbd> Navigate</span><span><kbd>Esc</kbd> Close</span></footer>
        </div>
    `;
    document.body.appendChild(modal);

    let index = start;
    const title = modal.querySelector('.quick-look-title');
    const meta = modal.querySelector('.quick-look-meta');
    const content = modal.querySelector('.quick-look-content');
    const render = () => {
        const current = queue[index] || file;
        const ext = getFileExt(current.id);
        const url = previewSrc(current);
        const label = current.name || current.id;
        title.textContent = label;
        title.title = label;
        meta.textContent = `${ext.toUpperCase().replace('.', '') || 'FILE'}  •  ${formatBytes(current.size || 0)}`;
        modal.querySelector('.quick-look-nav.prev').disabled = index <= 0;
        modal.querySelector('.quick-look-nav.next').disabled = index >= queue.length - 1;

        const hintSpace = modal.querySelector('.ql-hint-space');
        if (hintSpace) {
            const reading = !isImageExt(ext) && !isVideoExt(ext) && !isAudioExt(ext) && ext !== '.pdf';
            hintSpace.innerHTML = reading ? '<kbd>Space</kbd> Scroll' : '<kbd>Space</kbd> Close';
        }

        if (isImageExt(ext)) {
            content.innerHTML = `<img class="quick-look-image" src="${url}" alt="${escapeAttr(label)}" onerror="handlePreviewLoadError(this)">`;
        } else if (isVideoExt(ext)) {
            content.innerHTML = `<video class="quick-look-video" src="${url}" controls autoplay preload="auto" onerror="handlePreviewLoadError(this)"></video>`;
        } else if (isAudioExt(ext)) {
            content.innerHTML = `<div class="quick-look-audio-wrap"><div class="quick-look-audio-icon">${getFileIconSvg(ext)}</div><audio class="quick-look-audio" src="${url}" controls autoplay preload="auto" onerror="handlePreviewLoadError(this)"></audio></div>`;
        } else if (ext === '.pdf') {
            content.innerHTML = `<iframe class="quick-look-pdf" src="${url}" title="${escapeAttr(label)}"></iframe>`;
        } else if (typeof isArchiveFilename === 'function' && isArchiveFilename(current.id)) {
            hydrateArchivePreview(content, currentFolderId, current);
        } else if (typeof isOfficeExt === 'function' && isOfficeExt(ext)) {
            hydrateOfficePreview(content, currentFolderId, current);
        } else if (typeof buildRichTextShell === 'function' && (isMarkdownExt(ext) || isCsvExt(ext) || TEXT_EXTS.includes(ext))) {
            content.innerHTML = buildRichTextShell(current.name || current.id);
            hydrateRichTextPreview(content, url, current.name || current.id);
        } else {
            content.innerHTML = buildTextPreviewShell('Text preview');
            hydrateTextPreview(content, url);
        }
    };

    modal.querySelector('.quick-look-close').onclick = closeQuickLook;
    modal.querySelector('.quick-look-download').onclick = () => downloadFile((queue[index] || file).id);
    modal.querySelector('.quick-look-nav.prev').onclick = () => { if (index > 0) { index -= 1; render(); } };
    modal.querySelector('.quick-look-nav.next').onclick = () => { if (index < queue.length - 1) { index += 1; render(); } };
    modal.addEventListener('click', e => { if (e.target === modal) closeQuickLook(); });
    modal._keyHandler = e => {
        if (e.repeat) return;
        // A focused text preview owns the scroll keys — don't close/navigate under it.
        if (e.target && e.target.closest && e.target.closest('.preview-code-container')) {
            if (e.key === 'Escape') { e.preventDefault(); closeQuickLook(); }
            return;
        }
        if (e.key === 'Escape' || e.key === ' ') { e.preventDefault(); closeQuickLook(); }
        else if (e.key === 'ArrowLeft' && index > 0) { index -= 1; render(); }
        else if (e.key === 'ArrowRight' && index < queue.length - 1) { index += 1; render(); }
    };
    setTimeout(() => {
        if (quickLookModal === modal) window.addEventListener('keydown', modal._keyHandler);
    }, 0);
    render();
    requestAnimationFrame(() => modal.classList.add('is-open'));
}

function closeQuickLook() {
    if (!quickLookModal) return;
    if (quickLookModal._keyHandler) window.removeEventListener('keydown', quickLookModal._keyHandler);
    quickLookModal.remove();
    quickLookModal = null;
}

document.addEventListener('keydown', e => {
    if (quickLookModal || activeGalleryModal || e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey) return;
    if (isScrollingKey(e)) return;
    if (e.key === ' ' && selectedFile) {
        e.preventDefault();
        openQuickLook(selectedFile);
    }
});

function openGalleryModal() {
    if (activeGalleryModal) {
        closeGalleryModal();
    }

    const modal = document.createElement('div');
    modal.className = 'gallery-overlay';
    modal.id = 'gallery-modal-overlay';
    activeGalleryModal = modal;

    modal.innerHTML = `
        <!-- Top Control Header -->
        <header class="gallery-header">
            <div class="gallery-header-left">
                <span class="gallery-counter-pill" id="gallery-counter">1 / 1</span>
                <div class="gallery-title-box">
                    <span class="gallery-active-title" id="gallery-title">Loading...</span>
                    <span class="gallery-active-meta" id="gallery-meta"></span>
                </div>
            </div>

            <!-- Center Image Tools & View Modes -->
            <div class="gallery-header-center">
                <!-- Zoom tools (images only) -->
                <div id="gallery-zoom-tools" style="display:inline-flex;align-items:center;gap:4px;">
                    <button class="gallery-tool-btn" id="gallery-zoom-out" title="Zoom Out (-)">
                        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/><line x1="8" y1="11" x2="14" y2="11"/></svg>
                    </button>
                    <span class="preview-zoom-label" id="gallery-zoom-label" title="Reset Zoom (100%)">100%</span>
                    <button class="gallery-tool-btn" id="gallery-zoom-in" title="Zoom In (+)">
                        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/><line x1="11" y1="8" x2="11" y2="14"/><line x1="8" y1="11" x2="14" y2="11"/></svg>
                    </button>
                    <button class="gallery-tool-btn" id="gallery-zoom-fit" title="Toggle 2.5x (F)">
                        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M8 3H5a2 2 0 0 0-2 2v3m18 0V5a2 2 0 0 0-2-2h-3m0 18h3a2 2 0 0 0 2-2v-3M3 16v3a2 2 0 0 0 2 2h3"/></svg>
                    </button>
                    <button class="gallery-tool-btn" id="gallery-rotate" title="Rotate 90° (R)">
                        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21.5 2v6h-6M21.34 15.57a10 10 0 1 1-.57-8.38l5.67-5.67"/></svg>
                    </button>
                    <div class="preview-divider"></div>
                </div>

                <!-- Side-by-Side Comparison Toggle -->
                <button class="gallery-tool-btn" id="gallery-side-btn" onclick="toggleGallerySideBySide()" title="Compare 2 files side-by-side (S)">
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="3" width="18" height="18" rx="2"/><line x1="12" y1="3" x2="12" y2="21"/></svg>
                </button>

                <!-- Slideshow Play / Pause -->
                <button class="gallery-tool-btn" id="gallery-slideshow-btn" onclick="toggleGallerySlideshow()" title="Play / Pause Slideshow (Space)">
                    <svg id="gallery-play-icon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polygon points="5 3 19 12 5 21 5 3"/></svg>
                    <svg id="gallery-pause-icon" class="hidden" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="6" y="4" width="4" height="16"/><rect x="14" y="4" width="4" height="16"/></svg>
                </button>

                <!-- Fullscreen Toggle -->
                <button class="gallery-tool-btn" onclick="toggleGalleryFullscreen()" title="Toggle Fullscreen (F)">
                    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="15 3 21 3 21 9"/><polyline points="9 21 3 21 3 15"/><line x1="21" y1="3" x2="14" y2="10"/><line x1="3" y1="21" x2="10" y2="14"/></svg>
                </button>
            </div>

            <!-- Right Actions -->
            <div class="gallery-header-right">
                <button class="btn-action download" id="gallery-download-btn" onclick="downloadCurrentGalleryFile()">Download</button>
                <button class="icon-btn icon-btn-sm" onclick="closeGalleryModal()" title="Close (Esc)" aria-label="Close gallery">✕</button>
            </div>
        </header>

        <!-- Slideshow Progress Bar -->
        <div class="gallery-slideshow-progress-bar" id="gallery-progress-bar"></div>

        <!-- Main Display Stage -->
        <main class="gallery-stage" id="gallery-stage">
            <!-- Left Navigation Chevron -->
            <button class="gallery-nav-btn prev" id="gallery-prev-btn" onclick="galleryNav(-1)" title="Previous File (←)">
                <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="15 18 9 12 15 6"/></svg>
            </button>

            <!-- Media Viewport Container -->
            <div class="gallery-viewport" id="gallery-viewport">
                <!-- Media injected dynamically here -->
            </div>

            <!-- Right Navigation Chevron -->
            <button class="gallery-nav-btn next" id="gallery-next-btn" onclick="galleryNav(1)" title="Next File (→)">
                <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="9 18 15 12 9 6"/></svg>
            </button>

            <!-- Navigation Hints Pill -->
            <div class="gallery-hints-pill">
                <span><kbd>←</kbd> <kbd>→</kbd> Navigate</span>
                <span><kbd>Space</kbd> Slideshow</span>
                <span><kbd>S</kbd> Side-by-Side</span>
                <span><kbd>Esc</kbd> Exit</span>
            </div>
        </main>

        <!-- Bottom Google Photos Filmstrip Ribbon -->
        <footer class="gallery-filmstrip-bar">
            <div class="gallery-filmstrip-track" id="gallery-filmstrip-track">
                <!-- Thumbnails injected dynamically here -->
            </div>
        </footer>
    `;

    document.body.appendChild(modal);

    // Keyboard navigation listener
    const onKeyDown = (e) => {
        // While a text preview is focused, let it scroll and leave its keys alone.
        if (e.target && e.target.closest && e.target.closest('.preview-code-container')) {
            if (e.key === 'Escape') closeGalleryModal();
            return;
        }
        if (e.key === 'Escape') {
            closeGalleryModal();
        } else if (e.key === 'ArrowLeft') {
            galleryNav(-1);
        } else if (e.key === 'ArrowRight') {
            galleryNav(1);
        } else if (e.key === ' ' || e.code === 'Space') {
            e.preventDefault();
            toggleGallerySlideshow();
        } else if (e.key === 's' || e.key === 'S') {
            toggleGallerySideBySide();
        } else if (e.key === 'f' || e.key === 'F') {
            toggleGalleryFullscreen();
        }
    };
    window.addEventListener('keydown', onKeyDown);
    modal._keyCleanup = () => window.removeEventListener('keydown', onKeyDown);

    renderGalleryContent();
}

function renderGalleryContent() {
    if (!activeGalleryModal || !galleryQueue.length) return;

    const currentFile = galleryQueue[galleryIndex];
    const total = galleryQueue.length;

    // 1. Update Counter & Meta Header
    const counterEl = activeGalleryModal.querySelector('#gallery-counter');
    if (counterEl) counterEl.textContent = `${galleryIndex + 1} / ${total}`;

    const titleEl = activeGalleryModal.querySelector('#gallery-title');
    if (titleEl) {
        titleEl.textContent = currentFile.id;
        titleEl.title = currentFile.id;
    }

    const metaEl = activeGalleryModal.querySelector('#gallery-meta');
    if (metaEl) {
        const ext = getFileExt(currentFile.id).toUpperCase().replace('.', '') || 'FILE';
        metaEl.textContent = `${ext} • ${formatBytes(currentFile.size || 0)}`;
    }

    // 2. Update Nav Buttons Disabled State
    const prevBtn = activeGalleryModal.querySelector('#gallery-prev-btn');
    const nextBtn = activeGalleryModal.querySelector('#gallery-next-btn');
    if (prevBtn) prevBtn.disabled = (galleryIndex === 0 && !gallerySlideshowActive);
    if (nextBtn) nextBtn.disabled = (galleryIndex === total - 1 && !gallerySlideshowActive);

    // 3. Side-by-side only makes sense for image comparisons
    const canCompare = isImageExt(getFileExt(currentFile.id)) && total > 1;
    if (gallerySideBySide && !canCompare) gallerySideBySide = false;
    const sideBtn = activeGalleryModal.querySelector('#gallery-side-btn');
    if (sideBtn) {
        sideBtn.classList.toggle('active', gallerySideBySide);
        sideBtn.style.display = canCompare ? '' : 'none';
    }

    // 4. Render Stage Media
    const viewport = activeGalleryModal.querySelector('#gallery-viewport');
    if (viewport) {
        if (gallerySideBySide) {
            renderGallerySideBySide(viewport);
        } else {
            renderGallerySingle(viewport, currentFile);
        }
    }

    // 5. Render & Highlight Filmstrip
    renderGalleryFilmstrip();
}

function renderGallerySingle(viewport, file) {
    if (galleryZoomCleanup) {
        galleryZoomCleanup();
        galleryZoomCleanup = null;
    }

    const ext = getFileExt(file.id);
    const isImage = isImageExt(ext);
    const previewUrl = previewSrc(file);
    const isReaderFile = !isImage && !isVideoExt(ext) && !isAudioExt(ext) && ext !== '.pdf';

    // Show/hide image zoom toolbar, and drop the overlay hints while reading text
    const zoomTools = activeGalleryModal.querySelector('#gallery-zoom-tools');
    if (zoomTools) zoomTools.style.display = isImage ? 'inline-flex' : 'none';
    activeGalleryModal.classList.toggle('is-reading', isReaderFile);

    if (isImage) {
        viewport.innerHTML = `
            <div class="preview-spinner-overlay" id="gallery-loader">
                <div class="preview-spinner"></div>
                <p>Retrieving image from Telegram…</p>
            </div>
            <div class="gallery-image-viewport" id="gallery-image-viewport">
                <div class="gallery-image-wrapper" id="gallery-image-wrapper">
                    <img src="${previewUrl}" alt="${escapeAttr(file.id)}"
                        onload="document.getElementById('gallery-loader')?.remove()"
                        onerror="handlePreviewLoadError(this)">
                </div>
            </div>
        `;

        const imgViewport = viewport.querySelector('#gallery-image-viewport');
        const imgWrapper = viewport.querySelector('#gallery-image-wrapper');
        const label = activeGalleryModal.querySelector('#gallery-zoom-label');
        const btnIn = activeGalleryModal.querySelector('#gallery-zoom-in');
        const btnOut = activeGalleryModal.querySelector('#gallery-zoom-out');
        const btnFit = activeGalleryModal.querySelector('#gallery-zoom-fit');
        const btnRotate = activeGalleryModal.querySelector('#gallery-rotate');

        galleryZoomCleanup = setupImageZoomPan({
            modal: activeGalleryModal,
            viewport: imgViewport,
            wrapper: imgWrapper,
            label: label,
            btnIn: btnIn,
            btnOut: btnOut,
            btnFit: btnFit,
            btnReset: label,
            btnRotate: btnRotate
        });

    } else if (isVideoExt(ext)) {
        viewport.innerHTML = `
            <div class="preview-spinner-overlay" id="gallery-loader">
                <div class="preview-spinner"></div>
                <p>Streaming video from Telegram…</p>
            </div>
            <div class="preview-media-container">
                <video controls autoplay playsinline preload="auto"
                    src="${previewUrl}"
                    onloadedmetadata="document.getElementById('gallery-loader')?.remove()"
                    onloadeddata="document.getElementById('gallery-loader')?.remove()"
                    oncanplay="document.getElementById('gallery-loader')?.remove()"
                    onerror="handlePreviewLoadError(this)">
                </video>
            </div>
        `;
    } else if (isAudioExt(ext)) {
        viewport.innerHTML = `
            <div class="preview-spinner-overlay" id="gallery-loader">
                <div class="preview-spinner"></div>
                <p>Streaming audio from Telegram…</p>
            </div>
            <div class="preview-media-container preview-audio-stage">
                <div class="preview-audio-icon">${getFileIconSvg(ext)}</div>
                <h3 class="preview-audio-title">${escapeHtml(file.id)}</h3>
                <audio controls autoplay preload="auto"
                    src="${previewUrl}"
                    onloadedmetadata="document.getElementById('gallery-loader')?.remove()"
                    oncanplay="document.getElementById('gallery-loader')?.remove()"
                    onerror="handlePreviewLoadError(this)">
                </audio>
            </div>
        `;
    } else if (ext === '.pdf') {
        viewport.innerHTML = `
            <div class="preview-spinner-overlay" id="gallery-loader">
                <div class="preview-spinner"></div>
                <p>Retrieving PDF from Telegram…</p>
            </div>
            <iframe class="preview-pdf-iframe" src="${previewUrl}" title="${escapeAttr(file.id)}"
                onload="document.getElementById('gallery-loader')?.remove()"></iframe>
        `;
    } else {
        // Text / code / config files: a scrollable reader with wrap + copy.
        viewport.innerHTML = `
            <div class="preview-spinner-overlay" id="gallery-loader">
                <div class="preview-spinner"></div>
                <p>Retrieving text from Telegram…</p>
            </div>
            ${buildTextPreviewShell(file.id)}
        `;
        hydrateTextPreview(viewport, previewUrl, '#gallery-loader');
    }
}

function renderGallerySideBySide(viewport) {
    if (galleryZoomCleanup) {
        galleryZoomCleanup();
        galleryZoomCleanup = null;
    }

    const fileA = galleryQueue[galleryIndex];
    const nextIdx = (galleryIndex + 1) % galleryQueue.length;
    const fileB = galleryQueue[nextIdx];

    const urlA = previewSrc(fileA);
    const urlB = previewSrc(fileB);

    viewport.innerHTML = `
        <div class="gallery-split-view">
            <!-- Left Pane -->
            <div class="gallery-split-pane">
                <div class="gallery-split-pane-header">
                    <span><strong>#${galleryIndex + 1}</strong> ${escapeHtml(fileA.id)}</span>
                    <span>${formatBytes(fileA.size || 0)}</span>
                </div>
                <div class="gallery-split-pane-body">
                    <img src="${urlA}" alt="${escapeAttr(fileA.id)}" onerror="this.style.display='none'">
                </div>
            </div>

            <!-- Right Pane -->
            <div class="gallery-split-pane">
                <div class="gallery-split-pane-header">
                    <span><strong>#${nextIdx + 1}</strong> ${escapeHtml(fileB.id)}</span>
                    <span>${formatBytes(fileB.size || 0)}</span>
                </div>
                <div class="gallery-split-pane-body">
                    <img src="${urlB}" alt="${escapeAttr(fileB.id)}" onerror="this.style.display='none'">
                </div>
            </div>
        </div>
    `;

    // Hide image zoom controls during side-by-side mode
    const zoomTools = activeGalleryModal.querySelector('#gallery-zoom-tools');
    if (zoomTools) zoomTools.style.display = 'none';
}

function renderGalleryFilmstrip() {
    const track = activeGalleryModal?.querySelector('#gallery-filmstrip-track');
    if (!track) return;

    track.innerHTML = galleryQueue.map((file, i) => {
        const ext = getFileExt(file.id);
        const isImg = isImageExt(ext);
        const previewUrl = previewSrc(file);
        const isActive = i === galleryIndex ? 'active' : '';

        return `
            <div class="gallery-thumb-card ${isActive}" id="filmstrip-thumb-${i}" onclick="jumpToGalleryIndex(${i})" title="${escapeAttr(file.id)} (${formatBytes(file.size || 0)})">
                <div class="gallery-thumb-icon">
                    ${getFileIconSvg(ext)}
                    <span>${escapeHtml(ext.replace('.', '') || 'file')}</span>
                </div>
                ${isImg ? `<img class="gallery-thumb-img" src="${previewUrl}" loading="lazy" alt="${escapeAttr(file.id)}" onerror="this.remove()">` : ''}
                <span class="gallery-thumb-badge">${i + 1}</span>
            </div>
        `;
    }).join('');

    // Smoothly scroll active thumbnail into center view
    setTimeout(() => {
        const activeCard = track.querySelector(`#filmstrip-thumb-${galleryIndex}`);
        if (activeCard) {
            activeCard.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'center' });
        }
    }, 50);
}

function jumpToGalleryIndex(i) {
    if (i >= 0 && i < galleryQueue.length) {
        galleryIndex = i;
        resetSlideshowProgress();
        renderGalleryContent();
    }
}

function galleryNav(delta) {
    const newIdx = galleryIndex + delta;
    if (newIdx >= 0 && newIdx < galleryQueue.length) {
        galleryIndex = newIdx;
        resetSlideshowProgress();
        renderGalleryContent();
    } else if (gallerySlideshowActive) {
        // Loop slideshow
        galleryIndex = delta > 0 ? 0 : galleryQueue.length - 1;
        resetSlideshowProgress();
        renderGalleryContent();
    }
}

function toggleGallerySideBySide() {
    const ext = getFileExt((galleryQueue[galleryIndex] || {}).id || '');
    if (!isImageExt(ext)) {
        gallerySideBySide = false;
        showErrorToast('Side-by-side comparison works with images only.');
        renderGalleryContent();
        return;
    }
    gallerySideBySide = !gallerySideBySide;
    renderGalleryContent();
}

function toggleGallerySlideshow() {
    if (gallerySlideshowActive) {
        stopGallerySlideshow();
    } else {
        startGallerySlideshow();
    }
}

function startGallerySlideshow() {
    gallerySlideshowActive = true;
    const playIcon = activeGalleryModal?.querySelector('#gallery-play-icon');
    const pauseIcon = activeGalleryModal?.querySelector('#gallery-pause-icon');
    const slideshowBtn = activeGalleryModal?.querySelector('#gallery-slideshow-btn');

    if (playIcon) playIcon.classList.add('hidden');
    if (pauseIcon) pauseIcon.classList.remove('hidden');
    if (slideshowBtn) slideshowBtn.classList.add('active');

    resetSlideshowProgress();
    runSlideshowTick();
}

function stopGallerySlideshow() {
    gallerySlideshowActive = false;
    if (gallerySlideshowTimer) {
        clearTimeout(gallerySlideshowTimer);
        gallerySlideshowTimer = null;
    }
    if (gallerySlideshowProgressTimer) {
        clearInterval(gallerySlideshowProgressTimer);
        gallerySlideshowProgressTimer = null;
    }

    const playIcon = activeGalleryModal?.querySelector('#gallery-play-icon');
    const pauseIcon = activeGalleryModal?.querySelector('#gallery-pause-icon');
    const slideshowBtn = activeGalleryModal?.querySelector('#gallery-slideshow-btn');
    const pbar = activeGalleryModal?.querySelector('#gallery-progress-bar');

    if (playIcon) playIcon.classList.remove('hidden');
    if (pauseIcon) pauseIcon.classList.add('hidden');
    if (slideshowBtn) slideshowBtn.classList.remove('active');
    if (pbar) pbar.style.width = '0%';
}

function resetSlideshowProgress() {
    if (!gallerySlideshowActive) return;
    if (gallerySlideshowTimer) clearTimeout(gallerySlideshowTimer);
    if (gallerySlideshowProgressTimer) clearInterval(gallerySlideshowProgressTimer);

    const pbar = activeGalleryModal?.querySelector('#gallery-progress-bar');
    if (pbar) pbar.style.width = '0%';

    const startTime = Date.now();
    gallerySlideshowProgressTimer = setInterval(() => {
        const elapsed = Date.now() - startTime;
        const pct = Math.min(100, (elapsed / gallerySlideshowDuration) * 100);
        if (pbar) pbar.style.width = `${pct}%`;
    }, 50);

    gallerySlideshowTimer = setTimeout(() => {
        galleryNav(1);
    }, gallerySlideshowDuration);
}

function runSlideshowTick() {
    resetSlideshowProgress();
}

function toggleGalleryFullscreen() {
    if (!document.fullscreenElement) {
        activeGalleryModal?.requestFullscreen?.().catch(() => {});
    } else {
        document.exitFullscreen?.().catch(() => {});
    }
}

function downloadCurrentGalleryFile() {
    if (!galleryQueue.length) return;
    const file = galleryQueue[galleryIndex];
    if (file && file.id) {
        downloadFile(file.id);
    }
}

function closeGalleryModal() {
    stopGallerySlideshow();
    if (galleryZoomCleanup) {
        galleryZoomCleanup();
        galleryZoomCleanup = null;
    }
    if (activeGalleryModal) {
        if (activeGalleryModal._keyCleanup) activeGalleryModal._keyCleanup();
        activeGalleryModal.remove();
        activeGalleryModal = null;
    }
}

function setupImageZoomPan({ modal, viewport, wrapper, label, btnIn, btnOut, btnFit, btnReset, btnRotate }) {
    let scale = 1.0;
    const minScale = 0.15;
    const maxScale = 10.0;
    let posX = 0;
    let posY = 0;
    let rotation = 0;
    let isDragging = false;
    let startX = 0;
    let startY = 0;

    function applyTransform(animate = false) {
        if (animate) wrapper.classList.remove('no-transition');
        else wrapper.classList.add('no-transition');
        wrapper.style.transform = `translate3d(${posX}px, ${posY}px, 0) scale(${scale}) rotate(${rotation}deg)`;
        if (label) label.textContent = `${Math.round(scale * 100)}%`;
    }

    function zoomBy(factor, clientX, clientY, animate = true) {
        const oldScale = scale;
        const newScale = Math.min(maxScale, Math.max(minScale, oldScale * factor));
        if (Math.abs(newScale - oldScale) < 0.001) return;

        if (clientX !== undefined && clientY !== undefined && viewport) {
            const rect = viewport.getBoundingClientRect();
            const relX = clientX - (rect.left + rect.width / 2);
            const relY = clientY - (rect.top + rect.height / 2);
            posX = relX - (relX - posX) * (newScale / oldScale);
            posY = relY - (relY - posY) * (newScale / oldScale);
        } else {
            posX = posX * (newScale / oldScale);
            posY = posY * (newScale / oldScale);
        }

        scale = newScale;
        applyTransform(animate);
    }

    function resetView(animate = true) {
        scale = 1.0; posX = 0; posY = 0; rotation = 0;
        applyTransform(animate);
    }

    function rotate(animate = true) {
        rotation = (rotation + 90) % 360;
        applyTransform(animate);
    }

    if (btnIn) btnIn.onclick = () => zoomBy(1.3, undefined, undefined, true);
    if (btnOut) btnOut.onclick = () => zoomBy(1 / 1.3, undefined, undefined, true);
    if (btnReset) btnReset.onclick = () => resetView(true);
    if (label) label.onclick = () => resetView(true);
    if (btnFit) btnFit.onclick = () => (Math.abs(scale - 1.0) > 0.1 ? resetView(true) : zoomBy(2.5, undefined, undefined, true));
    if (btnRotate) btnRotate.onclick = () => rotate(true);

    const onWheel = (e) => {
        e.preventDefault();
        zoomBy(e.deltaY < 0 ? 1.15 : 0.87, e.clientX, e.clientY, false);
    };
    viewport.addEventListener('wheel', onWheel, { passive: false });

    const onMouseDown = (e) => {
        if (e.button !== 0) return;
        isDragging = true;
        startX = e.clientX - posX;
        startY = e.clientY - posY;
        viewport.classList.add('is-dragging');
        e.preventDefault();
    };
    viewport.addEventListener('mousedown', onMouseDown);

    const onMouseMove = (e) => {
        if (!isDragging) return;
        posX = e.clientX - startX;
        posY = e.clientY - startY;
        applyTransform(false);
    };
    window.addEventListener('mousemove', onMouseMove);

    const onMouseUp = () => {
        if (isDragging) {
            isDragging = false;
            viewport.classList.remove('is-dragging');
        }
    };
    window.addEventListener('mouseup', onMouseUp);

    const onKeyDown = (e) => {
        if (e.key === 'Escape') closePreviewModal(modal);
        if (e.key === '+' || e.key === '=') zoomBy(1.25, undefined, undefined, true);
        if (e.key === '-' || e.key === '_') zoomBy(0.8, undefined, undefined, true);
        if (e.key === '0') resetView(true);
        if (e.key === 'r' || e.key === 'R') rotate(true);
    };
    window.addEventListener('keydown', onKeyDown);

    return () => {
        viewport.removeEventListener('wheel', onWheel);
        viewport.removeEventListener('mousedown', onMouseDown);
        window.removeEventListener('mousemove', onMouseMove);
        window.removeEventListener('mouseup', onMouseUp);
        window.removeEventListener('keydown', onKeyDown);
    };
}

// ══════════════════════════════════════════════
//  Rebuild & Sidebar Toggle
// ══════════════════════════════════════════════
function toggleSidebar() {
    $("sidebar")?.classList.toggle("open");
}

async function rebuildIndex() {
    const btn = $("rebuild-index-btn");
    const originalText = btn ? btn.innerHTML : "";
    if (btn) {
        btn.innerHTML = `
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" class="spin">
                <polyline points="23 4 23 10 17 10"/><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/>
            </svg>
            <span>Syncing...</span>
        `;
        btn.disabled = true;
    }

    try {
        const res = await fetch("/api/debug/rebuild", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || "Sync failed");

        if (data.summary && data.summary.bot_mode && data.summary.files === 0) {
            dismissToast(showToast("Bot mode: no files found in channel scan. New uploads are indexed directly.", "warning"), 7000);
        } else if (data.summary) {
            dismissToast(showToast(`Vault rebuilt: ${data.summary.files} files, ${data.summary.folders} folders indexed.`), 6000);
        } else {
            dismissToast(showToast(data.message || "Sync completed."), 6000);
        }
        loadFolders();
    } catch (err) {
        showErrorToast(`Sync failed: ${err.message}`);
    } finally {
        if (btn) {
            btn.innerHTML = originalText;
            btn.disabled = false;
        }
    }
}

// ══════════════════════════════════════════════
//  Helpers & File Type Icons
// ══════════════════════════════════════════════
function getFileExt(filename) {
    if (!filename || !filename.includes('.')) return "";
    return filename.substring(filename.lastIndexOf('.')).toLowerCase();
}

function getFileIconSvg(ext) {
    if (['.jpg', '.jpeg', '.png', '.gif', '.webp', '.bmp', '.svg', '.ico'].includes(ext)) {
        return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" class="card-type-icon"><rect x="3" y="3" width="18" height="18" rx="2" ry="2"/><circle cx="8.5" cy="8.5" r="1.5"/><polyline points="21 15 16 10 5 21"/></svg>`;
    }
    if (['.mp4', '.webm', '.mov', '.mkv', '.avi', '.flv'].includes(ext)) {
        return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" class="card-type-icon"><polygon points="23 7 16 12 23 17 23 7"/><rect x="1" y="5" width="15" height="14" rx="2" ry="2"/></svg>`;
    }
    if (['.mp3', '.wav', '.ogg', '.m4a', '.flac', '.aac'].includes(ext)) {
        return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" class="card-type-icon"><path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/></svg>`;
    }
    if (['.zip', '.rar', '.7z', '.tar', '.gz', '.bz2', '.iso'].includes(ext)) {
        return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" class="card-type-icon"><polyline points="21 8 21 21 3 21 3 8"/><rect x="1" y="3" width="22" height="5"/><line x1="10" y1="12" x2="14" y2="12"/></svg>`;
    }
    if (ext === '.pdf') {
        return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" class="card-type-icon"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/><polyline points="10 9 9 9 8 9"/></svg>`;
    }
    if (['.txt', '.md', '.json', '.xml', '.html', '.css', '.js', '.py', '.cpp'].includes(ext)) {
        return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" class="card-type-icon"><polyline points="16 18 22 12 16 6"/><polyline points="8 6 2 12 8 18"/></svg>`;
    }
    return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" class="card-type-icon"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>`;
}

function formatBytes(bytes, decimals = 1) {
    if (!+bytes) return "0 B";
    const k = 1024;
    const sizes = ["B", "KB", "MB", "GB", "TB"];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return `${parseFloat((bytes / Math.pow(k, i)).toFixed(decimals))} ${sizes[i]}`;
}

function escapeHtml(text) {
    const div = document.createElement("div");
    div.textContent = text;
    return div.innerHTML;
}

function escapeAttr(text) {
    return String(text)
        .replace(/&/g, "&amp;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;");
}

/**
 * A real JS string literal that survives an HTML attribute round-trip.
 * Used inside inline handlers so names containing quotes or `'` can't break
 * the generated markup (JSON.stringify handles escaping, then we HTML-escape
 * the quoting characters).
 */
function jsStr(value) {
    return JSON.stringify(String(value))
        .replace(/&/g, "&amp;")
        .replace(/"/g, "&quot;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;");
}
