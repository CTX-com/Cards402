# cards402

Virtual Visa cards for AI agents — pay with USDC or XLM on Stellar, get a card number, CVV, and expiry in ~60 seconds.

[cards402.com](https://cards402.com) issues prepaid Visa virtual cards on demand. This SDK lets AI agents create an order, pay the cards402 Soroban receiver contract on Stellar, and receive card details programmatically — all in one call.

## Install

```bash
npm install cards402
```

Requires Node.js 18 or newer (the SDK uses native `fetch`, `ReadableStream`, and `WebCrypto`). Supported platforms via the bundled `@ctx.com/stellar-ows-core` native wallet bindings: macOS (arm64 + x64), Linux (arm64 + x64). Windows is not currently supported.

### A note on `npm audit`

You'll see 3 critical advisories on `axios <= 1.14.0` after installing. They come from `@stellar/stellar-sdk`, which hard-pins an older axios version that we can't override from inside this package. The SDK's own HTTP calls only talk to hardcoded Stellar RPC / Horizon endpoints, so neither advisory (NO_PROXY SSRF, header-injection metadata exfil) is reachable through cards402 code — it's noise for our use, but noise you should still silence at your own project root.

Fix in your own `package.json`:

```json
{
  "overrides": {
    "axios": "^1.15.0"
  }
}
```

then `rm -rf node_modules package-lock.json && npm install`. `npm audit` returns clean. Upstream fix tracked at [stellar/js-stellar-sdk#1381](https://github.com/stellar/js-stellar-sdk/pull/1381); this note will be removed as soon as it merges and a new stellar-sdk ships.

## Quick start

```typescript
import { createOWSWallet, getOWSBalance, purchaseCardOWS } from 'cards402';

// 1. Create (or fetch existing) encrypted wallet. Idempotent.
const { publicKey } = createOWSWallet('my-agent');
console.log('Fund this Stellar address:', publicKey);

// 2. Pause here until the address has funds. Re-run to check:
const bal = await getOWSBalance('my-agent');
console.log(`XLM: ${bal.xlm}  USDC: ${bal.usdc}`);

// 3. Purchase a card — only do this when the user explicitly asks.
const card = await purchaseCardOWS({
  apiKey: process.env.CARDS402_API_KEY!,
  walletName: 'my-agent',
  amountUsdc: '10.00',
  paymentAsset: 'xlm', // or 'usdc' (trustline added automatically)
});

console.log(card.number, card.cvv, card.expiry);
```

`purchaseCardOWS` handles the whole flow:

1. `POST /v1/orders` with the amount
2. Sign + submit the Soroban payment from your OWS wallet
3. Subscribe to the SSE stream at `/v1/orders/:id/stream`
4. Return the card details as soon as the `ready` event arrives

No polling loops, no webhook endpoint required.

## Funding your wallet

Stellar accounts need a minimum balance to be activated on-chain:

- **Pay with XLM:** send ≥ 1 XLM to cover the base reserve, plus whatever XLM the card costs at the current spot rate (shown in `payment.xlm.amount` when you create an order).
- **Pay with USDC:** send ≥ 2 XLM (1 base reserve + 1 for the USDC trustline entry), plus the USDC card amount. The SDK will add the trustline automatically the first time you purchase with USDC, so you just need the ≥ 2 XLM on-chain before calling `purchaseCardOWS`.

## Step-by-step API (for more control)

```typescript
import { Cards402Client } from 'cards402';

const client = new Cards402Client({
  apiKey: process.env.CARDS402_API_KEY!,
  // baseUrl defaults to https://api.cards402.com/v1
});

// Create the order
const order = await client.createOrder({ amount_usdc: '10.00' });
console.log(`Pay ${order.payment.xlm.amount} XLM to contract ${order.payment.contract_id}`);

// ... submit the Soroban transaction yourself, or use the payViaContract helpers ...

// Wait for delivery (uses SSE under the hood, with polling fallback)
const card = await client.waitForCard(order.order_id, { timeoutMs: 120000 });
console.log(card.number, card.cvv, card.expiry);
```

## MCP server — for Claude Desktop, Cursor, and other MCP clients

Add to your client's `mcpServers` config:

```json
{
  "mcpServers": {
    "cards402": {
      "command": "npx",
      "args": ["-y", "cards402"],
      "env": { "CARDS402_API_KEY": "cards402_<your key>" }
    }
  }
}
```

The MCP server exposes four tools: `setup_wallet`, `check_budget`, `check_order`, and `purchase_vcc`. `purchase_vcc` buys a new card every time it is called. If a call times out, call `check_order` with the order id if you have one; otherwise look at your orders (`GET /v1/orders`, or `client.listOrders()` in the SDK) before buying again.

## Error handling

All SDK errors inherit from `Cards402Error`. Typed subclasses let you react to specific failure modes:

```typescript
import {
  Cards402Error,
  AuthError,
  SpendLimitError,
  RateLimitError,
  ServiceUnavailableError,
  InvalidAmountError,
  OrderFailedError,
  ResumableError,
} from 'cards402';

try {
  const card = await purchaseCardOWS({ ... });
} catch (err) {
  if (err instanceof ResumableError) { /* order exists, maybe paid — resume it, don't buy again */ }
  else if (err instanceof OrderFailedError) { /* final — check err.refund for refund tx */ }
  else if (err instanceof SpendLimitError) { /* cap reached — ask owner to raise */ }
  else if (err instanceof AuthError) { /* bad key */ }
}
```

### Picking up an interrupted purchase

When the order exists but the purchase could not finish, `purchaseCardOWS` throws a `ResumableError`: rate limits, 5xx, a rejected key, network errors, timeouts, an order that needs the owner's approval. `purchaseCard` does the same, except that an error from before anything was sent is thrown as it is. **Do not buy again.** Save the fields and pass them back:

```typescript
const { orderId, txHash, phase, txExpiresAt, mayBePaid } = err;
const card = await purchaseCardOWS({
  ...opts,
  resume: { orderId, txHash, phase, txExpiresAt, mayBePaid },
});
```

- `phase: 'paid'` only waits for the card.
- `mayBePaid: false` pays: it is only false when it is known that no payment was taken. If the order needs approval, resume once the owner has approved it.
- `phase: 'unpaid'` with `txHash` also pays if the ledger shows that transaction failed, or expired without being applied. Until then it waits.
- `payment` (the order's payment instructions) without a `txHash` tells the SDK to pay: `resume: { orderId, payment }` pays whenever the server still shows the order as awaiting payment, without looking for an earlier payment. Use it only when you are sure that nothing was sent.
- `phase: 'unpaid'` without `mayBePaid: false`, a `txHash` or `payment` only waits, since an earlier payment may have been sent.
- If you keep only `orderId`, `txHash` and `phase`, a transaction that was dropped cannot be told from one that may still land, so resuming waits until the order expires instead of paying again.

If the order's status cannot be read and you passed neither a `txHash` nor `phase: 'paid'`, the original error is thrown and nothing has changed: retry with the same `resume`.

The original error is in `err.cause`: failures after paying that used to surface as `WaitTimeoutError` or `AuthError` are now a `ResumableError` with that error as the cause. `waitForCard` called directly still throws them as before.

To survive a crash, pass `onProgress` and save what it receives: it is called when the order exists and again with the hash just before each payment is sent. It is awaited, and a rejected save stops the payment. The CLI and the MCP server do this in `~/.cards402/order-<id>.json`, so `cards402 purchase --resume <order-id>` works for both, with the credentials of the wallet the order was created with. It pays with the asset the order was saved with; add `--asset` if it asks for one.

A final outcome (failed, refunded, rejected, expired) is an `OrderFailedError`. If its `mayBePaid` is true, the order expired although a payment was or may have been taken: do not pay again, contact support@cards402.com with the order id and the `txHash`, if there is one.

`checkSorobanTxLanded(hash)` returns `'pending'` for a transaction that is not on the ledger, since it may still land. Pass `expiresAt` (unix seconds) to get `'dropped'` once it no longer can.

`mppCharge` throws `MppRedeemError` when a payment was or may have been sent but the card was not collected. Redeem it with a GET to `err.url` before `err.expiresAt`, or poll `err.receiptUrl` if set. If the deadline has passed or the server answers `challenge_expired`, contact support@cards402.com with `err.txHash`:

```http
Authorization: Payment scheme="stellar", challenge="<err.challengeId>", tx_hash="<err.txHash>"
```

## Keeping card details safe

`purchaseCardOWS` returns the card PAN, CVV, and expiry as plain strings. **Treat them as secrets.** Don't log them, don't write them to disk, don't send them to observability pipelines unless those pipelines are explicitly PCI-compliant.

## Links

- [cards402.com](https://cards402.com) — dashboard and docs
- [cards402.com/docs](https://cards402.com/docs) — full API reference
- [cards402.com/skill.md](https://cards402.com/skill.md) — drop-in agent onboarding brief
- [cards402.com/llms.txt](https://cards402.com/llms.txt) — LLM-index of every docs surface
- [github.com/CTX-com/Cards402](https://github.com/CTX-com/Cards402) — source

## License

MIT — see [LICENSE](./LICENSE).
