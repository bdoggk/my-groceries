// Free engine: everything runs on the phone, prices come from free databases.
import * as F from "./freecore.js?v=17";
import { readBarcodes, prepareZXingModule } from "./vendor/zxing-reader.js?v=17";

const base = new URL("./vendor/", import.meta.url).href;
prepareZXingModule({
  overrides: { locateFile: (path, prefix) => (path.endsWith(".wasm") ? base + "zxing_reader.wasm" : prefix + path) },
});

// ---------- Barcodes (games) ----------
// A phone frame is tried several ways, cheapest first: the whole frame shrunk, the middle at full
// detail, then the middle sharpened with a fixed black/white cut, which reads soft or dim barcodes.
let bcPass = 0;
export async function findBarcode(full) {
  const portrait = full.height >= full.width;
  const fx = portrait ? 0.85 : 0.6, fy = portrait ? 0.45 : 0.7;
  const mid = F.cropCenter(full, fx, fy);
  const ox = (full.width - mid.width) >> 1, oy = (full.height - mid.height) >> 1;
  const small = F.scaleImage(full, 1280), k = full.width / small.width;
  const passes = [
    () => [small, {}, k, 0, 0],
    () => [mid, {}, 1, ox, oy],
    () => [F.enhance(mid), { binarizer: "FixedThreshold" }, 1, ox, oy],
    () => [F.enhance(mid), {}, 1, ox, oy],
    () => [F.enhance(mid, 3), { binarizer: "FixedThreshold" }, 1, ox, oy],
  ];
  // Every call tries the first two, then one of the slower ones in turn.
  const order = [0, 1, 2 + (bcPass++ % 3)];
  for (const i of order) {
    const [img, opt, s, dx, dy] = passes[i]();
    const res = await readBarcodes(img, { formats: ["EANUPC"], tryHarder: true, maxNumberOfSymbols: 1, ...opt });
    const r = res.find((x) => x.isValid && /^\d{12,13}$/.test(x.text) && F.validUpc(x.text));
    if (!r) continue;
    const code = r.text.length === 13 && r.text.startsWith("0") ? r.text.slice(1) : r.text;
    const p = r.position;
    const xs = [p.topLeft.x, p.topRight.x, p.bottomLeft.x, p.bottomRight.x].map((v) => v * s + dx);
    const ys = [p.topLeft.y, p.topRight.y, p.bottomLeft.y, p.bottomRight.y].map((v) => v * s + dy);
    const x = Math.min(...xs), y0 = Math.min(...ys), y1 = Math.max(...ys), w = Math.max(...xs) - x;
    // A 1D barcode is found along one line, so give the box the barcode's usual height.
    const h = Math.max(y1 - y0, w * 0.45), cy = (y0 + y1) / 2;
    return { code, pass: i, pos: p, box: { x, y: cy - h / 2, w, h } };
  }
  return null;
}

export function gameItem(bc) {
  return {
    kind: "video_game", name: "Game barcode " + bc.code, details: "UPC " + bc.code, variant: "", variant_sure: true, check_tip: "",
    condition: "unknown", search_query: bc.code, box: bc.box, confidence: "high", upc: bc.code,
    price: {
      matched: "", source: "", url: F.pricechartingUpcUrl(bc.code), match: "none", match_reason: "",
      prices: [], main_label: "", recent_sales: [], sold: { median: null, n: 0, checked: 0 }, other_variants: [],
      note: "Free mode can't load game prices: eBay and PriceCharting block apps like this one from reading their prices. Tap below to see this exact barcode's sold prices.",
    },
    linkOnly: true,
  };
}

// ---------- Text reading (cards) ----------
let ocr = null;
async function getOcr() {
  if (!ocr) {
    ocr = (async () => {
      const T = (await import("./vendor/tesseract/tesseract.esm.min.js")).default;
      const w = await T.createWorker("eng", 1, {
        workerPath: base + "tesseract/worker.min.js",
        corePath: base + "tesseract/",
        langPath: base + "tesseract/",
      });
      return w;
    })();
  }
  return ocr;
}
export function warmUp() { getOcr().catch(() => { ocr = null; }); }

export async function readText(canvas) {
  const w = await getOcr();
  const { data } = await w.recognize(canvas, {}, { text: true, blocks: true });
  const lines = [];
  for (const b of data.blocks || []) for (const p of b.paragraphs || []) for (const l of p.lines || []) {
    if (!l.text || l.confidence < 30) continue;
    const bb = l.bbox;
    const words = (l.words || []).map((w) => ({ text: w.text, box: { x: w.bbox.x0, y: w.bbox.y0, w: w.bbox.x1 - w.bbox.x0, h: w.bbox.y1 - w.bbox.y0 } }));
    lines.push({ text: l.text.trim(), box: { x: bb.x0, y: bb.y0, w: bb.x1 - bb.x0, h: bb.y1 - bb.y0 }, h: bb.y1 - bb.y0, words });
  }
  return { text: data.text || "", lines };
}

// ---------- Free price databases ----------
const memo = new Map();
async function getJson(url) {
  if (memo.has(url)) return memo.get(url);
  const p = fetch(url).then((r) => (r.ok ? r.json() : null)).catch(() => null);
  memo.set(url, p);
  const v = await p;
  if (v == null) memo.delete(url);
  return v;
}

function unionBox(lines) {
  if (!lines.length) return null;
  const x0 = Math.min(...lines.map((l) => l.box.x)), y0 = Math.min(...lines.map((l) => l.box.y));
  const x1 = Math.max(...lines.map((l) => l.box.x + l.box.w)), y1 = Math.max(...lines.map((l) => l.box.y + l.box.h));
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}
// The words on screen that belong to this card (its name, plus its number or code), so the box
// sits on this card even when the reader joined two cards' text into one line.
function linesWith(lines, tokens) {
  const ts = tokens.map((t) => String(t).toLowerCase().replace(/[^a-z0-9]/g, "")).filter((t) => t.length >= 3);
  const hits = [];
  for (const l of lines) for (const w of l.words || []) {
    const x = w.text.toLowerCase().replace(/[^a-z0-9]/g, "");
    if (x.length >= 3 && ts.some((t) => t === x || (x.length >= 5 && (t.includes(x) || x.includes(t))) || (t.length >= 5 && F.editDistance(t, x) <= 1))) hits.push(w);
  }
  return hits;
}

async function tryYgo(text, lines) {
  const code = F.findYgoSetCode(text);
  if (!code) return null;
  const j = await getJson("https://db.ygoprodeck.com/api/v7/cardsetsinfo.php?setcode=" + encodeURIComponent(code));
  if (!j || !j.name) return null;
  const price = F.fromYgoSet(j);
  return {
    kind: "yugioh_card", name: j.name, details: `${j.set_name} ${j.set_code}`, variant: j.set_rarity || "", variant_sure: true, check_tip: "",
    condition: "raw_card", search_query: `${j.name} ${j.set_code} ${j.set_rarity || ""}`.trim(), confidence: "high",
    box: unionBox(linesWith(lines, [...j.name.split(" "), code, code.replace(/-/g, "")])) || unionBox(lines), price,
  };
}

async function tryPokemon(text, lines) {
  const num = F.findPokemonNumber(text);
  if (!num) return null;
  const list = await getJson("https://api.tcgdex.net/v2/en/cards?localId=" + encodeURIComponent(num.localId));
  if (!Array.isArray(list) || !list.length) return null;
  const scored = list.map((c) => ({ c, s: F.nameScore(c.name, text) })).filter((x) => x.s >= 0.6).sort((a, b) => b.s - a.s).slice(0, 6);
  if (!scored.length) return null;
  const cards = (await Promise.all(scored.map((x) => getJson("https://api.tcgdex.net/v2/en/cards/" + encodeURIComponent(x.c.id))))).filter(Boolean);
  const exact = cards.filter((c) => c.set && c.set.cardCount && (c.set.cardCount.official === num.total || c.set.cardCount.total === num.total));
  const card = exact[0] || cards[0];
  if (!card) return null;
  const price = F.fromTcgdex(card);
  if (!exact.length) { price.match = "close"; price.match_reason = `The number ${num.raw} didn't match a set exactly, so this may be the wrong set.`; }
  if (exact.length > 1) {
    price.match = "close";
    price.match_reason = `${exact.length} sets have this card and number: ${exact.map((c) => c.set.name).join(", ")}. Check the set symbol.`;
    price.other_variants = exact.slice(1, 5).map((c) => { const p = F.fromTcgdex(c); return { name: `${c.name} · ${c.set.name}`, usd: p.prices[0] ? p.prices[0].usd : null, url: "" }; });
  }
  const multi = price.prices.length > 1;
  return {
    kind: "pokemon_card", name: card.name, details: `${card.set ? card.set.name : ""} ${card.localId}/${num.total}`.trim(),
    variant: multi ? "" : price.main_label, variant_sure: !multi,
    check_tip: multi ? "Holo or reverse holo: look at whether the art or the rest of the card shines." : "",
    condition: "raw_card", search_query: `${card.name} ${card.set ? card.set.name : ""} ${card.localId}/${num.total}`, confidence: exact.length === 1 ? "high" : "medium",
    box: unionBox(linesWith(lines, [...card.name.split(" "), num.raw, `${num.localId}${num.total}`])) || unionBox(lines), price,
  };
}

async function tryMagic(text, lines) {
  let card = null;
  const col = F.findMagicCollector(text);
  if (col) {
    const c = await getJson(`https://api.scryfall.com/cards/${encodeURIComponent(col.set)}/${encodeURIComponent(col.number)}`);
    if (c && c.name && F.nameScore(c.name, text) >= 0.5) { card = c; card._exactPrint = true; }
  }
  if (!card) {
    for (const q of F.namePhrases(F.nameCandidates(lines).slice(0, 2)).slice(0, 4)) {
      const c = await getJson("https://api.scryfall.com/cards/named?fuzzy=" + encodeURIComponent(q));
      if (c && c.object === "card" && F.nameScore(c.name, text) >= 0.7) { card = c; break; }
    }
  }
  if (!card) return null;
  const price = F.fromScryfall(card);
  return {
    kind: "magic_card", name: card.name, details: `${card.set_name} #${card.collector_number}`, variant: price.prices.length === 1 ? price.prices[0].label : "",
    variant_sure: !!card._exactPrint && price.prices.length === 1, check_tip: price.prices.length > 1 ? "Foil cards are shiny all over." : card._exactPrint ? "" : "The set symbol and number at the bottom tell the printing.",
    condition: "raw_card", search_query: `${card.name} ${card.set_name}`, confidence: card._exactPrint ? "high" : "medium",
    box: unionBox(linesWith(lines, [...card.name.split(" "), ...(col ? [col.set, col.number] : [])])) || unionBox(lines), price,
  };
}

async function tryYgoName(text, lines) {
  if (!F.looksYgo(text)) return null;
  for (const q of F.namePhrases(F.nameCandidates(lines).slice(0, 2)).slice(0, 4)) {
    const j = await getJson("https://db.ygoprodeck.com/api/v7/cardinfo.php?fname=" + encodeURIComponent(q));
    const card = j && Array.isArray(j.data) ? j.data.find((c) => F.nameScore(c.name, text) >= 0.9) : null;
    if (!card) continue;
    return {
      kind: "yugioh_card", name: card.name, details: card.type || "", variant: "", variant_sure: false,
      check_tip: "The set code is printed just under the art, on the right, like LOB-EN005. Hold it closer so it can be read.",
      condition: "raw_card", search_query: card.name, confidence: "medium",
      box: unionBox(linesWith(lines, card.name.split(" "))) || unionBox(lines), price: F.fromYgoCard(card),
    };
  }
  return null;
}

// Finds every card it can in the frame (a few at most).
export async function identifyCards(text, lines) {
  const found = [];
  const ygo = (await tryYgo(text, lines)) || (await tryYgoName(text, lines));
  if (ygo) found.push(ygo);
  const pk = await tryPokemon(text, lines);
  if (pk) found.push(pk);
  if (!pk && !F.looksPokemon(text)) {
    const mg = await tryMagic(text, lines);
    if (mg && !found.some((f) => F.nameScore(f.name, mg.name) >= 0.8)) found.push(mg);
  }
  return found;
}
