import Anthropic from "./vendor/anthropic.js";
import * as C from "./core.js?v=17";

const DEMO = new URLSearchParams(location.search).get("demo"); // "1" = sample data, "free" = test image with the free engine
const LS = "price-scanner-v1";
const S = Object.assign(
  { key: "", mode: "free", model: C.DEFAULT_MODEL, pc: "", spent: 0, history: [], cache: {}, picks: {}, seenIntro: false },
  safeParse(localStorage.getItem(LS))
);
if (!C.MODELS[S.model]) S.model = C.DEFAULT_MODEL;
if (!S.picks) S.picks = {};
function safeParse(s) { try { return JSON.parse(s) || {}; } catch { return {}; } }
function save() {
  const keys = Object.keys(S.cache);
  if (keys.length > 300) keys.sort((a, b) => S.cache[a].at - S.cache[b].at).slice(0, keys.length - 300).forEach((k) => delete S.cache[k]);
  S.history = S.history.slice(0, 60);
  localStorage.setItem(LS, JSON.stringify(S));
}

const $ = (s) => document.querySelector(s);
const video = $("#cam");
const ov = $("#ov");
const statusEl = $("#status");
const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

// ---------- Claude ----------
let _client = null, _clientKey = "";
function client() {
  if (!_client || _clientKey !== S.key) {
    _client = new Anthropic({ apiKey: S.key, dangerouslyAllowBrowser: true, maxRetries: 1, timeout: 90000 });
    _clientKey = S.key;
  }
  return _client;
}

async function callClaude(params) {
  const m = C.MODELS[S.model];
  const p = { ...params, model: S.model };
  if (m.fallbacks) { p.betas = ["server-side-fallback-2026-07-01"]; p.fallbacks = "default"; }
  let res;
  try {
    res = await client().beta.messages.create(p);
  } catch (e) {
    if (e && e.status === 400 && p.fallbacks && /fallback/i.test(String(e.message))) {
      delete p.fallbacks; delete p.betas;
      res = await client().beta.messages.create(p);
    } else throw e;
  }
  S.spent += C.costOf(res.usage, res.model in C.MODELS ? res.model : S.model);
  save();
  return res;
}

async function identify(b64, w, h) {
  if (DEMO && DEMO !== "free") return demoIdentify(w, h);
  const params = {
    max_tokens: 4000,
    system: C.ID_SYSTEM,
    output_config: { effort: "low", format: { type: "json_schema", schema: C.ID_SCHEMA } },
    messages: [{
      role: "user",
      content: [
        { type: "image", source: { type: "base64", media_type: "image/jpeg", data: b64 } },
        { type: "text", text: `This frame is ${w} x ${h} pixels. List the collectibles in it.` },
      ],
    }],
  };
  for (let attempt = 0; attempt < 2; attempt++) {
    const res = await callClaude(params);
    if (res.stop_reason === "refusal") return [];
    if (res.stop_reason === "schema_enforcement_failed") continue;
    const j = C.extractJson(C.textOf(res));
    return (j && Array.isArray(j.items) ? j.items : []).slice(0, 4);
  }
  return [];
}

const inflight = new Map();
function priceFor(item, fresh) {
  const key = C.cacheKey(item);
  const hit = S.cache[key];
  if (!fresh && !DEMO && hit && hit.p && hit.p.sold && Date.now() - hit.at < 12 * 3600e3) return Promise.resolve(hit.p);
  if (inflight.has(key)) return inflight.get(key);
  const job = lookupPrice(item).then((p) => {
    if (p && p.prices.length) { S.cache[key] = { at: Date.now(), p }; save(); }
    return p;
  }).finally(() => inflight.delete(key));
  inflight.set(key, job);
  return job;
}

async function lookupPrice(item) {
  if (DEMO && DEMO !== "free") return demoPrice(item);
  const q = C.priceQuery(item);
  if (S.pc) {
    try {
      const r = await fetch("https://www.pricecharting.com/api/product?t=" + encodeURIComponent(S.pc) + "&q=" + encodeURIComponent(q));
      const p = C.fromPriceChartingApi(await r.json(), item);
      if (p && p.prices.length) return p;
    } catch { /* fall through to Claude */ }
  }
  if (!S.key) return null;
  const tools = [{
    type: "web_fetch_20260318", name: "web_fetch", max_uses: 6, max_content_tokens: 12000,
    allowed_domains: ["pricecharting.com", "sportscardspro.com", "ebay.com"],
  }];
  let messages = [{ role: "user", content: C.pricePrompt(item) }];
  let res;
  for (let i = 0; i < 4; i++) {
    res = await callClaude({ max_tokens: 8000, system: C.PRICE_SYSTEM, output_config: { effort: "low" }, tools, messages });
    if (res.stop_reason === "pause_turn") { messages = [...messages, { role: "assistant", content: res.content }]; continue; }
    break;
  }
  if (!res || res.stop_reason === "refusal") return null;
  return C.cleanPrice(C.extractJson(C.textOf(res)));
}

// ---------- Camera and motion ----------
const tiny = document.createElement("canvas");
tiny.width = 48; tiny.height = 36;
const tctx = tiny.getContext("2d", { willReadFrequently: true });
const big = document.createElement("canvas");
let prevThumb = null, scanThumb = null, steadyMs = 0, staleMs = 0, busy = false, lastScanAt = 0;
let shown = null; // { items, img, vid }
const MOTION_T = 4, SCENE_T = 10, TICK = 150;

function thumb() {
  tctx.drawImage(video, 0, 0, 48, 36);
  const d = tctx.getImageData(0, 0, 48, 36).data;
  const g = new Uint8Array(48 * 36);
  for (let i = 0; i < g.length; i++) g[i] = (d[i * 4] * 0.3 + d[i * 4 + 1] * 0.59 + d[i * 4 + 2] * 0.11) | 0;
  return g;
}

async function startCamera() {
  $("#camOff").hidden = true;
  try {
    let stream;
    if (DEMO) stream = DEMO === "free" ? freeDemoStream() : demoStream();
    else stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: { ideal: "environment" }, width: { ideal: 1920 }, height: { ideal: 1080 } } });
    if (!DEMO) {
      // Ask for steady autofocus where the phone lets a web app choose it.
      const tr = stream.getVideoTracks()[0];
      const caps = tr && tr.getCapabilities ? tr.getCapabilities() : {};
      if (caps.focusMode && caps.focusMode.includes("continuous")) tr.applyConstraints({ advanced: [{ focusMode: "continuous" }] }).catch(() => {});
    }
    video.srcObject = stream;
    await video.play();
  } catch (e) {
    $("#camOff").hidden = false;
    $("#camMsg").textContent = e && e.name === "NotAllowedError"
      ? "Camera access is off for this app. Allow the camera for this site, then tap Turn on camera."
      : "The camera didn't start. Tap Turn on camera to try again.";
  }
}

function sheetOpen() { return !!document.querySelector(".sheet:not([hidden])"); }

const useClaude = () => (DEMO ? DEMO !== "free" : S.mode === "claude" && !!S.key);
let freeMod = null;
function free() { if (!freeMod) freeMod = import("./free.js?v=17"); return freeMod; }
const bcCanvas = document.createElement("canvas");
let bcBusy = false, lastBc = 0, bcFails = 0, lookingSince = Date.now();

function grab(canvas, maxEdge) {
  const vw = video.videoWidth, vh = video.videoHeight;
  const s = Math.min(1, maxEdge / Math.max(vw, vh));
  const w = Math.round(vw * s), h = Math.round(vh * s);
  canvas.width = w; canvas.height = h;
  const g = canvas.getContext("2d", { willReadFrequently: true });
  g.drawImage(video, 0, 0, w, h);
  return { w, h, vw, vh, g };
}

function tick() {
  if (!video.videoWidth || document.hidden) return;
  const cur = thumb();
  const motion = C.frameDiff(cur, prevThumb);
  prevThumb = cur;
  steadyMs = motion < MOTION_T ? steadyMs + TICK : 0;
  const scene = C.frameDiff(cur, scanThumb);
  const now = Date.now();

  if (shown) {
    if (scene > SCENE_T) { staleMs += TICK; if (staleMs > 450) clearOverlays(); }
    else staleMs = 0;
    ov.classList.toggle("dim", motion >= MOTION_T);
  }
  if (sheetOpen()) return;

  if (!useClaude()) {
    // Barcode stripes look like motion to the steadiness check, so read barcodes all the time.
    if (!bcBusy && now - lastBc > 300) runBarcode();
    const hasCard = shown && shown.items.some((i) => i.kind !== "video_game");
    if (!busy && steadyMs >= 600 && (scene > SCENE_T || (!hasCard && now - lastScanAt > 3000))) { runOcr(); return; }
    if (!shown && !busy) setStatus(now - lookingSince > 6000 ? "For a barcode: hold the phone about 6 inches away, barcode in the middle, until the lines look sharp" : steadyMs < 600 ? "Hold steady…" : "Point at a card, or the barcode on a game");
    return;
  }
  if (busy) return;
  if (scene > SCENE_T && steadyMs >= 650 && now - lastScanAt > 2000) { scan(); return; }
  if (!shown) setStatus(steadyMs < 650 && scene > SCENE_T ? "Hold steady…" : "Point at a game or card");
  else setStatus("");
}

async function runBarcode() {
  bcBusy = true; lastBc = Date.now();
  try {
    const f = await free();
    // Read at full detail, then place the box in the same 1280-wide frame the card reader uses.
    const fr = grab(bcCanvas, 1920);
    const bc = await f.findBarcode(fr.g.getImageData(0, 0, fr.w, fr.h));
    bcFails = 0;
    if (bc && DEMO) $("#dbg").textContent = "bc pass " + bc.pass + " " + JSON.stringify(bc.box) + " frame " + fr.w + "x" + fr.h;
    if (bc && !(shown && shown.items.some((i) => i.upc === bc.code))) {
      const s = Math.min(1, 1280 / Math.max(fr.vw, fr.vh));
      const w = Math.round(fr.vw * s), h = Math.round(fr.vh * s), k = w / fr.w;
      bc.box = { x: bc.box.x * k, y: bc.box.y * k, w: bc.box.w * k, h: bc.box.h * k };
      scanThumb = thumb();
      showItems([f.gameItem(bc)], { w, h, vw: fr.vw, vh: fr.vh }, true);
    }
  } catch (e) {
    console.warn("barcode", e);
    if (++bcFails === 3) toast("The barcode reader didn't start. Check your internet, then close and reopen the app.");
  } finally { bcBusy = false; }
}

async function runOcr() {
  busy = true; lastScanAt = Date.now();
  const st = thumb();
  if (!shown) setStatus("Reading…", true);
  try {
    const f = await free();
    const fr = grab(big, 1280);
    const { text, lines } = await f.readText(big);
    if (DEMO) $("#dbg").textContent = "ocr text: " + text.replace(/\s+/g, " ").slice(0, 300);
    const found = text.trim() ? await f.identifyCards(text, lines) : [];
    if (DEMO) $("#dbg").textContent = "ocr: " + text.replace(/\s+/g, " ").slice(0, 300) + " => " + (found.map((i) => i.name).join(", ") || "none");
    if (found.length) { scanThumb = st; showItems(found, fr, true); }
    else { scanThumb = st; if (!shown) setStatus("No card found yet. Get closer so the name and number fill more of the screen."); }
  } catch (e) {
    console.warn("ocr", e);
    if (DEMO) $("#dbg").textContent = "ocr error: " + (e && (e.stack || e.message) || e);
    toast(/fetch|network|load/i.test(String(e && e.message)) ? "The text reader needs internet the first time it starts." : "The text reader hit a problem. Trying again.");
  } finally { busy = false; }
}

function showItems(items, fr, isFree) {
  const fresh = items;
  // In free mode a barcode (game) and a card can both be on screen: keep the other kind.
  const keep = isFree && shown && shown.img.w === fr.w ? shown.items.filter((i) => i.free && (i.kind === "video_game") !== (items[0].kind === "video_game")) : [];
  fresh.forEach((it) => {
    it.id = Math.random().toString(36).slice(2); it.at = Date.now(); it.free = !!isFree;
    const pick = S.picks[C.cacheKey(it)];
    if (pick && it.price && it.price.prices.some((x) => x.label === pick)) { it.price.main_label = pick; it.picked = true; it.variant = pick; it.variant_sure = true; it.check_tip = ""; }
  });
  shown = { items: [...keep, ...fresh], img: { w: fr.w, h: fr.h }, vid: { w: fr.vw, h: fr.vh } };
  staleMs = 0;
  renderOverlays();
  setStatus("");
  fresh.forEach((it) => {
    if (it.free) { addHistory(it); return; }
    it.loading = true;
    priceFor(it).then((p) => { it.price = p; }).catch((e) => { it.error = C.friendlyError(e); })
      .finally(() => { it.loading = false; updateTag(it); addHistory(it); });
  });
}

async function scan() {
  if (busy || !video.videoWidth) return;
  busy = true; lastScanAt = Date.now();
  setStatus("Looking…", true);
  const fr = grab(big, 1024);
  const b64 = big.toDataURL("image/jpeg", 0.8).split(",")[1];
  scanThumb = thumb();
  let items;
  try {
    items = await identify(b64, fr.w, fr.h);
  } catch (e) {
    busy = false;
    toast(C.friendlyError(e));
    if (e && (e.status === 401 || e.status === 403)) openSheet("#settings");
    if (e && e.status === 429) lastScanAt = Date.now() + 8000;
    scanThumb = null;
    return;
  }
  busy = false;
  if (!items.length) { clearOverlays(); setStatus("No game or card found. Move closer."); return; }
  showItems(items, fr, false);
}

// ---------- Overlays ----------
function clearOverlays() { lookingSince = Date.now(); shown = null; ov.innerHTML = ""; ov.classList.remove("dim"); }

function renderOverlays() {
  ov.innerHTML = "";
  if (!shown) return;
  const view = { w: ov.clientWidth, h: ov.clientHeight };
  const placed = [];
  shown.items.forEach((it) => {
    let r = C.mapBox(it.box || { x: 0, y: 0, w: 0, h: 0 }, shown.img, shown.vid, view);
    if (r.w < 20 || r.h < 20) r = { x: view.w * 0.2, y: view.h * 0.35, w: view.w * 0.6, h: view.h * 0.3 };
    const boxEl = document.createElement("div");
    boxEl.className = "box";
    Object.assign(boxEl.style, { left: r.x + "px", top: r.y + "px", width: r.w + "px", height: r.h + "px" });
    const tag = document.createElement("button");
    tag.className = "tag";
    tag.id = "tag-" + it.id;
    tag.addEventListener("click", () => openDetail(it));
    ov.append(boxEl, tag);
    updateTag(it);
    const th = tag.offsetHeight || 64, tw = tag.offsetWidth || 200;
    let top = r.y - th - 8;
    if (top < 70) top = Math.min(r.y + r.h + 8, view.h - th - 120);
    const left = Math.max(8, Math.min(view.w - tw - 8, r.x + r.w / 2 - tw / 2));
    top = Math.max(70, top);
    // Keep tags from covering each other.
    for (let n = 0; n < 6; n++) {
      const hit = placed.find((q) => left < q.l + q.w + 6 && left + tw + 6 > q.l && top < q.t + q.h + 6 && top + th + 6 > q.t);
      if (!hit) break;
      top = hit.t + hit.h + 8;
    }
    placed.push({ l: left, t: top, w: tw, h: th });
    Object.assign(tag.style, { left: left + "px", top: top + "px" });
  });
}

function priceLine(it) {
  if (it.loading) return `<span class="spin"></span> Checking eBay sold…`;
  if (it.error) return `<span class="muted">${esc(it.error)}</span>`;
  if (it.linkOnly) return `<span class="pl2">Tap for eBay sold prices →</span>`;
  const mp = C.mainPrice(it.price);
  if (!mp) return `<span class="muted">No price found. Tap for eBay</span>`;
  const ps = it.price.prices;
  if (ps.length > 1 && !it.picked && !mp.fromSales) {
    const lo = Math.min(...ps.map((x) => x.usd)), hi = Math.max(...ps.map((x) => x.usd));
    return `<b class="price">${C.money(lo)}–${C.money(hi)}</b> <span class="warn">tap to pick version</span>`;
  }
  if (it.free) return `<b class="price">${C.money(mp.usd)}</b> <span class="muted">${esc(mp.label)}</span>`;
  const unsure = it.price.match !== "exact" ? ` <span class="warn">· close match</span>` : "";
  return `<b class="price">${C.money(mp.usd)}</b> <span class="muted">${esc(mp.label)}</span>${unsure}`;
}

function updateTag(it) {
  const tag = document.getElementById("tag-" + it.id);
  if (!tag) return;
  const low = it.confidence === "low" ? `<span class="warn">?</span> ` : "";
  const v = it.variant && it.variant.toLowerCase() !== "standard" ? it.variant : "";
  const vs = it.variant_sure === false ? ` <span class="warn">· check version</span>` : "";
  tag.innerHTML = `<span class="name">${low}${esc(it.name)}</span><span class="det">${esc([it.details, v].filter(Boolean).join(" · "))}${vs}</span><span class="pl">${priceLine(it)}</span>`;
}

// ---------- Sheets ----------
function openSheet(sel) { document.querySelectorAll(".sheet").forEach((s) => (s.hidden = true)); $(sel).hidden = false; }
function closeSheets() { document.querySelectorAll(".sheet").forEach((s) => (s.hidden = true)); }
document.querySelectorAll("[data-close]").forEach((b) => b.addEventListener("click", closeSheets));

const COND = { loose: "Loose (no case)", complete_in_box: "Complete in box", sealed: "Sealed", raw_card: "Ungraded card", graded_card: "Graded card", unknown: "" };

function openDetail(it) {
  const p = it.price;
  const q = C.priceQuery(it);
  const mp = C.mainPrice(p);
  const soldRow = p && p.sold && p.sold.n
    ? `<div class="row${mp && mp.fromSales ? " hi" : ""}"><span>Sold median (${p.sold.n} matching sale${p.sold.n === 1 ? "" : "s"})</span><b>${C.money(p.sold.median)}</b></div>`
    : "";
  const matchNote = p && p.match && p.match !== "exact"
    ? `<p class="tip">${p.match === "none" ? "No exact match found." : "Close match, not exact."}${p.match_reason ? " " + esc(p.match_reason) : ""} Check the eBay sold listings before you rely on this price.</p>`
    : "";
  const rows = p && (p.prices.length || soldRow)
    ? matchNote + soldRow + (it.free && p.prices.length > 1 ? `<h3>${p.pickVersion ? "These versions sell for different prices. Which is yours? Tap it." : "Which version is yours? Tap it."}</h3>` : "") + p.prices.map((x) => `<button class="row pick${mp && !mp.fromSales && x.label === mp.label && (it.picked || p.prices.length === 1 || !it.free) ? " hi" : ""}" data-label="${esc(x.label)}"><span>${esc(x.label)}${it.free ? "" : ` <span class="muted small">PriceCharting</span>`}</span><b>${C.money(x.usd)}</b></button>`).join("")
    : `<p class="muted">${it.loading ? "Still checking prices…" : esc((p && p.note) || it.error || "No price found yet. eBay's sold listings show what it went for.")}</p>`;
  const sales = p && p.recent_sales.length
    ? `<h3>Sold listings checked (${p.sold ? p.sold.n : 0} of ${p.recent_sales.length} match this exact item)</h3>` + p.recent_sales.map((s) => `<div class="sale${s.matches ? "" : " no"}"><span>${s.matches ? "✓" : "✗"} ${esc(s.date)}</span><span class="st">${esc(s.title)}${!s.matches && s.why_not ? `<br><span class="why">${esc(s.why_not)}</span>` : ""}</span><b>${C.money(s.usd)}</b></div>`).join("")
    : "";
  const others = p && p.other_variants && p.other_variants.length
    ? `<h3>Other versions</h3>` + p.other_variants.map((o) => {
        const inner = `<span>${esc(o.name)}</span><b>${o.usd ? C.money(o.usd) : "–"}</b>`;
        return o.url ? `<a class="row ov" href="${esc(o.url)}" target="_blank" rel="noopener">${inner}</a>` : `<div class="row ov">${inner}</div>`;
      }).join("")
    : "";
  const src = p && p.source
    ? (it.free
      ? `<p class="muted small">From ${esc(p.source)}${p.matched ? ": " + esc(p.matched) : ""}. This is what the card sells for on TCGplayer, not a check of eBay sold listings.${p.note ? " " + esc(p.note) : ""}</p>`
      : `<p class="muted small">From ${esc(p.source)}${p.matched ? ": " + esc(p.matched) : ""}. The sold median uses only listings checked as the same title, version and condition. PriceCharting prices are built from eBay sold listings.${p.note ? " " + esc(p.note) : ""}</p>`)
    : (p && p.note ? `<p class="muted small">${esc(p.note)}</p>` : "");
  $("#detailBody").innerHTML = `
    <h2>${esc(it.name)}</h2>
    <p class="muted">${esc([it.details, COND[it.condition]].filter(Boolean).join(" · "))}${it.confidence === "low" ? ` · <span class="warn">not sure it read this right</span>` : ""}</p>
    ${it.variant ? `<div class="row"><span>Version</span><span>${esc(it.variant)}${it.variant_sure === false ? ` <span class="warn">(not confirmed)</span>` : ""}</span></div>` : ""}
    ${it.variant_sure === false && it.check_tip ? `<p class="tip">To tell the version: ${esc(it.check_tip)}</p>` : ""}
    ${rows}${sales}${others}${src}
    <a class="btn primary" href="${esc(C.ebaySoldUrl(q))}" target="_blank" rel="noopener">See eBay sold listings</a>
    ${p && p.url ? `<a class="btn" href="${esc(p.url)}" target="_blank" rel="noopener">Open ${esc(it.linkOnly ? "PriceCharting" : (p.source || "source").replace(/ \(via.*\)$/, "").replace(/^TCGplayer market price/, "Scryfall"))} page</a>` : ""}
    ${!it.free && (S.key || S.pc || DEMO) ? `<button class="btn" id="again">Look up price again</button>` : ""}`;
  document.querySelectorAll("#detailBody .pick").forEach((b) => b.addEventListener("click", () => {
    if (!it.price || it.price.prices.length < 2) return;
    it.price.main_label = b.dataset.label; it.picked = true;
    it.variant = b.dataset.label; it.variant_sure = true; it.check_tip = "";
    if (!/normal|cheapest/i.test(b.dataset.label) && !it.search_query.toLowerCase().includes(b.dataset.label.toLowerCase())) it.search_query += " " + b.dataset.label;
    S.picks[C.cacheKey(it)] = b.dataset.label;
    addHistory(it); updateTag(it); openDetail(it);
  }));
  const again = $("#again");
  if (again) again.addEventListener("click", () => {
    it.loading = true; it.error = ""; updateTag(it); openDetail(it);
    priceFor(it, true).then((np) => { it.price = np; }).catch((e) => { it.error = C.friendlyError(e); })
      .finally(() => { it.loading = false; updateTag(it); addHistory(it); if (!$("#detail").hidden) openDetail(it); });
  });
  openSheet("#detail");
}

function addHistory(it) {
  const entry = { id: it.id, at: it.at || Date.now(), kind: it.kind, name: it.name, details: it.details, variant: it.variant || "", variant_sure: it.variant_sure, check_tip: it.check_tip || "", condition: it.condition, search_query: it.search_query, confidence: it.confidence, price: it.price || null, free: !!it.free, linkOnly: !!it.linkOnly, upc: it.upc || "", picked: !!it.picked };
  S.history = [entry, ...S.history.filter((h) => h.id !== it.id)];
  save();
  if (!$("#history").hidden) renderHistory();
}

function renderHistory() {
  $("#histList").innerHTML = S.history.length
    ? S.history.map((h, i) => {
        const mp = C.mainPrice(h.price);
        return `<button class="hrow" data-i="${i}"><span><b>${esc(h.name)}</b><br><span class="muted small">${esc([h.details, h.variant && h.variant.toLowerCase() !== "standard" ? h.variant : ""].filter(Boolean).join(" · "))}</span></span><span class="hp">${mp ? C.money(mp.usd) : "–"}</span></button>`;
      }).join("")
    : `<p class="muted">Items you scan show up here.</p>`;
  document.querySelectorAll(".hrow").forEach((b) => b.addEventListener("click", () => openDetail({ ...S.history[+b.dataset.i] })));
}

$("#histBtn").addEventListener("click", () => { renderHistory(); openSheet("#history"); });
$("#searchForm").addEventListener("submit", (e) => {
  e.preventDefault();
  const q = $("#searchIn").value.trim();
  if (!q) return;
  const it = { id: Math.random().toString(36).slice(2), at: Date.now(), kind: "other", name: q, details: "", condition: "unknown", search_query: q, confidence: "high" };
  $("#searchIn").value = "";
  if (S.key || S.pc || DEMO) {
    it.loading = true;
    priceFor(it).then((p) => { it.price = p; }).catch((err) => { it.error = C.friendlyError(err); })
      .finally(() => { it.loading = false; addHistory(it); if (!$("#detail").hidden) openDetail(it); });
  }
  openDetail(it);
});

// Settings
function fillSettings() {
  $("#keyIn").value = S.key;
  $("#pcIn").value = S.pc;
  document.querySelectorAll('input[name="mode"]').forEach((r) => { r.checked = r.value === S.mode; });
  $("#models").innerHTML = Object.entries(C.MODELS).map(([id, m]) => `<label class="radio"><input type="radio" name="model" value="${id}" ${S.model === id ? "checked" : ""}> ${esc(m.label)}</label>`).join("");
  $("#spent").textContent = "$" + S.spent.toFixed(2);
}
$("#setBtn").addEventListener("click", () => { fillSettings(); openSheet("#settings"); });
$("#saveSet").addEventListener("click", () => {
  S.key = $("#keyIn").value.trim();
  S.pc = $("#pcIn").value.trim();
  const md = document.querySelector('input[name="mode"]:checked');
  if (md) S.mode = md.value;
  if (S.mode === "claude" && !S.key) { S.mode = "free"; toast("Claude mode needs a Claude API key, so free mode stays on."); }
  const m = document.querySelector('input[name="model"]:checked');
  if (m) S.model = m.value;
  save(); syncAuto(); closeSheets(); scanThumb = null; clearOverlays();
  if (!useClaude()) free().then((f) => f.warmUp());
  toast("Saved");
});
$("#resetSpent").addEventListener("click", () => { S.spent = 0; save(); fillSettings(); });
$("#clearCache").addEventListener("click", () => { S.cache = {}; S.history = []; save(); toast("Saved prices and history cleared"); });
$("#saveKey").addEventListener("click", () => {
  const k = $("#setupKey").value.trim();
  if (!k) return;
  S.key = k; S.mode = "claude"; save(); syncAuto(); closeSheets(); scanThumb = null; toast("Key saved. Claude mode is on.");
});

// Scan button and auto chip
function syncAuto() { $("#modeChip").textContent = useClaude() ? "Claude mode" : "Free mode"; }
$("#modeChip").addEventListener("click", () => { fillSettings(); openSheet("#settings"); });
$("#introOk").addEventListener("click", () => { S.seenIntro = true; save(); closeSheets(); });
$("#introClaude").addEventListener("click", () => { S.seenIntro = true; save(); openSheet("#setup"); });

$("#camOn").addEventListener("click", startCamera);

let statusTxt = null;
function setStatus(t, spin) {
  const v = (spin ? "1" : "0") + t;
  if (v === statusTxt) return;
  statusTxt = v;
  statusEl.hidden = !t;
  statusEl.innerHTML = (spin ? `<span class="spin"></span> ` : "") + esc(t);
}
let toastT;
function toast(t) {
  const el = $("#toast");
  el.textContent = t; el.hidden = false;
  clearTimeout(toastT); toastT = setTimeout(() => (el.hidden = true), 3500);
}

window.addEventListener("resize", () => { if (shown) renderOverlays(); });

// ---------- Demo mode (for testing without a camera or key) ----------
function demoStream() {
  const c = document.createElement("canvas");
  c.width = 1280; c.height = 720;
  const g = c.getContext("2d");
  const draw = () => {
    g.fillStyle = "#6b5a48"; g.fillRect(0, 0, 1280, 720);
    g.fillStyle = "#222"; g.fillRect(180, 160, 360, 420);
    g.fillStyle = "#e33"; g.fillRect(200, 180, 320, 120);
    g.fillStyle = "#fff"; g.font = "bold 40px sans-serif"; g.fillText("SUPER MARIO 64", 210, 255);
    g.fillStyle = "#f3d25a"; g.fillRect(760, 170, 290, 400);
    g.fillStyle = "#c33"; g.fillRect(785, 230, 240, 170);
    g.fillStyle = "#111"; g.font = "bold 30px sans-serif"; g.fillText("Charizard", 790, 210);
  };
  draw(); setInterval(draw, 200);
  return c.captureStream(10);
}
function freeDemoStream() {
  const c = document.createElement("canvas");
  c.width = 1280; c.height = 720;
  const g = c.getContext("2d");
  const img = new Image();
  img.src = new URLSearchParams(location.search).get("scene") === "2" ? "./test-scene2.png" : "./test-scene.png";
  const draw = () => { g.fillStyle = "#777"; g.fillRect(0, 0, 1280, 720); if (img.complete && img.naturalWidth) g.drawImage(img, 0, 0, 1280, 720); };
  draw(); setInterval(draw, 200);
  return c.captureStream(10);
}
async function demoIdentify(w, h) {
  await new Promise((r) => setTimeout(r, 600));
  const k = w / 1280;
  return [
    { kind: "video_game", name: "Super Mario 64", details: "Nintendo 64", variant: "Player's Choice", variant_sure: false, check_tip: "Check the top of the label for a yellow Player's Choice banner", condition: "loose", search_query: "Super Mario 64 N64 cartridge", box: { x: Math.round(180 * k), y: Math.round(160 * k), w: Math.round(360 * k), h: Math.round(420 * k) }, confidence: "high" },
    { kind: "pokemon_card", name: "Charizard", details: "Base Set 4/102", variant: "Unlimited holo", variant_sure: true, check_tip: "", condition: "raw_card", search_query: "Charizard Base Set 4/102 holo", box: { x: Math.round(760 * k), y: Math.round(170 * k), w: Math.round(290 * k), h: Math.round(400 * k) }, confidence: "medium" },
  ];
}
async function demoPrice(item) {
  await new Promise((r) => setTimeout(r, 1200));
  return C.cleanPrice(item.kind === "video_game"
    ? { matched: "Super Mario 64 · Nintendo 64", source: "PriceCharting", url: "https://www.pricecharting.com/game/nintendo-64/super-mario-64", match: "exact", prices: [{ label: "Loose", usd: 31.5 }, { label: "Complete", usd: 89 }, { label: "New", usd: 900 }], main_label: "Loose", sales: [{ date: "2026-12-26", usd: 30, title: "Super Mario 64 N64 authentic tested", matches: true }, { date: "2026-12-24", usd: 33, title: "Super Mario 64 Nintendo 64 cart only", matches: true }, { date: "2026-12-22", usd: 95, title: "Super Mario 64 N64 complete in box CIB", matches: false, why_not: "complete in box, yours is loose" }, { date: "2026-12-20", usd: 29.99, title: "Super Mario 64 N64 Players Choice", matches: true }, { date: "2026-12-19", usd: 12, title: "Super Mario 64 N64 reproduction label", matches: false, why_not: "reproduction" }], other_variants: [{ name: "Super Mario 64 [Not for Resale]", usd: 169.99, url: "https://www.pricecharting.com/game/37560" }, { name: "Super Mario 64 (original)", usd: 34, url: "" }], note: "Demo numbers, not real prices." }
    : { matched: "Charizard #4 Base Set", source: "PriceCharting", url: "", prices: [{ label: "Ungraded", usd: 420 }, { label: "PSA 10", usd: 9800 }], match: "close", match_reason: "Couldn't confirm Unlimited vs Shadowless from the listings.", main_label: "Ungraded", sales: [], note: "Demo numbers, not real prices." });
}

// ---------- Start ----------
syncAuto();
if (!S.seenIntro && !DEMO) openSheet("#intro");
if (!useClaude()) free().then((f) => f.warmUp()).catch(() => {});
startCamera();
setInterval(tick, TICK);
if ("serviceWorker" in navigator && !DEMO) navigator.serviceWorker.register("./sw.js").catch(() => {});
