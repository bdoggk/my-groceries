// Pure logic for Price Scanner: no DOM, so it can be tested in Node.

export const MODELS = {
  "claude-opus-5-6": { label: "Best (Claude Opus 5.6)", inPerM: 4, outPerM: 20, fallbacks: true },
  "claude-haiku-5-5": { label: "Fast and cheap (Claude Haiku 5.5)", inPerM: 0.1, outPerM: 0.5, fallbacks: false },
};
export const DEFAULT_MODEL = "claude-opus-5-6";

export const ID_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["items"],
  properties: {
    items: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["kind", "name", "details", "variant", "variant_sure", "check_tip", "condition", "search_query", "box", "confidence"],
        properties: {
          kind: { type: "string", enum: ["video_game", "pokemon_card", "magic_card", "yugioh_card", "other_tcg_card", "sports_card", "console", "accessory", "other"] },
          name: { type: "string" },
          details: { type: "string" },
          variant: { type: "string" },
          variant_sure: { type: "boolean" },
          check_tip: { type: "string" },
          condition: { type: "string", enum: ["loose", "complete_in_box", "sealed", "raw_card", "graded_card", "unknown"] },
          search_query: { type: "string" },
          box: {
            type: "object",
            additionalProperties: false,
            required: ["x", "y", "w", "h"],
            properties: { x: { type: "integer" }, y: { type: "integer" }, w: { type: "integer" }, h: { type: "integer" } },
          },
          confidence: { type: "string", enum: ["high", "medium", "low"] },
        },
      },
    },
  },
};

export const ID_SYSTEM = `You identify collectible video games, consoles and trading cards in a single phone camera frame, so each one can be priced from recent eBay sold listings.

For each item that is clearly in view (at most 4, biggest first):
- name: the exact title. For a game, the game's title. For a card, the card's name.
- details: platform and region for a game (add the region only if not US); set name and card number (like 4/102) for a card; year, brand, set, player and card number for a sports card.
- variant: the exact version, because versions sell for very different prices. Look for the clues and name the version:
  - Games: Greatest Hits / Player's Choice / Nintendo Selects / Platinum Hits (colored label banner or red or green case), Not for Resale, black label vs later labels, Collector's or Limited Edition, gold cartridge, demo or rental copy, reprints, region (PAL, JP), case style, and for Nintendo cartridges the label text and rating box.
  - Pokemon cards: 1st Edition stamp, Shadowless (no shadow on the right edge of the art box), Unlimited, holo vs reverse holo vs non-holo, set symbol, promo stamp, full art, alt art, secret rare (number higher than the set size), language.
  - Magic and Yu-Gi-Oh cards: set and edition, foil, borderless, extended art, showcase, retro frame, 1st Edition, rarity.
  - Sports cards: base vs parallel (refractor, prizm color, numbered like /99), rookie card, autograph, patch.
  Write "standard" if it is the regular version.
- variant_sure: true only if you can actually see the clue that proves the version. If the clue would be on a part that isn't visible (back of the case, edge of a card, bottom of a cartridge), false.
- check_tip: if variant_sure is false, a short tip on what to look at to tell, like "Check the left edge of the art box for a shadow" or "Check the case spine for a red Greatest Hits banner". Otherwise empty.
- condition: what you can see. loose = cartridge or disc without its case; complete_in_box = in its case or box; sealed = factory plastic; raw_card = ungraded card; graded_card = in a grading slab (put the company and grade in details, like "PSA 9").
- search_query: the words a collector would type into eBay's sold search to find this exact item, including the variant words (like "1st edition", "shadowless", "greatest hits", "reverse holo"), 3 to 10 words.
- box: the item's bounding box in pixels of this image (x and y of the top left corner, then width and height).
- confidence: high only if you can read the title and the version clearly.

Read the text on the item. Never invent a title you can't read: give your best reading and set confidence to low. If nothing collectible is in view, or the frame is too blurry to read, return an empty items list.`;

export const PRICE_SYSTEM = `You find what one exact collectible (a video game, console or trading card) recently sold for on eBay. Accuracy matters more than anything: a price from the wrong version or condition is worse than no price.

Sources:
- PriceCharting product pages show a price table built from eBay sold listings, plus the actual eBay sold listings (date, title, price) it used.
- eBay's sold listings page shows recent sold listings directly.

Steps:
1. Fetch the PriceCharting search URL you are given. If it shows a list of products, pick the one that is the same product and the same variant (PriceCharting names variants in brackets, like [1st Edition], [Shadowless], [Greatest Hits], [Player's Choice], [Reverse Holo], [Not for Resale]) and fetch its page. Never use a different variant's page as this item's.
2. Fetch the eBay sold listings URL too, so you can check real recent sales.
3. Check every sold listing title you read, from both pages, against the item, one by one. A listing matches only if all of these hold:
   - same title, same platform or set, same card number;
   - same variant (for example a Greatest Hits copy doesn't match a black label copy; a reverse holo doesn't match a holo; 1st Edition doesn't match Unlimited; a PAL or Japanese copy doesn't match a US one);
   - same condition: loose (cartridge or disc only) vs complete in box vs sealed; for cards, raw vs graded, and for graded, the same company and grade;
   - a single item: not a lot or bundle, not "box only", "case only", "manual only", "art only", not a reproduction, custom, proxy or fake, not "for parts", "not working" or "read description" for damage, not a different language unless the item is that language.
4. Report the listings you checked (up to 15, newest first) with matches true or false and, when false, a few words on why.

Answer with only one JSON object, no other text:
{"matched": "<product name as the source shows it>", "source": "PriceCharting" or "eBay sold listings" or "PriceCharting and eBay", "url": "<PriceCharting product page, or the eBay page if PriceCharting had no match>", "match": "exact" or "close" or "none", "match_reason": "<if not exact, what differs or is unclear>", "prices": [{"label": "<Loose | Complete | New | Ungraded | Grade 9 | PSA 10 | ...>", "usd": <number from the PriceCharting table>}], "main_label": "<the table label that fits the item's condition>", "sales": [{"date": "YYYY-MM-DD", "usd": <number>, "title": "<listing title>", "matches": true or false, "why_not": "<short reason, or empty>"}], "other_variants": [{"name": "<other version of the same item, as the source names it>", "usd": <its main price>, "url": "<its page>"}], "note": "<one short sentence, or empty>"}

Use only numbers you read on the pages. Put at most 4 other variants (other editions or printings of the same game or card) so the user can compare. match is exact only if the product page is the same product and variant as the item. If you could not find anything, answer with empty lists, match "none" and a note saying why.`;

export function ebaySoldUrl(q) {
  return "https://www.ebay.com/sch/i.html?_nkw=" + encodeURIComponent(q) + "&LH_Sold=1&LH_Complete=1";
}
export function pricechartingSearchUrl(q, kind) {
  const host = kind === "sports_card" ? "https://www.sportscardspro.com" : "https://www.pricecharting.com";
  return host + "/search-products?type=prices&q=" + encodeURIComponent(q);
}

export function priceQuery(item) {
  const v = item.variant && item.variant.toLowerCase() !== "standard" ? item.variant : "";
  const q = (item.search_query || [item.name, item.details, v].filter(Boolean).join(" ")).trim();
  return q.replace(/\s+/g, " ").slice(0, 120);
}

export function cacheKey(item) {
  return [item.kind, item.name, item.details, item.variant, item.condition].map((s) => String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim()).join("|");
}

export function pricePrompt(item) {
  const q = priceQuery(item);
  return `Item: ${item.name}
Details: ${item.details || "none"}
Variant: ${item.variant || "unknown"}${item.variant_sure === false ? " (not confirmed from the photo)" : ""}
Condition seen: ${item.condition}
Kind: ${item.kind}

PriceCharting search: ${pricechartingSearchUrl(q, item.kind)}
eBay sold listings: ${ebaySoldUrl(q)}`;
}

// Pull the first JSON object out of model text.
export function extractJson(text) {
  if (!text) return null;
  const s = text.indexOf("{");
  const e = text.lastIndexOf("}");
  if (s < 0 || e <= s) return null;
  try { return JSON.parse(text.slice(s, e + 1)); } catch { return null; }
}

export function textOf(message) {
  return (message.content || []).filter((b) => b.type === "text").map((b) => b.text).join("");
}

// Normalize a price result so the UI can trust its shape.
export function cleanPrice(p) {
  if (!p || typeof p !== "object") return null;
  const prices = Array.isArray(p.prices)
    ? p.prices.filter((x) => x && typeof x.label === "string" && Number.isFinite(Number(x.usd)) && Number(x.usd) > 0).map((x) => ({ label: x.label, usd: Number(x.usd) }))
    : [];
  const raw = Array.isArray(p.sales) ? p.sales : Array.isArray(p.recent_sales) ? p.recent_sales : [];
  const sales = raw.filter((x) => x && Number.isFinite(Number(x.usd)) && Number(x.usd) > 0).slice(0, 15)
    .map((x) => ({ date: String(x.date || ""), usd: Number(x.usd), title: String(x.title || ""), matches: x.matches === true, why_not: String(x.why_not || "") }));
  const good = sales.filter((x) => x.matches).map((x) => x.usd);
  const match = ["exact", "close", "none"].includes(p.match) ? p.match : (prices.length || good.length ? "close" : "none");
  const okUrl = (u) => (typeof u === "string" && /^https:\/\/(www\.)?(pricecharting\.com|sportscardspro\.com|ebay\.com)\//.test(u) ? u : "");
  const others = Array.isArray(p.other_variants)
    ? p.other_variants.filter((x) => x && x.name).slice(0, 4).map((x) => ({ name: String(x.name), usd: Number.isFinite(Number(x.usd)) && Number(x.usd) > 0 ? Number(x.usd) : null, url: okUrl(x.url) }))
    : [];
  return {
    matched: String(p.matched || ""), source: String(p.source || ""), url: okUrl(p.url), match, match_reason: String(p.match_reason || ""),
    prices, main_label: String(p.main_label || ""), recent_sales: sales,
    sold: good.length ? { median: median(good), n: good.length, checked: sales.length } : { median: null, n: 0, checked: sales.length },
    other_variants: others, note: String(p.note || ""),
  };
}

export function median(nums) {
  const a = [...nums].sort((x, y) => x - y);
  if (!a.length) return null;
  const m = a.length >> 1;
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
}

// The price to show: the median of sold listings that were checked and match the exact item
// (needs 3 or more), otherwise the PriceCharting table value for its condition.
export function mainPrice(p) {
  if (!p) return null;
  if (p.sold && p.sold.n >= 3) return { label: `sold, ${p.sold.n} matching`, usd: p.sold.median, fromSales: true };
  if (!p.prices.length) return p.sold && p.sold.n ? { label: `sold, ${p.sold.n} matching`, usd: p.sold.median, fromSales: true } : null;
  return p.prices.find((x) => x.label.toLowerCase() === p.main_label.toLowerCase()) || p.prices[0];
}

// PriceCharting API (optional, needs the user's own token). Prices are pennies.
const CARD_KINDS = new Set(["pokemon_card", "magic_card", "yugioh_card", "other_tcg_card", "sports_card"]);
export function fromPriceChartingApi(json, item) {
  if (!json || json.status !== "success") return null;
  const c = (k) => (Number.isFinite(json[k]) && json[k] > 0 ? json[k] / 100 : null);
  const isCard = CARD_KINDS.has(item.kind);
  const rows = isCard
    ? [["Ungraded", c("loose-price")], ["Grade 9", c("graded-price")], ["PSA 10", c("manual-only-price")]]
    : [["Loose", c("loose-price")], ["Complete", c("cib-price")], ["New", c("new-price")]];
  const prices = rows.filter((r) => r[1] != null).map(([label, usd]) => ({ label, usd }));
  let main = isCard ? "Ungraded" : item.condition === "complete_in_box" ? "Complete" : item.condition === "sealed" ? "New" : "Loose";
  if (isCard && item.condition === "graded_card") main = /10/.test(item.details) ? "PSA 10" : "Grade 9";
  return cleanPrice({
    matched: [json["product-name"], json["console-name"]].filter(Boolean).join(" · "),
    source: "PriceCharting",
    url: json.id ? "https://www.pricecharting.com/game/" + encodeURIComponent(json.id) : "",
    match: "close", match_reason: "Matched by PriceCharting's search, not checked against sold listings", prices, main_label: main, sales: [], other_variants: [], note: "",
  });
}

export function costOf(usage, model) {
  const m = MODELS[model] || MODELS[DEFAULT_MODEL];
  if (!usage) return 0;
  const inTok = (usage.input_tokens || 0) + (usage.cache_creation_input_tokens || 0) * 1.25 + (usage.cache_read_input_tokens || 0) * 0.1;
  return (inTok * m.inPerM + (usage.output_tokens || 0) * m.outPerM) / 1e6;
}

// Map a box in captured-image pixels to screen pixels for a video shown with object-fit: cover.
export function mapBox(box, img, video, view) {
  const scale = Math.max(view.w / video.w, view.h / video.h);
  const offX = (view.w - video.w * scale) / 2;
  const offY = (view.h - video.h * scale) / 2;
  const f = video.w / img.w;
  const cx = (v) => Math.max(0, Math.min(img.w, v));
  const cy = (v) => Math.max(0, Math.min(img.h, v));
  const x0 = cx(box.x), y0 = cy(box.y), x1 = cx(box.x + box.w), y1 = cy(box.y + box.h);
  return { x: offX + x0 * f * scale, y: offY + y0 * f * scale, w: (x1 - x0) * f * scale, h: (y1 - y0) * f * scale };
}

// Mean absolute difference between two grayscale thumbnails (0 to 255).
export function frameDiff(a, b) {
  if (!a || !b || a.length !== b.length) return 255;
  let s = 0;
  for (let i = 0; i < a.length; i++) s += Math.abs(a[i] - b[i]);
  return s / a.length;
}

export function money(usd) {
  if (usd == null || !Number.isFinite(usd)) return "";
  return usd >= 100 ? "$" + Math.round(usd).toLocaleString("en-US") : "$" + usd.toFixed(2);
}

export function friendlyError(err) {
  const status = err && err.status;
  const msg = String((err && err.message) || err || "");
  if (status === 401) return "Your Claude API key was refused. Check it in Settings.";
  if (status === 403) return "Your Claude API key isn't allowed to do this. Check it in Settings.";
  if (/credit balance/i.test(msg)) return "Your Claude account is out of credits. Add credits in the Claude Console.";
  if (status === 429) return "Too many scans at once. Waiting a moment.";
  if (status === 529 || status === 503) return "Claude is busy right now. Trying again soon.";
  if (/fetch|network|load failed/i.test(msg)) return "No internet connection.";
  return "Something went wrong: " + msg.slice(0, 120);
}
