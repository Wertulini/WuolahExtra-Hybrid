// ==UserScript==
// @name        WuolahExtra (Smart Hybrid)
// @description UserScript mejorado para Wuolah: intercepta /v2/download y Blob, GulagCleaner WASM (normal + naive) + auditoría y fallback inteligente
// @namespace   Violentmonkey Scripts
// @match       https://wuolah.com/*
// @version     1.0.0
// @homepage    https://github.com/Wertulini/WuolahExtra-Hybrid
// @downloadURL https://github.com/Wertulini/WuolahExtra-Hybrid/releases/latest/download/WuolahExtra-SmartHybrid.user.js
// @updateURL   https://github.com/Wertulini/WuolahExtra-Hybrid/releases/latest/download/WuolahExtra-SmartHybrid.user.js
// @author      Pablo Ferreiro (modificado: Smart Hybrid)
// @license     MIT
// @require     https://openuserjs.org/src/libs/sizzle/GM_config.js
// @require     https://cdn.jsdelivr.net/npm/pdf-lib@1.17.1/dist/pdf-lib.min.js
// @require     https://cdn.jsdelivr.net/npm/jszip@3.10.1/dist/jszip.min.js
// @resource    gulagcleaner_wasm https://cdn.jsdelivr.net/npm/gulagcleaner_wasm/gulagcleaner_wasm_bg.wasm
// @connect     api.wuolah.com
// @connect     wuolah.com
// @connect     *.wuolah.com
// @connect     *.amazonaws.com
// @grant       GM.getValue
// @grant       GM.setValue
// @grant       GM.registerMenuCommand
// @grant       GM.getResourceUrl
// @grant       GM.xmlHttpRequest
// @grant       unsafeWindow
// ==/UserScript==

const { createObjectURL: origcreateObjectURL, revokeObjectURL: origRevokeObjectURL } = window.URL;
const { fetch: origFetch } = window;

// ---------------------------------------------------------------------------
// WASM (gulagcleaner_wasm)
// ---------------------------------------------------------------------------
let wasm;
let gulagInitPromise = null;
let cachedUint8Memory0 = null;
let cachedInt32Memory0 = null;
let WASM_VECTOR_LEN = 0;

function getUint8Memory0() {
    if (cachedUint8Memory0 === null || cachedUint8Memory0.byteLength === 0) {
        cachedUint8Memory0 = new Uint8Array(wasm.memory.buffer);
    }
    return cachedUint8Memory0;
}

function getInt32Memory0() {
    if (cachedInt32Memory0 === null || cachedInt32Memory0.byteLength === 0) {
        cachedInt32Memory0 = new Int32Array(wasm.memory.buffer);
    }
    return cachedInt32Memory0;
}

function passArray8ToWasm0(arg, malloc) {
    const ptr = malloc(arg.length * 1, 1) >>> 0;
    getUint8Memory0().set(arg, ptr / 1);
    WASM_VECTOR_LEN = arg.length;
    return ptr;
}

function getArrayU8FromWasm0(ptr, len) {
    ptr = ptr >>> 0;
    return getUint8Memory0().subarray(ptr / 1, ptr / 1 + len);
}

function clean_pdf(data, force_naive) {
    const retptr = wasm.__wbindgen_add_to_stack_pointer(-16);
    try {
        const ptr0 = passArray8ToWasm0(data, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        wasm.clean_pdf(retptr, ptr0, len0, force_naive);
        const r0 = getInt32Memory0()[retptr / 4 + 0];
        const r1 = getInt32Memory0()[retptr / 4 + 1];
        const v2 = getArrayU8FromWasm0(r0, r1).slice();
        wasm.__wbindgen_free(r0, r1 * 1, 1);
        return v2;
    } finally {
        wasm.__wbindgen_add_to_stack_pointer(16);
    }
}

function initSync(module) {
    if (wasm !== undefined) return wasm;
    if (!(module instanceof WebAssembly.Module)) {
        module = new WebAssembly.Module(module);
    }
    const instance = new WebAssembly.Instance(module, { wbg: {} });
    wasm = instance.exports;
    cachedInt32Memory0 = null;
    cachedUint8Memory0 = null;
    return wasm;
}

// ---------------------------------------------------------------------------
// Logging y utilidades
// ---------------------------------------------------------------------------
const Log = { DEBUG: 0, INFO: 1, ERROR: 2 };
const LogNames = ["DEBUG", "INFO", "ERROR"];

class Misc {
    static log(msg, mode = Log.DEBUG) {
        const data = `[WuolahExtra+] (${LogNames[mode]}) ${msg}`;
        if (mode === Log.DEBUG) {
            if (GM_config.get("debug")) console.debug(data);
        } else if (mode === Log.INFO) {
            console.log(data);
        } else {
            console.error(data);
        }
    }

    static toast(msg, kind = "info", durationMs = 4500) {
        if (!GM_config.get("show_toast")) return;
        try {
            let wrap = document.getElementById("wuolahextra-toast-wrap");
            if (!wrap) {
                wrap = document.createElement("div");
                wrap.id = "wuolahextra-toast-wrap";
                wrap.style.cssText =
                    "position:fixed;right:16px;bottom:16px;z-index:2147483647;" +
                    "display:flex;flex-direction:column;gap:8px;pointer-events:none;" +
                    "font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;font-size:12.5px;";
                (document.body || document.documentElement).appendChild(wrap);
            }
            const el = document.createElement("div");
            const border = kind === "error" ? "#ef4444" : kind === "warn" ? "#f59e0b" : "#22c55e";
            el.textContent = msg;
            el.style.cssText =
                `background:rgba(18,18,22,0.94);color:#fff;border:1px solid ${border};` +
                "border-radius:10px;padding:8px 12px;max-width:360px;" +
                "box-shadow:0 8px 24px rgba(0,0,0,0.35);transition:opacity 250ms ease;";
            wrap.appendChild(el);
            setTimeout(() => {
                el.style.opacity = "0";
                setTimeout(() => el.remove(), 260);
            }, durationMs);
        } catch {}
    }

    static getInputUrl(input) {
        if (typeof input === "string") return input;
        if (input instanceof URL) return input.href;
        if (typeof Request !== "undefined" && input instanceof Request) return input.url;
        return String(input ?? "");
    }

    static getPath(urlStr) {
        try {
            return new URL(urlStr, window.location.origin).pathname;
        } catch {
            return urlStr;
        }
    }

    static toUint8(data) {
        if (data instanceof Uint8Array) return data;
        if (data instanceof ArrayBuffer) return new Uint8Array(data);
        if (ArrayBuffer.isView(data)) {
            return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
        }
        return new Uint8Array(data);
    }

    static isPdf(data) {
        const arr = Misc.toUint8(data);
        if (arr.byteLength < 8) return false;
        return arr[0] === 0x25 && arr[1] === 0x50 && arr[2] === 0x44 && arr[3] === 0x46 && arr[4] === 0x2d;
    }

    static sanitizeFilename(name) {
        return name.replace(/[\\/:*?"<>|]+/g, "_").replace(/\s+/g, " ").trim();
    }

    static extractFilenameFromUrl(urlStr) {
        try {
            const u = new URL(urlStr);
            const disp = u.searchParams.get("response-content-disposition") || "";
            const mStar = disp.match(/filename\*\s*=\s*(?:UTF-8'')?([^;\r\n]+)/i);
            const mNorm = disp.match(/filename\s*=\s*"?([^";\r\n]+)"?/i);
            let raw = mStar ? mStar[1] : mNorm ? mNorm[1] : "";
            if (!raw) {
                const seg = u.pathname.split("/").pop() || "";
                if (seg.toLowerCase().endsWith(".pdf")) raw = seg;
            }
            if (raw) {
                try { raw = decodeURIComponent(raw); } catch {}
                raw = raw.replace(/^wuolah-free-/i, "");
                raw = Misc.sanitizeFilename(raw);
                if (raw) return raw.toLowerCase().endsWith(".pdf") ? raw : `${raw}.pdf`;
            }
        } catch {}
        return "";
    }

    static async extractPDFName(pdfBytes) {
        try {
            const pdfDoc = await PDFLib.PDFDocument.load(pdfBytes, { ignoreEncryption: true });
            const raw = (pdfDoc.getTitle() || "").trim();
            if (!raw || /^untitled$/i.test(raw)) {
                return `wuolah_limpio_${Date.now()}.pdf`;
            }
            const clean = Misc.sanitizeFilename(raw);
            return clean.toLowerCase().endsWith(".pdf") ? clean : `${clean}.pdf`;
        } catch (error) {
            Misc.log(`Error extracting PDF metadata: ${error}`, Log.ERROR);
            return `wuolah_limpio_${Date.now()}.pdf`;
        }
    }

    static async downloadBytesWithFallback(url) {
        // Intento 1: fetch normal
        try {
            const res = await origFetch(url);
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            return new Uint8Array(await res.arrayBuffer());
        } catch (e) {
            Misc.log(`fetch directo falló (${e}); probando GM.xmlHttpRequest...`, Log.DEBUG);
        }

        // Intento 2: GM.xmlHttpRequest (inmune a CORS)
        return new Promise((resolve, reject) => {
            GM.xmlHttpRequest({
                method: "GET",
                url,
                responseType: "arraybuffer",
                onload: (resp) => {
                    if (resp.status >= 200 && resp.status < 300 && resp.response) {
                        resolve(new Uint8Array(resp.response));
                    } else {
                        reject(new Error(`GM.xhr HTTP ${resp.status}`));
                    }
                },
                onerror: () => reject(new Error("GM.xhr error de red")),
                ontimeout: () => reject(new Error("GM.xhr timeout")),
            });
        });
    }

    static async ensureGulag() {
        if (wasm !== undefined) return true;
        if (gulagInitPromise) return gulagInitPromise;

        gulagInitPromise = (async () => {
            try {
                const url = await GM.getResourceUrl("gulagcleaner_wasm");
                const res = await origFetch(url);
                if (!res.ok) throw new Error(`HTTP ${res.status}`);
                initSync(await res.arrayBuffer());
                Misc.log("gulagcleaner_wasm listo (@resource)", Log.INFO);
                return true;
            } catch (e) {
                Misc.log(`Fallo @resource WASM: ${e}. Probando CDN...`, Log.ERROR);
            }

            try {
                const res = await origFetch(
                    "https://cdn.jsdelivr.net/npm/gulagcleaner_wasm/gulagcleaner_wasm_bg.wasm"
                );
                if (!res.ok) throw new Error(`HTTP ${res.status}`);
                initSync(await res.arrayBuffer());
                Misc.log("gulagcleaner_wasm listo (CDN)", Log.INFO);
                return true;
            } catch (e) {
                Misc.log(`No se pudo inicializar gulagcleaner_wasm: ${e}`, Log.ERROR);
                gulagInitPromise = null;
                return false;
            }
        })();

        return gulagInitPromise;
    }

    static getCookie(name) {
        const prefix = name + "=";
        return (
            document.cookie
                .split(";")
                .map((c) => c.trim())
                .filter((cookie) => cookie.startsWith(prefix))
                .map((cookie) => decodeURIComponent(cookie.substring(prefix.length)))[0] || ""
        );
    }

    static fnv1a(bytes) {
        let h = 0x811c9dc5;
        const step = bytes.length > 4096 ? Math.floor(bytes.length / 4096) : 1;
        for (let i = 0; i < bytes.length; i += step) {
            h ^= bytes[i];
            h = Math.imul(h, 0x01000193);
        }
        h ^= bytes.length;
        return (h >>> 0).toString(16).padStart(8, "0");
    }
}

// ---------------------------------------------------------------------------
// API de Wuolah
// ---------------------------------------------------------------------------
class Api {
    static BASE_URL = "https://api.wuolah.com/v2";
    static TOKEN_KEY = "token";

    static async me() {
        const res = await origFetch(`${Api.BASE_URL}/me`, Api._buildInit());
        return await res.json();
    }

    static async folder(id) {
        const params = new URLSearchParams();
        params.append("filter[uploadId]", id.toString());
        params.append("pagination[page]", "0");
        params.append("pagination[pageSize]", "9999");
        params.append("pagination[withCount]", "false");
        const res = await origFetch(`${Api.BASE_URL}/documents?${params.toString()}`, Api._buildInit());
        const json = await res.json();
        return json.data;
    }

    static async uploadInfo(id) {
        const res = await origFetch(`${Api.BASE_URL}/uploads/${id}`, Api._buildInit());
        return await res.json();
    }

    static async docUrlResult(id) {
        const body = {
            adblockDetected: false,
            ads: [],
            fileId: id,
            machineId: "",
            noAdsWithCoins: false,
            qrData: null,
            referralCode: "",
            ubication17ExpectedPubs: 0,
            ubication17RequestedPubs: 0,
            ubication1ExpectedPubs: 0,
            ubication1RequestedPubs: 0,
            ubication2ExpectedPubs: 0,
            ubication2RequestedPubs: 0,
            ubication3ExpectedPubs: 0,
            ubication3RequestedPubs: 0,
        };
        const res = await origFetch(`${Api.BASE_URL}/download`, {
            method: "POST",
            body: JSON.stringify(body),
            ...Api._buildInit(),
        });
        if (!res.ok) {
            let code;
            try { code = (await res.clone().json()).code; } catch {}
            return { url: null, status: res.status, code };
        }
        const data = await res.json();
        return { url: data.url, status: res.status };
    }

    static async docData(url) {
        return await Misc.downloadBytesWithFallback(url);
    }

    static _buildInit() {
        return {
            headers: {
                Authorization: `Bearer ${Misc.getCookie(Api.TOKEN_KEY)}`,
            },
        };
    }
}

// ---------------------------------------------------------------------------
// Motor inteligente basado en pdf-lib + DecompressionStream
// ---------------------------------------------------------------------------
const FULL_AD_STRONG_RX = [
    /wuolah\s*news/i,
    /newsletter\s+semanal/i,
    /sorteo\s+semanal/i,
    /\bgiveaway\b/i,
    /escanea\s+y\s+participa/i,
    /wuolah\.com\/giveaway/i,
];
const PLATFORM_AD_RX = [
    /eliminar\s+la\s+publi/i,
    /descarga\s+sin\s+publi/i,
    /con\s+1\s+coin/i,
    /consigo\s+coins/i,
    /plan\s+turbo/i,
    /planes\s+pro/i,
    /quitar?\s+la\s+publi/i,
];
const COVER_RX = [
    /accede\s+al\s+documento\s+original/i,
    /\bgrado\s+en\b/i,
    /\bfacultad\s+de\b/i,
    /\buniversidad\b/i,
];
const LEGAL_FOOTER_RX = /reservados\s+todos\s+los\s+derechos/i;
const PROMO_FOOTER_RX = /descarga\s+carpetas\s+completas|plan\s+pro\s+y\s+pro\+/i;

const ClearMethods = {
    HYBRID: "hybrid",
    GULAG: "gulag",
    GULAG_NAIVE: "gulag_naive",
    SMART_PDFLIB: "smart_pdflib",
    PDFLIB: "pdflib",
    NONE: "none",
};

class SmartPdfAnalyzer {
    static async inflateBytes(bytes) {
        if (typeof DecompressionStream === "undefined") return null;
        for (const fmt of ["deflate", "deflate-raw"]) {
            try {
                const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream(fmt));
                return new Uint8Array(await new Response(stream).arrayBuffer());
            } catch {}
        }
        return null;
    }

    static hasFlateFilter(dict) {
        const filter = dict.get(PDFLib.PDFName.of("Filter"));
        if (!filter) return false;
        if (filter instanceof PDFLib.PDFName) return filter.asString() === "/FlateDecode";
        if (filter instanceof PDFLib.PDFArray) {
            for (let i = 0; i < filter.size(); i++) {
                const item = filter.get(i);
                if (item instanceof PDFLib.PDFName && item.asString() === "/FlateDecode") return true;
            }
        }
        return false;
    }

    static decodePdfStrings(contentText) {
        const parts = [];
        const rx = /\(([^()\\]*(?:\\.[^()\\]*)*)\)/g;
        let m;
        while ((m = rx.exec(contentText)) !== null) {
            const s = m[1]
                .replace(/\\n/g, " ")
                .replace(/\\r/g, " ")
                .replace(/\\t/g, " ")
                .replace(/\\([()\\])/g, "$1");
            if (s.trim()) parts.push(s);
        }
        return parts.join(" ");
    }

    static async getPageDecodedContent(doc, page) {
        const contents = page.node.Contents();
        if (!contents) return "";
        const streams = [];
        if (contents instanceof PDFLib.PDFArray) {
            for (let i = 0; i < contents.size(); i++) {
                const obj = doc.context.lookup(contents.get(i));
                if (obj instanceof PDFLib.PDFRawStream) streams.push(obj);
            }
        } else {
            const obj = doc.context.lookup(contents);
            if (obj instanceof PDFLib.PDFRawStream) streams.push(obj);
        }

        let combined = "";
        const decoder = new TextDecoder("latin1");
        for (const st of streams) {
            try {
                const raw = st.contents;
                if (!raw || raw.byteLength === 0) continue;
                let decodedBytes = raw;
                if (SmartPdfAnalyzer.hasFlateFilter(st.dict)) {
                    const inflated = await SmartPdfAnalyzer.inflateBytes(raw);
                    if (!inflated) continue;
                    decodedBytes = inflated;
                }
                if (decodedBytes.byteLength > 2_000_000) continue;
                combined += "\n" + decoder.decode(decodedBytes);
            } catch {}
        }
        return combined;
    }

    static extractPageLinks(doc, page) {
        const annots = page.node.Annots();
        if (!annots) return [];
        const arr = doc.context.lookupMaybe(annots, PDFLib.PDFArray);
        if (!arr) return [];
        const links = [];
        const { width, height } = page.getSize();
        const pageArea = Math.max(width * height, 1);

        for (let i = 0; i < arr.size(); i++) {
            const annot = doc.context.lookupMaybe(arr.get(i), PDFLib.PDFDict);
            if (!annot) continue;
            const subtype = annot.get(PDFLib.PDFName.of("Subtype"));
            if (!(subtype instanceof PDFLib.PDFName) || subtype.asString() !== "/Link") continue;
            const action = doc.context.lookupMaybe(annot.get(PDFLib.PDFName.of("A")), PDFLib.PDFDict);
            if (!action) continue;
            const uriObj = doc.context.lookup(action.get(PDFLib.PDFName.of("URI")));
            if (!uriObj) continue;
            const uri =
                typeof uriObj.decodeText === "function"
                    ? uriObj.decodeText()
                    : String(uriObj.value ?? uriObj).replace(/^\(|\)$/g, "");

            let areaRatio = 0;
            const rectArr = doc.context.lookupMaybe(annot.get(PDFLib.PDFName.of("Rect")), PDFLib.PDFArray);
            if (rectArr && rectArr.size() === 4) {
                const nums = [0, 1, 2, 3].map((k) => {
                    const o = doc.context.lookup(rectArr.get(k));
                    return o && typeof o.asNumber === "function" ? o.asNumber() : 0;
                });
                areaRatio = (Math.abs(nums[2] - nums[0]) * Math.abs(nums[3] - nums[1])) / pageArea;
            }
            if (uri) links.push({ uri: uri.toLowerCase(), areaRatio });
        }
        return links;
    }

    static extractPageImages(doc, page) {
        const res = page.node.Resources();
        if (!res) return [];
        const xobjDict = doc.context.lookupMaybe(res.get(PDFLib.PDFName.of("XObject")), PDFLib.PDFDict);
        if (!xobjDict) return [];

        const imgs = [];
        for (const [, ref] of xobjDict.entries()) {
            const obj = doc.context.lookup(ref);
            if (!(obj instanceof PDFLib.PDFRawStream)) continue;
            const sub = obj.dict.get(PDFLib.PDFName.of("Subtype"));
            if (!(sub instanceof PDFLib.PDFName) || sub.asString() !== "/Image") continue;
            const wObj = doc.context.lookup(obj.dict.get(PDFLib.PDFName.of("Width")));
            const hObj = doc.context.lookup(obj.dict.get(PDFLib.PDFName.of("Height")));
            const w = wObj && typeof wObj.asNumber === "function" ? wObj.asNumber() : 0;
            const h = hObj && typeof hObj.asNumber === "function" ? hObj.asNumber() : 0;
            const byteLen = obj.contents ? obj.contents.byteLength : 0;
            imgs.push({ width: w, height: h, byteLen, hash: byteLen > 0 ? Misc.fnv1a(obj.contents) : "" });
        }
        return imgs;
    }

    static async analyzeDocument(doc) {
        const pages = doc.getPages();
        const feats = [];

        for (let i = 0; i < pages.length; i++) {
            const page = pages[i];
            const { width, height } = page.getSize();
            const rawOps = await SmartPdfAnalyzer.getPageDecodedContent(doc, page);
            const text = SmartPdfAnalyzer.decodePdfStrings(rawOps);
            const charCount = text.replace(/\s+/g, "").length;
            const links = SmartPdfAnalyzer.extractPageLinks(doc, page);
            const images = SmartPdfAnalyzer.extractPageImages(doc, page);

            let maxDrawAreaRatio = 0;
            const cmRx = /([-+]?\d*\.?\d+)\s+0\s+0\s+([-+]?\d*\.?\d+)\s+[-+]?\d*\.?\d+\s+[-+]?\d*\.?\d+\s+cm/g;
            const pageArea = Math.max(width * height, 1);
            let m;
            while ((m = cmRx.exec(rawOps)) !== null) {
                const sx = Math.abs(parseFloat(m[1]));
                const sy = Math.abs(parseFloat(m[2]));
                if (sx > width * 0.4 && sy > height * 0.4 && sx < width * 1.4 && sy < height * 1.4) {
                    maxDrawAreaRatio = Math.max(maxDrawAreaRatio, (sx * sy) / pageArea);
                }
            }

            const hasExternalLink = links.some((l) => /^https?:\/\//.test(l.uri));
            const promoLinkCount = links.filter(
                (l) =>
                    l.areaRatio >= 0.25 ||
                    /wuolah\.com|utm_|bit\.ly|giveaway|promo|offer|nordvpn|heinz|amzn/i.test(l.uri)
            ).length;
            const bigImgHashes = images
                .filter((im) => im.byteLen >= 15000 && im.width >= 400 && im.height >= 400 && im.hash)
                .map((im) => im.hash);

            feats.push({
                index: i,
                width,
                height,
                charCount,
                hasLegalFooter: LEGAL_FOOTER_RX.test(text),
                hasPromoFooter: PROMO_FOOTER_RX.test(text),
                strongAdHits: FULL_AD_STRONG_RX.filter((rx) => rx.test(text)).length,
                platformAdHits: PLATFORM_AD_RX.filter((rx) => rx.test(text)).length,
                isCoverLike: i === 0 && COVER_RX.some((rx) => rx.test(text)) && /wuolah/i.test(text),
                hasExternalLink,
                promoLinkCount,
                maxLinkArea: links.reduce((a, l) => Math.max(a, l.areaRatio), 0),
                images,
                bigImgHashes,
                maxDrawAreaRatio,
            });
        }

        const imgFreq = new Map();
        for (const f of feats) {
            for (const h of new Set(f.bigImgHashes)) {
                imgFreq.set(h, (imgFreq.get(h) || 0) + 1);
            }
        }

        const body = feats.length > 1 && feats[0].isCoverLike ? feats.slice(1) : feats;
        const sortedChars = body.map((f) => f.charCount).sort((a, b) => a - b);
        const medianChars = sortedChars.length ? sortedChars[Math.floor(sortedChars.length / 2)] : 0;
        const isTextBased = medianChars >= 80;
        const legalRate = body.filter((f) => f.hasLegalFooter).length / Math.max(body.length, 1);

        const toRemove = [];
        for (const f of body) {
            let score = 0;
            const reasons = [];

            if (f.strongAdHits >= 2) {
                score += 0.95;
                reasons.push(`marcadores fuertes (${f.strongAdHits})`);
            } else if (f.strongAdHits === 1) {
                score += 0.55;
                reasons.push("marcador fuerte Wuolah");
            }

            const hasRepeatedBigImg = f.bigImgHashes.some((h) => (imgFreq.get(h) || 0) >= 2);
            const hasFullPageImg =
                f.maxDrawAreaRatio >= 0.72 ||
                (f.images.length === 1 && f.images[0].width >= 600 && f.images[0].height >= 800);

            if (isTextBased && hasFullPageImg && f.charCount < Math.max(60, medianChars * 0.2)) {
                score += 0.72;
                reasons.push("imagen a página completa sin apuntes");
            }
            if (f.maxLinkArea >= 0.45 && f.hasExternalLink) {
                score += 0.65;
                reasons.push("enlace clickeable a página completa");
            } else if (f.promoLinkCount >= 1) {
                score += 0.32;
                reasons.push(`enlaces promo (${f.promoLinkCount})`);
            } else if (f.hasExternalLink && f.charCount < 60 && hasFullPageImg) {
                score += 0.45;
                reasons.push("imagen + enlace externo");
            }
            if (hasRepeatedBigImg && (hasFullPageImg || f.hasExternalLink || f.strongAdHits > 0)) {
                score += 0.40;
                reasons.push("imagen grande duplicada");
            }
            if (legalRate >= 0.6 && !f.hasLegalFooter && (hasFullPageImg || f.hasExternalLink || f.strongAdHits > 0)) {
                score += 0.30;
                reasons.push("sin pie legal estándar");
            }
            if (f.platformAdHits >= 2 && f.charCount < Math.max(200, medianChars * 0.85)) {
                score += 0.30;
                reasons.push("textos de promo Wuolah");
            }

            if (score >= 0.75) toRemove.push({ index: f.index, score, reasons });
        }

        return { feats, toRemove, isCoverPage0: feats[0]?.isCoverLike || false };
    }

    static async auditPostGulag(bytes) {
        try {
            const doc = await PDFLib.PDFDocument.load(bytes, { ignoreEncryption: true });
            const total = doc.getPageCount();
            if (total <= 1) return { bytes, removed: 0 };

            const { toRemove } = await SmartPdfAnalyzer.analyzeDocument(doc);
            const strict = toRemove.filter((r) => r.score >= 0.95);
            if (strict.length === 0 || strict.length >= total) return { bytes, removed: 0 };

            for (const r of strict.sort((a, b) => b.index - a.index)) {
                Misc.log(
                    `Auditoría post-Gulag eliminó pág. ${r.index + 1} (${r.score.toFixed(2)}: ${r.reasons.join(", ")})`,
                    Log.INFO
                );
                doc.removePage(r.index);
            }
            return { bytes: await doc.save(), removed: strict.length };
        } catch (e) {
            Misc.log(`Auditoría post-Gulag omitida: ${e}`, Log.DEBUG);
            return { bytes, removed: 0 };
        }
    }

    static async cleanSmartPDFLib(bytes, removeCover = false) {
        const doc = await PDFLib.PDFDocument.load(bytes, { ignoreEncryption: true });
        const total = doc.getPageCount();
        const { toRemove, isCoverPage0 } = await SmartPdfAnalyzer.analyzeDocument(doc);
        const delSet = new Set(toRemove.map((r) => r.index));
        if (removeCover && isCoverPage0) delSet.add(0);
        if (delSet.size === 0 || delSet.size >= total) return { bytes, removed: 0 };

        for (const idx of [...delSet].sort((a, b) => b - a)) doc.removePage(idx);
        return { bytes: await doc.save(), removed: delSet.size };
    }
}

// ---------------------------------------------------------------------------
// Pipeline principal de limpieza
// ---------------------------------------------------------------------------
const openBlob = (blob, filename = "", revokeDelayMs = 20000) => {
    const url = origcreateObjectURL(blob);
    const a = document.createElement("a");
    a.setAttribute("href", url);
    if (filename) a.setAttribute("download", filename);
    a.setAttribute("target", "_blank");
    document.body.appendChild(a);
    a.click();
    a.remove();
    if (revokeDelayMs > 0) {
        setTimeout(() => origRevokeObjectURL(url), revokeDelayMs);
    }
};

const validatePdfBytes = async (bytes) => {
    if (!bytes || !Misc.isPdf(bytes) || bytes.byteLength < 200) {
        return { ok: false, pages: 0 };
    }
    try {
        const d = await PDFLib.PDFDocument.load(bytes, { ignoreEncryption: true });
        const pages = d.getPageCount();
        return { ok: pages >= 1, pages };
    } catch {
        return { ok: false, pages: 0 };
    }
};

const tryGulag = async (origBytes, forceNaive) => {
    const ready = await Misc.ensureGulag();
    if (!ready) return { ok: false, bytes: null, pages: 0 };
    try {
        const cleaned = clean_pdf(origBytes, forceNaive);
        const check = await validatePdfBytes(cleaned);
        if (!check.ok) return { ok: false, bytes: null, pages: 0 };
        return { ok: true, bytes: cleaned, pages: check.pages };
    } catch (e) {
        Misc.log(`gulagcleaner (naive=${forceNaive}) falló: ${e}`, Log.ERROR);
        return { ok: false, bytes: null, pages: 0 };
    }
};

const handlePDF = async (rawBuf) => {
    const origBytes = Misc.toUint8(rawBuf);
    const clearMethod = GM_config.get("clear_pdf").toString();
    const removeCover = Boolean(GM_config.get("remove_cover"));

    if (clearMethod === ClearMethods.NONE) return origBytes;

    if (clearMethod === ClearMethods.PDFLIB) {
        try {
            const doc = await PDFLib.PDFDocument.load(origBytes, { ignoreEncryption: true });
            if (doc.getPageCount() > 1) doc.removePage(0);
            return await doc.save();
        } catch {
            return origBytes;
        }
    }

    if (clearMethod === ClearMethods.GULAG) {
        const res = await tryGulag(origBytes, false);
        if (res.ok) {
            Misc.toast("Limpio con GulagCleaner", "info");
            return res.bytes;
        }
        Misc.toast("GulagCleaner falló; se entrega original", "warn");
        return origBytes;
    }

    if (clearMethod === ClearMethods.GULAG_NAIVE) {
        const res = await tryGulag(origBytes, true);
        if (res.ok) {
            Misc.toast("Limpio con GulagCleaner (naive)", "info");
            return res.bytes;
        }
        Misc.toast("GulagCleaner naive falló; se entrega original", "warn");
        return origBytes;
    }

    if (clearMethod === ClearMethods.SMART_PDFLIB) {
        try {
            const r = await SmartPdfAnalyzer.cleanSmartPDFLib(origBytes, removeCover);
            Misc.toast(`Limpio con SmartPDFLib (-${r.removed} págs ad)`, "info");
            return r.bytes;
        } catch (e) {
            Misc.log(`smart_pdflib falló: ${e}`, Log.ERROR);
            Misc.toast("SmartPDFLib falló; se entrega original", "error");
            return origBytes;
        }
    }

    // MODO HÍBRIDO: Gulag normal -> Gulag naive -> auditoría -> fallback SmartPDFLib
    const origCheck = await validatePdfBytes(origBytes);
    const normal = await tryGulag(origBytes, false);
    let best = normal.ok ? normal : null;
    let label = normal.ok ? "GulagCleaner" : "";

    const normalSeemedNoop =
        normal.ok &&
        normal.pages === origCheck.pages &&
        Math.abs(normal.bytes.byteLength - origBytes.byteLength) < 512;

    if (!normal.ok || normalSeemedNoop) {
        const naive = await tryGulag(origBytes, true);
        if (naive.ok) {
            const naiveBetter =
                !best ||
                naive.pages < best.pages ||
                naive.bytes.byteLength < best.bytes.byteLength * 0.96;
            if (naiveBetter) {
                best = naive;
                label = "GulagCleaner (naive)";
            }
        }
    }

    if (best && best.ok) {
        const audited = await SmartPdfAnalyzer.auditPostGulag(best.bytes);
        let finalBytes = audited.bytes;
        let extra = audited.removed > 0 ? ` + auditoría (-${audited.removed} págs ad)` : "";

        if (removeCover) {
            try {
                const d = await PDFLib.PDFDocument.load(finalBytes, { ignoreEncryption: true });
                const first = d.getPages()[0];
                if (first && d.getPageCount() > 1) {
                    const raw = await SmartPdfAnalyzer.getPageDecodedContent(d, first);
                    const txt = SmartPdfAnalyzer.decodePdfStrings(raw);
                    if (COVER_RX.some((rx) => rx.test(txt)) && /wuolah/i.test(txt)) {
                        d.removePage(0);
                        finalBytes = await d.save();
                        extra += " + portada quitada";
                    }
                }
            } catch {}
        }

        const outPages = (await validatePdfBytes(finalBytes)).pages;
        Misc.log(`Hybrid OK (${label}${extra}): ${origCheck.pages} -> ${outPages} págs`, Log.INFO);
        Misc.toast(`Limpio con ${label}${extra} (${origCheck.pages}→${outPages} págs)`, "info");
        return finalBytes;
    }

    try {
        const r = await SmartPdfAnalyzer.cleanSmartPDFLib(origBytes, removeCover);
        Misc.log(`Hybrid fallback SmartPDFLib (-${r.removed} págs)`, Log.INFO);
        Misc.toast(`Fallback SmartPDFLib (-${r.removed} págs ad)`, "warn");
        return r.bytes;
    } catch (e) {
        Misc.log(`Todos los motores fallaron: ${e}`, Log.ERROR);
        Misc.toast("No se pudo limpiar; se entrega original", "error");
        return origBytes;
    }
};

// ---------------------------------------------------------------------------
// UI de depuración y progreso
// ---------------------------------------------------------------------------
class CaptchaCounterDebugUI {
    constructor() {
        const existing = document.getElementById("wuolahextra-captcha-debug");
        if (existing) existing.remove();
        this.timerId = null;
        this.closed = false;
        this.container = document.createElement("div");
        this.container.id = "wuolahextra-captcha-debug";
        this.container.style.cssText =
            "position:fixed;top:12px;right:12px;z-index:2147483647;background:rgba(17,17,17,0.92);" +
            "color:#fff;border:1px solid rgba(255,255,255,0.15);border-radius:10px;padding:8px 10px;" +
            "font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;font-size:12px;" +
            "box-shadow:0 6px 24px rgba(0,0,0,0.35);min-width:180px;";
        const header = document.createElement("div");
        header.style.cssText = "display:flex;align-items:center;justify-content:space-between;margin-bottom:6px;";
        const title = document.createElement("div");
        title.textContent = "WuolahExtra+ Debug";
        title.style.fontWeight = "600";
        const close = document.createElement("button");
        close.type = "button";
        close.textContent = "×";
        close.style.cssText = "background:transparent;border:none;color:rgba(255,255,255,0.85);cursor:pointer;font-size:16px;";
        close.addEventListener("click", () => this.stop());
        header.append(title, close);
        const line = document.createElement("div");
        this.valueEl = document.createElement("span");
        this.valueEl.textContent = "…";
        this.valueEl.style.fontWeight = "600";
        line.append("captchaCounter: ", this.valueEl);
        this.container.append(header, line);
        (document.body || document.documentElement).appendChild(this.container);
    }
    start(intervalMs = 3000) {
        if (this.timerId !== null || this.closed) return;
        const tick = async () => {
            if (this.closed) return;
            try {
                const me = await Api.me();
                this.valueEl.textContent = typeof me.captchaCounter === "number" ? me.captchaCounter : "(n/a)";
            } catch {
                this.valueEl.textContent = "(error)";
            }
        };
        void tick();
        this.timerId = window.setInterval(() => void tick(), intervalMs);
    }
    stop() {
        this.closed = true;
        if (this.timerId !== null) clearInterval(this.timerId);
        this.container.remove();
    }
}

class ProgressUI {
    constructor(title) {
        const existing = document.getElementById("wuolahextra-folder-progress");
        if (existing) existing.remove();
        this.cancelListeners = [];
        this.total = null;
        this.cancelled = false;
        this.container = document.createElement("div");
        this.container.id = "wuolahextra-folder-progress";
        this.container.style.cssText =
            "position:fixed;right:16px;bottom:64px;z-index:2147483647;background:rgba(20,20,20,0.95);" +
            "color:#fff;border:1px solid rgba(255,255,255,0.15);border-radius:10px;padding:12px;width:320px;" +
            "font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;font-size:13px;" +
            "box-shadow:0 8px 30px rgba(0,0,0,0.35);";
        this.titleEl = document.createElement("div");
        this.titleEl.textContent = title;
        this.titleEl.style.cssText = "font-weight:600;margin-bottom:6px;";
        this.statusEl = document.createElement("div");
        this.statusEl.textContent = "Iniciando…";
        this.statusEl.style.cssText = "opacity:0.9;margin-bottom:10px;word-break:break-word;white-space:pre-line;";
        this.progressOuter = document.createElement("div");
        this.progressOuter.style.cssText =
            "height:8px;background:rgba(255,255,255,0.12);border-radius:999px;overflow:hidden;margin-bottom:10px;";
        this.progressInner = document.createElement("div");
        this.progressInner.style.cssText = "height:100%;width:0%;background:#3b82f6;transition:width 150ms linear;";
        this.progressOuter.appendChild(this.progressInner);
        this.cancelBtn = document.createElement("button");
        this.cancelBtn.type = "button";
        this.cancelBtn.textContent = "Cancelar";
        this.cancelBtn.style.cssText =
            "background:transparent;color:#fff;border:1px solid rgba(255,255,255,0.2);" +
            "border-radius:8px;padding:6px 10px;cursor:pointer;";
        const footer = document.createElement("div");
        footer.style.cssText = "display:flex;justify-content:flex-end;";
        footer.appendChild(this.cancelBtn);
        this.container.append(this.titleEl, this.statusEl, this.progressOuter, footer);
        document.body.appendChild(this.container);
        this.cancelBtn.addEventListener("click", () => {
            this.cancelled = true;
            this.cancelBtn.disabled = true;
            this.cancelBtn.textContent = "Cancelado";
            this.setError("Cancelando…");
            const listeners = this.cancelListeners;
            this.cancelListeners = [];
            for (const cb of listeners) { try { cb(); } catch {} }
        });
    }
    isCancelled() { return this.cancelled; }
    setTotal(total) { this.total = total; }
    setStatus(text) {
        this.statusEl.style.color = "#fff";
        this.progressInner.style.background = "#3b82f6";
        this.statusEl.textContent = text;
    }
    setProgress(done, total) {
        const t = total ?? this.total;
        if (!t || t <= 0) return;
        this.progressInner.style.width = `${Math.max(0, Math.min(100, Math.round((done / t) * 100)))}%`;
    }
    setError(text) {
        this.statusEl.textContent = text;
        this.statusEl.style.color = "#fca5a5";
        this.progressInner.style.background = "#ef4444";
    }
    done(text) {
        this.statusEl.textContent = text;
        this.statusEl.style.color = "#86efac";
        this.progressInner.style.width = "100%";
        this.progressInner.style.background = "#22c55e";
        this.cancelBtn.disabled = true;
        this.cancelBtn.textContent = "Cerrar";
        this.cancelBtn.onclick = () => this.remove();
    }
    remove() { this.container.remove(); }
}

// ---------------------------------------------------------------------------
// Hooks de Fetch
// ---------------------------------------------------------------------------
class Hooks {
    static BEFORE = [
        {
            id: "no-analytics",
            endpoint: /^\/v2\/events$/,
            func: Hooks.noAnalytics,
            cond: () => GM_config.get("no_analytics"),
        },
    ];
    static AFTER = [
        {
            id: "make-pro",
            endpoint: /^\/v2\/me$/,
            func: Hooks.makePro,
        },
        {
            id: "force-dark",
            endpoint: /^\/v2\/user-preferences\/me$/,
            func: Hooks.forceDark,
            cond: () => GM_config.get("force_dark"),
        },
        {
            id: "no-ui-ads",
            endpoint: /^\/v2\/a-d-s$/,
            func: Hooks.noUiAds,
            cond: () => GM_config.get("clean_ui"),
        },
        {
            id: "intercept-download",
            endpoint: /^\/v2\/download\/?$/,
            func: Hooks.interceptDownload,
            cond: () => GM_config.get("clear_pdf").toString() !== ClearMethods.NONE,
        },
        {
            id: "folder-download",
            endpoint: /^\/v2\/group-downloads\/uploads/,
            func: Hooks.folderDownload,
            cond: () => GM_config.get("folder_download"),
        },
    ];

    static noAnalytics(_input, init) {
        if (init) {
            Misc.log("Eliminando eventos", Log.INFO);
            init.body = JSON.stringify({ events: [] });
        }
    }

    static makePro(res) {
        if (res.ok) {
            res.json = () =>
                res
                    .clone()
                    .json()
                    .then((d) => ({
                        ...d,
                        isPro: true,
                        subscriptionId: "prod_OiP9d4lmwvm0Ba",
                        subscriptionTier: "tier_3",
                        verifiedSubscriptionTier: true,
                    }));
        }
    }

    static forceDark(res) {
        if (res.ok) {
            res.json = () =>
                res
                    .clone()
                    .json()
                    .then((d) => ({
                        ...d,
                        item: {
                            theme: {
                                id: "wuolah-theme-dark",
                                properties: {
                                    colorSchemeAlias: "wuolah-color-scheme-dark",
                                    previewUrl: "https://cdn.wuolahservices.com/features/themes/default/preview.png",
                                },
                            },
                        },
                    }));
        }
    }

    static noUiAds(res) {
        if (res.ok) res.json = async () => ({ items: [] });
    }

    // Intercepta el nuevo flujo de descarga directa firmada de Wuolah
    static interceptDownload(res) {
        if (!res.ok) return;
        const origJson = res.json.bind(res);
        res.json = async () => {
            const data = await origJson();
            const dlUrl = data && typeof data.url === "string" ? data.url : "";
            if (!dlUrl || !/^https?:\/\//i.test(dlUrl)) return data;

            const filename = Misc.extractFilenameFromUrl(dlUrl);
            const looksLikePdf =
                /\.pdf(\?|$)/i.test(dlUrl) ||
                (filename && filename.toLowerCase().endsWith(".pdf"));
            if (!looksLikePdf) {
                Misc.log(`Descarga no-PDF ignorada: ${dlUrl}`, Log.DEBUG);
                return data;
            }

            Misc.log(`Interceptado /v2/download -> ${filename || dlUrl}`, Log.INFO);
            Misc.toast(`Descargando y limpiando ${filename || "PDF"}…`, "info", 5000);

            try {
                const rawBytes = await Misc.downloadBytesWithFallback(dlUrl);
                if (!Misc.isPdf(rawBytes)) {
                    Misc.log("Sin cabecera %PDF-, usando URL original", Log.DEBUG);
                    return data;
                }
                const cleanedBytes = await handlePDF(rawBytes);
                const finalName = filename || (await Misc.extractPDFName(cleanedBytes));
                const outBlob = new Blob([cleanedBytes], { type: "application/pdf" });
                openBlob(outBlob, finalName, 25000);
                // Bloquea la descarga paralela del PDF con publicidad
                return { ...data, url: "javascript:void(0)" };
            } catch (e) {
                Misc.log(`Error en interceptDownload (${e}); usando descarga original`, Log.ERROR);
                Misc.toast("Error limpiando; bajando original", "error");
                return data;
            }
        };
    }

    static folderDownload(res) {
        const zip = new JSZip();
        const id = parseInt(res.url.substring(res.url.lastIndexOf("/") + 1), 10);
        const progress = new ProgressUI(`Descargando carpeta ${id}`);
        progress.setStatus("Obteniendo información de la carpeta…");
        if (isNaN(id)) {
            progress.setError("Error: no se pudo obtener el ID de la carpeta");
            return;
        }
        Api.uploadInfo(id)
            .then((info) => {
                const folderName = Misc.sanitizeFilename(info?.name || id.toString()) || id.toString();
                progress.setStatus("Listando documentos…");
                Api.folder(id).then(async (docs) => {
                    progress.setTotal(docs.length);
                    progress.setProgress(0, docs.length);
                    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
                    const getCaptchaCounter = async () => {
                        try {
                            const me = await Api.me();
                            return typeof me.captchaCounter === "number" ? me.captchaCounter : null;
                        } catch { return null; }
                    };
                    const waitForCaptchaCounterPositive = async () => {
                        let lastShown = null;
                        while (!progress.isCancelled()) {
                            const current = await getCaptchaCounter();
                            if (current !== null && current !== lastShown) {
                                lastShown = current;
                                progress.setError(
                                    `Esperando captcha…\nDescargas disponibles: ${current}\n` +
                                        "Cuando completes el captcha en Wuolah, el script seguirá automáticamente."
                                );
                            }
                            if (current !== null && current > 0) return true;
                            await sleep(1000);
                        }
                        return false;
                    };

                    let captchaExplained = false;
                    let isPaused = false;
                    let availableTokens = await getCaptchaCounter();
                    let pausePromise = null;
                    let pauseResolver = null;
                    let completed = 0;
                    let failed = false;
                    let fatalError = null;

                    if (availableTokens !== null && docs.length > availableTokens) {
                        alert(
                            `Aviso: esta carpeta tiene ${docs.length} archivos, pero solo puedes descargar ${availableTokens} antes del captcha.`
                        );
                    }

                    const setStatusSafe = (t) => {
                        if (!isPaused && !failed && !progress.isCancelled()) progress.setStatus(t);
                    };
                    const refreshTokens = async () => {
                        availableTokens = await getCaptchaCounter();
                        return availableTokens;
                    };
                    const triggerPause = async (docName) => {
                        if (isPaused) return pausePromise || true;
                        isPaused = true;
                        pausePromise = new Promise((r) => { pauseResolver = r; });
                        await refreshTokens();
                        if (!captchaExplained) {
                            const ok = confirm(
                                `Pausa por captcha${docName ? ` (${docName})` : ""}.\n` +
                                    "Descarga un archivo suelto, resuélvelo y el script seguirá."
                            );
                            if (!ok) {
                                isPaused = false;
                                pauseResolver?.(false);
                                return false;
                            }
                            captchaExplained = true;
                        }
                        progress.setError(`Esperando captcha${docName ? `: ${docName}` : ""}…`);
                        const resumed = await waitForCaptchaCounterPositive();
                        await refreshTokens();
                        isPaused = false;
                        pauseResolver?.(resumed);
                        return resumed;
                    };

                    let nextDocIndex = 0;
                    const workers = Array.from({ length: Math.max(1, Math.min(4, docs.length)) }, async () => {
                        while (nextDocIndex < docs.length && !progress.isCancelled() && !failed) {
                            const myIndex = nextDocIndex++;
                            if (myIndex >= docs.length) break;
                            const doc = docs[myIndex];
                            let success = false;
                            while (!success && !failed && !progress.isCancelled()) {
                                if (isPaused && !(await (pausePromise || true))) return;
                                if (availableTokens !== null && availableTokens <= 0) {
                                    if (!(await triggerPause())) return;
                                    continue;
                                }
                                if (availableTokens !== null) availableTokens--;
                                try {
                                    setStatusSafe(`Descargando ${completed + 1}/${docs.length}: ${doc.name}`);
                                    const dl = await Api.docUrlResult(doc.id);
                                    if (dl.url !== null) {
                                        let bytes = await Api.docData(dl.url);
                                        if (doc.fileType === "application/pdf" || Misc.isPdf(bytes)) {
                                            setStatusSafe(`Limpiando PDF (${completed + 1}/${docs.length}): ${doc.name}`);
                                            bytes = await handlePDF(bytes);
                                        }
                                        zip.file(doc.name, bytes, { binary: true });
                                        completed++;
                                        progress.setProgress(completed, docs.length);
                                        setStatusSafe(`Completado ${completed}/${docs.length}`);
                                        success = true;
                                    } else {
                                        if (availableTokens !== null) availableTokens++;
                                        if (dl.status === 429 && dl.code === "FI008") {
                                            if (!(await triggerPause(doc.name))) return;
                                        } else {
                                            throw new Error(`download failed (status ${dl.status}${dl.code ? `, ${dl.code}` : ""})`);
                                        }
                                    }
                                } catch (e) {
                                    failed = true;
                                    fatalError = e instanceof Error ? e.message : String(e);
                                    return;
                                }
                            }
                        }
                    });

                    await Promise.all(workers);
                    if (!failed && !progress.isCancelled()) {
                        progress.setStatus("Generando ZIP…");
                        try {
                            const zipBlob = await zip.generateAsync({ type: "blob" });
                            openBlob(zipBlob, `${folderName}.zip`, 60000);
                            progress.done(`ZIP listo: ${folderName}.zip`);
                            setTimeout(() => progress.remove(), 5000);
                        } catch (err) {
                            Misc.log(err, Log.ERROR);
                            progress.setError("Error generando el ZIP");
                        }
                    } else if (progress.isCancelled()) {
                        progress.setError("Descarga cancelada por el usuario");
                    } else {
                        progress.setError(`Descarga interrumpida${fatalError ? `\n${fatalError}` : ""}`);
                    }
                });
            })
            .catch((err) => {
                Misc.log(`Error al obtener info de la carpeta: ${err}`, Log.ERROR);
                progress.setError("Error obteniendo la información de la carpeta");
            });
    }
}

class FetchWrapper {
    constructor() {
        this.debug = false;
        this.before = [];
        this.after = [];
    }
    addHooks(h) {
        if (h.before !== undefined) this.before = h.before;
        if (h.after !== undefined) this.after = h.after;
    }
    async entrypoint(input, init) {
        this.beforeHandler(input, init);
        const res = await origFetch(input, init);
        this.afterHandler(res);
        return res;
    }
    setDebug(debug) { this.debug = debug; }
    beforeHandler(input, init) {
        const path = Misc.getPath(Misc.getInputUrl(input));
        const h = this.before.find((item) => this._finder(item, path));
        if (h !== undefined) {
            if (this.debug) console.log(`${h.id} PRE`, { input, init });
            h.func(input, init);
            if (this.debug) console.log(`${h.id} POST`, { input, init });
        }
    }
    afterHandler(res) {
        const path = Misc.getPath(res.url);
        const h = this.after.find((item) => this._finder(item, path));
        if (h !== undefined) {
            if (this.debug) console.log(`${h.id} PRE`, { res });
            h.func(res);
            if (this.debug) console.log(`${h.id} POST`, { res });
        }
    }
    _finder(item, path) {
        return item.endpoint.test(path) && (item.cond === undefined ? true : item.cond());
    }
}

// ---------------------------------------------------------------------------
// Respaldo: interceptor de descargas Blob (duck-typed para Chromium/Brave)
// ---------------------------------------------------------------------------
const objectURLWrapper = (obj) => {
    const isBlobLike =
        obj &&
        typeof obj.arrayBuffer === "function" &&
        typeof obj.size === "number" &&
        obj.size >= 256 &&
        (obj.type === "application/octet-stream" || obj.type === "application/pdf" || obj.type === "");

    if (!isBlobLike) {
        return origcreateObjectURL(obj);
    }

    obj.arrayBuffer()
        .then(async (buf) => {
            const bytes = new Uint8Array(buf);
            if (!Misc.isPdf(bytes)) {
                openBlob(obj);
                return;
            }
            const titlePromise = Misc.extractPDFName(bytes);
            Misc.log("Limpiando documento (Blob)...", Log.INFO);
            const cleanedBytes = await handlePDF(bytes);
            const outBlob = new Blob([cleanedBytes], { type: "application/pdf" });
            openBlob(outBlob, await titlePromise, 20000);
        })
        .catch((err) => {
            Misc.log(`Error procesando Blob PDF, entregando original: ${err}`, Log.ERROR);
            openBlob(obj);
        });

    return "javascript:void(0)";
};

// ---------------------------------------------------------------------------
// Arranque y configuración
// ---------------------------------------------------------------------------
Misc.log("STARTING Smart Hybrid v2", Log.INFO);
const fetchWrapper = new FetchWrapper();
fetchWrapper.addHooks({ before: Hooks.BEFORE, after: Hooks.AFTER });

GM_config.init({
    id: "wuolahextra",
    fields: {
        debug: {
            type: "checkbox",
            label: "Modo debugging",
            default: false,
        },
        clear_pdf: {
            type: "select",
            label: "Método de limpieza de PDF",
            options: Object.values(ClearMethods),
            default: ClearMethods.HYBRID,
        },
        remove_cover: {
            type: "checkbox",
            label: "Quitar portada de Wuolah (pág. 1) en modo hybrid/smart",
            default: false,
        },
        show_toast: {
            type: "checkbox",
            label: "Mostrar aviso rápido al limpiar un PDF",
            default: true,
        },
        clean_ui: {
            type: "checkbox",
            label: "Limpia distracciones en la interfaz",
            default: true,
        },
        no_analytics: {
            type: "checkbox",
            label: "Desactivar analíticas",
            default: true,
        },
        force_dark: {
            type: "checkbox",
            label: "Forzar modo oscuro",
            default: false,
        },
        folder_download: {
            type: "checkbox",
            label: "[EXPERIMENTAL] Descargar carpeta",
            title: "¡Esta función aún está en desarrollo!",
            default: false,
        },
    },
    events: {
        init: () => {
            if (GM_config.get("debug")) {
                fetchWrapper.setDebug(true);
                try {
                    const ui = new CaptchaCounterDebugUI();
                    ui.start(3000);
                } catch {}
            }
            const clearMethod = GM_config.get("clear_pdf").toString();
            if (clearMethod !== ClearMethods.NONE) {
                unsafeWindow.URL.createObjectURL = objectURLWrapper;
            }
            if (
                clearMethod === ClearMethods.HYBRID ||
                clearMethod === ClearMethods.GULAG ||
                clearMethod === ClearMethods.GULAG_NAIVE
            ) {
                void Misc.ensureGulag();
            }
        },
        save: () => {
            if (confirm("Los cambios se han guardado, ¿quieres refrescar la página para aplicar los cambios?")) {
                window.location.reload();
            }
        },
    },
});

unsafeWindow.fetch = (...args) => fetchWrapper.entrypoint(...args);
GM.registerMenuCommand("Config", () => GM_config.open());
