// Free engine logic (no DOM): read card text and barcodes, look up free price databases.
// Price sources that a phone web app can reach for free (checked Dec 29, 2026):
//   Pokemon: TCGdex (api.tcgdex.net), TCGplayer market prices per variant.
//   Magic: Scryfall (api.scryfall.com), TCGplayer market prices, normal and foil.
//   Yu-Gi-Oh: YGOPRODeck (db.ygoprodeck.com), price per set printing.
// eBay, PriceCharting and UPC databases block phone web apps, so games get a link instead.

const norm = (s) => String(s || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, " ").trim();

// Pokemon card number like "4/102", "025/198", "TG05/TG30", "SV049/SV122".
export function findPokemonNumber(text) {
  const t = String(text || "").replace(/[Oo](?=\d)|(?<=\d)[Oo]/g, "0").replace(/[Il|](?=\d{1,2}\s*\/)/g, "1");
  const m = t.match(/\b([A-Z]{0,3}\d{1,3})\s*\/\s*([A-Z]{0,3}\d{2,3})\b/);
  if (!m) return null;
  const local = m[1].replace(/^0+(?=\d)/, "");
  const total = parseInt(m[2].replace(/^[A-Z]+/, ""), 10);
  if (!local || !total || total < 10) return null;
  return { localId: local, total, raw: m[0] };
}

export function looksYgo(text) {
  return /\b(ATK|DEF)\s*\/\s*\d|\[[A-Za-z ]+\s*\/\s*[A-Za-z ]+\]|\bLEVEL\b/i.test(text);
}

export function looksPokemon(text) {
  return /\bHP\s*\d{2,3}\b|\b\d{2,3}\s*HP\b|\b(Basic|STAGE ?[12]|Trainer|Weakness|Resistance|Retreat)\b|Pok[eé]mon/i.test(text);
}

// Yu-Gi-Oh set code like "LOB-EN005", "SDY-006", "MP19-EN001".
export function findYgoSetCode(text) {
  const t = String(text || "").toUpperCase().replace(/\s*-\s*/g, "-");
  const m = t.match(/\b([A-Z0-9]{2,5})-(EN|E|DE|FR|IT|SP|PT)?([0-9OQD]{3,5})\b/);
  if (!m) return null;
  // Text readers often see 0 as O and double a character, so keep the last 3 digits.
  const n = m[3].replace(/[OQD]/g, "0").slice(-3);
  return `${m[1]}-${m[2] || ""}${n}`;
}

// Magic collector line, modern frames: "0146 U" and "M21 • EN".
export function findMagicCollector(text) {
  const t = String(text || "").toUpperCase();
  const set = t.match(/\b([A-Z0-9]{3,5})\s*[^A-Z0-9\s]?\s*EN\b/);
  const num = t.match(/\b0*(\d{1,4})\s*[\/]?\s*\d{0,4}\s*[CURMLST]\b/);
  if (!set || !num) return null;
  return { set: set[1].toLowerCase(), number: String(parseInt(num[1], 10)) };
}

// Words that appear on most cards and aren't names.
const STOP = new Set(["hp", "basic", "stage", "evolves", "from", "weakness", "resistance", "retreat", "cost", "trainer", "energy", "pokemon", "illus", "ability", "creature", "instant", "sorcery", "legendary", "artifact", "enchantment", "land", "monster", "effect", "atk", "def", "the", "and", "of"]);

// Candidate name lines from OCR lines (biggest text first).
export function nameCandidates(lines) {
  return (lines || [])
    .filter((l) => l && l.text && /[a-z]{3,}/i.test(l.text))
    .map((l) => ({ ...l, clean: l.text.replace(/[^A-Za-z0-9'é\-\s]/g, " ").replace(/\s+/g, " ").trim() }))
    .filter((l) => l.clean.split(" ").some((w) => w.length >= 3 && !STOP.has(w.toLowerCase())))
    .sort((a, b) => (b.h || 0) - (a.h || 0))
    .slice(0, 4)
    .map((l) => ({ text: l.clean.split(" ").filter((w) => !/^\d+$/.test(w) && !STOP.has(w.toLowerCase())).slice(0, 4).join(" "), box: l.box }))
    .filter((c) => c.text.length >= 3);
}

// Two cards side by side can be read as one line ("Dark Magician Lightning Bolt"),
// so also try each half of a long name line.
export function namePhrases(cands) {
  const out = [];
  for (const c of cands) {
    const w = c.text.split(" ");
    out.push(c.text);
    if (w.length >= 3) { out.push(w.slice(0, Math.ceil(w.length / 2)).join(" ")); out.push(w.slice(Math.ceil(w.length / 2)).join(" ")); }
  }
  return [...new Set(out)];
}

// Does an OCR'd text contain this card name (allowing small reading errors)?
export function nameScore(cardName, text) {
  const n = norm(cardName).split(" ").filter((w) => w.length >= 2);
  const t = " " + norm(text) + " ";
  if (!n.length) return 0;
  let hit = 0;
  for (const w of n) {
    if (t.includes(" " + w + " ") || t.includes(w)) { hit++; continue; }
    if (w.length >= 5 && t.split(" ").some((x) => x.length >= 4 && editDistance(x, w) <= 1)) hit += 0.8;
  }
  return hit / n.length;
}

export function editDistance(a, b) {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++)
    d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return d[a.length][b.length];
}

// UPC/EAN check digit, so a misread barcode isn't used.
export function validUpc(code) {
  const s = String(code || "");
  if (!/^\d{12,13}$/.test(s)) return false;
  const digits = s.split("").map(Number);
  const check = digits.pop();
  let sum = 0;
  digits.reverse().forEach((d, i) => { sum += d * (i % 2 === 0 ? 3 : 1); });
  return (10 - (sum % 10)) % 10 === check;
}

const VARIANT_LABEL = {
  normal: "Normal", holofoil: "Holo", "reverse-holofoil": "Reverse holo", "1st-edition": "1st Edition",
  "1st-edition-holofoil": "1st Edition holo", "1st-edition-normal": "1st Edition", unlimited: "Unlimited",
  "unlimited-holofoil": "Unlimited holo", "unlimited-normal": "Unlimited",
};

// TCGdex card -> price result.
export function fromTcgdex(card) {
  const tp = card && card.pricing && card.pricing.tcgplayer;
  const prices = [];
  if (tp) for (const [k, v] of Object.entries(tp)) {
    if (!v || typeof v !== "object") continue;
    const usd = Number(v.marketPrice || v.midPrice || 0);
    if (usd > 0) prices.push({ label: VARIANT_LABEL[k] || k.replace(/-/g, " "), usd });
  }
  const cm = card && card.pricing && card.pricing.cardmarket;
  return {
    matched: `${card.name} · ${card.set ? card.set.name : ""} ${card.localId}/${card.set && card.set.cardCount ? card.set.cardCount.official : "?"}`,
    source: "TCGplayer market price (via TCGdex)",
    url: "", match: prices.length > 1 ? "close" : "exact",
    match_reason: prices.length > 1 ? "This card comes in more than one version. Pick yours below." : "",
    prices, main_label: prices[0] ? prices[0].label : "", recent_sales: [], sold: { median: null, n: 0, checked: 0 }, other_variants: [],
    note: !prices.length && cm && cm.trend ? `No US price listed. Cardmarket trend is €${cm.trend}.` : "",
  };
}

// Scryfall card -> price result.
export function fromScryfall(card) {
  const p = (card && card.prices) || {};
  const prices = [["Normal", p.usd], ["Foil", p.usd_foil], ["Etched foil", p.usd_etched]]
    .filter((r) => r[1] && Number(r[1]) > 0).map(([label, usd]) => ({ label, usd: Number(usd) }));
  return {
    matched: `${card.name} · ${card.set_name} #${card.collector_number}`,
    source: "TCGplayer market price (via Scryfall)",
    url: /^https:\/\/scryfall\.com\//.test(card.scryfall_uri || "") ? card.scryfall_uri.split("?")[0] : "",
    match: card._exactPrint ? (prices.length > 1 ? "close" : "exact") : "close",
    match_reason: card._exactPrint ? (prices.length > 1 ? "Normal and foil sell for different prices. Pick yours below." : "") : "Name matched, but not the printing. Other printings can sell for very different prices.",
    prices, main_label: prices[0] ? prices[0].label : "", recent_sales: [], sold: { median: null, n: 0, checked: 0 }, other_variants: [], note: "",
  };
}

// YGOPRODeck set printing -> price result.
export function fromYgoSet(info) {
  const usd = Number(info && info.set_price);
  return {
    matched: `${info.name} · ${info.set_name} ${info.set_code} (${info.set_rarity})`,
    source: "YGOPRODeck price for this printing",
    url: "", match: "exact", match_reason: "",
    prices: usd > 0 ? [{ label: info.set_rarity || "This printing", usd }] : [], main_label: info.set_rarity || "This printing",
    recent_sales: [], sold: { median: null, n: 0, checked: 0 }, other_variants: [], note: "",
  };
}

// YGOPRODeck card (name only, printing unknown) -> price result.
export function fromYgoCard(card) {
  const cp = (card.card_prices && card.card_prices[0]) || {};
  const usd = Number(cp.tcgplayer_price);
  const sets = (card.card_sets || []).filter((x) => Number(x.set_price) > 0)
    .sort((a, b) => Number(b.set_price) - Number(a.set_price)).slice(0, 4)
    .map((x) => ({ name: `${x.set_code} ${x.set_rarity}`, usd: Number(x.set_price), url: "" }));
  return {
    matched: card.name, source: "TCGplayer price (via YGOPRODeck)", url: "", match: "close",
    match_reason: "Couldn't read the set code under the art, and the printing changes the price.",
    prices: usd > 0 ? [{ label: "Cheapest printing", usd }] : [], main_label: "Cheapest printing",
    recent_sales: [], sold: { median: null, n: 0, checked: 0 }, other_variants: sets, note: "",
  };
}

export function pricechartingUpcUrl(upc) {
  return "https://www.pricecharting.com/search-products?type=prices&q=" + encodeURIComponent(upc);
}
