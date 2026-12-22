import ccxt from "ccxt";

// Binance is excluded after the user's API returned HTTP 451.
// WEEX is paused after repeated Vercel 504 timeouts.
const EXCHANGES = ["mexc", "bitget", "okx"];
const CAPITAL = Math.min(1000, Math.max(5, Number(process.env.START_CAPITAL || 100)));
const DEFAULT_MIN = Math.max(0, Number(process.env.MIN_NET_PROFIT || 0.50));
const MAX_CYCLES = 100;
const BOOK_CONCURRENCY = 4;
const START_ASSETS = new Set(["USDT", "USDC", "USD"]);

function getFee(market) {
  const fee = Number(market?.taker);
  return Number.isFinite(fee) && fee >= 0 && fee < 0.02 ? fee : 0.001;
}

function makeCycles(markets) {
  const graph = new Map();
  const add = (from, to, symbol) => {
    if (!graph.has(from)) graph.set(from, []);
    graph.get(from).push({ from, to, symbol });
  };
  for (const m of markets) {
    if (m.active === false || !m.spot || !m.base || !m.quote || !m.symbol) continue;
    add(m.quote, m.base, m.symbol); // spend quote, buy base
    add(m.base, m.quote, m.symbol); // sell base, receive quote
  }
  const found = [];
  for (const start of START_ASSETS) {
    for (const a of graph.get(start) || []) {
      for (const b of graph.get(a.to) || []) {
        if (b.to === start || b.to === a.to || b.symbol === a.symbol) continue;
        for (const c of graph.get(b.to) || []) {
          if (c.to !== start || c.symbol === a.symbol || c.symbol === b.symbol) continue;
          found.push({ start, legs: [a, b, c] });
          if (found.length >= MAX_CYCLES) return found;
        }
      }
    }
  }
  return found;
}

// Walk the visible book. For a buy, input is quote currency and output is base.
// For a sell, input is base currency and output is quote.
function convert(input, levels, isBuy) {
  let remaining = input;
  let output = 0;
  for (const level of levels || []) {
    const price = Number(level[0]), qty = Number(level[1]);
    if (!(price > 0 && qty > 0)) continue;
    if (isBuy) {
      const spent = Math.min(remaining, price * qty);
      output += spent / price;
      remaining -= spent;
    } else {
      const sold = Math.min(remaining, qty);
      output += sold * price;
      remaining -= sold;
    }
    if (remaining <= Math.max(1e-10, input * 1e-9)) break;
  }
  return remaining <= Math.max(1e-7, input * 1e-6) ? output : null;
}

async function scanExchange(id, minProfit) {
  const Exchange = ccxt[id];
  if (!Exchange) return { exchange: id, status: "unsupported", opportunities: [], reason: "Exchange not supported by installed CCXT." };
  const ex = new Exchange({ enableRateLimit: true, timeout: 12000 });
  try {
    const all = await ex.loadMarkets();
    const markets = Object.values(all).filter(m => m.active !== false && m.spot && m.base && m.quote);
    const cycles = makeCycles(markets);

    // Fetch unique books for the candidate routes with bounded concurrency.
    const symbols = [...new Set(cycles.flatMap(c => c.legs.map(l => l.symbol)))];
    const books = {};
    let next = 0;
    const workers = Array.from({ length: BOOK_CONCURRENCY }, async () => {
      while (next < symbols.length) {
        const symbol = symbols[next++];
        try { books[symbol] = await ex.fetchOrderBook(symbol, 20); } catch {}
      }
    });
    await Promise.all(workers);

    const marketMap = Object.fromEntries(markets.map(m => [m.symbol, m]));
    const opportunities = [];
    let routesEvaluated = 0;
    for (const cycle of cycles) {
      if (!cycle.legs.every(l => books[l.symbol])) continue;
      routesEvaluated++;
      let amount = CAPITAL;
      let valid = true;
      const legs = [];
      for (const leg of cycle.legs) {
        const market = marketMap[leg.symbol];
        const buy = leg.from === market.quote && leg.to === market.base;
        const book = books[leg.symbol];
        const gross = convert(amount, buy ? book.asks : book.bids, buy);
        if (gross === null || !Number.isFinite(gross)) { valid = false; break; }
        const feeRate = getFee(market);
        const feeAmount = gross * feeRate;
        amount = gross - feeAmount;
        legs.push({
          pair: leg.symbol,
          side: buy ? "BUY" : "SELL",
          inputAmount: amount + feeAmount,
          grossOutput: gross,
          feeRate,
          feeAmount,
          netOutput: amount
        });
      }
      const profit = amount - CAPITAL;
      if (valid && profit >= minProfit) {
        opportunities.push({
          exchange: id.toUpperCase(),
          startAsset: cycle.start,
          route: [cycle.start, ...cycle.legs.map(l => l.to)].join(" → "),
          pairs: cycle.legs.map(l => l.symbol),
          startingAmount: CAPITAL,
          finalAmount: amount,
          profitUsd: profit,
          profitPct: profit / CAPITAL * 100,
          legs
        });
      }
    }
    opportunities.sort((a,b) => b.profitUsd - a.profitUsd);
    return {
      exchange: id, status: "ok", markets: markets.length,
      cyclesFound: cycles.length, routesEvaluated,
      booksLoaded: Object.keys(books).length,
      bookRequestsFailed: symbols.length - Object.keys(books).length,
      opportunities: opportunities.slice(0, 30)
    };
  } catch (error) {
    return { exchange: id, status: "error", reason: String(error.message || error).slice(0, 240), opportunities: [] };
  } finally {
    try { await ex.close(); } catch {}
  }
}

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Access-Control-Allow-Origin", "*");
  if (req.method === "OPTIONS") return res.status(204).end();
  if (req.method !== "GET") return res.status(405).json({ error: "GET only" });

  const min = Number(req.query?.min);
  const minProfit = Number.isFinite(min) && min >= 0 ? min : DEFAULT_MIN;
  const requested = req.query?.exchange;
  const ids = EXCHANGES.includes(requested) ? [requested] : EXCHANGES;

  // Exchanges run sequentially; each one returns its own result so a single
  // exchange failure does not discard results from the others.
  const results = [];
  for (const id of ids) results.push(await scanExchange(id, minProfit));
  const opportunities = results.flatMap(x => x.opportunities || []).sort((a,b) => b.profitUsd-a.profitUsd);

  return res.status(200).json({
    generatedAt: new Date().toISOString(),
    capitalUsd: CAPITAL,
    minNetProfitUsd: minProfit,
    enabledExchanges: EXCHANGES,
    pausedExchanges: { binance: "HTTP 451 from current hosting location", weex: "temporarily paused after HTTP 504" },
    exchanges: results,
    opportunities,
    note: "Research scanner only. Public order books and public fee metadata are estimates; validate account fees, precision, minimums, fee currency and execution before trading."
  });
}
