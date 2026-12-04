import { restricted } from "./restricted.js";
import { normalizeMpn } from "./match.js";
// Turns feed rows from different networks into one product shape.

/** "1.299,99" / "1299.99" / "1,299.99" -> 1299.99; null if not a positive number. */
export function parsePrice(raw) {
  if (raw == null) return null;
  let s = String(raw).replace(/[^\d.,]/g, "");
  if (!s) return null;
  const lastDot = s.lastIndexOf(".");
  const lastComma = s.lastIndexOf(",");
  if (lastDot >= 0 && lastComma >= 0) {
    const dec = lastDot > lastComma ? "." : ",";
    s = s.split(dec === "." ? "," : ".").join("").replace(dec, ".");
  } else if (lastComma >= 0) {
    s = /^\d{1,3}(,\d{3})+$/.test(s) ? s.replace(/,/g, "") : s.replace(",", ".");
  } else if (/^\d{1,3}(\.\d{3})+$/.test(s)) {
    s = s.replace(/\./g, "");
  }
  const n = Number(s);
  return Number.isFinite(n) && n > 0 ? Math.round(n * 100) / 100 : null;
}

/** Keeps 8/12/13/14-digit codes with a valid GS1 check digit. */
export function normalizeGtin(raw) {
  const digits = String(raw ?? "").replace(/\D/g, "");
  if (![8, 12, 13, 14].includes(digits.length)) return null;
  const body = digits.slice(0, -1);
  let sum = 0;
  for (let i = 0; i < body.length; i++) {
    const d = Number(body[body.length - 1 - i]);
    sum += i % 2 === 0 ? d * 3 : d;
  }
  const check = (10 - (sum % 10)) % 10;
  if (check !== Number(digits.at(-1))) return null;
  return digits.padStart(14, "0"); // one canonical form for EAN-8/UPC/EAN-13
}

/** Feeds sometimes carry HTML entities ("Accesorii &#x3E; Volane", "Tom &amp; Jerry"). */
export function decodeEntities(s) {
  return s
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&(quot|apos|lt|gt|nbsp|amp);/g, (_, n) => ({ quot: '"', apos: "'", lt: "<", gt: ">", nbsp: " ", amp: "&" })[n]);
}

const clean = (s) => {
  const t = decodeEntities(String(s ?? "")).replace(/\s+/g, " ").trim();
  return t || null;
};

const pick = (row, ...names) => {
  for (const n of names) if (row[n] != null && String(row[n]).trim() !== "") return row[n];
  return null;
};

const FOREIGN_SHOP = /\.(gr|bg|hu|it|de|at|pl|cz|sk|fr|es|uk|ie|md|rs)$/;

// A price a shop's feed writes on products it no longer sells. 2026-12-01 (price report #72): evomag.ro
// sent exactly 500 lei for about 1,400 products (25-28 Nov), whose pages redirect to the category.
const FEED_PLACEHOLDER = new Map([["evomag.ro", 500]]);

/**
 * 2Performant CSV row -> product. Field names follow the feed's header row; aliases cover the
 * optional fields we enabled (Product URL, GTIN, Brand, Category, Old price, Product ID).
 */
export function fromTwoPerformant(row) {
  const affUrl = pick(row, "aff_code", "marketer link", "affiliate_link");
  const title = clean(pick(row, "title", "product title"));
  const price = parsePrice(pick(row, "price", "sale price"));
  // Program names come as "bazarulonline.ro/ " or "https://www.x.ro": keep the bare domain.
  const store = clean(pick(row, "campaign_name", "merchant program"))?.toLowerCase().replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/\/+$/, "");
  if (!affUrl || !title || !price || !store) return null;
  if (FEED_PLACEHOLDER.get(store) === price) return null;
  // Shops of other countries price in their own currency (flip.gr in euro, zapatos.hu in forint):
  // shown as lei they made an iPhone "1.107,99 lei".
  if (FOREIGN_SHOP.test(store)) return null;
  // 2026-11-28: a ".ro" program name can sell from a foreign site (foon.ro -> top4mobile.sk in euro, pcx.ro -> pcx.hu in forint):
  // the product page's own domain decides too.
  const pageUrl = clean(pick(row, "product_url", "product url", "url"));
  try { if (pageUrl && FOREIGN_SHOP.test(new URL(pageUrl).hostname)) return null; } catch { /* not an address: the store name decides */ }
  // Alcohol, tobacco, adult products, weapons: not listed (see restricted.js).
  if (restricted(store, title)) return null;

  const productUnique = /[?&]unique=([^&]+)/.exec(affUrl)?.[1];
  const id = clean(pick(row, "product_id", "product id")) ?? productUnique;
  if (!id) return null;

  const oldPrice = parsePrice(pick(row, "old_price", "old price"));
  const image = clean(String(pick(row, "image_urls", "image urls") ?? "").split(",")[0]);
  return {
    key: `${store}:${id}`,
    store,
    title: title.slice(0, 300),
    price,
    oldPrice: oldPrice && oldPrice > price ? oldPrice : null,
    url: clean(pick(row, "product_url", "product url", "url")),
    affUrl,
    image,
    brand: clean(pick(row, "brand")),
    category: clean(pick(row, "category")),
    gtin: normalizeGtin(pick(row, "gtin", "ean")) ?? idAsGtin(id),
    mpn: idAsMpn(id, title),
    shipping: null,
  };
}

/**
 * 21 Nov 2026: many shops write the EAN as their product id and leave the gtin column empty
 * (produsecosmetice.ro: product_id "5021769277125", gtin ""). The id counts as the EAN only when it is
 * all digits, passes the GS1 check digit and has at least 8 digits after the leading zeros (a shop's own
 * running number like "00012345" never does).
 */
export function idAsGtin(id) {
  const s = String(id ?? "").trim();
  if (!/^\d+$/.test(s) || s.replace(/^0+/, "").length < 8) return null;
  return normalizeGtin(s);
}

/**
 * 2Performant feeds have no manufacturer-code column, but many shops use the code as their
 * product id ("RH6878WO", "28143KS0", "JKM480N-60HL4-V"); others use their own ("PZ026",
 * "H8920-3XL"). The id counts as the manufacturer code only when the title names it too, as one
 * word or up to three adjacent words ("Gude 83810" for "GUDE83810"): a shop's own id never does.
 */
export function idAsMpn(id, title) {
  const code = normalizeMpn(id);
  if (!code) return null;
  const words = String(title ?? "").toUpperCase().split(/[^A-Z0-9]+/).filter(Boolean);
  for (let i = 0; i < words.length; i++) {
    let joined = "";
    for (let j = i; j < Math.min(i + 3, words.length); j++) {
      joined += words[j];
      if (joined === code) return code;
      if (joined.length >= code.length) break;
    }
  }
  return null;
}

/**
 * The 2Performant CSV links to read, from secrets holding one or several of them (separated by
 * spaces, commas or new lines; quotes pasted around a link are dropped). Anything else is ignored.
 */
export function feedUrlsFrom(...values) {
  const links = values.flatMap((v) => String(v ?? "").split(/[\s,]+/)).map((u) => u.replace(/^["']+|["']+$/g, "")).filter((u) => /^https?:\/\//.test(u));
  return [...new Set(links)];
}
