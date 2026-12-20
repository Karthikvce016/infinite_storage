/**
 * Telegram Drive — Editorial Library Product Shell
 * Coordinates auth, cached Library/Folder views, cover-art hydration,
 * Transfers queue, Command Palette (⌘K), Quick Look (Space), Gallery, and 6 themes.
 */

/* global GradientBackdrop, isArchiveFilename, isOfficeExt, isSpreadsheetExt, isMarkdownExt, isCsvExt, buildRichTextShell, hydrateRichTextPreview, hydrateArchivePreview, hydrateOfficePreview */

// ═══════════════════════════════════════════════════════════════
//  Global Helpers (also consumed by previewers.js)
// ═══════════════════════════════════════════════════════════════
function escapeHtml(str) {
    return String(str ?? "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;");
}

function escapeAttr(str) {
    return escapeHtml(str);
}

function formatBytes(bytes) {
    const n = Number(bytes) || 0;
    if (n < 1024) return `${n} B`;
    const units = ["KB", "MB", "GB", "TB"];
    let val = n / 1024;
    let idx = 0;
    while (val >= 1024 && idx < units.length - 1) {
        val /= 1024;
        idx++;
    }
    return `${val >= 100 ? val.toFixed(0) : val.toFixed(1)} ${units[idx]}`;
}

function getFileExt(name) {
    const lower = (name || "").toLowerCase();
    const dot = lower.lastIndexOf(".");
    return dot >= 0 ? lower.slice(dot) : "";
}

function isImageExt(ext) {
    return [".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".bmp", ".ico", ".avif"].includes(ext);
}

function isVideoExt(ext) {
    return [".mp4", ".webm", ".mov", ".m4v", ".mkv", ".avi"].includes(ext);
}

function isAudioExt(ext) {
    return [".mp3", ".wav", ".ogg", ".flac", ".aac", ".m4a", ".opus"].includes(ext);
}

function isPdfExt(ext) {
    return ext === ".pdf";
}

function isTextExt(ext) {
    return [
        ".txt", ".md", ".markdown", ".json", ".jsonl", ".yaml", ".yml", ".toml",
        ".xml", ".csv", ".tsv", ".py", ".js", ".ts", ".jsx", ".tsx", ".css",
        ".html", ".htm", ".sh", ".bash", ".sql", ".go", ".rs", ".java", ".c",
        ".cpp", ".h", ".rb", ".php", ".env", ".ini", ".log", ".conf",
    ].includes(ext);
}

function isPreviewable(name) {
    const ext = getFileExt(name);
    return (
        isImageExt(ext) ||
        isVideoExt(ext) ||
        isAudioExt(ext) ||
        isPdfExt(ext) ||
        isTextExt(ext) ||
        isOfficeExt(ext) ||
        isArchiveFilename(name)
    );
}

function getFileIconSvg(name) {
    const ext = getFileExt(name);
    if (isImageExt(ext)) {
        return `<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6"><rect x="2.5" y="3.5" width="15" height="13" rx="2"/><circle cx="7" cy="8" r="1.4"/><path d="m3.5 14.5 4.2-4 3.2 3 2.5-2.2 3.1 3.2"/></svg>`;
    }
    if (isVideoExt(ext)) {
        return `<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6"><rect x="2.5" y="4" width="15" height="12" rx="2"/><path d="m8.2 7.5 4.8 2.5-4.8 2.5V7.5Z" fill="currentColor"/></svg>`;
    }
    if (isAudioExt(ext)) {
        return `<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M8 14.5V5.5l8-1.5v9"/><circle cx="6" cy="14.5" r="2"/><circle cx="14" cy="13" r="2"/></svg>`;
    }
    return `<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M5 2.8h6.4L15 6.4v10.8a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V3.8a1 1 0 0 1 1-1Z"/><path d="M11 2.8V6.6h3.8"/></svg>`;
}

function fileCategory(name) {
    const ext = getFileExt(name);
    if (isImageExt(ext)) return "images";
    if (isVideoExt(ext)) return "videos";
    if (isAudioExt(ext)) return "audio";
    if (isArchiveFilename(name)) return "archives";
    return "documents";
}

function parseTimestampMs(ts) {
    if (!ts) return Date.now();
    if (typeof ts === "number") return ts > 1e12 ? ts : ts * 1000;
    const normalized = String(ts).includes("T") ? String(ts) : String(ts).replace(" ", "T");
    const ms = Date.parse(normalized);
    return Number.isFinite(ms) ? ms : Date.now();
}

function formatShortDate(ts) {
    const d = new Date(parseTimestampMs(ts));
    const now = new Date();
    const diffDays = Math.floor((now - d) / 86400000);
    if (diffDays <= 0 && d.getDate() === now.getDate()) {
        return d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
    }
    if (diffDays === 1) return "Yesterday";
    return d.toLocaleDateString([], { month: "short", day: "numeric" });
}

function fileKey(file) {
    return `${file.folder_id}:${file.id}`;
}

// ═══════════════════════════════════════════════════════════════
//  Application State & Caches
// ═══════════════════════════════════════════════════════════════
const state = {
    authenticated: false,
    nav: "library",          // "library" | "recent" | "transfers" | "starred" | "trash"
    currentFolderId: null,   // null = Library Root ("Everything")
    currentFolderName: "Everything",
    breadcrumbs: [],
    folders: [],             // visible subfolder cards in current view
    allFolders: [],          // full flat folder catalog for Move / ⌘K
    files: [],               // active rendered files list
    trashedFolders: [],      // shown when nav === "trash"
    counts: { total_files: 0, total_folders: 0, trashed_count: 0, starred_count: 0 },
    viewMode: localStorage.getItem("tg_view") || "grid",
    sortBy: localStorage.getItem("tg_sort") || "recent",
    category: "all",
    searchQuery: "",
    selectedKeys: new Set(),
    lastSelectedKey: null,
    transfers: [],           // { id, kind, name, size, progress, status, message, xhr }
    theme: localStorage.getItem("tg_theme_v2") || "editorial-light",
};

const peekCache = new Map();
const peekInFlight = new Map();
const coverBlobCache = new Map();      // url -> objectURL | "FAIL"
const coverBlobInFlight = new Map();   // url -> Promise<string | null>
let coverActiveCount = 0;
const coverTaskQueue = [];

function runWithCoverThrottle(fn) {
    return new Promise((resolve) => {
        const exec = () => {
            coverActiveCount++;
            Promise.resolve()
                .then(fn)
                .then(resolve, () => resolve(null))
                .finally(() => {
                    coverActiveCount = Math.max(0, coverActiveCount - 1);
                    if (coverTaskQueue.length) {
                        const nxt = coverTaskQueue.shift();
                        setTimeout(nxt, 50);
                    }
                });
        };
        if (coverActiveCount < 2) exec();
        else coverTaskQueue.push(exec);
    });
}

async function fetchImageBlobOnce(url) {
    if (coverBlobCache.has(url)) {
        const cached = coverBlobCache.get(url);
        return cached === "FAIL" ? null : cached;
    }
    if (coverBlobInFlight.has(url)) return coverBlobInFlight.get(url);

    const p = runWithCoverThrottle(async () => {
        for (let attempt = 0; attempt < 2; attempt++) {
            try {
                const res = await fetch(url, { credentials: "same-origin" });
                if (res.status === 204 || res.status === 404) return null;
                if (res.ok) {
                    const ctype = (res.headers.get("content-type") || "").toLowerCase();
                    if (!ctype.startsWith("image/") && ctype.includes("text/html")) {
                        await new Promise((r) => setTimeout(r, 900 * (attempt + 1)));
                        continue;
                    }
                    const blob = await res.blob();
                    if (blob && blob.size > 0 && (blob.type.startsWith("image/") || url.includes("/thumbnail/") || url.includes("/preview/"))) {
                        const objUrl = URL.createObjectURL(blob);
                        coverBlobCache.set(url, objUrl);
                        return objUrl;
                    }
                    return null;
                }
                if (res.status === 403 || res.status === 429 || res.status >= 500) {
                    await new Promise((r) => setTimeout(r, 900 * (attempt + 1)));
                    continue;
                }
                return null;
            } catch {
                await new Promise((r) => setTimeout(r, 700 * (attempt + 1)));
            }
        }
        return null;
    }).then((objUrl) => {
        if (!objUrl) coverBlobCache.set(url, "FAIL");
        return objUrl;
    }).finally(() => coverBlobInFlight.delete(url));

    coverBlobInFlight.set(url, p);
    return p;
}

async function resolveCardImageSrc(primaryUrl, fallbackUrl = null) {
    const first = await fetchImageBlobOnce(primaryUrl);
    if (first) return first;
    if (fallbackUrl) {
        return await fetchImageBlobOnce(fallbackUrl);
    }
    return null;
}

// ═══════════════════════════════════════════════════════════════
//  DOM References
// ═══════════════════════════════════════════════════════════════
const $ = (id) => document.getElementById(id);

const els = {
    loginScreen: $("login-screen"),
    driveScreen: $("drive-screen"),
    loginPass: $("login-passphrase"),
    togglePassBtn: $("toggle-pass-btn"),
    loginBtn: $("login-btn"),
    loginErr: $("login-error"),
    loginThemePills: $("login-theme-pills"),

    brandHomeBtn: $("brand-home-btn"),
    navTabs: Array.from(document.querySelectorAll(".ed-nav-tab")),
    transfersBadge: $("transfers-badge"),
    globalSearch: $("global-search"),
    cmdkTriggerBtn: $("cmdk-trigger-btn"),

    menuBtn: $("menu-popover-btn"),
    styleBtnLabel: $("style-btn-label"),
    menuPopover: $("menu-popover"),
    themeGrid: $("theme-grid"),
    metaLibCount: $("meta-library-count"),
    metaStarCount: $("meta-starred-count"),
    metaTrashCount: $("meta-trash-count"),
    syncIndexBtn: $("sync-index-btn"),
    logoutBtn: $("logout-btn"),

    uploadBtn: $("upload-btn"),
    fileInput: $("file-input"),

    breadcrumbBar: $("breadcrumb-bar"),
    newFolderBtn: $("new-folder-btn"),
    emptyTrashBtn: $("empty-trash-btn"),
    heroTitle: $("hero-title"),
    heroSubtitle: $("hero-subtitle"),
    viewControls: $("view-controls"),
    viewGridBtn: $("view-grid-btn"),
    viewListBtn: $("view-list-btn"),
    sortBtn: $("sort-btn"),
    sortBtnLabel: $("sort-btn-label"),
    sortMenu: $("sort-menu"),

    folderStripSection: $("folder-strip-section"),
    folderStrip: $("folder-strip"),
    sectionsHost: $("sections-host"),

    selectionDock: $("selection-dock"),
    selectionCountPill: $("selection-count-pill"),
    dockPreviewBtn: $("dock-preview-btn"),
    dockDownloadBtn: $("dock-download-btn"),
    dockMoveBtn: $("dock-move-btn"),
    dockMoreBtn: $("dock-more-btn"),
    dockMoreMenu: $("dock-more-menu"),

    syncPill: $("sync-pill"),
    syncDot: $("sync-dot"),
    syncStatusText: $("sync-status-text"),

    dropOverlay: $("drop-overlay"),
    dropTargetLabel: $("drop-target-label"),

    cmdkOverlay: $("cmdk-overlay"),
    cmdkInput: $("cmdk-input"),
    cmdkResults: $("cmdk-results"),
    cmdkCloseBtn: $("cmdk-close-btn"),

    moveModal: $("move-modal"),
    moveModalTitle: $("move-modal-title"),
    moveModalSubtitle: $("move-modal-subtitle"),
    moveFolderList: $("move-folder-list"),
    moveConfirmBtn: $("move-confirm-btn"),
    moveCancelBtn: $("move-cancel-btn"),
    moveCloseBtn: $("move-close-btn"),

    inputModalOverlay: $("input-modal-overlay"),
    inputModalTitle: $("input-modal-title"),
    inputModalSub: $("input-modal-subtitle"),
    inputModalField: $("input-modal-field"),
    inputModalSubmit: $("input-modal-submit"),
    inputModalCancel: $("input-modal-cancel"),
    inputModalClose: $("input-modal-close"),

    modalOverlay: $("modal-overlay"),
    modalBox: $("modal-box"),

    galleryModal: $("gallery-modal"),
    galleryFilename: $("gallery-filename"),
    galleryCounter: $("gallery-counter"),
    galleryStage: $("gallery-stage"),
    galleryPrevBtn: $("gallery-prev-btn"),
    galleryNextBtn: $("gallery-next-btn"),
    galleryCloseBtn: $("gallery-close-btn"),
    galleryDownloadBtn: $("gallery-download-btn"),
    galleryZoomInBtn: $("gallery-zoom-in-btn"),
    galleryZoomOutBtn: $("gallery-zoom-out-btn"),
    galleryZoomResetBtn: $("gallery-zoom-reset-btn"),
    gallerySlideshowBtn: $("gallery-slideshow-btn"),

    contextMenu: $("context-menu"),
    toastContainer: $("toast-container"),
};

// ═══════════════════════════════════════════════════════════════
//  Toasts, Sync Indicator & HTTP Wrapper
// ═══════════════════════════════════════════════════════════════
function sanitizeErrorMessage(raw, fallback = "Request failed") {
    const s = String(raw || "").trim();
    if (!s) return fallback;
    if (s.startsWith("<") || s.includes("__cf_chl") || s.includes("Just a moment")) {
        return "Server protection check triggered — please refresh in a moment.";
    }
    const clean = s.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
    if (!clean) return fallback;
    return clean.length > 140 ? `${clean.slice(0, 137)}…` : clean;
}

function showToast(message, kind = "info") {
    const text = sanitizeErrorMessage(message, "Done");
    const existing = Array.from(els.toastContainer.children);
    if (existing.some((el) => el.textContent === text)) return;
    while (els.toastContainer.children.length >= 2) {
        els.toastContainer.firstElementChild.remove();
    }
    const t = document.createElement("div");
    t.className = `ed-toast ${kind}`;
    t.textContent = text;
    els.toastContainer.appendChild(t);
    setTimeout(() => {
        t.style.opacity = "0";
        t.style.transition = "opacity 0.22s ease";
        setTimeout(() => t.remove(), 240);
    }, 3400);
}

function setSyncBusy(busy, label) {
    els.syncDot.classList.toggle("busy", !!busy);
    els.syncStatusText.textContent = label || (busy ? "Syncing…" : "All changes synced");
}

async function apiJson(url, opts = {}) {
    const res = await fetch(url, {
        credentials: "same-origin",
        headers: { "Content-Type": "application/json", ...(opts.headers || {}) },
        ...opts,
    });
    if (res.status === 401) {
        showLogin();
        throw new Error("Session expired");
    }
    const ctype = (res.headers.get("content-type") || "").toLowerCase();
    const text = await res.text();
    if (ctype.includes("text/html") || text.trimStart().startsWith("<")) {
        if (!res.ok) {
            throw new Error(sanitizeErrorMessage(text, `HTTP ${res.status}`));
        }
        throw new Error("Unexpected HTML response from server.");
    }
    let data = null;
    try { data = text ? JSON.parse(text) : {}; } catch { data = { detail: text }; }
    if (!res.ok) {
        throw new Error(sanitizeErrorMessage(data?.detail || data?.message, `Request failed (${res.status})`));
    }
    return data;
}

// ═══════════════════════════════════════════════════════════════
//  Theme System & Ambient Backdrops
// ═══════════════════════════════════════════════════════════════
const THEME_META = {
    "editorial-light": { ui: "editorial", mode: "light", label: "Paper" },
    "editorial-dark":  { ui: "editorial", mode: "dark",  label: "Ink" },
};
const LEGACY_THEMES = new Set(["liquid-light", "liquid-dark", "terminal", "sakura"]);

function applyTheme(name) {
    if (LEGACY_THEMES.has(name)) {
        try {
            localStorage.setItem("tg_theme_v2", name);
            localStorage.setItem("td.appearance", name);
        } catch {}
        location.replace("/legacy/" + location.search + location.hash);
        return;
    }

    const key = THEME_META[name] ? name : "editorial-light";
    const meta = THEME_META[key];
    state.theme = key;
    try { localStorage.setItem("tg_theme_v2", key); } catch {}

    const root = document.documentElement;
    root.setAttribute("data-theme", key);
    root.setAttribute("data-ui", meta.ui);
    root.setAttribute("data-mode", meta.mode);
    if (els.styleBtnLabel) els.styleBtnLabel.textContent = meta.label;

    document.querySelectorAll("[data-theme-choice]").forEach((btn) => {
        btn.classList.toggle("active", btn.dataset.themeChoice === key);
    });
}

// ═══════════════════════════════════════════════════════════════
//  Auth Flow
// ═══════════════════════════════════════════════════════════════
function showLogin() {
    state.authenticated = false;
    els.driveScreen.classList.add("hidden");
    els.loginScreen.classList.remove("hidden");
    els.loginErr.classList.add("hidden");
    setTimeout(() => els.loginPass?.focus(), 40);
}

async function showApp() {
    state.authenticated = true;
    els.loginScreen.classList.add("hidden");
    els.driveScreen.classList.remove("hidden");
    await Promise.all([refreshFolderCatalog(), loadCurrentView()]);
}

async function handleLogin() {
    const pass = els.loginPass.value || "";
    if (!pass.trim()) {
        els.loginErr.textContent = "Please enter your vault passphrase.";
        els.loginErr.classList.remove("hidden");
        return;
    }
    els.loginBtn.disabled = true;
    els.loginErr.classList.add("hidden");
    try {
        await apiJson("/api/auth/login", {
            method: "POST",
            body: JSON.stringify({ password: pass }),
        });
        els.loginPass.value = "";
        await showApp();
    } catch (err) {
        els.loginErr.textContent = err.message || "Invalid passphrase.";
        els.loginErr.classList.remove("hidden");
    } finally {
        els.loginBtn.disabled = false;
    }
}

async function handleLogout() {
    closeAllPopovers();
    try {
        await apiJson("/api/auth/logout", { method: "POST" });
    } catch {}
    showLogin();
}

// ═══════════════════════════════════════════════════════════════
//  Backend Data Fetching
// ═══════════════════════════════════════════════════════════════
async function refreshFolderCatalog() {
    try {
        const list = await apiJson("/api/folders/all");
        state.allFolders = Array.isArray(list) ? list : [];
    } catch {
        state.allFolders = [];
    }
}

async function refreshGlobalCounts() {
    try {
        const [lib, star] = await Promise.all([
            apiJson("/api/library"),
            apiJson("/api/views/starred"),
        ]);
        state.counts.total_files = lib.total_files || 0;
        state.counts.total_folders = lib.total_folders || 0;
        state.counts.trashed_count = lib.trashed_count || 0;
        state.counts.starred_count = (star.files || []).length;
        updateMenuCounts();
    } catch {}
}

function updateMenuCounts() {
    els.metaLibCount.textContent = String(state.counts.total_files ?? 0);
    els.metaStarCount.textContent = String(state.counts.starred_count ?? 0);
    els.metaTrashCount.textContent = String(state.counts.trashed_count ?? 0);
}

async function loadCurrentView() {
    state.selectedKeys.clear();
    updateSelectionDock();
    setSyncBusy(true, "Loading…");

    els.navTabs.forEach((tab) => {
        tab.classList.toggle("active", tab.dataset.nav === state.nav);
    });

    try {
        if (state.searchQuery.trim()) {
            const q = state.searchQuery.trim();
            const res = await apiJson(`/api/search?q=${encodeURIComponent(q)}`);
            state.folders = (res.folders || []).map((f) => ({ ...f, peek_files: [] }));
            state.files = res.files || [];
            state.trashedFolders = [];
            state.currentFolderName = `Search: “${q}”`;
            state.breadcrumbs = [];
        } else if (state.nav === "transfers") {
            state.folders = [];
            state.files = [];
            state.trashedFolders = [];
            state.currentFolderName = "Transfers";
            state.breadcrumbs = [];
        } else if (state.nav === "recent") {
            const res = await apiJson("/api/views/recent?limit=120");
            state.folders = [];
            state.files = res.files || [];
            state.trashedFolders = [];
            state.currentFolderName = "Recent";
            state.breadcrumbs = [];
        } else if (state.nav === "starred") {
            const res = await apiJson("/api/views/starred");
            state.folders = [];
            state.files = res.files || [];
            state.trashedFolders = [];
            state.counts.starred_count = state.files.length;
            state.currentFolderName = "Starred";
            state.breadcrumbs = [];
        } else if (state.nav === "trash") {
            const res = await apiJson("/api/views/trash");
            state.folders = [];
            state.trashedFolders = res.folders || [];
            state.files = res.files || [];
            state.counts.trashed_count = state.files.length + state.trashedFolders.length;
            state.currentFolderName = "Trash";
            state.breadcrumbs = [];
        } else if (state.currentFolderId === null) {
            const lib = await apiJson("/api/library");
            state.folders = lib.folders || [];
            state.files = lib.files || [];
            state.trashedFolders = [];
            state.counts.total_files = lib.total_files ?? state.files.length;
            state.counts.total_folders = lib.total_folders ?? state.folders.length;
            state.counts.trashed_count = lib.trashed_count ?? 0;
            state.counts.starred_count = state.files.filter((f) => f.is_starred).length;
            state.currentFolderName = "Everything";
            state.breadcrumbs = [];
        } else {
            const view = await apiJson(`/api/folders/view?folder_id=${encodeURIComponent(state.currentFolderId)}`);
            state.folders = view.folders || [];
            state.files = view.files || [];
            state.trashedFolders = [];
            state.breadcrumbs = view.breadcrumbs || [];
            state.currentFolderName = view.folder_name || state.breadcrumbs.at(-1)?.name || "Folder";
            if (typeof view.trashed_count === "number") {
                state.counts.trashed_count = view.trashed_count;
            }
        }
        updateMenuCounts();
        renderWorkspace();
    } catch (err) {
        showToast(err.message || "Failed to load view", "error");
    } finally {
        setSyncBusy(false, "All changes synced");
    }
}

async function refreshStarCountQuietly() {
    try {
        const star = await apiJson("/api/views/starred");
        state.counts.starred_count = (star.files || []).length;
        updateMenuCounts();
    } catch {}
}

// ═══════════════════════════════════════════════════════════════
//  Rendering: Hero, Breadcrumbs, Folder Strip, Sections & Cards
// ═══════════════════════════════════════════════════════════════
function renderWorkspace() {
    renderHeroHeader();
    renderFolderStrip();

    if (state.nav === "transfers" && !state.searchQuery.trim()) {
        renderTransfersView();
    } else if (state.nav === "trash" && !state.searchQuery.trim()) {
        renderTrashView();
    } else {
        renderFileSections();
    }
}

function renderHeroHeader() {
    const crumbs = [];
    if (state.searchQuery.trim()) {
        crumbs.push(`<button type="button" class="ed-crumb-btn" data-crumb="root">Library</button>`);
        crumbs.push(`<span class="ed-crumb-sep">/</span>`);
        crumbs.push(`<span class="ed-crumb-current">Search results</span>`);
    } else if (state.nav === "library" && state.currentFolderId === null) {
        crumbs.push(`<button type="button" class="ed-crumb-btn" data-crumb="root">Library</button>`);
        crumbs.push(`<span class="ed-crumb-sep">/</span>`);
        crumbs.push(`<span class="ed-crumb-current">All files</span>`);
    } else if (state.nav === "library" && state.currentFolderId !== null) {
        crumbs.push(`<button type="button" class="ed-crumb-btn" data-crumb="root">Library</button>`);
        for (let i = 0; i < state.breadcrumbs.length; i++) {
            const b = state.breadcrumbs[i];
            crumbs.push(`<span class="ed-crumb-sep">/</span>`);
            if (i === state.breadcrumbs.length - 1) {
                crumbs.push(`<span class="ed-crumb-current">${escapeHtml(b.name)}</span>`);
            } else {
                crumbs.push(`<button type="button" class="ed-crumb-btn" data-crumb-id="${b.id}">${escapeHtml(b.name)}</button>`);
            }
        }
    } else {
        crumbs.push(`<button type="button" class="ed-crumb-btn" data-crumb="root">Library</button>`);
        crumbs.push(`<span class="ed-crumb-sep">/</span>`);
        crumbs.push(`<span class="ed-crumb-current">${escapeHtml(state.currentFolderName)}</span>`);
    }
    els.breadcrumbBar.innerHTML = crumbs.join("");
    els.breadcrumbBar.querySelectorAll("[data-crumb='root']").forEach((btn) => {
        btn.onclick = () => navigateToLibrary(null);
    });
    els.breadcrumbBar.querySelectorAll("[data-crumb-id]").forEach((btn) => {
        btn.onclick = () => navigateToLibrary(Number(btn.dataset.crumbId));
    });

    els.heroTitle.textContent = state.currentFolderName;

    if (state.nav === "transfers" && !state.searchQuery.trim()) {
        const active = state.transfers.filter((t) => t.status === "uploading" || t.status === "syncing").length;
        els.heroSubtitle.textContent = `${active} active · ${state.transfers.length} total transfers`;
        els.viewControls.classList.add("hidden");
        els.newFolderBtn.classList.add("hidden");
        els.emptyTrashBtn.classList.add("hidden");
    } else if (state.nav === "trash" && !state.searchQuery.trim()) {
        els.heroSubtitle.textContent = `${state.files.length} files · ${state.trashedFolders.length} folders in Trash`;
        els.viewControls.classList.add("hidden");
        els.newFolderBtn.classList.add("hidden");
        els.emptyTrashBtn.classList.toggle("hidden", state.files.length === 0 && state.trashedFolders.length === 0);
    } else {
        const fCount = state.nav === "library" && state.currentFolderId === null && !state.searchQuery.trim()
            ? state.counts.total_files
            : state.files.length;
        const dCount = state.folders.length;
        els.heroSubtitle.textContent = `${fCount} ${fCount === 1 ? "file" : "files"} · ${dCount} ${dCount === 1 ? "folder" : "folders"}`;
        els.viewControls.classList.remove("hidden");
        els.newFolderBtn.classList.toggle("hidden", state.nav !== "library" || !!state.searchQuery.trim());
        els.emptyTrashBtn.classList.add("hidden");
    }

    els.viewGridBtn.classList.toggle("active", state.viewMode === "grid");
    els.viewListBtn.classList.toggle("active", state.viewMode === "list");

    const sortLabels = { recent: "Recent", name: "Name", size: "Size", type: "Type" };
    els.sortBtnLabel.textContent = `Sort: ${sortLabels[state.sortBy] || "Recent"}`;
    els.sortMenu.querySelectorAll(".ed-sort-option").forEach((opt) => {
        opt.classList.toggle("active", opt.dataset.sort === state.sortBy);
    });
}

function renderFolderStrip() {
    if (!state.folders.length || state.nav === "transfers" || state.nav === "trash") {
        els.folderStripSection.classList.add("hidden");
        els.folderStrip.innerHTML = "";
        return;
    }

    els.folderStripSection.classList.remove("hidden");
    els.folderStrip.innerHTML = "";

    const sortedFolders = [...state.folders].sort((a, b) => {
        if (Boolean(a.is_pinned) !== Boolean(b.is_pinned)) return a.is_pinned ? -1 : 1;
        return (a.name || "").localeCompare(b.name || "");
    });

    for (const folder of sortedFolders) {
        const cell = document.createElement("div");
        cell.className = "ed-folder-cell";
        cell.dataset.folderId = String(folder.id);

        const subCount = folder.subfolder_count || 0;
        const fileCount = folder.file_count || 0;
        const countStr = `${fileCount} ${fileCount === 1 ? "file" : "files"} · ${subCount} ${subCount === 1 ? "folder" : "folders"}`;
        const pinDot = folder.is_pinned ? `<span class="ed-folder-pin-dot" title="Pinned"></span>` : "";

        cell.innerHTML = `
            <div class="ed-folder-meta">
                <div class="ed-folder-name-row">
                    <span class="ed-folder-title">${escapeHtml(folder.name)}</span>
                    ${pinDot}
                </div>
                <div class="ed-folder-sub">${countStr}</div>
            </div>
            <div class="ed-folder-peek">${buildFolderPeekHtml(folder)}</div>
            <span class="ed-folder-arrow" aria-hidden="true">→</span>
        `;

        cell.addEventListener("click", () => navigateToLibrary(folder.id));
        cell.addEventListener("contextmenu", (e) => {
            e.preventDefault();
            openFolderContextMenu(e.clientX, e.clientY, folder);
        });

        // Drag-and-drop move onto folder cell
        cell.addEventListener("dragover", (e) => {
            if (e.dataTransfer?.types?.includes("application/x-tg-file")) {
                e.preventDefault();
                cell.classList.add("drag-over");
            }
        });
        cell.addEventListener("dragleave", () => cell.classList.remove("drag-over"));
        cell.addEventListener("drop", async (e) => {
            cell.classList.remove("drag-over");
            const raw = e.dataTransfer?.getData("application/x-tg-file");
            if (!raw) return;
            e.preventDefault();
            try {
                const payload = JSON.parse(raw);
                if (Number(payload.src_folder_id) === Number(folder.id)) return;
                await apiJson("/api/files/move", {
                    method: "POST",
                    body: JSON.stringify({
                        src_folder_id: payload.src_folder_id,
                        dst_folder_id: folder.id,
                        file_id: payload.file_id,
                    }),
                });
                showToast(`Moved “${payload.name}” to ${folder.name}`, "ok");
                await loadCurrentView();
            } catch (err) {
                showToast(err.message || "Move failed", "error");
            }
        });

        els.folderStrip.appendChild(cell);
        cell.querySelectorAll("[data-peek-thumb-url]").forEach((thumbBox) => {
            const pUrl = thumbBox.dataset.peekThumbUrl;
            const fUrl = thumbBox.dataset.peekFallbackUrl || null;
            resolveCardImageSrc(pUrl, fUrl).then((objUrl) => {
                if (!objUrl || !thumbBox.isConnected) return;
                const im = document.createElement("img");
                im.src = objUrl;
                im.alt = thumbBox.dataset.peekName || "";
                thumbBox.innerHTML = "";
                thumbBox.appendChild(im);
            });
        });
    }
}

function buildFolderPeekHtml(folder) {
    const peeks = Array.isArray(folder.peek_files) ? folder.peek_files.slice(0, 2) : [];
    if (!peeks.length) {
        return `<div class="ed-peek-empty">${getFileIconSvg("folder.txt")}</div>`;
    }
    return peeks.map((pf, idx) => {
        const cls = idx === 0 ? "peek-back" : "peek-front";
        const ext = getFileExt(pf.name);
        if (isImageExt(ext) || isVideoExt(ext) || isPdfExt(ext) || isOfficeExt(ext)) {
            const url = `/api/folders/${pf.folder_id}/thumbnail/${encodeURIComponent(pf.id)}`;
            const fbUrl = isImageExt(ext) ? `/api/folders/${pf.folder_id}/preview/${encodeURIComponent(pf.id)}` : "";
            return `<div class="ed-peek-thumb ${cls}" data-peek-thumb-url="${escapeAttr(url)}" data-peek-fallback-url="${escapeAttr(fbUrl)}" data-peek-name="${escapeAttr(pf.name)}"><div class="ed-peek-doc-mini"><span>${escapeHtml(pf.name)}</span><i></i><i></i></div></div>`;
        }
        return `<div class="ed-peek-thumb ${cls}"><div class="ed-peek-doc-mini"><span>${escapeHtml(pf.name)}</span><i></i><i></i></div></div>`;
    }).join("");
}

function sortAndFilterFiles(files) {
    let list = files;
    if (state.category !== "all") {
        list = list.filter((f) => fileCategory(f.name) === state.category);
    }
    const copy = [...list];
    if (state.sortBy === "name") {
        copy.sort((a, b) => (a.name || "").localeCompare(b.name || ""));
    } else if (state.sortBy === "size") {
        copy.sort((a, b) => (b.size || 0) - (a.size || 0));
    } else if (state.sortBy === "type") {
        copy.sort((a, b) => getFileExt(a.name).localeCompare(getFileExt(b.name)) || (a.name || "").localeCompare(b.name || ""));
    } else {
        copy.sort((a, b) => {
            const ta = state.nav === "recent" ? parseTimestampMs(a.last_opened_at || a.timestamp) : parseTimestampMs(a.timestamp);
            const tb = state.nav === "recent" ? parseTimestampMs(b.last_opened_at || b.timestamp) : parseTimestampMs(b.timestamp);
            return tb - ta;
        });
    }
    return copy;
}

function groupFilesByTime(files) {
    if (state.sortBy !== "recent" || state.nav === "recent") {
        const heading = state.nav === "recent" ? "Recently opened & modified"
            : state.nav === "starred" ? "Starred files"
            : state.searchQuery.trim() ? "Matching files"
            : "Files";
        return [{ title: heading, items: files }];
    }

    const now = Date.now();
    const weekMs = 7 * 86400000;
    const monthMs = 30 * 86400000;
    const recent = [];
    const month = [];
    const older = [];

    for (const f of files) {
        const age = now - parseTimestampMs(f.timestamp);
        if (age <= weekMs) recent.push(f);
        else if (age <= monthMs) month.push(f);
        else older.push(f);
    }

    const groups = [];
    if (recent.length) groups.push({ title: "Recently added", items: recent });
    if (month.length) groups.push({ title: "Earlier this month", items: month });
    if (older.length) groups.push({ title: "Older", items: older });
    if (!groups.length && files.length) groups.push({ title: "Files", items: files });
    return groups;
}

function buildCategoryTabsHtml() {
    const cats = [
        ["all", "All"],
        ["images", "Images"],
        ["documents", "Documents"],
        ["videos", "Videos"],
        ["audio", "Audio"],
        ["archives", "Archives"],
    ];
    return `<div class="ed-cat-tabs" role="tablist">${cats.map(([id, label]) =>
        `<button type="button" class="ed-cat-tab${state.category === id ? " active" : ""}" data-cat="${id}">${label}</button>`
    ).join("")}</div>`;
}

function renderFileSections() {
    els.sectionsHost.innerHTML = "";
    const filtered = sortAndFilterFiles(state.files);

    if (!filtered.length) {
        const headerBar = document.createElement("div");
        headerBar.className = "ed-section-head";
        headerBar.innerHTML = `<h2 class="ed-section-title">Files</h2>${buildCategoryTabsHtml()}`;
        bindCategoryTabs(headerBar);
        els.sectionsHost.appendChild(headerBar);

        const empty = document.createElement("div");
        empty.className = "ed-empty-state";
        empty.innerHTML = state.files.length
            ? `<h3>No files in this category</h3><p>Switch back to All or upload a file directly into ${escapeHtml(state.currentFolderName)}.</p>`
            : `<h3>No files here yet</h3><p>Drop files anywhere on the window or use Upload to store files in your Telegram library.</p>`;
        els.sectionsHost.appendChild(empty);
        return;
    }

    const groups = groupFilesByTime(filtered);
    groups.forEach((group, idx) => {
        const section = document.createElement("section");
        const head = document.createElement("div");
        head.className = "ed-section-head";
        head.innerHTML = `<h2 class="ed-section-title">${escapeHtml(group.title)}</h2>${idx === 0 ? buildCategoryTabsHtml() : ""}`;
        if (idx === 0) bindCategoryTabs(head);
        section.appendChild(head);

        if (state.viewMode === "list") {
            section.appendChild(buildListTable(group.items));
        } else {
            const grid = document.createElement("div");
            grid.className = "ed-cards-grid";
            group.items.forEach((file) => grid.appendChild(buildFileCard(file)));
            section.appendChild(grid);
        }
        els.sectionsHost.appendChild(section);
    });
}

function bindCategoryTabs(container) {
    container.querySelectorAll(".ed-cat-tab").forEach((btn) => {
        btn.onclick = () => {
            state.category = btn.dataset.cat;
            renderFileSections();
        };
    });
}

function buildFallbackCoverNode(file) {
    const ext = (getFileExt(file.name).replace(".", "") || "FILE").toUpperCase();
    const div = document.createElement("div");
    div.className = "ed-fallback-cover";
    div.innerHTML = `${getFileIconSvg(file.name)}<span>${escapeHtml(ext)}</span>`;
    return div;
}

function buildFileCard(file) {
    const key = fileKey(file);
    const ext = getFileExt(file.name);
    const card = document.createElement("div");
    card.className = `ed-card${state.selectedKeys.has(key) ? " selected" : ""}`;
    card.dataset.key = key;
    card.draggable = true;

    const starBtn = `<button type="button" class="ed-card-star${file.is_starred ? " active" : ""}" title="${file.is_starred ? "Unstar" : "Star"}" aria-label="Toggle star">
        <svg viewBox="0 0 20 20" fill="${file.is_starred ? "currentColor" : "none"}" stroke="currentColor" stroke-width="1.6"><path d="m10 2.6 2.3 4.7 5.2.7-3.8 3.6.9 5.2L10 14.3l-4.6 2.5.9-5.2-3.8-3.6 5.2-.7L10 2.6Z"/></svg>
    </button>`;

    let coverInner = "";
    const thumbUrl = `/api/folders/${file.folder_id}/thumbnail/${encodeURIComponent(file.id)}`;
    const previewUrl = `/api/folders/${file.folder_id}/preview/${encodeURIComponent(file.id)}`;

    if (isImageExt(ext)) {
        coverInner = `<div class="ed-cover-loading" data-img-slot="1"></div>`;
    } else if (isVideoExt(ext)) {
        const dur = file.duration_str ? escapeHtml(file.duration_str) : "Video";
        coverInner = `
            <div class="ed-video-fallback" data-video-slot="1"></div>
            <div class="ed-play-overlay"><span class="ed-play-circle"><svg viewBox="0 0 16 16" fill="currentColor"><path d="M5 3.4 13 8l-8 4.6V3.4Z"/></svg></span></div>
            <span class="ed-duration-badge" data-duration-for="${escapeAttr(key)}">${dur}</span>
        `;
    } else if (isPdfExt(ext) || (isOfficeExt(ext) && !isSpreadsheetExt(ext))) {
        coverInner = `<div class="ed-cover-loading" data-doc-slot="1"></div>`;
    } else if (isSpreadsheetExt(ext) || isCsvExt(ext)) {
        coverInner = buildSheetCoverSkeleton(file);
    } else if (isArchiveFilename(file.name)) {
        coverInner = `
            <div class="ed-archive-cover">
                <div class="ed-archive-badge-doc">
                    <span class="ed-archive-zipper"></span>
                    <span class="ed-archive-label">${escapeHtml(file.name)}</span>
                </div>
            </div>
        `;
    } else if (isAudioExt(ext)) {
        coverInner = `
            <div class="ed-audio-cover">
                ${getFileIconSvg(file.name)}
                <span>${escapeHtml(file.name)}</span>
            </div>
        `;
    } else {
        coverInner = buildDocCoverSkeleton(file);
    }

    card.innerHTML = `
        <div class="ed-cover-box">
            <div class="ed-cover-stage">
                ${starBtn}
                ${coverInner}
            </div>
        </div>
        <div class="ed-card-meta">
            <div class="ed-card-name" title="${escapeAttr(file.name)}">${escapeHtml(file.name)}</div>
            <div class="ed-card-size">${formatBytes(file.size)}</div>
        </div>
    `;

    // Deduplicated throttled image loader: thumbnail -> preview fallback -> clean icon card
    const imgSlot = card.querySelector("[data-img-slot]");
    if (imgSlot) {
        resolveCardImageSrc(thumbUrl, previewUrl).then((objUrl) => {
            if (!card.isConnected) return;
            const stage = imgSlot.parentElement;
            imgSlot.remove();
            if (!stage) return;
            if (objUrl) {
                const im = document.createElement("img");
                im.className = "ed-cover-img";
                im.src = objUrl;
                im.alt = file.name;
                im.onerror = () => {
                    im.remove();
                    stage.appendChild(buildFallbackCoverNode(file));
                };
                stage.appendChild(im);
            } else {
                stage.appendChild(buildFallbackCoverNode(file));
            }
        });
    }

    // Video 1st-frame cover loader
    const videoSlot = card.querySelector("[data-video-slot]");
    if (videoSlot) {
        resolveCardImageSrc(thumbUrl, null).then((objUrl) => {
            if (!objUrl || !card.isConnected || !videoSlot.isConnected) return;
            const im = document.createElement("img");
            im.className = "ed-cover-img";
            im.style.cssText = "position:absolute;inset:0;";
            im.src = objUrl;
            im.alt = file.name;
            im.onerror = () => im.remove();
            videoSlot.appendChild(im);
        });
    }

    // PDF/Office cover image loader -> fallback to miniature document sheet
    const docSlot = card.querySelector("[data-doc-slot]");
    if (docSlot) {
        resolveCardImageSrc(thumbUrl, null).then((objUrl) => {
            if (!card.isConnected) return;
            const stage = docSlot.parentElement;
            docSlot.remove();
            if (!stage) return;
            if (objUrl) {
                const im = document.createElement("img");
                im.className = "ed-cover-img";
                im.src = objUrl;
                im.alt = file.name;
                im.onerror = () => {
                    im.remove();
                    const wrap = document.createElement("div");
                    wrap.style.cssText = "width:100%;height:100%;";
                    wrap.innerHTML = buildDocCoverSkeleton(file);
                    if (wrap.firstElementChild) stage.appendChild(wrap.firstElementChild);
                    hydrateCardPeek(card, file);
                };
                stage.appendChild(im);
            } else {
                const wrap = document.createElement("div");
                wrap.style.cssText = "width:100%;height:100%;";
                wrap.innerHTML = buildDocCoverSkeleton(file);
                if (wrap.firstElementChild) stage.appendChild(wrap.firstElementChild);
                hydrateCardPeek(card, file);
            }
        });
    }

    // Hydrate spreadsheet / document / video duration cover asynchronously via peekCache
    if (isSpreadsheetExt(ext) || isCsvExt(ext) || (!isImageExt(ext) && !isPdfExt(ext) && !isOfficeExt(ext) && !isArchiveFilename(file.name) && !isAudioExt(ext) && !isVideoExt(ext))) {
        hydrateCardPeek(card, file);
    } else if (isVideoExt(ext) && !file.duration_str) {
        hydrateVideoDurationBadge(card, file);
    }

    card.querySelector(".ed-card-star").addEventListener("click", async (e) => {
        e.stopPropagation();
        await toggleStarFile(file);
    });

    card.addEventListener("click", (e) => handleFileCardClick(e, file));
    card.addEventListener("dblclick", (e) => {
        e.stopPropagation();
        openFilePrimaryPreview(file);
    });
    card.addEventListener("contextmenu", (e) => {
        e.preventDefault();
        if (!state.selectedKeys.has(key)) selectSingleKey(key);
        openFileContextMenu(e.clientX, e.clientY, file);
    });
    card.addEventListener("dragstart", (e) => {
        e.dataTransfer?.setData("application/x-tg-file", JSON.stringify({
            src_folder_id: file.folder_id,
            file_id: file.id,
            name: file.name,
        }));
    });

    return card;
}

function buildDocCoverSkeleton(file) {
    const title = (file.name || "Document").replace(/\.[^.]+$/, "");
    return `
        <div class="ed-doc-cover">
            <div class="ed-doc-sheet">
                <div class="ed-doc-heading">${escapeHtml(title)}</div>
                <div class="ed-doc-lines" data-peek-lines="${escapeAttr(fileKey(file))}">
                    <span class="ed-doc-line skeleton"></span>
                    <span class="ed-doc-line skeleton short"></span>
                    <span class="ed-doc-line skeleton"></span>
                </div>
            </div>
        </div>
    `;
}

function buildSheetCoverSkeleton(file) {
    const title = (file.name || "Spreadsheet").replace(/\.[^.]+$/, "");
    return `
        <div class="ed-sheet-cover">
            <div class="ed-sheet-paper">
                <div class="ed-sheet-title" data-sheet-title="${escapeAttr(fileKey(file))}">${escapeHtml(title)}</div>
                <div data-sheet-body="${escapeAttr(fileKey(file))}">
                    <table class="ed-sheet-table">
                        <thead><tr><th>Column A</th><th>Column B</th><th class="num">Value</th></tr></thead>
                        <tbody><tr><td>···</td><td>···</td><td class="num">···</td></tr></tbody>
                    </table>
                </div>
            </div>
        </div>
    `;
}

let peekActiveCount = 0;
const peekTaskQueue = [];

function runWithPeekThrottle(fn) {
    return new Promise((resolve) => {
        const exec = () => {
            peekActiveCount++;
            Promise.resolve()
                .then(fn)
                .then(resolve, () => resolve(null))
                .finally(() => {
                    peekActiveCount = Math.max(0, peekActiveCount - 1);
                    if (peekTaskQueue.length) {
                        const next = peekTaskQueue.shift();
                        setTimeout(next, 45);
                    }
                });
        };
        if (peekActiveCount < 2) exec();
        else peekTaskQueue.push(exec);
    });
}

function fetchPeekCached(file) {
    const key = fileKey(file);
    if (peekCache.has(key)) return Promise.resolve(peekCache.get(key));
    if (peekInFlight.has(key)) return peekInFlight.get(key);
    const p = runWithPeekThrottle(() =>
        apiJson(`/api/folders/${file.folder_id}/peek/${encodeURIComponent(file.id)}`)
            .then((data) => {
                peekCache.set(key, data);
                return data;
            })
            .catch(() => null)
    ).finally(() => peekInFlight.delete(key));
    peekInFlight.set(key, p);
    return p;
}

async function hydrateCardPeek(card, file) {
    const data = await fetchPeekCached(file);
    if (!data || !card.isConnected) return;

    const key = fileKey(file);
    const sheetBody = card.querySelector(`[data-sheet-body="${CSS.escape(key)}"]`);
    if (sheetBody) {
        let rows = null;
        if (data.kind === "sheet" && Array.isArray(data.rows)) {
            rows = data.rows;
        } else if (Array.isArray(data.lines) && data.lines.length) {
            rows = data.lines.slice(0, 6).map((ln) => ln.split(ln.includes("\t") ? "\t" : ",").map((c) => c.trim()));
        }
        if (rows && rows.length) {
            const cols = Math.min(4, Math.max(1, rows[0].length));
            const header = rows[0].slice(0, cols);
            const body = rows.slice(1, 6);
            const thead = `<thead><tr>${header.map((c) => `<th>${escapeHtml(c)}</th>`).join("")}</tr></thead>`;
            const tbody = `<tbody>${body.map((r) => `<tr>${header.map((_, i) => `<td>${escapeHtml(r[i] ?? "")}</td>`).join("")}</tr>`).join("")}</tbody>`;
            sheetBody.innerHTML = `<table class="ed-sheet-table">${thead}${tbody}</table>`;
        }
        return;
    }

    const linesEl = card.querySelector(`[data-peek-lines="${CSS.escape(key)}"]`);
    if (linesEl) {
        const lines = Array.isArray(data.lines) && data.lines.length
            ? data.lines
            : (data.slides?.[0]?.texts || []);
        if (lines && lines.length) {
            linesEl.innerHTML = lines
                .filter((l) => String(l).trim())
                .slice(0, 5)
                .map((l) => `<div class="ed-doc-line">${escapeHtml(l)}</div>`)
                .join("");
        }
    }
}

async function hydrateVideoDurationBadge(card, file) {
    const data = await fetchPeekCached(file);
    if (!data || !card.isConnected) return;
    if (data.duration_str) {
        file.duration_str = data.duration_str;
        const badge = card.querySelector(`[data-duration-for="${CSS.escape(fileKey(file))}"]`);
        if (badge) badge.textContent = data.duration_str;
    }
}

function buildListTable(files) {
    const wrap = document.createElement("div");
    wrap.className = "ed-list-table";
    wrap.innerHTML = `<div class="ed-list-row head"><div></div><div>Name</div><div>Type</div><div>Modified</div><div>Size</div><div></div></div>`;

    for (const file of files) {
        const key = fileKey(file);
        const ext = (getFileExt(file.name).replace(".", "") || "file").toUpperCase();
        const row = document.createElement("div");
        row.className = `ed-list-row${state.selectedKeys.has(key) ? " selected" : ""}`;
        row.dataset.key = key;

        const thumbUrl = `/api/folders/${file.folder_id}/thumbnail/${encodeURIComponent(file.id)}`;
        const showImg = isImageExt(getFileExt(file.name)) || isVideoExt(getFileExt(file.name)) || isPdfExt(getFileExt(file.name));
        const thumbHtml = showImg
            ? `<img src="${thumbUrl}" alt="" loading="lazy" onerror="this.remove()">`
            : escapeHtml(ext.slice(0, 4));

        row.innerHTML = `
            <div class="ed-list-thumb">${thumbHtml}</div>
            <div class="ed-list-name" title="${escapeAttr(file.name)}">${escapeHtml(file.name)}</div>
            <div class="ed-list-ext">${escapeHtml(ext)}</div>
            <div class="ed-list-date">${escapeHtml(formatShortDate(file.timestamp))}</div>
            <div class="ed-list-size">${formatBytes(file.size)}</div>
            <div class="ed-list-actions">
                <button type="button" class="ed-crumb-btn star-row-btn" title="Star">${file.is_starred ? "★" : "☆"}</button>
                <button type="button" class="ed-crumb-btn more-row-btn" title="Actions">⋯</button>
            </div>
        `;

        row.querySelector(".star-row-btn").onclick = (e) => {
            e.stopPropagation();
            toggleStarFile(file);
        };
        row.querySelector(".more-row-btn").onclick = (e) => {
            e.stopPropagation();
            const r = e.currentTarget.getBoundingClientRect();
            openFileContextMenu(r.left - 120, r.bottom + 6, file);
        };
        row.addEventListener("click", (e) => handleFileCardClick(e, file));
        row.addEventListener("dblclick", () => openFilePrimaryPreview(file));
        row.addEventListener("contextmenu", (e) => {
            e.preventDefault();
            if (!state.selectedKeys.has(key)) selectSingleKey(key);
            openFileContextMenu(e.clientX, e.clientY, file);
        });

        wrap.appendChild(row);
    }
    return wrap;
}

function renderTrashView() {
    els.sectionsHost.innerHTML = "";
    if (!state.files.length && !state.trashedFolders.length) {
        els.sectionsHost.innerHTML = `<div class="ed-empty-state"><h3>Trash is empty</h3><p>Items moved to Trash can be restored here or deleted permanently from Telegram.</p></div>`;
        return;
    }

    const panel = document.createElement("div");
    panel.className = "ed-transfers-panel";

    for (const f of state.trashedFolders) {
        const row = document.createElement("div");
        row.className = "ed-transfer-row";
        row.innerHTML = `
            <div class="ed-transfer-info">
                <div class="ed-transfer-name">Folder: ${escapeHtml(f.name)}</div>
                <div class="ed-transfer-sub">Deleted ${escapeHtml(formatShortDate(f.trashed_at))}</div>
            </div>
            <div style="display:flex;gap:8px;">
                <button type="button" class="ed-subtle-btn restore-folder-btn">Restore</button>
                <button type="button" class="ed-subtle-btn danger perm-folder-btn">Delete forever</button>
            </div>
        `;
        row.querySelector(".restore-folder-btn").onclick = async () => {
            await apiJson(`/api/folders/${f.id}/restore`, { method: "POST" });
            showToast(`Restored folder “${f.name}”`, "ok");
            await Promise.all([refreshFolderCatalog(), loadCurrentView()]);
        };
        row.querySelector(".perm-folder-btn").onclick = async () => {
            await apiJson(`/api/folders/${f.id}?permanent=1`, { method: "DELETE" });
            showToast(`Permanently deleted “${f.name}”`, "info");
            await Promise.all([refreshFolderCatalog(), loadCurrentView()]);
        };
        panel.appendChild(row);
    }

    for (const file of state.files) {
        const row = document.createElement("div");
        row.className = "ed-transfer-row";
        row.innerHTML = `
            <div class="ed-transfer-info">
                <div class="ed-transfer-name">${escapeHtml(file.name)}</div>
                <div class="ed-transfer-sub">${formatBytes(file.size)} · Deleted ${escapeHtml(formatShortDate(file.trashed_at))}</div>
            </div>
            <div style="display:flex;gap:8px;">
                <button type="button" class="ed-subtle-btn restore-file-btn">Restore</button>
                <button type="button" class="ed-subtle-btn danger perm-file-btn">Delete forever</button>
            </div>
        `;
        row.querySelector(".restore-file-btn").onclick = async () => {
            await apiJson("/api/files/restore", {
                method: "POST",
                body: JSON.stringify({ folder_id: file.folder_id, file_id: file.id }),
            });
            showToast(`Restored “${file.name}”`, "ok");
            await loadCurrentView();
        };
        row.querySelector(".perm-file-btn").onclick = async () => {
            await apiJson(`/api/folders/${file.folder_id}/files/${encodeURIComponent(file.id)}?permanent=1`, { method: "DELETE" });
            showToast(`Permanently deleted “${file.name}”`, "info");
            await loadCurrentView();
        };
        panel.appendChild(row);
    }

    els.sectionsHost.appendChild(panel);
}

function renderTransfersView() {
    els.sectionsHost.innerHTML = "";
    if (!state.transfers.length) {
        els.sectionsHost.innerHTML = `<div class="ed-empty-state"><h3>No active transfers</h3><p>Uploads and downloads will appear here with chunked progress and status updates.</p></div>`;
        return;
    }

    const head = document.createElement("div");
    head.className = "ed-section-head";
    head.innerHTML = `<h2 class="ed-section-title">Queue &amp; History</h2><button type="button" id="clear-transfers-btn" class="ed-subtle-btn">Clear finished</button>`;
    head.querySelector("#clear-transfers-btn").onclick = () => {
        state.transfers = state.transfers.filter((t) => t.status === "uploading" || t.status === "syncing");
        updateTransfersBadge();
        renderTransfersView();
    };
    els.sectionsHost.appendChild(head);

    const panel = document.createElement("div");
    panel.className = "ed-transfers-panel";
    for (const item of state.transfers) {
        const row = document.createElement("div");
        row.className = "ed-transfer-row";
        const barCls = item.status === "done" ? "done" : item.status === "error" || item.status === "cancelled" ? "error" : "";
        row.innerHTML = `
            <div class="ed-transfer-info">
                <div class="ed-transfer-name">${escapeHtml(item.name)}</div>
                <div class="ed-transfer-sub">${escapeHtml(item.kind)} · ${formatBytes(item.size)} · ${escapeHtml(item.message || item.status)} (${Math.round(item.progress)}%)</div>
                <div class="ed-transfer-bar"><div class="ed-transfer-fill ${barCls}" style="width:${Math.min(100, item.progress)}%"></div></div>
            </div>
            ${item.status === "uploading" || item.status === "syncing"
                ? `<button type="button" class="ed-subtle-btn danger cancel-tx-btn">Cancel</button>`
                : ""}
        `;
        const cancelBtn = row.querySelector(".cancel-tx-btn");
        if (cancelBtn) {
            cancelBtn.onclick = async () => {
                try { item.xhr?.abort(); } catch {}
                try { await apiJson(`/api/upload/cancel/${encodeURIComponent(item.id)}`, { method: "POST" }); } catch {}
                item.status = "cancelled";
                item.message = "Cancelled";
                updateTransfersBadge();
                renderTransfersView();
            };
        }
        panel.appendChild(row);
    }
    els.sectionsHost.appendChild(panel);
}

// ═══════════════════════════════════════════════════════════════
//  Selection & Floating Action Dock
// ═══════════════════════════════════════════════════════════════
function selectSingleKey(key) {
    state.selectedKeys.clear();
    state.selectedKeys.add(key);
    state.lastSelectedKey = key;
    syncSelectedClasses();
    updateSelectionDock();
}

function handleFileCardClick(e, file) {
    e.stopPropagation();
    const key = fileKey(file);
    const ordered = sortAndFilterFiles(state.files).map(fileKey);

    if (e.shiftKey && state.lastSelectedKey && ordered.includes(state.lastSelectedKey)) {
        const a = ordered.indexOf(state.lastSelectedKey);
        const b = ordered.indexOf(key);
        const [lo, hi] = a < b ? [a, b] : [b, a];
        if (!e.metaKey && !e.ctrlKey) state.selectedKeys.clear();
        for (let i = lo; i <= hi; i++) state.selectedKeys.add(ordered[i]);
    } else if (e.metaKey || e.ctrlKey) {
        if (state.selectedKeys.has(key)) state.selectedKeys.delete(key);
        else state.selectedKeys.add(key);
        state.lastSelectedKey = key;
    } else {
        selectSingleKey(key);
        return;
    }
    syncSelectedClasses();
    updateSelectionDock();
}

function syncSelectedClasses() {
    document.querySelectorAll("[data-key]").forEach((el) => {
        el.classList.toggle("selected", state.selectedKeys.has(el.dataset.key));
    });
}

function getSelectedFiles() {
    return state.files.filter((f) => state.selectedKeys.has(fileKey(f)));
}

function updateSelectionDock() {
    const selected = getSelectedFiles();
    if (!selected.length || state.nav === "transfers" || state.nav === "trash") {
        els.selectionDock.classList.add("hidden");
        els.dockMoreMenu.classList.add("hidden");
        return;
    }
    els.selectionDock.classList.remove("hidden");
    if (selected.length > 1) {
        els.selectionCountPill.textContent = `${selected.length} selected`;
        els.selectionCountPill.classList.remove("hidden");
    } else {
        els.selectionCountPill.classList.add("hidden");
    }
}

// ═══════════════════════════════════════════════════════════════
//  File & Folder Mutations
// ═══════════════════════════════════════════════════════════════
async function toggleStarFile(file) {
    const next = !file.is_starred;
    file.is_starred = next ? 1 : 0;
    renderFileSections();
    try {
        await apiJson("/api/files/star", {
            method: "POST",
            body: JSON.stringify({ folder_id: file.folder_id, file_id: file.id, starred: next }),
        });
        await refreshStarCountQuietly();
        showToast(next ? `Starred “${file.name}”` : `Removed star from “${file.name}”`, "info");
    } catch (err) {
        file.is_starred = next ? 0 : 1;
        renderFileSections();
        showToast(err.message || "Could not update star", "error");
    }
}

function downloadFile(file) {
    const url = `/api/folders/${file.folder_id}/download/${encodeURIComponent(file.id)}`;
    const a = document.createElement("a");
    a.href = url;
    a.download = file.name;
    document.body.appendChild(a);
    a.click();
    a.remove();

    state.transfers.unshift({
        id: `dl-${Date.now()}-${file.id}`,
        kind: "Download",
        name: file.name,
        size: file.size || 0,
        progress: 100,
        status: "done",
        message: "Started in browser",
    });
    updateTransfersBadge();
}

async function moveFilesToTrash(files) {
    if (!files.length) return;
    try {
        for (const f of files) {
            await apiJson(`/api/folders/${f.folder_id}/files/${encodeURIComponent(f.id)}?permanent=0`, { method: "DELETE" });
        }
        showToast(`Moved ${files.length === 1 ? `“${files[0].name}”` : `${files.length} files`} to Trash`, "info");
        await loadCurrentView();
    } catch (err) {
        showToast(err.message || "Failed to move to Trash", "error");
    }
}

function openInputDialog({ title, subtitle, initialValue, submitLabel, onSubmit }) {
    els.inputModalTitle.textContent = title;
    els.inputModalSub.textContent = subtitle || "";
    els.inputModalField.value = initialValue || "";
    els.inputModalSubmit.textContent = submitLabel || "Save";
    els.inputModalOverlay.classList.remove("hidden");
    setTimeout(() => {
        els.inputModalField.focus();
        els.inputModalField.select();
    }, 30);

    const close = () => {
        els.inputModalOverlay.classList.add("hidden");
        els.inputModalSubmit.onclick = null;
        els.inputModalField.onkeydown = null;
    };
    const submit = async () => {
        const val = els.inputModalField.value.trim();
        if (!val) return;
        els.inputModalSubmit.disabled = true;
        try {
            await onSubmit(val);
            close();
        } catch (err) {
            showToast(err.message || "Operation failed", "error");
        } finally {
            els.inputModalSubmit.disabled = false;
        }
    };

    els.inputModalCancel.onclick = close;
    els.inputModalClose.onclick = close;
    els.inputModalSubmit.onclick = submit;
    els.inputModalField.onkeydown = (e) => {
        if (e.key === "Enter") { e.preventDefault(); submit(); }
        if (e.key === "Escape") { e.preventDefault(); close(); }
    };
}

function promptNewFolder() {
    openInputDialog({
        title: "New folder",
        subtitle: state.currentFolderId ? `Inside ${state.currentFolderName}` : "Create in Library root",
        initialValue: "",
        submitLabel: "Create folder",
        onSubmit: async (name) => {
            const payload = state.currentFolderId ? { name, parent_id: state.currentFolderId } : { name };
            await apiJson("/api/folders", { method: "POST", body: JSON.stringify(payload) });
            showToast(`Created folder “${name}”`, "ok");
            await Promise.all([refreshFolderCatalog(), loadCurrentView()]);
        },
    });
}

function promptRenameFile(file) {
    openInputDialog({
        title: "Rename file",
        subtitle: file.name,
        initialValue: file.name,
        submitLabel: "Rename",
        onSubmit: async (newName) => {
            await apiJson("/api/files/rename", {
                method: "POST",
                body: JSON.stringify({ folder_id: file.folder_id, file_id: file.id, new_name: newName }),
            });
            showToast(`Renamed to “${newName}”`, "ok");
            await loadCurrentView();
        },
    });
}

function promptRenameFolder(folder) {
    openInputDialog({
        title: "Rename folder",
        subtitle: folder.name,
        initialValue: folder.name,
        submitLabel: "Rename",
        onSubmit: async (name) => {
            await apiJson(`/api/folders/${folder.id}`, {
                method: "PUT",
                body: JSON.stringify({ name }),
            });
            showToast(`Renamed folder to “${name}”`, "ok");
            await Promise.all([refreshFolderCatalog(), loadCurrentView()]);
        },
    });
}

function openMoveModal(files) {
    if (!files.length) return;
    if (!state.allFolders.length) {
        showToast("Create a folder first before moving files.", "info");
        return;
    }

    let chosenFolderId = state.allFolders.find((f) => Number(f.id) !== Number(files[0].folder_id))?.id || state.allFolders[0].id;
    els.moveModalTitle.textContent = files.length === 1 ? `Move “${files[0].name}”` : `Move ${files.length} files`;
    els.moveModalSubtitle.textContent = "Choose a destination folder";

    const renderList = () => {
        els.moveFolderList.innerHTML = "";
        for (const f of state.allFolders) {
            const btn = document.createElement("button");
            btn.type = "button";
            btn.className = `ed-move-option${Number(f.id) === Number(chosenFolderId) ? " selected" : ""}`;
            btn.innerHTML = `<span>${escapeHtml(f.name)}</span><span class="ed-popover-meta">${Number(f.id) === Number(files[0].folder_id) ? "Current" : ""}</span>`;
            btn.onclick = () => { chosenFolderId = f.id; renderList(); };
            els.moveFolderList.appendChild(btn);
        }
    };
    renderList();
    els.moveModal.classList.remove("hidden");

    const close = () => els.moveModal.classList.add("hidden");
    els.moveCancelBtn.onclick = close;
    els.moveCloseBtn.onclick = close;
    els.moveConfirmBtn.onclick = async () => {
        els.moveConfirmBtn.disabled = true;
        try {
            for (const f of files) {
                if (Number(f.folder_id) === Number(chosenFolderId)) continue;
                await apiJson("/api/files/move", {
                    method: "POST",
                    body: JSON.stringify({ src_folder_id: f.folder_id, dst_folder_id: chosenFolderId, file_id: f.id }),
                });
            }
            close();
            showToast("File(s) moved", "ok");
            await loadCurrentView();
        } catch (err) {
            showToast(err.message || "Move failed", "error");
        } finally {
            els.moveConfirmBtn.disabled = false;
        }
    };
}

// ═══════════════════════════════════════════════════════════════
//  Multi-File Upload Queue (XHR + NDJSON Progress)
// ═══════════════════════════════════════════════════════════════
function updateTransfersBadge() {
    const active = state.transfers.filter((t) => t.status === "uploading" || t.status === "syncing").length;
    els.transfersBadge.textContent = String(active);
    els.transfersBadge.classList.toggle("hidden", active === 0);
    setSyncBusy(active > 0, active > 0 ? `Uploading ${active}…` : "All changes synced");
}

async function resolveUploadFolderId() {
    if (state.currentFolderId !== null) return state.currentFolderId;
    if (!state.allFolders.length) await refreshFolderCatalog();
    if (state.allFolders.length) return state.allFolders[0].id;
    const created = await apiJson("/api/folders", {
        method: "POST",
        body: JSON.stringify({ name: "General" }),
    });
    await refreshFolderCatalog();
    return created.id;
}

async function enqueueUploads(fileList) {
    const files = Array.from(fileList || []);
    if (!files.length) return;
    const folderId = await resolveUploadFolderId();

    for (const file of files) {
        const txId = `up-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
        const entry = {
            id: txId,
            kind: "Upload",
            name: file.name,
            size: file.size || 0,
            progress: 0,
            status: "uploading",
            message: "Uploading…",
            xhr: null,
        };
        state.transfers.unshift(entry);
        updateTransfersBadge();
        uploadSingleFile(folderId, file, entry);
    }
    showToast(`Queued ${files.length} ${files.length === 1 ? "file" : "files"} for upload`, "info");
}

function uploadSingleFile(folderId, file, entry) {
    const formData = new FormData();
    formData.append("file", file);

    const xhr = new XMLHttpRequest();
    entry.xhr = xhr;
    xhr.open("POST", `/api/folders/${folderId}/upload`, true);
    xhr.setRequestHeader("X-Upload-ID", entry.id);

    xhr.upload.onprogress = (e) => {
        if (e.lengthComputable) {
            entry.progress = Math.round((e.loaded / e.total) * 55);
            entry.status = "uploading";
            entry.message = "Transferring to server…";
            updateTransfersBadge();
            if (state.nav === "transfers") renderTransfersView();
        }
    };

    let processedLen = 0;
    xhr.onreadystatechange = () => {
        if (xhr.readyState >= 3 && xhr.responseText) {
            const chunk = xhr.responseText.slice(processedLen);
            processedLen = xhr.responseText.length;
            const lines = chunk.split("\n").filter((l) => l.trim());
            for (const line of lines) {
                try {
                    const msg = JSON.parse(line);
                    if (msg.status === "progress") {
                        entry.status = "syncing";
                        entry.progress = Math.max(entry.progress, 55 + Math.round(((msg.pct || 0) / 100) * 44));
                        entry.message = msg.message || "Chunking to Telegram…";
                    } else if (msg.status === "complete") {
                        entry.status = "done";
                        entry.progress = 100;
                        entry.message = "Synced to Telegram";
                    } else if (msg.status === "error") {
                        entry.status = "error";
                        entry.message = msg.message || "Upload failed";
                    }
                } catch {}
            }
            updateTransfersBadge();
            if (state.nav === "transfers") renderTransfersView();
        }
    };

    xhr.onload = async () => {
        if (xhr.status >= 200 && xhr.status < 300 && entry.status !== "error" && entry.status !== "cancelled") {
            entry.status = "done";
            entry.progress = 100;
            entry.message = "Synced to Telegram";
            showToast(`Uploaded “${file.name}”`, "ok");
            await loadCurrentView();
        } else if (entry.status !== "cancelled" && entry.status !== "error") {
            entry.status = "error";
            entry.message = `HTTP ${xhr.status}`;
            showToast(`Failed to upload “${file.name}”`, "error");
        }
        updateTransfersBadge();
        if (state.nav === "transfers") renderTransfersView();
    };

    xhr.onerror = () => {
        if (entry.status !== "cancelled") {
            entry.status = "error";
            entry.message = "Network error";
            updateTransfersBadge();
            showToast(`Upload error for “${file.name}”`, "error");
        }
    };

    xhr.send(formData);
}

// ═══════════════════════════════════════════════════════════════
//  Quick Look (Space) & Fullscreen Media Gallery
// ═══════════════════════════════════════════════════════════════
function openFilePrimaryPreview(file) {
    if (!file) return;
    const ext = getFileExt(file.name);
    if (isImageExt(ext)) {
        openGalleryAtFile(file);
    } else {
        openQuickLook(file);
    }
}

function touchFileOpened(file) {
    file.last_opened_at = new Date().toISOString();
    apiJson("/api/files/touch", {
        method: "POST",
        body: JSON.stringify({ folder_id: file.folder_id, file_id: file.id }),
    }).catch(() => {});
}

function closeQuickLook() {
    const overlay = els.modalOverlay;
    if (overlay._keyHandler) {
        window.removeEventListener("keydown", overlay._keyHandler, true);
        overlay._keyHandler = null;
    }
    overlay.querySelectorAll("video, audio").forEach((m) => {
        try { m.pause(); m.src = ""; } catch {}
    });
    overlay.classList.add("hidden");
    els.modalBox.innerHTML = "";
}

function openQuickLook(file) {
    if (!file) return;
    closeQuickLook();
    touchFileOpened(file);

    const ext = getFileExt(file.name);
    const previewUrl = `/api/folders/${file.folder_id}/preview/${encodeURIComponent(file.id)}`;
    const downloadUrl = `/api/folders/${file.folder_id}/download/${encodeURIComponent(file.id)}`;

    els.modalBox.innerHTML = `
        <div class="ed-ql-head">
            <div style="min-width:0;">
                <div class="ed-ql-title">${escapeHtml(file.name)}</div>
                <div class="ed-ql-sub">${formatBytes(file.size)} · ${escapeHtml((ext.replace(".", "") || "file").toUpperCase())}</div>
            </div>
            <div class="ed-ql-actions">
                ${isImageExt(ext) ? `<button type="button" id="ql-gallery-btn" class="ed-subtle-btn">Gallery</button>` : ""}
                <a href="${downloadUrl}" download="${escapeAttr(file.name)}" class="ed-subtle-btn" style="text-decoration:none;">Download</a>
                <button type="button" id="ql-close-btn" class="ed-dialog-close" aria-label="Close">✕</button>
            </div>
        </div>
        <div class="ed-ql-stage" id="ql-stage">
            <div class="ed-ql-loader" id="ql-loader">Loading preview…</div>
        </div>
    `;

    els.modalOverlay.classList.remove("hidden");
    $("ql-close-btn").onclick = closeQuickLook;
    const galBtn = $("ql-gallery-btn");
    if (galBtn) galBtn.onclick = () => { closeQuickLook(); openGalleryAtFile(file); };

    const stage = $("ql-stage");
    const removeLoader = () => $("ql-loader")?.remove();

    if (isImageExt(ext)) {
        const img = document.createElement("img");
        img.className = "ed-ql-media";
        img.src = previewUrl;
        img.alt = file.name;
        img.onload = removeLoader;
        img.onerror = removeLoader;
        stage.appendChild(img);
    } else if (isVideoExt(ext)) {
        const vid = document.createElement("video");
        vid.className = "ed-ql-media";
        vid.controls = true;
        vid.autoplay = true;
        vid.preload = "auto";
        vid.playsInline = true;
        vid.src = previewUrl;
        vid.onloadeddata = removeLoader;
        vid.oncanplay = removeLoader;
        vid.onerror = removeLoader;
        stage.appendChild(vid);
    } else if (isAudioExt(ext)) {
        removeLoader();
        const wrap = document.createElement("div");
        wrap.style.cssText = "display:flex;flex-direction:column;align-items:center;gap:14px;width:min(460px,100%);";
        wrap.innerHTML = `<div style="font-family:var(--font-display);font-size:1.3rem;">${escapeHtml(file.name)}</div><audio controls autoplay src="${previewUrl}" style="width:100%;"></audio>`;
        stage.appendChild(wrap);
    } else if (isPdfExt(ext)) {
        const frame = document.createElement("iframe");
        frame.src = previewUrl;
        frame.style.cssText = "width:100%;height:100%;border:none;border-radius:6px;background:#fff;";
        frame.onload = removeLoader;
        stage.appendChild(frame);
    } else if (isArchiveFilename(file.name)) {
        hydrateArchivePreview(stage, file.folder_id, file, "#ql-loader");
    } else if (isOfficeExt(ext)) {
        hydrateOfficePreview(stage, file.folder_id, file, "#ql-loader");
    } else if (isTextExt(ext)) {
        stage.innerHTML = `<div class="ed-ql-loader" id="ql-loader">Loading preview…</div>${buildRichTextShell(file.name)}`;
        hydrateRichTextPreview(stage, previewUrl, file.name, "#ql-loader");
    } else {
        removeLoader();
        stage.innerHTML = `<div class="ed-empty-state"><h3>No inline preview for ${escapeHtml(ext || "this file")}</h3><p>Use Download above to open it on your device.</p></div>`;
    }

    const keyHandler = (e) => {
        if (e.repeat) return;
        if (e.key === "Escape" || e.code === "Space") {
            e.preventDefault();
            e.stopPropagation();
            closeQuickLook();
        } else if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
            e.preventDefault();
            const ordered = sortAndFilterFiles(state.files);
            const idx = ordered.findIndex((x) => fileKey(x) === fileKey(file));
            if (idx >= 0) {
                const nextIdx = e.key === "ArrowRight" ? (idx + 1) % ordered.length : (idx - 1 + ordered.length) % ordered.length;
                selectSingleKey(fileKey(ordered[nextIdx]));
                openQuickLook(ordered[nextIdx]);
            }
        }
    };
    els.modalOverlay._keyHandler = keyHandler;
    setTimeout(() => {
        if (!els.modalOverlay.classList.contains("hidden")) {
            window.addEventListener("keydown", keyHandler, true);
        }
    }, 0);
}

// Gallery Viewer
const galleryState = { items: [], idx: 0, zoom: 1, timer: null };

function openGalleryAtFile(file) {
    const imgs = sortAndFilterFiles(state.files).filter((f) => isImageExt(getFileExt(f.name)));
    galleryState.items = imgs.length ? imgs : [file];
    galleryState.idx = Math.max(0, galleryState.items.findIndex((f) => fileKey(f) === fileKey(file)));
    galleryState.zoom = 1;
    els.galleryModal.classList.remove("hidden");
    renderGallerySlide();
}

function renderGallerySlide() {
    const file = galleryState.items[galleryState.idx];
    if (!file) return;
    touchFileOpened(file);
    els.galleryFilename.textContent = file.name;
    els.galleryCounter.textContent = `${galleryState.idx + 1} / ${galleryState.items.length}`;
    const url = `/api/folders/${file.folder_id}/preview/${encodeURIComponent(file.id)}`;
    els.galleryDownloadBtn.href = `/api/folders/${file.folder_id}/download/${encodeURIComponent(file.id)}`;
    els.galleryDownloadBtn.download = file.name;
    els.galleryStage.innerHTML = `<img src="${url}" alt="${escapeAttr(file.name)}" style="transform:scale(${galleryState.zoom})">`;
}

function closeGallery() {
    if (galleryState.timer) {
        clearInterval(galleryState.timer);
        galleryState.timer = null;
        els.gallerySlideshowBtn.textContent = "Slideshow";
    }
    els.galleryModal.classList.add("hidden");
    els.galleryStage.innerHTML = "";
}

// ═══════════════════════════════════════════════════════════════
//  Command Palette (⌘K), Context Menus & Navigation
// ═══════════════════════════════════════════════════════════════
function navigateToLibrary(folderId) {
    state.nav = "library";
    state.currentFolderId = folderId;
    state.searchQuery = "";
    els.globalSearch.value = "";
    loadCurrentView();
}

function navigateToNav(nav) {
    state.nav = nav;
    state.searchQuery = "";
    els.globalSearch.value = "";
    if (nav === "library") state.currentFolderId = null;
    loadCurrentView();
}

function closeAllPopovers() {
    els.menuPopover.classList.add("hidden");
    els.menuBtn.setAttribute("aria-expanded", "false");
    els.sortMenu.classList.add("hidden");
    els.sortBtn.setAttribute("aria-expanded", "false");
    els.dockMoreMenu.classList.add("hidden");
    els.contextMenu.classList.add("hidden");
}

function openFileContextMenu(x, y, file) {
    closeAllPopovers();
    const menu = els.contextMenu;
    menu.innerHTML = "";
    const actions = [
        ["Quick Look (Space)", () => openQuickLook(file)],
        ["Preview / Open", () => openFilePrimaryPreview(file)],
        ["Download", () => downloadFile(file)],
        [file.is_starred ? "Unstar" : "Star", () => toggleStarFile(file)],
        ["Rename", () => promptRenameFile(file)],
        ["Move to folder…", () => openMoveModal([file])],
        null,
        ["Move to Trash", () => moveFilesToTrash([file]), true],
    ];
    populateContextMenu(menu, x, y, actions);
}

function openFolderContextMenu(x, y, folder) {
    closeAllPopovers();
    const menu = els.contextMenu;
    menu.innerHTML = "";
    const actions = [
        ["Open folder", () => navigateToLibrary(folder.id)],
        [folder.is_pinned ? "Unpin folder" : "Pin folder", async () => {
            await apiJson(`/api/folders/${folder.id}`, {
                method: "PATCH",
                body: JSON.stringify({ is_pinned: !folder.is_pinned }),
            });
            await loadCurrentView();
        }],
        ["Rename folder", () => promptRenameFolder(folder)],
        null,
        ["Move folder to Trash", async () => {
            await apiJson(`/api/folders/${folder.id}?permanent=0`, { method: "DELETE" });
            showToast(`Moved “${folder.name}” to Trash`, "info");
            await Promise.all([refreshFolderCatalog(), loadCurrentView()]);
        }, true],
    ];
    populateContextMenu(menu, x, y, actions);
}

function populateContextMenu(menu, x, y, actions) {
    for (const item of actions) {
        if (!item) {
            const sep = document.createElement("div");
            sep.className = "ed-ctx-sep";
            menu.appendChild(sep);
            continue;
        }
        const [label, fn, isDanger] = item;
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = `ed-ctx-item${isDanger ? " danger" : ""}`;
        btn.textContent = label;
        btn.onclick = () => { closeAllPopovers(); fn(); };
        menu.appendChild(btn);
    }
    menu.classList.remove("hidden");
    const rect = menu.getBoundingClientRect();
    menu.style.left = `${Math.min(x, window.innerWidth - rect.width - 12)}px`;
    menu.style.top = `${Math.min(y, window.innerHeight - rect.height - 12)}px`;
}

let cmdkDebounce = null;
function openCmdk() {
    closeAllPopovers();
    els.cmdkOverlay.classList.remove("hidden");
    els.cmdkInput.value = "";
    renderCmdkResults("");
    setTimeout(() => els.cmdkInput.focus(), 20);
}

function closeCmdk() {
    els.cmdkOverlay.classList.add("hidden");
}

function renderCmdkResults(q, serverData = null) {
    const query = q.trim().toLowerCase();
    els.cmdkResults.innerHTML = "";

    const quickCommands = [
        { label: "Upload files", sub: "Action", run: () => { closeCmdk(); els.fileInput.click(); } },
        { label: "Create new folder", sub: "Action", run: () => { closeCmdk(); promptNewFolder(); } },
        { label: "Go to Library", sub: "Navigation", run: () => { closeCmdk(); navigateToNav("library"); } },
        { label: "Go to Recent", sub: "Navigation", run: () => { closeCmdk(); navigateToNav("recent"); } },
        { label: "Go to Starred", sub: "Navigation", run: () => { closeCmdk(); navigateToNav("starred"); } },
        { label: "Go to Trash", sub: "Navigation", run: () => { closeCmdk(); navigateToNav("trash"); } },
        { label: "Go to Transfers", sub: "Navigation", run: () => { closeCmdk(); navigateToNav("transfers"); } },
    ].filter((c) => !query || c.label.toLowerCase().includes(query));

    const folders = serverData?.folders || state.allFolders.filter((f) => !query || (f.name || "").toLowerCase().includes(query)).slice(0, 6);
    const files = serverData?.files || state.files.filter((f) => !query || (f.name || "").toLowerCase().includes(query)).slice(0, 10);

    const addGroup = (title, rows) => {
        if (!rows.length) return;
        const lbl = document.createElement("div");
        lbl.className = "ed-cmdk-group-label";
        lbl.textContent = title;
        els.cmdkResults.appendChild(lbl);
        for (const r of rows) {
            const btn = document.createElement("button");
            btn.type = "button";
            btn.className = "ed-cmdk-row";
            btn.innerHTML = `<span>${escapeHtml(r.label)}</span><span class="ed-cmdk-row-sub">${escapeHtml(r.sub)}</span>`;
            btn.onclick = r.run;
            els.cmdkResults.appendChild(btn);
        }
    };

    addGroup("Folders", folders.map((f) => ({
        label: f.name,
        sub: "Open folder",
        run: () => { closeCmdk(); navigateToLibrary(f.id); },
    })));
    addGroup("Files", files.map((f) => ({
        label: f.name,
        sub: formatBytes(f.size),
        run: () => { closeCmdk(); openQuickLook(f); },
    })));
    addGroup("Commands", quickCommands);

    if (!els.cmdkResults.children.length) {
        els.cmdkResults.innerHTML = `<div class="csv-empty">No matching files or commands.</div>`;
    }
}

// ═══════════════════════════════════════════════════════════════
//  Event Listeners & Initialization
// ═══════════════════════════════════════════════════════════════
function wireEvents() {
    document.querySelectorAll("[data-theme-choice]").forEach((btn) => {
        btn.addEventListener("click", () => applyTheme(btn.dataset.themeChoice));
    });

    els.togglePassBtn.onclick = () => {
        const show = els.loginPass.type === "password";
        els.loginPass.type = show ? "text" : "password";
        els.togglePassBtn.textContent = show ? "Hide" : "Show";
    };
    els.loginBtn.onclick = handleLogin;
    els.loginPass.onkeydown = (e) => { if (e.key === "Enter") handleLogin(); };

    els.brandHomeBtn.onclick = () => navigateToLibrary(null);
    els.navTabs.forEach((tab) => {
        tab.onclick = () => navigateToNav(tab.dataset.nav);
    });

    // Global search with debounce
    let searchTimer = null;
    els.globalSearch.addEventListener("input", () => {
        state.searchQuery = els.globalSearch.value;
        clearTimeout(searchTimer);
        searchTimer = setTimeout(() => loadCurrentView(), 220);
    });

    els.cmdkTriggerBtn.onclick = openCmdk;
    els.cmdkCloseBtn.onclick = closeCmdk;
    els.cmdkOverlay.onclick = (e) => { if (e.target === els.cmdkOverlay) closeCmdk(); };
    els.cmdkInput.addEventListener("input", () => {
        const q = els.cmdkInput.value;
        renderCmdkResults(q);
        clearTimeout(cmdkDebounce);
        if (q.trim()) {
            cmdkDebounce = setTimeout(async () => {
                try {
                    const data = await apiJson(`/api/search?q=${encodeURIComponent(q.trim())}`);
                    renderCmdkResults(q, data);
                } catch {}
            }, 180);
        }
    });

    // Menu popover
    els.menuBtn.onclick = (e) => {
        e.stopPropagation();
        const open = els.menuPopover.classList.contains("hidden");
        closeAllPopovers();
        if (open) {
            els.menuPopover.classList.remove("hidden");
            els.menuBtn.setAttribute("aria-expanded", "true");
        }
    };
    els.menuPopover.querySelectorAll("[data-nav-shortcut]").forEach((btn) => {
        btn.onclick = () => { closeAllPopovers(); navigateToNav(btn.dataset.navShortcut); };
    });
    els.syncIndexBtn.onclick = async () => {
        closeAllPopovers();
        await rebuildSyncIndex();
    };
    els.logoutBtn.onclick = handleLogout;

    // Upload & Drag/Drop
    els.uploadBtn.onclick = () => els.fileInput.click();
    els.fileInput.onchange = () => {
        if (els.fileInput.files?.length) enqueueUploads(els.fileInput.files);
        els.fileInput.value = "";
    };

    let dragDepth = 0;
    window.addEventListener("dragenter", (e) => {
        if (!state.authenticated) return;
        if (e.dataTransfer?.types?.includes("Files")) {
            dragDepth++;
            els.dropTargetLabel.textContent = `Into ${state.currentFolderId ? state.currentFolderName : "Library / All files"}`;
            els.dropOverlay.classList.remove("hidden");
        }
    });
    window.addEventListener("dragleave", (e) => {
        if (e.dataTransfer?.types?.includes("Files")) {
            dragDepth = Math.max(0, dragDepth - 1);
            if (dragDepth === 0) els.dropOverlay.classList.add("hidden");
        }
    });
    window.addEventListener("dragover", (e) => {
        if (e.dataTransfer?.types?.includes("Files")) e.preventDefault();
    });
    window.addEventListener("drop", (e) => {
        if (e.dataTransfer?.files?.length) {
            e.preventDefault();
            dragDepth = 0;
            els.dropOverlay.classList.add("hidden");
            if (state.authenticated) enqueueUploads(e.dataTransfer.files);
        }
    });

    // Hero Actions
    els.newFolderBtn.onclick = promptNewFolder;
    els.emptyTrashBtn.onclick = async () => {
        await apiJson("/api/trash/empty", { method: "POST" });
        showToast("Trash emptied", "info");
        await Promise.all([refreshFolderCatalog(), loadCurrentView()]);
    };

    els.viewGridBtn.onclick = () => {
        state.viewMode = "grid";
        localStorage.setItem("tg_view", "grid");
        renderHeroHeader();
        renderFileSections();
    };
    els.viewListBtn.onclick = () => {
        state.viewMode = "list";
        localStorage.setItem("tg_view", "list");
        renderHeroHeader();
        renderFileSections();
    };

    els.sortBtn.onclick = (e) => {
        e.stopPropagation();
        const open = els.sortMenu.classList.contains("hidden");
        closeAllPopovers();
        if (open) {
            els.sortMenu.classList.remove("hidden");
            els.sortBtn.setAttribute("aria-expanded", "true");
        }
    };
    els.sortMenu.querySelectorAll(".ed-sort-option").forEach((opt) => {
        opt.onclick = () => {
            state.sortBy = opt.dataset.sort;
            localStorage.setItem("tg_sort", state.sortBy);
            closeAllPopovers();
            renderHeroHeader();
            renderFileSections();
        };
    });

    // Floating Selection Dock
    els.dockPreviewBtn.onclick = () => {
        const sel = getSelectedFiles();
        if (sel[0]) openQuickLook(sel[0]);
    };
    els.dockDownloadBtn.onclick = () => {
        getSelectedFiles().forEach(downloadFile);
    };
    els.dockMoveBtn.onclick = () => openMoveModal(getSelectedFiles());
    els.dockMoreBtn.onclick = (e) => {
        e.stopPropagation();
        const sel = getSelectedFiles();
        if (!sel.length) return;
        const isOpen = !els.dockMoreMenu.classList.contains("hidden");
        closeAllPopovers();
        if (isOpen) return;

        const first = sel[0];
        els.dockMoreMenu.innerHTML = "";
        const items = [
            ["Quick Look (Space)", () => openQuickLook(first)],
            [first.is_starred ? "Remove Star" : "Add Star", () => toggleStarFile(first)],
            ...(sel.length === 1 ? [["Rename", () => promptRenameFile(first)]] : []),
            ["Move to Trash", () => moveFilesToTrash(sel), true],
        ];
        for (const [lbl, fn, danger] of items) {
            const btn = document.createElement("button");
            btn.type = "button";
            btn.className = `ed-dock-menu-item${danger ? " danger" : ""}`;
            btn.textContent = lbl;
            btn.onclick = () => { closeAllPopovers(); fn(); };
            els.dockMoreMenu.appendChild(btn);
        }
        els.dockMoreMenu.classList.remove("hidden");
    };

    // Sync pill
    els.syncPill.onclick = rebuildSyncIndex;

    // Gallery Controls
    els.galleryCloseBtn.onclick = closeGallery;
    els.galleryPrevBtn.onclick = () => {
        if (!galleryState.items.length) return;
        galleryState.idx = (galleryState.idx - 1 + galleryState.items.length) % galleryState.items.length;
        galleryState.zoom = 1;
        renderGallerySlide();
    };
    els.galleryNextBtn.onclick = () => {
        if (!galleryState.items.length) return;
        galleryState.idx = (galleryState.idx + 1) % galleryState.items.length;
        galleryState.zoom = 1;
        renderGallerySlide();
    };
    els.galleryZoomInBtn.onclick = () => {
        galleryState.zoom = Math.min(3, galleryState.zoom + 0.25);
        renderGallerySlide();
    };
    els.galleryZoomOutBtn.onclick = () => {
        galleryState.zoom = Math.max(0.5, galleryState.zoom - 0.25);
        renderGallerySlide();
    };
    els.galleryZoomResetBtn.onclick = () => {
        galleryState.zoom = 1;
        renderGallerySlide();
    };
    els.gallerySlideshowBtn.onclick = () => {
        if (galleryState.timer) {
            clearInterval(galleryState.timer);
            galleryState.timer = null;
            els.gallerySlideshowBtn.textContent = "Slideshow";
        } else {
            els.gallerySlideshowBtn.textContent = "Pause";
            galleryState.timer = setInterval(() => els.galleryNextBtn.click(), 3200);
        }
    };

    // Click outside clears selection/popovers
    document.addEventListener("click", (e) => {
        if (!e.target.closest(".ed-popover-anchor") &&
            !e.target.closest(".ed-sort-wrap") &&
            !e.target.closest(".ed-dock-more-anchor") &&
            !e.target.closest(".ed-context-menu")) {
            closeAllPopovers();
        }
        if (e.target === els.modalOverlay) closeQuickLook();
        if (!e.target.closest(".ed-card") &&
            !e.target.closest(".ed-list-row") &&
            !e.target.closest("#selection-dock") &&
            !e.target.closest("#context-menu") &&
            !e.target.closest(".ed-dialog-overlay") &&
            !e.target.closest(".ed-preview-overlay")) {
            if (state.selectedKeys.size) {
                state.selectedKeys.clear();
                syncSelectedClasses();
                updateSelectionDock();
            }
        }
    });

    // Global Keyboard Shortcuts
    window.addEventListener("keydown", (e) => {
        if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
            if (!state.authenticated) return;
            e.preventDefault();
            if (els.cmdkOverlay.classList.contains("hidden")) openCmdk();
            else closeCmdk();
            return;
        }

        if (!els.galleryModal.classList.contains("hidden")) {
            if (e.key === "Escape") { e.preventDefault(); closeGallery(); }
            if (e.key === "ArrowLeft") { e.preventDefault(); els.galleryPrevBtn.click(); }
            if (e.key === "ArrowRight") { e.preventDefault(); els.galleryNextBtn.click(); }
            return;
        }

        if (!els.cmdkOverlay.classList.contains("hidden") && e.key === "Escape") {
            e.preventDefault();
            closeCmdk();
            return;
        }

        const tag = (document.activeElement?.tagName || "").toLowerCase();
        const inInput = tag === "input" || tag === "textarea" || document.activeElement?.isContentEditable;
        if (inInput) return;

        if (e.code === "Space" && !e.repeat && els.modalOverlay.classList.contains("hidden")) {
            const sel = getSelectedFiles();
            if (sel.length) {
                e.preventDefault();
                openQuickLook(sel[0]);
            }
            return;
        }

        if ((e.key === "Backspace" || e.key === "Delete") && state.selectedKeys.size && state.nav !== "trash") {
            e.preventDefault();
            moveFilesToTrash(getSelectedFiles());
            return;
        }

        if (e.key === "Escape") {
            closeAllPopovers();
            state.selectedKeys.clear();
            syncSelectedClasses();
            updateSelectionDock();
        }
    });
}

async function rebuildSyncIndex() {
    setSyncBusy(true, "Syncing index…");
    try {
        await apiJson("/api/debug/rebuild", { method: "POST" });
        await Promise.all([refreshFolderCatalog(), loadCurrentView()]);
        showToast("Index synced", "ok");
    } catch (err) {
        showToast(err.message || "Sync failed", "error");
        setSyncBusy(false, "All changes synced");
    }
}

async function boot() {
    applyTheme(state.theme);
    wireEvents();
    try {
        const res = await apiJson("/api/auth/check");
        if (res.authenticated) {
            await showApp();
        } else {
            showLogin();
        }
    } catch {
        showLogin();
    }
}

boot();
