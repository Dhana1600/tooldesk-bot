import { Telegraf, Markup } from "telegraf";

const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const API_BASE = process.env.TOOLDESK_API_URL || "https://tooldesk-production.up.railway.app";
const ADMIN_KEY = process.env.ADMIN_SYNC_KEY || "";
const ADMIN_CHAT_ID = String(process.env.ADMIN_CHAT_ID || "").trim();
const SUPPORT_HANDLE = process.env.SUPPORT_HANDLE || "@ToolDeskSupport";
const ANNOUNCEMENTS_URL = process.env.ANNOUNCEMENTS_URL || API_BASE;

// Set BINANCE_PAY_ID in Railway Variables (e.g. 1050288624)
const BINANCE_PAY_ID = process.env.BINANCE_PAY_ID || "1050288624";

if (!BOT_TOKEN) {
  console.error("Missing TELEGRAM_BOT_TOKEN");
  process.exit(1);
}

const bot = new Telegraf(BOT_TOKEN);

const CATEGORY_RULES = [
  { key: "cursor", label: "⚡ Cursor" },
  { key: "chatgpt", label: "🤖 ChatGPT" },
  { key: "claude", label: "✨ Claude" },
  { key: "canva", label: "🎨 Canva" },
  { key: "capcut", label: "🎬 CapCut" },
  { key: "office", label: "📘 Office 365" },
  { key: "adobe", label: "🅰️ Adobe" },
  { key: "github", label: "🐙 GitHub" },
  { key: "railway", label: "🚂 Railway" },
  { key: "gemini", label: "💎 Gemini" },
  { key: "youtube", label: "▶️ YouTube" },
  { key: "vpn", label: "🛡️ VPN" },
  { key: "jetbrains", label: "🧠 JetBrains" },
  { key: "other", label: "📦 Other" }
];

let cachedProducts = [];
let lastFetch = 0;

// userId -> { productId, productName, unitPrice, maxQty }
const pendingQty = new Map();
// userId -> { productId, productName, unitPrice, qty, total, paymentMethod, awaitingContact, defaultName, defaultContact }
const pendingContact = new Map();
// userId -> { orderId, qty, total, paymentMethod, awaitingProof }
const pendingProof = new Map();

function isAdmin(ctx) {
  if (!ADMIN_CHAT_ID) return false;
  return String(ctx.from?.id || "") === ADMIN_CHAT_ID;
}

async function getProducts(force = false) {
  const now = Date.now();
  if (!force && cachedProducts.length && now - lastFetch < 60_000) {
    return cachedProducts;
  }
  const res = await fetch(`${API_BASE}/api/products`);
  if (!res.ok) {
    throw new Error(`Products fetch failed: ${res.status}`);
  }
  const data = await res.json();
  cachedProducts = Array.isArray(data) ? data : (data.products || []);
  lastFetch = now;
  return cachedProducts;
}

function getPriceNum(item) {
  if (!item) return null;
  const raw =
    item.price ??
    item.finalPrice ??
    item.sellPrice ??
    item.sellingPrice ??
    item.markupPrice ??
    item.retailPrice ??
    item.usdPrice ??
    item.amount;
  const num = Number(raw);
  return Number.isFinite(num) ? num : null;
}

function formatPrice(item) {
  const num = getPriceNum(item);
  return num !== null ? num.toFixed(2) : "N/A";
}

function getStock(item) {
  const raw = item?.stock ?? item?.quantity ?? item?.available;
  const num = Number(raw);
  return Number.isFinite(num) && num > 0 ? Math.floor(num) : null;
}

function getSold(item) {
  const raw = item?.sold ?? item?.ordersCount;
  const num = Number(raw);
  return Number.isFinite(num) && num >= 0 ? Math.floor(num) : null;
}

function detectCategory(name = "") {
  const lower = String(name).toLowerCase();
  for (const rule of CATEGORY_RULES) {
    if (rule.key !== "other" && lower.includes(rule.key)) {
      return rule.key;
    }
  }
  return "other";
}

function buildCategoryGrid(products) {
  const counts = new Map();
  for (const p of products) {
    const cat = detectCategory(p.name || p.title || "");
    counts.set(cat, (counts.get(cat) || 0) + 1);
  }

  const activeRules = CATEGORY_RULES.filter((r) => (counts.get(r.key) || 0) > 0);
  const list = activeRules.length ? activeRules : CATEGORY_RULES.slice(0, 6);

  const rows = [];
  for (let i = 0; i < list.length; i += 3) {
    rows.push(
      list.slice(i, i + 3).map((r) =>
        Markup.button.callback(`${r.label} (${counts.get(r.key) || 0})`, `CAT_${r.key}`)
      )
    );
  }
  rows.push([Markup.button.callback("🔄 Refresh products", "REFRESH_PRODUCTS")]);
  return Markup.inlineKeyboard(rows);
}

function welcomeText() {
  return [
    "☁️ *Welcome to ToolDesk* ❤️",
    "",
    "🛒 Shop 24/7: Select product → Quantity → Pay with Binance → Receive your item",
    "",
    "⚠️ Please read the product description carefully before purchasing.",
    "♻️ Refunds are only provided for issues originating from the Shop.",
    "Refund amount = (Total price / Warranty period) × Remaining warranty days.",
    "",
    "🧾 If you encounter an issue with an account, send your Order ID and a screenshot of the error to Support.",
    "",
    `☎️ Support: ${SUPPORT_HANDLE}`,
    `📣 Announcements: ${ANNOUNCEMENTS_URL}`
  ].join("\n");
}

async function sendHome(ctx, forceRefresh = false) {
  try {
    const products = await getProducts(forceRefresh);
    await ctx.reply(welcomeText(), {
      parse_mode: "Markdown",
      ...buildCategoryGrid(products)
    });
  } catch (err) {
    console.error("HOME_ERR:", err);
    await ctx.reply("Unable to load store products. Please try again shortly.");
  }
}

async function showPaymentMethods(ctx, session) {
  const totalText = session.unitPrice !== null ? `$${session.total.toFixed(2)}` : "N/A";
  await ctx.reply(
    [
      "Choose payment method:",
      `Qty: *${session.qty}*`,
      `Total: *${totalText}* (${session.qty} × ${session.productName})`
    ].join("\n"),
    {
      parse_mode: "Markdown",
      ...Markup.inlineKeyboard([
        [Markup.button.callback("🔶 Pay with Binance", "PAY_BINANCE")],
        [Markup.button.callback("❌ Cancel", "CANCEL_FLOW")]
      ])
    }
  );
}

async function submitOrder(ctx, session) {
  const clientOrderRef = `TD-${Date.now()}-${ctx.from.id}-${Math.random().toString(36).slice(2, 7)}`;
  const totalText = session.unitPrice !== null ? `$${session.total.toFixed(2)}` : "N/A";

  const res = await fetch(`${API_BASE}/api/orders`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Idempotency-Key": clientOrderRef,
      "X-Client-Order-Ref": clientOrderRef,
      ...(ADMIN_KEY ? { "x-admin-key": ADMIN_KEY } : {})
    },
    body: JSON.stringify({
      clientOrderRef,
      idempotencyKey: clientOrderRef,
      productId: session.productId,
      toolId: session.productId,
      itemId: session.productId,
      quantity: session.qty,
      qty: session.qty,
      totalAmount: session.total,
      paymentMethod: session.paymentMethod,
      buyerName: session.buyerName,
      buyerContact: session.buyerContact,
      customerName: session.buyerName,
      email: session.buyerContact.includes("@")
        ? session.buyerContact
        : `${ctx.from.id}@telegram.local`,
      channel: "telegram",
      telegramUserId: ctx.from.id,
      telegramUsername: ctx.from.username || "",
      productName: session.productName,
      notes: `Qty: ${session.qty} | Payment Method: ${session.paymentMethod}`
    })
  });

  if (!res.ok) {
    const errText = await res.text();
    console.error("ORDER_API_ERROR:", res.status, errText);
    return ctx.reply(
      `Could not place order (${res.status}). Checkout on the web store: ${API_BASE}`
    );
  }

  const order = await res.json();
  const orderId = order.id || order.orderId || clientOrderRef;

  pendingProof.set(ctx.from.id, {
    orderId,
    qty: session.qty,
    total: totalText,
    paymentMethod: session.paymentMethod,
    awaitingProof: false
  });

  await ctx.reply(
    [
      `✅ *Order created!* ID: \`${orderId}\``,
      "",
      `📦 *Item:* ${session.productName}`,
      `🔢 *Qty:* ${session.qty}`,
      `💵 *Total:* ${totalText}`,
      `💳 *Payment Method:* ${session.paymentMethod}`,
      `🔶 *Binance Pay ID:* \`${BINANCE_PAY_ID}\``,
      "",
      "1. Send the exact amount via *Binance Pay*.",
      "2. Tap *I Have Paid* below, then send your *TXID / reference* or *screenshot*.",
      `3. Need help? Contact ${SUPPORT_HANDLE}.`
    ].join("\n"),
    {
      parse_mode: "Markdown",
      ...Markup.inlineKeyboard([
        [Markup.button.callback("💳 I Have Paid", `PAID_${orderId}`)],
        [Markup.button.callback("⬅️ Back to Categories", "REFRESH_PRODUCTS")]
      ])
    }
  );
}

async function syncOrderStatus(orderId, status, proofRef, adminId) {
  try {
    const res = await fetch(`${API_BASE}/api/orders/${encodeURIComponent(orderId)}/status`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(ADMIN_KEY ? { "x-admin-key": ADMIN_KEY } : {})
      },
      body: JSON.stringify({
        status,
        proofRef: proofRef || "",
        adminId: String(adminId || "")
      })
    });
    if (!res.ok) {
      const txt = await res.text();
      console.error("STATUS_SYNC_ERR:", res.status, txt);
    }
  } catch (err) {
    console.error("STATUS_SYNC_FAILED:", err.message);
  }
}

async function notifyAdminProof(ctx, proof, details) {
  if (!ADMIN_CHAT_ID) return;
  try {
    await bot.telegram.sendMessage(
      ADMIN_CHAT_ID,
      [
        "🧾 *New Payment Proof*",
        `Order ID: \`${proof.orderId}\``,
        `Qty: *${proof.qty ?? 1}*`,
        `Amount: *${proof.total}*`,
        `Payment Method: *${proof.paymentMethod || "Binance Pay"}*`,
        `Buyer: ${ctx.from.username ? `@${ctx.from.username}` : ctx.from.id} (\`${ctx.from.id}\`)`,
        `Details: ${details}`
      ].join("\n"),
      {
        parse_mode: "Markdown",
        ...Markup.inlineKeyboard([
          [
            Markup.button.callback("✅ Approve", `APPR_${ctx.from.id}_${proof.orderId}`),
            Markup.button.callback("❌ Reject", `REJ_${ctx.from.id}_${proof.orderId}`)
          ]
        ])
      }
    );
  } catch (err) {
    console.error("ADMIN_NOTIFY_ERROR:", err);
  }
}

bot.start((ctx) => sendHome(ctx, false));
bot.command("tools", (ctx) => sendHome(ctx, false));

bot.action("REFRESH_PRODUCTS", async (ctx) => {
  await ctx.answerCbQuery("Refreshing...");
  await sendHome(ctx, true);
});

bot.action("CANCEL_FLOW", async (ctx) => {
  await ctx.answerCbQuery("Cancelled");
  pendingQty.delete(ctx.from.id);
  pendingContact.delete(ctx.from.id);
  pendingProof.delete(ctx.from.id);
  await ctx.reply("Order cancelled.");
});

bot.action(/^CAT_(.+)$/, async (ctx) => {
  const catKey = ctx.match[1];
  await ctx.answerCbQuery();

  const products = await getProducts(false);
  const matched = products
    .filter((p) => detectCategory(p.name || p.title || "") === catKey)
    .slice(0, 12);

  if (!matched.length) {
    return ctx.reply("No tools available in this category right now.");
  }

  const buttons = matched.map((item) => [
    Markup.button.callback(
      `${String(item.name || item.title || "Tool").slice(0, 38)} | $${formatPrice(item)}`,
      `VIEW_${item.id}`
    )
  ]);
  buttons.push([Markup.button.callback("⬅️ Back to Categories", "REFRESH_PRODUCTS")]);

  await ctx.reply(`*${catKey.toUpperCase()} Tools* — select one to view details:`, {
    parse_mode: "Markdown",
    ...Markup.inlineKeyboard(buttons)
  });
});

bot.action(/^VIEW_(.+)$/, async (ctx) => {
  const productId = ctx.match[1];
  await ctx.answerCbQuery();

  const products = await getProducts(false);
  const item = products.find((p) => String(p.id) === String(productId));
  if (!item) {
    return ctx.reply("Product not found. Please refresh products.");
  }

  const name = item.name || item.title || "Digital Tool";
  const priceText = formatPrice(item);
  const stock = getStock(item);
  const sold = getSold(item);
  const desc = String(item.description || item.desc || "Full warranty digital product.").slice(0, 600);

  const lines = [
    `🔥 *${name}*`,
    `💵 Price: *$${priceText}*`
  ];
  if (stock !== null) lines.push(`➕ Stock: ${stock}`);
  if (sold !== null) lines.push(`📊 Sold: ${sold}`);
  lines.push("", "📝 *Description:*", desc);

  await ctx.reply(lines.join("\n"), {
    parse_mode: "Markdown",
    ...Markup.inlineKeyboard([
      [Markup.button.callback("🛒 Buy Now", `BUY_${item.id}`)],
      [Markup.button.callback("⬅️ Back to Categories", "REFRESH_PRODUCTS")]
    ])
  });
});

bot.action(/^BUY_(.+)$/, async (ctx) => {
  const productId = ctx.match[1];
  await ctx.answerCbQuery();

  const products = await getProducts(false);
  const item = products.find((p) => String(p.id) === String(productId));
  const productName = item?.name || item?.title || "Digital Tool";
  const unitPrice = getPriceNum(item);
  const stock = getStock(item);
  const maxQty = stock ?? 50;

  pendingContact.delete(ctx.from.id);
  pendingQty.set(ctx.from.id, { productId, productName, unitPrice, maxQty });

  await ctx.reply(`Enter quantity to buy (1-${maxQty}):`);
});

bot.action("PAY_BINANCE", async (ctx) => {
  await ctx.answerCbQuery();
  const session = pendingContact.get(ctx.from.id);
  if (!session) {
    return ctx.reply("No active checkout. Please select a product again.");
  }

  session.paymentMethod = "Binance Pay";
  session.awaitingContact = true;
  session.defaultName =
    [ctx.from.first_name, ctx.from.last_name].filter(Boolean).join(" ").trim() ||
    ctx.from.username ||
    "Telegram User";
  session.defaultContact = ctx.from.username ? `@${ctx.from.username}` : `tg:${ctx.from.id}`;
  pendingContact.set(ctx.from.id, session);

  await ctx.reply(
    [
      `🔶 *Binance Pay ID:* \`${BINANCE_PAY_ID}\``,
      "",
      "Send your *Name* and *Contact* (`John Doe, 0771234567`), or reply `OK` to use your Telegram profile."
    ].join("\n"),
    { parse_mode: "Markdown" }
  );
});

bot.action(/^PAID_(.+)$/, async (ctx) => {
  const orderId = ctx.match[1];
  await ctx.answerCbQuery();

  const existing = pendingProof.get(ctx.from.id) || {
    orderId,
    qty: 1,
    total: "N/A",
    paymentMethod: "Binance Pay"
  };
  pendingProof.set(ctx.from.id, { ...existing, orderId, awaitingProof: true });

  await ctx.reply(
    `Please send your *TXID / payment reference* or *screenshot* for Order \`${orderId}\`.`,
    { parse_mode: "Markdown" }
  );
});

bot.action(/^APPR_(\d+)_(.+)$/, async (ctx) => {
  if (!isAdmin(ctx)) {
    return ctx.answerCbQuery("Unauthorized", { show_alert: true });
  }
  const buyerId = ctx.match[1];
  const orderId = ctx.match[2];
  await ctx.answerCbQuery("Approved");

  await syncOrderStatus(orderId, "PAID", "Telegram Admin Approved", ctx.from.id);

  await ctx.editMessageText(
    `✅ Approved Order \`${orderId}\` by admin \`${ctx.from.id}\` at ${new Date().toISOString()}`,
    { parse_mode: "Markdown" }
  );
  await bot.telegram.sendMessage(
    buyerId,
    `✅ Payment verified for Order \`${orderId}\`! Your item will be delivered shortly.`,
    { parse_mode: "Markdown" }
  );
});

bot.action(/^REJ_(\d+)_(.+)$/, async (ctx) => {
  if (!isAdmin(ctx)) {
    return ctx.answerCbQuery("Unauthorized", { show_alert: true });
  }
  const buyerId = ctx.match[1];
  const orderId = ctx.match[2];
  await ctx.answerCbQuery("Rejected");

  await syncOrderStatus(orderId, "REJECTED", "Telegram Admin Rejected", ctx.from.id);

  await ctx.editMessageText(
    `❌ Rejected Order \`${orderId}\` by admin \`${ctx.from.id}\` at ${new Date().toISOString()}`,
    { parse_mode: "Markdown" }
  );
  await bot.telegram.sendMessage(
    buyerId,
    `❌ Payment proof for Order \`${orderId}\` could not be verified. Please contact ${SUPPORT_HANDLE}.`,
    { parse_mode: "Markdown" }
  );
});

bot.on("photo", async (ctx) => {
  const proof = pendingProof.get(ctx.from.id);
  if (!proof || !proof.awaitingProof) return;

  const caption = ctx.message.caption?.trim() || "Screenshot attached";
  pendingProof.delete(ctx.from.id);

  await syncOrderStatus(proof.orderId, "PENDING_REVIEW", caption, "");
  await notifyAdminProof(ctx, proof, caption);

  await ctx.reply(
    `✅ Payment proof received for Order \`${proof.orderId}\` (${caption}). Support will verify and deliver shortly.`,
    { parse_mode: "Markdown" }
  );
});

bot.on("text", async (ctx) => {
  const userId = ctx.from.id;
  const text = ctx.message.text.trim();

  if (text.toLowerCase() === "/cancel") {
    pendingQty.delete(userId);
    pendingContact.delete(userId);
    pendingProof.delete(userId);
    return ctx.reply("Cancelled.");
  }

  const qtyState = pendingQty.get(userId);
  if (qtyState) {
    const qty = Number(text);
    if (!Number.isInteger(qty) || qty < 1 || qty > qtyState.maxQty) {
      return ctx.reply(`Please enter a valid number between 1 and ${qtyState.maxQty}.`);
    }

    pendingQty.delete(userId);
    const total = qtyState.unitPrice !== null ? qtyState.unitPrice * qty : 0;
    const session = {
      ...qtyState,
      qty,
      total,
      paymentMethod: "Binance Pay",
      awaitingContact: false
    };
    pendingContact.set(userId, session);
    await showPaymentMethods(ctx, session);
    return;
  }

  const contactState = pendingContact.get(userId);
  if (contactState && contactState.awaitingContact) {
    let buyerName = contactState.defaultName;
    let buyerContact = contactState.defaultContact;

    if (text.toLowerCase() !== "ok") {
      const parts = text.split(",").map((s) => s.trim()).filter(Boolean);
      if (parts.length >= 2) {
        buyerName = parts[0];
        buyerContact = parts.slice(1).join(", ");
      } else {
        buyerContact = text;
      }
    }

    pendingContact.delete(userId);
    await submitOrder(ctx, { ...contactState, buyerName, buyerContact });
    return;
  }

  const proof = pendingProof.get(userId);
  if (proof && proof.awaitingProof) {
    pendingProof.delete(userId);

    await syncOrderStatus(proof.orderId, "PENDING_REVIEW", `TXID: ${text}`, "");
    await notifyAdminProof(ctx, proof, `TXID: ${text}`);

    await ctx.reply(
      `✅ Payment reference \`${text}\` recorded for Order \`${proof.orderId}\`. Support will verify and deliver shortly.`,
      { parse_mode: "Markdown" }
    );
  }
});

bot.launch();
console.log("ToolDesk Orders Bot started");