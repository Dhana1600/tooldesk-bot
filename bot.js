import { Telegraf, Markup } from "telegraf";

const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const API_BASE = process.env.TOOLDESK_API_URL || "https://tooldesk-production.up.railway.app";
const ADMIN_KEY = process.env.ADMIN_SYNC_KEY || "";
const SUPPORT_HANDLE = process.env.SUPPORT_HANDLE || "@ToolDeskSupport";
const ANNOUNCEMENTS_URL = process.env.ANNOUNCEMENTS_URL || API_BASE;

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

// Waiting for "Name, Contact" after clicking Buy Now
const pendingCheckout = new Map();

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

function getPrice(item) {
  return (
    item.price ??
    item.finalPrice ??
    item.sellPrice ??
    item.sellingPrice ??
    item.markupPrice ??
    item.retailPrice ??
    item.usdPrice ??
    item.amount ??
    "N/A"
  );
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
    "🛒 Shop 24/7: Select product → Make payment → Receive your item",
    "",
    "⚠️ Please read the product description carefully before purchasing.",
    "♻️ Refunds are only provided for issues originating from the Shop.",
    "Refund amount = (Total price / Warranty period) × Remaining warranty days.",
    "",
    "🧾 If you encounter an issue with an account, please send your Order ID and a screenshot of the error to the Admin.",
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

async function submitOrder(ctx, { productId, buyerName, buyerContact }) {
  const chosen = cachedProducts.find((p) => String(p.id) === String(productId));

  const res = await fetch(`${API_BASE}/api/orders`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(ADMIN_KEY ? { "x-admin-key": ADMIN_KEY } : {})
    },
    body: JSON.stringify({
      productId,
      toolId: productId,
      itemId: productId,
      quantity: 1,
      qty: 1,
      buyerName,
      buyerContact,
      customerName: buyerName,
      email: buyerContact.includes("@") ? buyerContact : `${ctx.from.id}@telegram.local`,
      channel: "telegram",
      telegramUserId: ctx.from.id,
      telegramUsername: ctx.from.username || "",
      productName: chosen?.name || chosen?.title || ""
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
  await ctx.reply(`✅ Order received! ID: ${order.id || order.orderId || "Pending"}`);
}

bot.start((ctx) => sendHome(ctx, false));
bot.command("tools", (ctx) => sendHome(ctx, false));

bot.action("REFRESH_PRODUCTS", async (ctx) => {
  await ctx.answerCbQuery("Refreshing...");
  await sendHome(ctx, true);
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
      `${String(item.name || item.title || "Tool").slice(0, 38)} | $${getPrice(item)}`,
      `BUY_${item.id}`
    )
  ]);
  buttons.push([Markup.button.callback("⬅️ Back to Categories", "REFRESH_PRODUCTS")]);

  await ctx.reply(`*${catKey.toUpperCase()} Tools* — select one to order:`, {
    parse_mode: "Markdown",
    ...Markup.inlineKeyboard(buttons)
  });
});

bot.action(/^BUY_(.+)$/, async (ctx) => {
  const productId = ctx.match[1];
  await ctx.answerCbQuery();

  const userId = ctx.from.id;
  const defaultName =
    [ctx.from.first_name, ctx.from.last_name].filter(Boolean).join(" ").trim() ||
    ctx.from.username ||
    "Telegram User";
  const defaultContact = ctx.from.username ? `@${ctx.from.username}` : `tg:${userId}`;

  pendingCheckout.set(userId, { productId, defaultName, defaultContact });

  await ctx.reply(
    [
      "To complete your order, send your *Name* and *Contact* (WhatsApp/Email/Telegram).",
      "Format: `John Doe, 0771234567`",
      "Or reply `OK` to use your Telegram profile details."
    ].join("\n"),
    { parse_mode: "Markdown" }
  );
});

bot.on("text", async (ctx) => {
  const userId = ctx.from.id;
  const pending = pendingCheckout.get(userId);
  if (!pending) return;

  const text = ctx.message.text.trim();
  if (text.toLowerCase() === "/cancel") {
    pendingCheckout.delete(userId);
    return ctx.reply("Order cancelled.");
  }

  let buyerName = pending.defaultName;
  let buyerContact = pending.defaultContact;

  if (text.toLowerCase() !== "ok") {
    const parts = text.split(",").map((s) => s.trim()).filter(Boolean);
    if (parts.length >= 2) {
      buyerName = parts[0];
      buyerContact = parts.slice(1).join(", ");
    } else {
      buyerContact = text;
    }
  }

  pendingCheckout.delete(userId);
  await submitOrder(ctx, {
    productId: pending.productId,
    buyerName,
    buyerContact
  });
});

bot.launch();
console.log("ToolDesk Orders Bot started");