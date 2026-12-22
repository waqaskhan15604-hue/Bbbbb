# ArbScope Ultra 2.2

## Replace files in the existing GitHub repository
Replace:
- `index.html`
- `api/scan.js` (keep inside the `api` folder)
- `package.json`
- `vercel.json`
- `README.md`

Commit changes and wait for Vercel deployment.

## Enabled exchanges
MEXC, Bitget, OKX.

Binance is paused because the deployed API received HTTP 451 from its hosting location. WEEX is paused after HTTP 504 timeouts. This is not a method to bypass regional restrictions.

## Optional Vercel environment variables
- `START_CAPITAL=100`
- `MIN_NET_PROFIT=0.50`

## Limitations
This is a scanner-only research tool. It uses public CCXT order books and public fee metadata. It samples up to 100 cycles per exchange and can miss routes. It does not fully validate all market precision/minimums, fee currencies, or sequential execution risk. No profit is guaranteed; verify all three legs and your own account fees before trading.
