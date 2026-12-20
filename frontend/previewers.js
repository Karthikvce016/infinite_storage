/**
 * previewers.js — Rich content renderers for Quick Look, Gallery & Inspector.
 *
 * Provides:
 *   - Lightweight syntax highlighting for code/config files
 *   - Safe Markdown rendering (with Rendered / Raw toggle)
 *   - CSV / TSV data table rendering (with Table / Raw toggle)
 *   - Archive Explorer (.zip, .tar*, .7z) with inline file preview & single-entry download
 *   - PowerPoint & Office Slide Deck / Document Viewer (.ppt, .pptx, .doc, .docx, .rtf, .odt)
 */

/* global escapeHtml, escapeAttr, formatBytes, getFileExt, getFileIconSvg, isPreviewable, isImageExt, isVideoExt, isAudioExt */

const OFFICE_PREVIEW_EXTS = [".ppt", ".pptx", ".doc", ".docx", ".xls", ".xlsx", ".odt", ".ods", ".odp", ".rtf"];
const SPREADSHEET_EXTS = [".xlsx", ".xls", ".ods"];
const MARKDOWN_EXTS = [".md", ".markdown"];
const CSV_EXTS = [".csv", ".tsv"];

function isArchiveFilename(name) {
    const lower = (name || "").toLowerCase();
    return (
        lower.endsWith(".zip") ||
        lower.endsWith(".7z") ||
        lower.endsWith(".tar") ||
        lower.endsWith(".tgz") ||
        lower.endsWith(".tar.gz") ||
        lower.endsWith(".tar.bz2") ||
        lower.endsWith(".tar.xz")
    );
}

function isOfficeExt(ext) {
    return OFFICE_PREVIEW_EXTS.includes(ext);
}

function isSpreadsheetExt(ext) {
    return SPREADSHEET_EXTS.includes(ext);
}

function isMarkdownExt(ext) {
    return MARKDOWN_EXTS.includes(ext);
}

function isCsvExt(ext) {
    return CSV_EXTS.includes(ext);
}

// ══════════════════════════════════════════════
//  Syntax Highlighter (zero external deps, XSS-safe)
// ══════════════════════════════════════════════
const CODE_KEYWORDS = new Set([
    "async", "await", "break", "case", "catch", "class", "const", "continue",
    "def", "default", "defer", "del", "do", "elif", "else", "enum", "except",
    "export", "extends", "false", "finally", "fn", "for", "from", "func",
    "function", "if", "impl", "import", "in", "interface", "is", "lambda",
    "let", "match", "mod", "mut", "new", "nil", "none", "None", "not", "null",
    "or", "package", "pass", "private", "pub", "public", "raise", "return",
    "self", "Self", "static", "struct", "switch", "this", "throw", "trait",
    "true", "True", "False", "try", "type", "typeof", "use", "var", "void",
    "while", "with", "yield", "SELECT", "FROM", "WHERE", "INSERT", "UPDATE",
    "DELETE", "JOIN", "GROUP", "ORDER", "BY", "AS", "CREATE", "TABLE",
]);

function highlightCodeLine(line, ext) {
    if (!line) return "";
    if (ext === ".json" || ext === ".jsonl") {
        return _highlightJsonLine(line);
    }

    const tokenRe = /(#.*$|\/\/.*$|\/\*.*?\*\/|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\b\d+(?:\.\d+)?\b|\b[A-Za-z_][A-Za-z0-9_]*\b)/g;
    let out = "";
    let last = 0;
    let m;
    while ((m = tokenRe.exec(line)) !== null) {
        if (m.index > last) {
            out += escapeHtml(line.slice(last, m.index));
        }
        const tok = m[0];
        if (tok.startsWith("#") || tok.startsWith("//") || tok.startsWith("/*")) {
            out += `<span class="tok-comment">${escapeHtml(tok)}</span>`;
        } else if (tok.startsWith('"') || tok.startsWith("'") || tok.startsWith("`")) {
            out += `<span class="tok-string">${escapeHtml(tok)}</span>`;
        } else if (/^\d/.test(tok)) {
            out += `<span class="tok-number">${escapeHtml(tok)}</span>`;
        } else if (CODE_KEYWORDS.has(tok)) {
            out += `<span class="tok-keyword">${escapeHtml(tok)}</span>`;
        } else {
            out += escapeHtml(tok);
        }
        last = tokenRe.lastIndex;
    }
    if (last < line.length) {
        out += escapeHtml(line.slice(last));
    }
    return out;
}

function _highlightJsonLine(line) {
    const jsonRe = /("(?:\\.|[^"\\])*")(\s*:)?|\b(true|false|null)\b|\b(-?\d+(?:\.\d+)?)\b/g;
    let out = "";
    let last = 0;
    let m;
    while ((m = jsonRe.exec(line)) !== null) {
        if (m.index > last) out += escapeHtml(line.slice(last, m.index));
        if (m[1]) {
            if (m[2]) {
                out += `<span class="tok-key">${escapeHtml(m[1])}</span>${escapeHtml(m[2])}`;
            } else {
                out += `<span class="tok-string">${escapeHtml(m[1])}</span>`;
            }
        } else if (m[3]) {
            out += `<span class="tok-keyword">${escapeHtml(m[3])}</span>`;
        } else if (m[4]) {
            out += `<span class="tok-number">${escapeHtml(m[4])}</span>`;
        }
        last = jsonRe.lastIndex;
    }
    if (last < line.length) out += escapeHtml(line.slice(last));
    return out;
}

function renderHighlightedCodeHtml(text, ext, maxLines = 4000) {
    const lines = text.replace(/\r\n/g, "\n").split("\n");
    const capped = lines.slice(0, maxLines);
    const htmlRows = capped.map((ln, idx) => {
        const highlighted = highlightCodeLine(ln, ext);
        return `<div class="code-line"><span class="code-ln">${idx + 1}</span><span class="code-txt">${highlighted || " "}</span></div>`;
    });
    if (lines.length > maxLines) {
        htmlRows.push(`<div class="code-line code-more"><span class="code-ln">…</span><span class="code-txt">(${lines.length - maxLines} more lines — download file to view all)</span></div>`);
    }
    return htmlRows.join("");
}

// ══════════════════════════════════════════════
//  Safe Markdown Renderer
// ══════════════════════════════════════════════
function renderMarkdownSafe(mdText) {
    const lines = mdText.replace(/\r\n/g, "\n").split("\n");
    const out = [];
    let inCode = false;
    let codeLang = "";
    let codeBuf = [];
    let inList = false;
    let listTag = "ul";

    const flushList = () => {
        if (inList) {
            out.push(`</${listTag}>`);
            inList = false;
        }
    };

    const inlineFormat = (raw) => {
        let s = escapeHtml(raw);
        s = s.replace(/`([^`]+)`/g, "<code>$1</code>");
        s = s.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
        s = s.replace(/\*([^*]+)\*/g, "<em>$1</em>");
        s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
        return s;
    };

    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const fence = line.match(/^```(\w*)/);
        if (fence) {
            flushList();
            if (!inCode) {
                inCode = true;
                codeLang = fence[1] || "";
                codeBuf = [];
            } else {
                const ext = codeLang ? `.${codeLang.toLowerCase()}` : ".txt";
                out.push(`<pre class="md-code"><code>${renderHighlightedCodeHtml(codeBuf.join("\n"), ext, 500)}</code></pre>`);
                inCode = false;
            }
            continue;
        }
        if (inCode) {
            codeBuf.push(line);
            continue;
        }

        const heading = line.match(/^(#{1,6})\s+(.*)$/);
        if (heading) {
            flushList();
            const lvl = heading[1].length;
            out.push(`<h${lvl}>${inlineFormat(heading[2])}</h${lvl}>`);
            continue;
        }

        if (/^---+$/.test(line.trim()) || /^\*\*\*+$/.test(line.trim())) {
            flushList();
            out.push("<hr>");
            continue;
        }

        if (line.startsWith("> ")) {
            flushList();
            out.push(`<blockquote>${inlineFormat(line.slice(2))}</blockquote>`);
            continue;
        }

        const ulMatch = line.match(/^\s*[-*+]\s+(.*)$/);
        if (ulMatch) {
            if (!inList || listTag !== "ul") {
                flushList();
                listTag = "ul";
                inList = true;
                out.push("<ul>");
            }
            out.push(`<li>${inlineFormat(ulMatch[1])}</li>`);
            continue;
        }

        const olMatch = line.match(/^\s*\d+\.\s+(.*)$/);
        if (olMatch) {
            if (!inList || listTag !== "ol") {
                flushList();
                listTag = "ol";
                inList = true;
                out.push("<ol>");
            }
            out.push(`<li>${inlineFormat(olMatch[1])}</li>`);
            continue;
        }

        flushList();
        if (!line.trim()) {
            out.push('<div class="md-spacer"></div>');
        } else {
            out.push(`<p>${inlineFormat(line)}</p>`);
        }
    }

    flushList();
    if (inCode) {
        out.push(`<pre class="md-code"><code>${escapeHtml(codeBuf.join("\n"))}</code></pre>`);
    }
    return `<div class="md-rendered">${out.join("")}</div>`;
}

// ══════════════════════════════════════════════
//  CSV / TSV Table Renderer
// ══════════════════════════════════════════════
function parseCsvRows(text, delimiter = ",", maxRows = 500) {
    const rows = [];
    let row = [];
    let cell = "";
    let inQuotes = false;

    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        const next = text[i + 1];
        if (inQuotes) {
            if (ch === '"' && next === '"') {
                cell += '"';
                i++;
            } else if (ch === '"') {
                inQuotes = false;
            } else {
                cell += ch;
            }
        } else if (ch === '"') {
            inQuotes = true;
        } else if (ch === delimiter) {
            row.push(cell);
            cell = "";
        } else if (ch === "\n" || ch === "\r") {
            if (ch === "\r" && next === "\n") i++;
            row.push(cell);
            rows.push(row);
            row = [];
            cell = "";
            if (rows.length >= maxRows) break;
        } else {
            cell += ch;
        }
    }
    if ((cell.length > 0 || row.length > 0) && rows.length < maxRows) {
        row.push(cell);
        rows.push(row);
    }
    return rows;
}

function renderCsvTableHtml(text, ext) {
    const delim = ext === ".tsv" ? "\t" : ",";
    const rows = parseCsvRows(text, delim, 300);
    if (!rows.length) {
        return `<div class="csv-empty">Empty table</div>`;
    }
    const header = rows[0];
    const body = rows.slice(1);
    const thead = `<thead><tr>${header.map(c => `<th>${escapeHtml(c)}</th>`).join("")}</tr></thead>`;
    const tbody = `<tbody>${body.map(r => `<tr>${header.map((_, idx) => `<td>${escapeHtml(r[idx] ?? "")}</td>`).join("")}</tr>`).join("")}</tbody>`;
    return `<div class="csv-table-wrap"><table class="csv-table">${thead}${tbody}</table></div>`;
}

// ══════════════════════════════════════════════
//  Rich Text / Code / MD / CSV Hydration
// ══════════════════════════════════════════════
function buildRichTextShell(filename) {
    const ext = getFileExt(filename);
    const showModeToggle = isMarkdownExt(ext) || isCsvExt(ext);
    const modeLabel = isMarkdownExt(ext) ? "Rendered" : (isCsvExt(ext) ? "Table" : "Code");
    return `
        <div class="preview-text-shell">
            <div class="preview-text-bar">
                <span class="preview-text-label">${escapeHtml(modeLabel)}</span>
                <span class="preview-text-meta" data-text-meta>Loading…</span>
                ${showModeToggle ? `<button class="btn btn-quiet" type="button" data-rich-toggle>Raw</button>` : ""}
                <button class="btn btn-quiet" type="button" data-text-wrap title="Toggle line wrapping">Wrap: on</button>
                <button class="btn btn-quiet" type="button" data-text-copy title="Copy content">
                    <span data-text-copy-label>Copy</span>
                </button>
            </div>
            <div class="preview-rich-body" tabindex="0"></div>
        </div>
    `;
}

function hydrateRichTextPreview(scope, url, filename, loaderSelector = null) {
    const shell = scope.querySelector(".preview-text-shell");
    const removeLoader = () => { if (loaderSelector) scope.querySelector(loaderSelector)?.remove(); };
    if (!shell) { removeLoader(); return; }

    const body = shell.querySelector(".preview-rich-body");
    const meta = shell.querySelector("[data-text-meta]");
    const wrapBtn = shell.querySelector("[data-text-wrap]");
    const copyBtn = shell.querySelector("[data-text-copy]");
    const copyLabel = shell.querySelector("[data-text-copy-label]");
    const toggleBtn = shell.querySelector("[data-rich-toggle]");
    const ext = getFileExt(filename);

    let rawText = "";
    let richMode = isMarkdownExt(ext) || isCsvExt(ext);
    let wrapped = true;

    const renderView = () => {
        if (richMode && isMarkdownExt(ext)) {
            body.innerHTML = renderMarkdownSafe(rawText);
            if (wrapBtn) wrapBtn.classList.add("hidden");
        } else if (richMode && isCsvExt(ext)) {
            body.innerHTML = renderCsvTableHtml(rawText, ext);
            if (wrapBtn) wrapBtn.classList.add("hidden");
        } else {
            if (wrapBtn) wrapBtn.classList.remove("hidden");
            body.innerHTML = `<div class="code-view${wrapped ? "" : " no-wrap"}">${renderHighlightedCodeHtml(rawText, ext)}</div>`;
        }
        if (toggleBtn) toggleBtn.textContent = richMode ? "Raw" : (isMarkdownExt(ext) ? "Rendered" : "Table");
    };

    if (wrapBtn) {
        wrapBtn.onclick = () => {
            wrapped = !wrapped;
            wrapBtn.textContent = wrapped ? "Wrap: on" : "Wrap: off";
            const cv = body.querySelector(".code-view");
            if (cv) cv.classList.toggle("no-wrap", !wrapped);
        };
    }

    if (toggleBtn) {
        toggleBtn.onclick = () => {
            richMode = !richMode;
            renderView();
        };
    }

    if (copyBtn) {
        copyBtn.onclick = async () => {
            try {
                await navigator.clipboard.writeText(rawText);
                if (copyLabel) copyLabel.textContent = "Copied";
            } catch (_) {
                if (copyLabel) copyLabel.textContent = "Failed";
            }
            setTimeout(() => { if (copyLabel) copyLabel.textContent = "Copy"; }, 1500);
        };
    }

    fetch(url)
        .then(res => {
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            return res.text();
        })
        .then(text => {
            removeLoader();
            rawText = text;
            const lines = text.length ? text.split("\n").length : 0;
            if (meta) meta.textContent = `${lines} line${lines === 1 ? "" : "s"} · ${formatBytes(new Blob([text]).size)}`;
            renderView();
        })
        .catch(err => {
            removeLoader();
            shell.innerHTML = `
                <div class="preview-error-box">
                    <h4>Couldn't load preview</h4>
                    <p>${escapeHtml(err.message)}</p>
                </div>
            `;
        });
}

// ══════════════════════════════════════════════
//  Archive Explorer (ZIP / TAR / 7Z)
// ══════════════════════════════════════════════
function hydrateArchivePreview(scope, folderId, file, loaderSelector = null) {
    const removeLoader = () => { if (loaderSelector) scope.querySelector(loaderSelector)?.remove(); };
    scope.innerHTML = `
        <div class="archive-explorer">
            <div class="archive-explorer-bar">
                <span class="archive-explorer-title">Archive contents</span>
                <span class="archive-explorer-meta" data-arch-meta>Inspecting archive…</span>
            </div>
            <div class="archive-explorer-split">
                <div class="archive-entries-list" data-arch-list>
                    <div class="archive-loading">Reading archive directory…</div>
                </div>
                <div class="archive-entry-stage hidden" data-arch-stage></div>
            </div>
        </div>
    `;

    const metaEl = scope.querySelector("[data-arch-meta]");
    const listEl = scope.querySelector("[data-arch-list]");
    const stageEl = scope.querySelector("[data-arch-stage]");

    const version = file.hash ? `?v=${encodeURIComponent(file.hash)}` : "";
    fetch(`/api/folders/${folderId}/peek/${encodeURIComponent(file.id)}${version}`)
        .then(r => {
            if (!r.ok) throw new Error(`HTTP ${r.status}`);
            return r.json();
        })
        .then(data => {
            removeLoader();
            if (data.too_large_for_peek) {
                metaEl.textContent = "Archive exceeds 80 MB inline limit";
                listEl.innerHTML = `<div class="archive-empty">This archive is larger than 80 MB. Download it to inspect locally.</div>`;
                return;
            }
            if (data.error) {
                metaEl.textContent = "Unreadable archive";
                listEl.innerHTML = `<div class="archive-empty">${escapeHtml(data.error)}</div>`;
                return;
            }
            const entries = data.entries || [];
            metaEl.textContent = `${data.total_entries} item${data.total_entries === 1 ? "" : "s"} · ${formatBytes(data.total_uncompressed || 0)} uncompressed`;
            if (!entries.length) {
                listEl.innerHTML = `<div class="archive-empty">Archive is empty.</div>`;
                return;
            }

            listEl.innerHTML = "";
            entries.forEach(entry => {
                const row = document.createElement("div");
                row.className = `archive-entry-row${entry.is_dir ? " is-dir" : ""}`;
                const entryExt = getFileExt(entry.name);
                const icon = entry.is_dir
                    ? `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg>`
                    : getFileIconSvg(entryExt);
                const canPreview = !entry.is_dir && isPreviewable(entry.name);
                const entryUrl = `/api/folders/${folderId}/archive-entry/${encodeURIComponent(file.id)}?entry=${encodeURIComponent(entry.name)}`;

                row.innerHTML = `
                    <span class="archive-entry-icon">${icon}</span>
                    <span class="archive-entry-name" title="${escapeAttr(entry.name)}">${escapeHtml(entry.name)}</span>
                    <span class="archive-entry-size">${entry.is_dir ? "Folder" : formatBytes(entry.size || 0)}</span>
                    ${!entry.is_dir ? `<a class="archive-entry-dl" href="${entryUrl}&download=1" onclick="event.stopPropagation()" title="Extract & download file">Get</a>` : ""}
                `;

                if (canPreview) {
                    row.classList.add("is-previewable");
                    row.onclick = () => {
                        listEl.querySelectorAll(".archive-entry-row.selected").forEach(el => el.classList.remove("selected"));
                        row.classList.add("selected");
                        stageEl.classList.remove("hidden");
                        renderArchiveEntryPreview(stageEl, entryUrl, entry.name);
                    };
                }
                listEl.appendChild(row);
            });
        })
        .catch(err => {
            removeLoader();
            metaEl.textContent = "Error";
            listEl.innerHTML = `<div class="archive-empty">Could not inspect archive: ${escapeHtml(err.message)}</div>`;
        });
}

function renderArchiveEntryPreview(stage, url, entryName) {
    const ext = getFileExt(entryName);
    if (isImageExt(ext)) {
        stage.innerHTML = `<div class="archive-sub-head">${escapeHtml(entryName)}</div><div class="archive-sub-media"><img src="${url}" alt="${escapeAttr(entryName)}"></div>`;
    } else if (ext === ".pdf") {
        stage.innerHTML = `<div class="archive-sub-head">${escapeHtml(entryName)}</div><iframe class="quick-look-pdf" src="${url}" title="${escapeAttr(entryName)}"></iframe>`;
    } else if (isVideoExt(ext)) {
        stage.innerHTML = `<div class="archive-sub-head">${escapeHtml(entryName)}</div><video class="quick-look-video" src="${url}" controls autoplay></video>`;
    } else if (isAudioExt(ext)) {
        stage.innerHTML = `<div class="archive-sub-head">${escapeHtml(entryName)}</div><audio class="quick-look-audio" src="${url}" controls autoplay></audio>`;
    } else {
        stage.innerHTML = `<div class="archive-sub-head">${escapeHtml(entryName)}</div>${buildRichTextShell(entryName)}`;
        hydrateRichTextPreview(stage, url, entryName);
    }
}

// ══════════════════════════════════════════════
//  Office & PowerPoint Slide Deck Viewer
// ══════════════════════════════════════════════
function hydrateOfficePreview(scope, folderId, file, loaderSelector = null) {
    const removeLoader = () => { if (loaderSelector) scope.querySelector(loaderSelector)?.remove(); };
    const version = file.hash ? `?v=${encodeURIComponent(file.hash)}` : "";
    const thumbHqUrl = `/api/folders/${folderId}/thumbnail/${encodeURIComponent(file.id)}${version ? `${version}&hq=1` : "?hq=1"}`;

    scope.innerHTML = `
        <div class="ppt-deck">
            <div class="ppt-deck-bar">
                <span class="ppt-deck-title">${escapeHtml(file.name || file.id)}</span>
                <span class="ppt-deck-meta" data-ppt-meta>Loading slides…</span>
            </div>
            <div class="ppt-deck-body" data-ppt-body>
                <div class="archive-loading">Preparing presentation / document preview…</div>
            </div>
        </div>
    `;

    const metaEl = scope.querySelector("[data-ppt-meta]");
    const bodyEl = scope.querySelector("[data-ppt-body]");

    fetch(`/api/folders/${folderId}/peek/${encodeURIComponent(file.id)}${version}`)
        .then(r => {
            if (!r.ok) throw new Error(`HTTP ${r.status}`);
            return r.json();
        })
        .then(data => {
            removeLoader();
            if (data.too_large_for_peek) {
                metaEl.textContent = "Large file";
                bodyEl.innerHTML = `<div class="archive-empty">This file is larger than 80 MB. Download it to open locally.</div>`;
                return;
            }

            if (data.kind === "slides" && Array.isArray(data.slides) && data.slides.length > 0) {
                let slideIdx = 0;
                const slides = data.slides;
                metaEl.textContent = `${slides.length} slide${slides.length === 1 ? "" : "s"}`;

                bodyEl.innerHTML = `
                    <div class="ppt-viewer-layout">
                        <div class="ppt-sidebar" data-ppt-thumbs></div>
                        <div class="ppt-stage-wrap">
                            <div class="ppt-slide-card" data-ppt-card></div>
                            <div class="ppt-nav-bar">
                                <button class="btn btn-quiet btn-mini" data-ppt-prev>‹ Prev Slide</button>
                                <span class="ppt-counter" data-ppt-counter>1 / ${slides.length}</span>
                                <button class="btn btn-quiet btn-mini" data-ppt-next>Next Slide ›</button>
                            </div>
                        </div>
                    </div>
                `;

                const thumbsEl = bodyEl.querySelector("[data-ppt-thumbs]");
                const cardEl = bodyEl.querySelector("[data-ppt-card]");
                const counterEl = bodyEl.querySelector("[data-ppt-counter]");
                const prevBtn = bodyEl.querySelector("[data-ppt-prev]");
                const nextBtn = bodyEl.querySelector("[data-ppt-next]");

                const renderSlide = () => {
                    const s = slides[slideIdx];
                    counterEl.textContent = `${slideIdx + 1} / ${slides.length}`;
                    prevBtn.disabled = slideIdx <= 0;
                    nextBtn.disabled = slideIdx >= slides.length - 1;

                    thumbsEl.querySelectorAll(".ppt-thumb-item").forEach((el, idx) => {
                        el.classList.toggle("active", idx === slideIdx);
                    });

                    const textsHtml = (s.texts || []).map(t => `<div class="ppt-text-block">${escapeHtml(t).replace(/\n/g, "<br>")}</div>`).join("");
                    const imgsHtml = (s.images || []).length
                        ? `<div class="ppt-images-row">${s.images.map(src => `<img src="${src}" alt="Slide image">`).join("")}</div>`
                        : "";
                    const tablesHtml = (s.tables || []).map(tbl =>
                        `<table class="csv-table ppt-table"><tbody>${tbl.map(r => `<tr>${r.map(c => `<td>${escapeHtml(c)}</td>`).join("")}</tr>`).join("")}</tbody></table>`
                    ).join("");
                    const notesHtml = s.notes
                        ? `<details class="ppt-notes"><summary>Speaker Notes</summary><p>${escapeHtml(s.notes).replace(/\n/g, "<br>")}</p></details>`
                        : "";

                    cardEl.innerHTML = `
                        <div class="ppt-slide-num">Slide ${s.num}</div>
                        <h2 class="ppt-slide-title">${escapeHtml(s.title || `Slide ${s.num}`)}</h2>
                        ${textsHtml}
                        ${imgsHtml}
                        ${tablesHtml}
                        ${notesHtml}
                    `;
                };

                slides.forEach((s, idx) => {
                    const item = document.createElement("button");
                    item.type = "button";
                    item.className = `ppt-thumb-item${idx === 0 ? " active" : ""}`;
                    item.innerHTML = `<span class="ppt-thumb-num">${s.num}</span><span class="ppt-thumb-title">${escapeHtml(s.title || `Slide ${s.num}`)}</span>`;
                    item.onclick = () => { slideIdx = idx; renderSlide(); };
                    thumbsEl.appendChild(item);
                });

                prevBtn.onclick = () => { if (slideIdx > 0) { slideIdx--; renderSlide(); } };
                nextBtn.onclick = () => { if (slideIdx < slides.length - 1) { slideIdx++; renderSlide(); } };
                renderSlide();
                return;
            }

            if (data.kind === "sheet" && Array.isArray(data.rows)) {
                metaEl.textContent = data.sheet_name ? `Sheet: ${data.sheet_name}` : "SPREADSHEET";
                if (!data.rows.length) {
                    bodyEl.innerHTML = `<div class="archive-empty">Empty worksheet.</div>`;
                    return;
                }
                const header = data.rows[0];
                const bodyRows = data.rows.slice(1);
                const thead = `<thead><tr>${header.map(c => `<th>${escapeHtml(c)}</th>`).join("")}</tr></thead>`;
                const tbody = `<tbody>${bodyRows.map(r => `<tr>${header.map((_, i) => `<td>${escapeHtml(r[i] ?? "")}</td>`).join("")}</tr>`).join("")}</tbody>`;
                bodyEl.innerHTML = `<div class="csv-table-wrap" style="padding:12px;background:var(--panel-solid);height:100%;overflow:auto;"><table class="csv-table">${thead}${tbody}</table></div>`;
                return;
            }

            if (data.kind === "doc" && data.text) {
                metaEl.textContent = (data.format || "DOC").toUpperCase();
                bodyEl.innerHTML = `<div class="ppt-doc-reader">${escapeHtml(data.text).replace(/\n/g, "<br>")}</div>`;
                return;
            }

            metaEl.textContent = (data.format || "OFFICE").toUpperCase();
            bodyEl.innerHTML = `
                <div class="ppt-visual-stage">
                    <img src="${thumbHqUrl}" alt="${escapeAttr(file.name)}" onerror="this.parentElement.innerHTML='<div class=archive-empty>Slide preview unavailable for this file — download to open locally.</div>'">
                </div>
            `;
        })
        .catch(err => {
            removeLoader();
            metaEl.textContent = "Error";
            bodyEl.innerHTML = `<div class="archive-empty">Could not preview presentation: ${escapeHtml(err.message)}</div>`;
        });
}
