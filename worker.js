// Cloudflare Worker: VectorForge checkout API
// Server-side clearance pricing and stock handling for index-optimized-fixed-original-aligned.html.
//
// Set these secrets/variables in Cloudflare Workers > Settings > Variables and Secrets:
//   PAYPAL_CLIENT_ID  (secret or plain variable; this is the PayPal app client ID)
//   PAYPAL_SECRET     (secret; never expose this in the browser)
//   PAYPAL_ENV        optional: "sandbox" for testing; defaults to "live"
//   INVENTORY_ADMIN_TOKEN  temporary secret for the one-time stock restore route
//
// Temporary recovery: POST /admin/restore-test-stock with a Bearer token to restore
// the production HS1 count to 2 once. Remove this route and token after use.
//
// Important: catalog entries with stock: 0 are blocked server-side. HS1 stock is
// persisted in a Durable Object and decremented after PayPal capture completes.
// This design does not reserve stock during checkout; simultaneous captures can
// still require a manual refund if the final unit is sold. Promo uses are separately
// capped in the same Durable Object and counted only after a completed PayPal capture.

const CURRENCY = "CAD";
// HS1's existing shared stock counter remains at 2. Each one-off configuration
// uses a virtual SKU backed by that same counter plus a permanent sold marker.
// Keep hs2_prebuild as the shared Custom HS2 stock key and for historical orders.
const INITIAL_STOCK = Object.freeze({ hs1: 2, hs2_prebuild: 10, sui: 10 });
const SALE_PRICE = 360;
const PROMO_CODES = Object.freeze({
  OYANA: Object.freeze({ percentOff: 10, maxUses: 2 }),
  ISCENTRAL: Object.freeze({ percentOff: 5, maxUses: 5 })
});
// Only an approved payment reserves a promo slot. The lease prevents an in-flight
// PayPal capture from losing its slot; expired leases are reclaimed on later requests.
const PROMO_CAPTURE_RESERVATION_TTL_MS = 60 * 60 * 1000;
const SALE_PRODUCTS = Object.freeze({
  wattson: Object.freeze({
    sku: "hs1_wattson",
    name: "HyperStrike HS1 Clearance - BO5 Wattson Theme Shell",
    specs: [
      "HyperStrike Mainboard",
      "TMR Stick",
      "Full-Size Microswitches on Face Buttons, D-Pad, Bumpers and Triggers",
      "Default-Size Switches on Share&Option and Touchpad Click",
      "Tactile Switch for the PS Button",
      "HML FPC",
      "No Rear Buttons Included"
    ]
  }),
  wraith: Object.freeze({
    sku: "hs1_wraith",
    name: "HyperStrike HS1 Clearance - BO5 Wraith Theme Shell",
    specs: [
      "HyperStrike Mainboard",
      "TMR Stick",
      "Default-Size Switches on Face Buttons, D-Pad, Bumpers, Triggers, Share&Option, Touchpad and Rear Buttons",
      "Tactile Switch for the PS Button",
      "HML FPC",
      "2 Blade Paddle Rear Buttons"
    ]
  })
});
const SALE_PRODUCT_BY_SKU = new Map(Object.values(SALE_PRODUCTS).map(product => [product.sku, product]));
const baseInventorySku = sku => SALE_PRODUCT_BY_SKU.has(sku) ? "hs1" : sku;
const hasInventorySku = sku => typeof sku === "string" && (
  Object.prototype.hasOwnProperty.call(INITIAL_STOCK, sku) || SALE_PRODUCT_BY_SKU.has(sku)
);
const rearButtonQty = sel => Number(String(sel?.pad || "n0").slice(1)) || 0;

const CATALOG = [
  { id: "board", t: "Board", req: true, opts: [
    { id: "stock", n: "Stock", p: 70 },
    { id: "fb8k", n: "DS4 Firebird A", p: 170, stock: 0 },
    { id: "hs2", n: "DS4 HyperStrike 2", p: 170 },
    { id: "sui", n: "DS4 Sui", p: 130 }
  ]},
  { id: "shell_f", t: "Shells", req: true, opts: [
    { id: "std", n: "Stock", p: 0 },
    { id: "soft", n: "Soft Touch", p: 35 }
  ]},
  { id: "shell_f_color", t: "Shell color", req: s => s.shell_f === "std", show: s => s.shell_f === "std", opts: [
    { id: "red", n: "Red", p: 0 },
    { id: "white", n: "White", p: 0 },
    { id: "black", n: "Black", p: 0 },
    { id: "purple", n: "Purple", p: 0 }
  ]},
  { id: "shell_f_color_soft", t: "Soft Touch color", req: s => s.shell_f === "soft", show: s => s.shell_f === "soft", opts: [
    { id: "black", n: "Black", p: 0 },
    { id: "white", n: "White", p: 0 },
    { id: "wine", n: "Wine Red", p: 0 },
    { id: "alpine", n: "Alpine Green", p: 0 },
    { id: "orange", n: "Orange", p: 0 }
  ]},
  { id: "shell_b_splatter_on", t: "Splatter Back Shell", req: false, opts: [
    { id: "yes", n: "Splatter Grip", p: 25 }
  ]},
  { id: "shell_b_splatter", t: "Splatter Back Shell color", req: s => s.shell_b_splatter_on === "yes", show: s => s.shell_b_splatter_on === "yes", opts: [
    { id: "black_dot", n: "Black Splatter", p: 0 },
    { id: "red_dot", n: "Red Splatter", p: 0 },
    { id: "white_dot", n: "White Splatter", p: 0 },
    { id: "gray_white_dot", n: "Light Gray White Splatter", p: 0 },
    { id: "blue_dot", n: "Blue Splatter", p: 0 }
  ]},
  { id: "usbc", t: "USB-C port", req: false, show: s => s.board === "stock" && s.shell_f !== "soft", opts: [
    { id: "yes", n: "USB-C port", p: 21 }
  ]},
  { id: "rumble", t: "Remove rumble", req: false, show: s => s.board === "stock", opts: [
    { id: "yes", n: "Yes", p: 10 }
  ]},
  { id: "add_rumble", t: "Rumble", req: false, show: s => s.board === "hs2", opts: [
    { id: "yes", n: "Add rumble", p: 5 }
  ]},
  { id: "tpad", t: "Touchpad", req: false, show: s => ["fb8k", "hs2"].includes(s.board), opts: [
    { id: "yes", n: "Capacitive touchpad", p: 20 }
  ]},
  { id: "tpsw", t: "Touchpad click switch", req: true, opts: [
    { id: "stock", n: "Stock", p: 0 },
    { id: "mouse", n: "Default Size Switch", p: 15 }
  ]},
  { id: "menusw", t: "Share&Option", req: true, opts: [
    { id: "stock", n: "Stock", p: 0 },
    { id: "mouse", n: "Default Size Switch", p: 25 }
  ]},
  { id: "pssw", t: "PS Button", req: true, opts: [
    { id: "stock", n: "Stock", p: 0 },
    { id: "mouse", n: "Tactile Switch", p: 15 }
  ]},
  { id: "trg", t: "Trigger", req: true, opts: [
    { id: "stock", n: "Stock", p: 0, show: s => s.board === "hs2" },
    { id: "fast", n: "Default Size Switch", p: 35 },
    { id: "full", n: "Full-Size Microswitch", p: 50 }
  ]},
  { id: "bmp", t: "Bumper", req: true, opts: [
    { id: "stock", n: "Stock", p: 0 },
    { id: "fast", n: "Default Size Switch", p: 35 },
    { id: "full", n: "Full-Size Microswitch", p: 50 }
  ]},
  { id: "fbtn", t: "Face buttons", req: true, opts: [
    { id: "stock", n: "Stock", p: 0 },
    { id: "mouse", n: "Default Size Switch", p: 30 },
    { id: "full", n: "Full-Size Microswitch", p: 45 }
  ]},
  { id: "dpbtn", t: "D-Pad", req: true, opts: [
    { id: "stock", n: "Stock", p: 0 },
    { id: "mouse", n: "Default Size Switch", p: 30 },
    { id: "full", n: "Full-Size Microswitch", p: 45 }
  ]},
  { id: "stick_l", t: "Left stick", req: true, opts: [
    { id: "alps", n: "Stock ALPS Stick", p: 0 },
    { id: "js13", n: "TMR Stick", p: 10 }
  ]},
  { id: "tension_l", t: "Left stick tension", req: false, show: s => !!s.stick_l, opts: [
    { id: "d0", n: "Stock", p: 0 },
    { id: "d20", n: "-20%", p: 10 },
    { id: "d30", n: "-30%", p: 10 },
    { id: "d40", n: "-40%", p: 10 }
  ]},
  { id: "stick_r", t: "Right stick", req: true, opts: [
    { id: "alps", n: "Stock ALPS Stick", p: 0 },
    { id: "js13", n: "TMR Stick", p: 10 }
  ]},
  { id: "tension_r", t: "Right stick tension", req: false, show: s => !!s.stick_r, opts: [
    { id: "d0", n: "Stock", p: 0 },
    { id: "d20", n: "-20%", p: 10 },
    { id: "d30", n: "-30%", p: 10 },
    { id: "d40", n: "-40%", p: 10 }
  ]},
  { id: "caps", t: "Stick caps", req: true, opts: [
    { id: "stock", n: "Stock", p: 0 },
    { id: "lj", n: "Lead Joy Magic Cap 2.0", p: 20 },
    { id: "zd", n: "ZD stick Cap", p: 20 }
  ]},
  { id: "pad", t: "Rear Button Quantity", req: true, opts: [
    { id: "n0", n: "None", p: 0 },
    { id: "n2", n: "Two", p: 30 },
    { id: "n4", n: "Four", p: 40 },
    { id: "n6", n: "Six", p: 50 }
  ]},
  { id: "padpos", t: "Rear Button Position", multi: true, show: s => rearButtonQty(s) > 0, opts: [
    { id: "p34", n: "Position (3+4)", p: 0 },
    { id: "p56", n: "Position (5+6)", p: 0 },
    { id: "p78", n: "Position (7+8)", p: 0 }
  ]},
  { id: "pad_switch", t: "Rear Button Switch", req: s => rearButtonQty(s) > 0, show: s => rearButtonQty(s) > 0, opts: [
    { id: "stock", n: "Stock", p: 0 },
    { id: "default", n: "Default-Size Microswitch Upgrade", p: s => rearButtonQty(s) / 2 * 10 }
  ]},
  ...[["p34", "3+4"], ["p56", "5+6"], ["p78", "7+8"]].map(([pid, lab]) =>
    ({ id: "padcap_" + pid, t: "Rear Button Cap (Position " + lab + ")", req: s => (s.padpos || []).includes(pid), show: s => (s.padpos || []).includes(pid), opts: [
      { id: "dotted", n: "Anti-Slip Dotted Button (8mm)", p: 0 },
      { id: "dsepaddle", n: "DSE-Style Paddle", p: 0 },
      { id: "blade", n: "Blade Paddle", p: 0 }
    ]})
  )
];

const isRecord = value => value !== null && typeof value === "object" && !Array.isArray(value);

function makePayPalItem(name, price) {
  return {
    name: String(name).slice(0, 127),
    quantity: "1",
    unit_amount: { currency_code: CURRENCY, value: Number(price).toFixed(2) }
  };
}

function computeClearanceSale(variantID) {
  const product = SALE_PRODUCTS[variantID];
  if (!product) return { error: "Missing or invalid HS1 clearance configuration." };
  const items = [
    makePayPalItem(product.name, SALE_PRICE),
    ...product.specs.map(spec => makePayPalItem(`Included: ${spec}`, 0))
  ];
  return {
    items,
    total: SALE_PRICE.toFixed(2),
    sku: product.sku,
    description: product.name
  };
}

function computeBuild(rawSel) {
  if (!isRecord(rawSel)) return { error: "Invalid build selections." };
  const sel = rawSel;
  const items = [];

  const padGroup = CATALOG.find(group => group.id === "pad");
  const selectedPad = padGroup.opts.find(option => option.id === sel.pad);
  const rearQty = selectedPad ? (Number(selectedPad.id.slice(1)) || 0) : 0;

  for (const group of CATALOG) {
    if (group.show && !group.show(sel)) continue;

    const visibleOptions = group.opts.filter(option => !option.show || option.show(sel));
    const isRequired = typeof group.req === "function" ? !!group.req(sel) : !!group.req;

    if (group.multi) {
      const rawChosen = sel[group.id];
      if (rawChosen !== undefined && !Array.isArray(rawChosen)) {
        return { error: `Invalid selection for ${group.t}.` };
      }
      const chosen = Array.isArray(rawChosen) ? rawChosen : [];
      const validIds = new Set(visibleOptions.map(option => option.id));
      if (chosen.some(id => typeof id !== "string" || !validIds.has(id))) {
        return { error: `Invalid selection for ${group.t}.` };
      }
      const unique = new Set(chosen);
      if (unique.size !== chosen.length) {
        return { error: `Duplicate selection for ${group.t}.` };
      }
      if (group.id === "padpos" && chosen.length !== rearQty / 2) {
        return { error: "Invalid rear button positions selected." };
      }
      for (const id of chosen) {
        const option = visibleOptions.find(item => item.id === id);
        items.push(makePayPalItem(`${group.t}: ${option.n}`, option.p));
      }
      continue;
    }

    const value = sel[group.id];
    const option = visibleOptions.find(item => item.id === value);
    if (!option) {
      if (value !== undefined && value !== null && value !== "") {
        return { error: `Invalid selection for ${group.t}.` };
      }
      if (isRequired) return { error: `Missing required selection: ${group.t}` };
      continue;
    }
    if (option.stock === 0) return { error: `Out of stock: ${option.n}` };
    const price = typeof option.p === "function" ? option.p(sel) : option.p;
    if (!Number.isFinite(price) || price < 0) {
      return { error: `Invalid price for ${group.t}.` };
    }
    items.push(makePayPalItem(`${group.t}: ${option.n}`, price));
  }

  const totalCents = items.reduce((sum, item) => {
    return sum + Math.round(Number(item.unit_amount.value) * 100);
  }, 0);

  return { items, total: (totalCents / 100).toFixed(2) };
}

function normalizePromoCode(value) {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value !== "string") return undefined;
  const code = value.trim().toUpperCase();
  if (!code) return null;
  return /^[A-Z0-9]{3,32}$/.test(code) ? code : undefined;
}

function moneyToCents(value) {
  const amount = typeof value === "number" || typeof value === "string" ? Number(value) : NaN;
  if (!Number.isFinite(amount) || amount < 0) return null;
  const cents = Math.round(amount * 100);
  return Number.isSafeInteger(cents) ? cents : null;
}

function makePromoQuote(codeValue, grossTotal) {
  const promoCode = normalizePromoCode(codeValue);
  if (promoCode === undefined) return { error: "Invalid promo code format.", code: "PROMO_INVALID" };
  const grossCents = moneyToCents(grossTotal);
  if (grossCents === null) return { error: "Invalid order total.", code: "INVALID_ORDER" };
  if (!promoCode) {
    return {
      promoCode: null,
      percentOff: 0,
      grossTotal: (grossCents / 100).toFixed(2),
      discountAmount: "0.00",
      total: (grossCents / 100).toFixed(2)
    };
  }
  const definition = PROMO_CODES[promoCode];
  if (!definition) return { error: "Promo code not found.", code: "PROMO_INVALID" };
  const discountCents = Math.round(grossCents * definition.percentOff / 100);
  return {
    promoCode,
    percentOff: definition.percentOff,
    grossTotal: (grossCents / 100).toFixed(2),
    discountAmount: (discountCents / 100).toFixed(2),
    total: ((grossCents - discountCents) / 100).toFixed(2)
  };
}

function getCheckoutDetails(body) {
  if (body.mode !== undefined && !["custom", "sales"].includes(body.mode)) {
    return { error: "Invalid order mode." };
  }
  const isSale = body.mode === "sales";
  const build = isSale ? computeClearanceSale(body.saleVariant) : computeBuild(body.sel);
  if (build.error) return build;
  const sku = isSale ? build.sku
    : body.sel?.board === "hs2" ? "hs2_prebuild"
    : body.sel?.board === "sui" ? "sui"
    : null;
  return { isSale, build, sku, mode: isSale ? "sales" : "custom" };
}

function cleanPromoState(raw, now = Date.now()) {
  const used = Number.isInteger(raw?.used) && raw.used >= 0 ? raw.used : 0;
  const reservations = {};
  if (isRecord(raw?.reservations)) {
    for (const [orderID, expiresAt] of Object.entries(raw.reservations)) {
      if (typeof expiresAt === "number" && Number.isFinite(expiresAt) && expiresAt > now) {
        reservations[orderID] = expiresAt;
      }
    }
  }
  return { used, reservations };
}

function corsHeaders() {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    "Access-Control-Max-Age": "86400"
  };
}

function jsonResponse(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...corsHeaders()
    }
  });
}

async function parseJsonResponse(response) {
  try {
    return await response.json();
  } catch {
    return {};
  }
}

async function getPayPalAccessToken(env) {
  if (!env.PAYPAL_CLIENT_ID || !env.PAYPAL_SECRET) {
    throw new Error("PayPal credentials are not configured on the Worker.");
  }

  const paypalEnv = String(env.PAYPAL_ENV || "live").trim().toLowerCase();
  if (paypalEnv !== "sandbox" && paypalEnv !== "live") {
    throw new Error('PAYPAL_ENV must be either "sandbox" or "live".');
  }

  const base = paypalEnv === "sandbox"
    ? "https://api-m.sandbox.paypal.com"
    : "https://api-m.paypal.com";
  const auth = btoa(`${env.PAYPAL_CLIENT_ID}:${env.PAYPAL_SECRET}`);
  const response = await fetch(`${base}/v1/oauth2/token`, {
    method: "POST",
    headers: {
      Authorization: `Basic ${auth}`,
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json"
    },
    body: "grant_type=client_credentials"
  });
  const data = await parseJsonResponse(response);

  if (!response.ok || typeof data.access_token !== "string") {
    throw new Error(data.error_description || data.message || "PayPal authentication failed.");
  }
  return { base, token: data.access_token };
}

function paypalError(data, fallback) {
  const detail = Array.isArray(data?.details)
    ? data.details.find(item => typeof item?.description === "string")?.description
    : undefined;
  if (typeof data?.message === "string" && data.message) return data.message;
  return detail || fallback;
}

function tokenMatches(expected, supplied) {
  if (typeof expected !== "string" || typeof supplied !== "string" || !expected || expected.length !== supplied.length) {
    return false;
  }
  let difference = 0;
  for (let i = 0; i < expected.length; i++) {
    difference |= expected.charCodeAt(i) ^ supplied.charCodeAt(i);
  }
  return difference === 0;
}

// Durable Objects persist inventory between Worker requests and serialize updates.
// INITIAL_STOCK values seed only SKUs that do not yet have a stored count.
const INVENTORY_OBJECT_NAME = "3axiscontroller-inventory";

async function inventoryRequest(env, path, payload = {}) {
  if (!env.INVENTORY) {
    throw new Error("The INVENTORY Durable Object binding is not configured.");
  }
  const id = env.INVENTORY.idFromName(INVENTORY_OBJECT_NAME);
  const stub = env.INVENTORY.get(id);
  const response = await stub.fetch(`https://inventory.internal${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload)
  });
  return { response, data: await parseJsonResponse(response) };
}

export class InventoryDO {
  constructor(ctx, env) {
    this.ctx = ctx;
  }

  async fetch(request) {
    const url = new URL(request.url);
    if (request.method !== "POST") {
      return jsonResponse({ error: "Method not allowed" }, 405);
    }

    let body;
    try {
      body = await request.json();
    } catch {
      return jsonResponse({ error: "Request body must be valid JSON." }, 400);
    }
    if (!isRecord(body)) {
      return jsonResponse({ error: "Request body must be a JSON object." }, 400);
    }

    if (url.pathname === "/check-stock") {
      const sku = body.sku === undefined ? "hs1" : body.sku;
      if (!hasInventorySku(sku)) {
        return jsonResponse({ error: "Invalid inventory SKU." }, 400);
      }
      const baseSku = baseInventorySku(sku);
      const stockKey = `stock:${baseSku}`;
      const result = await this.ctx.storage.transaction(async tx => {
        let stock = await tx.get(stockKey);
        if (stock === undefined) {
          stock = INITIAL_STOCK[baseSku];
          await tx.put(stockKey, stock);
        }
        const isVariant = SALE_PRODUCT_BY_SKU.has(sku);
        const sold = isVariant ? await tx.get(`sold:${sku}`) : false;
        return {
          available: isVariant ? (stock > 0 && !sold ? 1 : 0) : stock,
          totalAvailable: stock
        };
      });
      if (!Number.isInteger(result.available) || result.available < 0 ||
          !Number.isInteger(result.totalAvailable) || result.totalAvailable < 0) {
        return jsonResponse({ error: `Stored ${baseSku} inventory value is invalid.` }, 500);
      }
      return jsonResponse({ sku, ...result });
    }

    if (url.pathname === "/admin/restore-test-stock") {
      const result = await this.ctx.storage.transaction(async tx => {
        const markerKey = "admin:restore-sandbox-test-stock-v1";
        const alreadyRestored = await tx.get(markerKey);
        const currentStock = await tx.get("stock:hs1");
        if (alreadyRestored) {
          return { state: "already_restored", stockRemaining: currentStock };
        }
        await tx.put("stock:hs1", INITIAL_STOCK.hs1);
        await tx.put(markerKey, { restoredAt: Date.now(), stock: INITIAL_STOCK.hs1 });
        return { state: "restored", stockRemaining: INITIAL_STOCK.hs1 };
      });
      return jsonResponse(result);
    }

    if (url.pathname === "/record-order") {
      const orderID = typeof body.orderID === "string" ? body.orderID.trim() : "";
      const sku = body.sku === null ? null : hasInventorySku(body.sku) ? body.sku : undefined;
      const promoCode = normalizePromoCode(body.promoCode);
      const promoDefinition = promoCode ? PROMO_CODES[promoCode] : null;
      const mode = ["sales", "custom"].includes(body.mode) ? body.mode : undefined;
      const grossCents = moneyToCents(body.grossTotal);
      const discountCents = moneyToCents(body.discountAmount);
      const totalCents = moneyToCents(body.total);
      const expectedDiscountCents = promoDefinition && grossCents !== null
        ? Math.round(grossCents * promoDefinition.percentOff / 100)
        : 0;
      const items = Array.isArray(body.items) ? body.items.slice(0, 40).map(item => {
        const priceCents = moneyToCents(item?.price);
        return {
          name: typeof item?.name === "string" ? item.name.slice(0, 127) : "Controller item",
          price: priceCents === null ? "0.00" : (priceCents / 100).toFixed(2)
        };
      }) : [];
      if (!orderID || orderID.length > 128 || sku === undefined || !mode ||
          (promoCode !== null && (promoCode === undefined || !promoDefinition)) ||
          grossCents === null || discountCents === null || totalCents === null ||
          discountCents !== expectedDiscountCents || totalCents !== grossCents - discountCents) {
        return jsonResponse({ error: "Invalid inventory order record." }, 400);
      }
      const total = (totalCents / 100).toFixed(2);
      const grossTotal = (grossCents / 100).toFixed(2);
      const discountAmount = (discountCents / 100).toFixed(2);
      const result = await this.ctx.storage.transaction(async tx => {
        const key = `order:${orderID}`;
        const existing = await tx.get(key);
        if (existing) {
          return existing.sku === sku && existing.total === total &&
            (existing.promoCode || null) === promoCode
            ? { ok: true, duplicate: true }
            : { ok: false, error: "Order inventory record already exists with different data." };
        }
        const record = {
          sku,
          mode,
          total,
          grossTotal,
          discountAmount,
          promoCode,
          percentOff: promoDefinition?.percentOff || 0,
          items,
          state: "created",
          createdAt: Date.now()
        };
        await tx.put(key, record);
        return { ok: true };
      });
      return jsonResponse(result, result.ok ? 200 : 409);
    }

    if (url.pathname === "/promo-status") {
      const code = normalizePromoCode(body.code);
      const definition = code ? PROMO_CODES[code] : null;
      if (!code || code === undefined || !definition) {
        return jsonResponse({ error: "Promo code not found.", code: "PROMO_INVALID" }, 400);
      }
      const now = Date.now();
      const status = await this.ctx.storage.transaction(async tx => {
        const key = `promo:${code}`;
        const state = cleanPromoState(await tx.get(key), now);
        await tx.put(key, state);
        const reserved = Object.keys(state.reservations).length;
        return {
          used: state.used,
          reserved,
          maxUses: definition.maxUses,
          remainingUses: Math.max(0, definition.maxUses - state.used - reserved)
        };
      });
      return jsonResponse({ promoCode: code, percentOff: definition.percentOff, ...status });
    }

    if (url.pathname === "/reserve-promo") {
      const orderID = typeof body.orderID === "string" ? body.orderID.trim() : "";
      if (!orderID || orderID.length > 128) {
        return jsonResponse({ error: "Invalid orderID." }, 400);
      }
      const now = Date.now();
      const result = await this.ctx.storage.transaction(async tx => {
        const orderKey = `order:${orderID}`;
        const record = await tx.get(orderKey);
        if (!record) return { ok: false, status: 404, error: "Order tracking record not found." };
        if (!record.promoCode) return { ok: true, noPromo: true };
        const definition = PROMO_CODES[record.promoCode];
        if (!definition) return { ok: false, status: 409, error: "Stored promo code is invalid." };
        const stateKey = `promo:${record.promoCode}`;
        const state = cleanPromoState(await tx.get(stateKey), now);
        if (state.reservations[orderID]) {
          await tx.put(stateKey, state);
          return { ok: true, duplicate: true };
        }
        const activeReservations = Object.keys(state.reservations).length;
        if (state.used + activeReservations >= definition.maxUses) {
          await tx.put(stateKey, state);
          return {
            ok: false,
            status: 409,
            code: "PROMO_LIMIT_REACHED",
            error: "This promo code has reached its redemption limit. The order has not been charged."
          };
        }
        state.reservations[orderID] = now + PROMO_CAPTURE_RESERVATION_TTL_MS;
        await tx.put(stateKey, state);
        return { ok: true, expiresAt: state.reservations[orderID] };
      });
      const status = result.ok ? 200 : result.status || 409;
      return jsonResponse(result, status);
    }

    if (url.pathname === "/get-order") {
      const orderID = typeof body.orderID === "string" ? body.orderID.trim() : "";
      if (!orderID || orderID.length > 128) {
        return jsonResponse({ error: "Invalid orderID." }, 400);
      }
      const record = await this.ctx.storage.get(`order:${orderID}`);
      return jsonResponse(record ? { found: true, ...record } : { found: false });
    }

    if (url.pathname === "/commit-capture") {
      const orderID = typeof body.orderID === "string" ? body.orderID.trim() : "";
      if (!orderID || orderID.length > 128) {
        return jsonResponse({ error: "Invalid orderID." }, 400);
      }
      const result = await this.ctx.storage.transaction(async tx => {
        const key = `order:${orderID}`;
        const record = await tx.get(key);
        if (!record) return { state: "not_tracked" };
        if (record.sku !== null && !hasInventorySku(record.sku)) {
          throw new Error("Stored inventory SKU is invalid.");
        }
        const isVariant = record.sku !== null && SALE_PRODUCT_BY_SKU.has(record.sku);
        const baseSku = record.sku === null ? null : baseInventorySku(record.sku);
        const stockKey = baseSku === null ? null : `stock:${baseSku}`;
        if (record.state === "captured") {
          const totalStock = stockKey ? await tx.get(stockKey) : undefined;
          const variantSold = isVariant ? await tx.get(`sold:${record.sku}`) : false;
          const stockRemaining = isVariant
            ? (variantSold || totalStock === 0 ? 0 : 1)
            : totalStock;
          return {
            state: "already_captured",
            sku: record.sku,
            stockRemaining: Number.isInteger(stockRemaining) && stockRemaining >= 0
              ? stockRemaining
              : record.stockRemaining,
            totalStockRemaining: totalStock
          };
        }
        if (record.state === "out_of_stock_after_capture") {
          return { state: "out_of_stock", sku: record.sku, stockRemaining: 0 };
        }
        if (record.promoCode) {
          const definition = PROMO_CODES[record.promoCode];
          if (!definition) throw new Error("Stored promo code is invalid.");
          const promoKey = `promo:${record.promoCode}`;
          const promoState = cleanPromoState(await tx.get(promoKey));
          if (!promoState.reservations[orderID]) {
            return { state: "promo_reservation_missing", sku: record.sku };
          }
          delete promoState.reservations[orderID];
          promoState.used += 1;
          await tx.put(promoKey, promoState);
        }
        if (record.sku === null) {
          await tx.put(key, { ...record, state: "captured", capturedAt: Date.now() });
          return { state: "no_stock_item", sku: null };
        }

        let stock = await tx.get(stockKey);
        if (stock === undefined) {
          stock = INITIAL_STOCK[baseSku];
          await tx.put(stockKey, stock);
        }
        if (!Number.isInteger(stock) || stock < 0) {
          throw new Error(`Stored ${baseSku} inventory value is invalid.`);
        }
        if (isVariant && await tx.get(`sold:${record.sku}`)) {
          await tx.put(key, { ...record, state: "out_of_stock_after_capture", capturedAt: Date.now() });
          return { state: "out_of_stock", sku: record.sku, stockRemaining: 0, totalStockRemaining: stock };
        }
        if (stock === 0) {
          await tx.put(key, { ...record, state: "out_of_stock_after_capture", capturedAt: Date.now() });
          return { state: "out_of_stock", sku: record.sku, stockRemaining: 0, totalStockRemaining: 0 };
        }

        const remaining = stock - 1;
        await tx.put(stockKey, remaining);
        if (isVariant) {
          await tx.put(`sold:${record.sku}`, { orderID, soldAt: Date.now() });
        }
        const variantStockRemaining = isVariant ? 0 : remaining;
        await tx.put(key, {
          ...record,
          state: "captured",
          stockRemaining: variantStockRemaining,
          totalStockRemaining: remaining,
          capturedAt: Date.now()
        });
        return {
          state: "decremented",
          sku: record.sku,
          stockRemaining: variantStockRemaining,
          totalStockRemaining: remaining
        };
      });
      return jsonResponse(result);
    }

    return jsonResponse({ error: "Not found" }, 404);
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders() });
    }
    if (url.pathname === "/admin/restore-test-stock") {
      if (request.method !== "POST") {
        return jsonResponse({ error: "Method not allowed" }, 405);
      }
      const authorization = request.headers.get("Authorization") || "";
      const suppliedToken = authorization.match(/^Bearer\s+(.+)$/i)?.[1]?.trim() || "";
      if (!tokenMatches(env.INVENTORY_ADMIN_TOKEN, suppliedToken)) {
        return jsonResponse({ error: "Not found" }, 404);
      }
      try {
        const result = await inventoryRequest(env, "/admin/restore-test-stock");
        return jsonResponse(result.data, result.response.status);
      } catch (error) {
        return jsonResponse({ error: error?.message || "Inventory restore failed." }, 500);
      }
    }
    if (request.method === "GET" && url.pathname === "/inventory") {
      try {
        const stock = {};
        const skus = [...Object.keys(INITIAL_STOCK), ...SALE_PRODUCT_BY_SKU.keys()];
        for (const sku of skus) {
          const result = await inventoryRequest(env, "/check-stock", { sku });
          if (!result.response.ok || !Number.isInteger(result.data.available) || result.data.available < 0) {
            return jsonResponse({ error: result.data.error || `Inventory lookup failed for ${sku}.` }, 500);
          }
          stock[sku] = result.data.available;
        }
        return jsonResponse(stock);
      } catch (error) {
        return jsonResponse({ error: error?.message || "Inventory lookup failed." }, 500);
      }
    }
    if (request.method !== "POST") {
      return jsonResponse({ error: "Method not allowed" }, 405);
    }

    if (!["/validate-promo", "/create-order", "/capture-order"].includes(url.pathname)) {
      return jsonResponse({ error: "Not found" }, 404);
    }

    let body;
    try {
      body = await request.json();
    } catch {
      return jsonResponse({ error: "Request body must be valid JSON." }, 400);
    }
    if (!isRecord(body)) {
      return jsonResponse({ error: "Request body must be a JSON object." }, 400);
    }

    try {
      if (url.pathname === "/validate-promo") {
        const details = getCheckoutDetails(body);
        if (details.error) return jsonResponse({ error: details.error }, 400);
        const quote = makePromoQuote(body.promoCode, details.build.total);
        if (quote.error) return jsonResponse({ error: quote.error, code: quote.code }, 400);
        if (!quote.promoCode) return jsonResponse({ error: "Enter a promo code.", code: "PROMO_REQUIRED" }, 400);
        if (!env.INVENTORY) {
          return jsonResponse({ error: "Promo redemption tracking is unavailable." }, 503);
        }
        const status = await inventoryRequest(env, "/promo-status", { code: quote.promoCode });
        if (!status.response.ok) {
          return jsonResponse({ error: status.data.error || "Could not verify this promo code." }, 503);
        }
        if (status.data.remainingUses < 1) {
          return jsonResponse({
            error: "This promo code has reached its redemption limit.",
            code: "PROMO_LIMIT_REACHED"
          }, 409);
        }
        return jsonResponse({ ...quote, remainingUses: status.data.remainingUses });
      }

      if (url.pathname === "/create-order") {
        const details = getCheckoutDetails(body);
        if (details.error) return jsonResponse({ error: details.error }, 400);
        const { build, isSale, sku } = details;
        const quote = makePromoQuote(body.promoCode, build.total);
        if (quote.error) return jsonResponse({ error: quote.error, code: quote.code }, 400);
        if (!env.INVENTORY) {
          return jsonResponse({ error: "The INVENTORY Durable Object binding is not configured." }, 503);
        }
        if (quote.promoCode) {
          const promoStatus = await inventoryRequest(env, "/promo-status", { code: quote.promoCode });
          if (!promoStatus.response.ok) {
            return jsonResponse({ error: "Could not verify promo availability." }, 503);
          }
          if (promoStatus.data.remainingUses < 1) {
            return jsonResponse({
              error: "This promo code has reached its redemption limit.",
              code: "PROMO_LIMIT_REACHED"
            }, 409);
          }
        }
        if (sku) {
          const inventory = await inventoryRequest(env, "/check-stock", { sku });
          if (!inventory.response.ok || !Number.isInteger(inventory.data.available) || inventory.data.available < 0) {
            return jsonResponse({ error: `Could not verify ${sku} inventory. Please try again.` }, 503);
          }
          if (inventory.data.available < 1) {
            const productName = SALE_PRODUCT_BY_SKU.get(sku)?.name
              || (sku === "hs2_prebuild" ? "Hyper Strike 2" : "DS4 Sui");
            return jsonResponse({ error: `Out of stock: ${productName}.` }, 409);
          }
        }

        const { base, token } = await getPayPalAccessToken(env);
        const description = isSale
          ? `VectorForge ${build.description}`
          : "VectorForge Custom Controller build";
        const response = await fetch(`${base}/v2/checkout/orders`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
            Accept: "application/json"
          },
          body: JSON.stringify({
            intent: "CAPTURE",
            purchase_units: [{
              description: description.slice(0, 127),
              amount: {
                currency_code: CURRENCY,
                value: quote.total,
                breakdown: {
                  item_total: { currency_code: CURRENCY, value: quote.grossTotal },
                  ...(quote.promoCode ? {
                    discount: { currency_code: CURRENCY, value: quote.discountAmount }
                  } : {})
                }
              },
              items: build.items
            }]
          })
        });
        const order = await parseJsonResponse(response);
        if (!response.ok || typeof order.id !== "string") {
          const status = response.status >= 400 ? response.status : 502;
          return jsonResponse({
            error: paypalError(order, "PayPal could not create the order.")
          }, status);
        }

        const tracked = await inventoryRequest(env, "/record-order", {
          orderID: order.id,
          sku,
          mode: details.mode,
          grossTotal: quote.grossTotal,
          discountAmount: quote.discountAmount,
          promoCode: quote.promoCode,
          total: quote.total,
          items: build.items.map(item => ({ name: item.name, price: item.unit_amount.value }))
        });
        if (!tracked.response.ok) {
          return jsonResponse({
            error: "The PayPal order was created but could not be registered for inventory tracking. Please restart checkout."
          }, 503);
        }
        return jsonResponse({ id: order.id });
      }

      if (url.pathname === "/capture-order") {
        const orderID = typeof body.orderID === "string" ? body.orderID.trim() : "";
        if (!orderID || orderID.length > 128) {
          return jsonResponse({ error: "Missing or invalid orderID." }, 400);
        }
        if (!env.INVENTORY) {
          return jsonResponse({ error: "The INVENTORY Durable Object binding is not configured." }, 503);
        }

        const tracked = await inventoryRequest(env, "/get-order", { orderID });
        if (!tracked.response.ok || !tracked.data.found) {
          return jsonResponse({ error: "Order tracking record not found. Please restart checkout." }, 409);
        }
        if (tracked.data.state === "captured") {
          let stockRemaining = tracked.data.stockRemaining;
          if (hasInventorySku(tracked.data.sku)) {
            const currentInventory = await inventoryRequest(env, "/check-stock", { sku: tracked.data.sku });
            if (!currentInventory.response.ok || !Number.isInteger(currentInventory.data.available) || currentInventory.data.available < 0) {
              return jsonResponse({ error: `Could not verify ${tracked.data.sku} inventory. Please contact support.` }, 503);
            }
            stockRemaining = currentInventory.data.available;
          }
          return jsonResponse({
            id: orderID,
            status: "COMPLETED",
            inventoryStatus: hasInventorySku(tracked.data.sku) ? "ALREADY_UPDATED" : "NOT_APPLICABLE",
            sku: tracked.data.sku,
            stockRemaining
          });
        }
        if (tracked.data.state === "out_of_stock_after_capture") {
          return jsonResponse({
            id: orderID,
            status: "COMPLETED",
            inventoryStatus: "OUT_OF_STOCK",
            sku: tracked.data.sku,
            stockRemaining: 0,
            error: "Payment was captured, but inventory ran out during checkout. A refund is required."
          });
        }
        const { base, token } = await getPayPalAccessToken(env);
        if (tracked.data.promoCode) {
          const approvalResponse = await fetch(`${base}/v2/checkout/orders/${encodeURIComponent(orderID)}`, {
            headers: {
              Authorization: `Bearer ${token}`,
              Accept: "application/json"
            }
          });
          const paypalOrder = await parseJsonResponse(approvalResponse);
          if (!approvalResponse.ok) {
            return jsonResponse({ error: paypalError(paypalOrder, "Could not verify PayPal order approval.") }, approvalResponse.status);
          }
          if (paypalOrder.status !== "APPROVED") {
            return jsonResponse({ error: "PayPal approval is not complete; no promo redemption was reserved." }, 409);
          }
          const reservation = await inventoryRequest(env, "/reserve-promo", { orderID });
          if (reservation.data.code === "PROMO_LIMIT_REACHED") {
            return jsonResponse({
              error: "This promo code has already reached its limit. The order was not charged; restart checkout without the code.",
              code: "PROMO_LIMIT_REACHED",
              orderNotCaptured: true
            }, 409);
          }
          if (!reservation.response.ok) {
            return jsonResponse({ error: reservation.data.error || "Could not reserve this promo redemption." }, reservation.response.status);
          }
          if (!reservation.data.ok) {
            return jsonResponse({ error: reservation.data.error || "Could not reserve this promo redemption." }, 503);
          }
        }

        const response = await fetch(
          `${base}/v2/checkout/orders/${encodeURIComponent(orderID)}/capture`,
          {
            method: "POST",
            headers: {
              Authorization: `Bearer ${token}`,
              "Content-Type": "application/json",
              Accept: "application/json"
            }
          }
        );
        const capture = await parseJsonResponse(response);
        if (!response.ok || typeof capture.id !== "string") {
          const status = response.status >= 400 ? response.status : 502;
          return jsonResponse({
            error: paypalError(capture, "PayPal could not capture the order.")
          }, status);
        }

        const status = capture.status || "UNKNOWN";
        if (status !== "COMPLETED") {
          return jsonResponse({ id: capture.id, status, inventoryStatus: "NOT_UPDATED", sku: tracked.data.sku });
        }

        const inventory = await inventoryRequest(env, "/commit-capture", { orderID });
        if (!inventory.response.ok) {
          return jsonResponse({
            id: capture.id,
            status,
            inventoryStatus: "UPDATE_FAILED",
            sku: tracked.data.sku,
            error: "Payment was captured, but the inventory counter could not be updated. Please contact support."
          });
        }
        if (inventory.data.state === "out_of_stock") {
          return jsonResponse({
            id: capture.id,
            status,
            inventoryStatus: "OUT_OF_STOCK",
            sku: inventory.data.sku || tracked.data.sku,
            stockRemaining: 0,
            error: "Payment was captured, but inventory ran out during checkout. A refund is required."
          });
        }
        if (inventory.data.state === "not_tracked") {
          return jsonResponse({
            id: capture.id,
            status,
            inventoryStatus: "UPDATE_FAILED",
            sku: tracked.data.sku,
            error: "Payment was captured, but no inventory order record was found. Please contact support."
          });
        }
        if (inventory.data.state === "promo_reservation_missing") {
          return jsonResponse({
            id: capture.id,
            status,
            inventoryStatus: "UPDATE_FAILED",
            sku: tracked.data.sku,
            error: "Payment was captured but the promo redemption could not be finalized. Please contact VectorForge."
          }, 503);
        }
        const inventoryStatus = inventory.data.state === "decremented"
          ? "UPDATED"
          : inventory.data.state === "already_captured"
            ? "ALREADY_UPDATED"
            : "NOT_APPLICABLE";
        return jsonResponse({
          id: capture.id,
          status,
          inventoryStatus,
          sku: inventory.data.sku || tracked.data.sku,
          stockRemaining: inventory.data.stockRemaining
        });
      }

      return jsonResponse({ error: "Not found" }, 404);
    } catch (error) {
      return jsonResponse({ error: error?.message || "Server error" }, 500);
    }
  }
};
