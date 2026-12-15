# @aiteklabs/medusa-plugin-revolut

Revolut payment provider for Medusa v2 on the Revolut Merchant API (API
version `2026-08-17`). One Revolut order per payment session, paid through
the Revolut Checkout widget: card field, Revolut Pay, Apple Pay and Google
Pay. Capture at checkout or authorise and capture later, partial refunds,
signed webhooks. Plain `fetch`, no runtime dependencies, your secret key
talks to Revolut only.

## Install

```
npm install https://github.com/aiteklabs/medusa-plugin-revolut/releases/download/v0.1.2/aiteklabs-medusa-plugin-revolut-0.1.2.tgz
```

```ts
// medusa-config.ts
module.exports = defineConfig({
  modules: [
    {
      resolve: "@medusajs/medusa/payment",
      options: {
        providers: [
          {
            resolve: "@aiteklabs/medusa-plugin-revolut/providers/revolut",
            id: "revolut",
            options: {
              secret_key: process.env.REVOLUT_SECRET_KEY,
              environment: process.env.REVOLUT_ENVIRONMENT, // "sandbox" or "production"
              auto_capture: true,
              webhook_secret: process.env.REVOLUT_WEBHOOK_SECRET,
              redirect_url: "https://shop.example/checkout/revolut",
              expire_pending_after: "PT24H",
            },
          },
        ],
      },
    },
  ],
})
```

Provider id in Medusa: `pp_revolut_revolut`. Enable it on your regions.

| Option | Default | |
|---|---|---|
| `secret_key` | required | Merchant API secret key `sk_...` |
| `environment` | `sandbox` | `sandbox` or `production` |
| `auto_capture` | `true` | `false` authorises only, capture from the Medusa admin within 7 days |
| `webhook_secret` | none | `signing_secret` of the webhook, comma separated during a rotation. Webhooks are refused without it |
| `redirect_url` | none | Page Revolut Pay returns to on mobile, it completes the cart |
| `expire_pending_after` | Revolut default | ISO 8601 duration, an unpaid order fails after it |
| `api_version` | `2026-08-17` | `Revolut-Api-Version` header |
| `webhook_tolerance_ms` | `1800000` | Accepted age of `Revolut-Request-Timestamp` (Medusa queues the event before the check runs; a replay only re-reads the order) |

## Revolut side

1. Revolut Business, APIs, Merchant API: copy the secret key (`sk_...`) for
   the backend and the public key (`pk_...`) for the storefront. The sandbox
   is a separate account: https://sandbox-business.revolut.com
2. Create the webhook (one call, it returns the `signing_secret`):

   ```
   curl -X POST https://sandbox-merchant.revolut.com/api/webhooks \
     -H "Authorization: Bearer $REVOLUT_SECRET_KEY" \
     -H "Revolut-Api-Version: 2026-08-17" \
     -H "Content-Type: application/json" \
     -d '{"url":"https://<backend>/hooks/payment/revolut_revolut","events":["ORDER_AUTHORISED","ORDER_COMPLETED","ORDER_CANCELLED","ORDER_FAILED"]}'
   ```

   Production host: `https://merchant.revolut.com`.
3. Apple Pay (production only): serve
   https://assets.revolut.com/api-docs/merchant-api/files/apple-developer-merchantid-domain-association
   at `https://<shop>/.well-known/apple-developer-merchantid-domain-association`,
   then register the domain:

   ```
   curl -X POST https://merchant.revolut.com/api/apple-pay/domains/register \
     -H "Authorization: Bearer $REVOLUT_SECRET_KEY" \
     -H "Content-Type: application/json" \
     -d '{"domain":"shop.example"}'
   ```

## Storefront

1. Create the payment session for `pp_revolut_revolut`. Its `data.token` is
   the public token of the Revolut order.
2. Mount the widget with `@revolut/checkout`:

   ```ts
   import RevolutCheckout from "@revolut/checkout"

   await RevolutCheckout.embeddedCheckout({
     mode: "sandbox", // or "prod"
     publicToken: "pk_...",
     target: element,
     email,
     createOrder: async () => ({ publicId: await startSessionAndReturnToken() }),
     onSuccess: () => completeCart(),
     onError: ({ error }) => show(error.message),
   })
   ```

3. In `onSuccess`, complete the Medusa cart. Medusa calls `authorizePayment`,
   which reads the order from Revolut. If Revolut is still processing, the
   session stays pending: retry for a few seconds. The webhook completes the
   cart anyway if the buyer closes the page.

## Flow

| Medusa | Revolut |
|---|---|
| initiatePayment | create order, `capture_mode` automatic or manual, session id in `metadata.medusa_session_id` and `merchant_order_data.reference` |
| updatePayment | patch the amount while the order is pending, otherwise cancel an authorisation and start a new order |
| authorizePayment | read the order, check session id, amount and currency, map `authorised` / `completed`; with capture at checkout only `completed` is a payment, and an order that has a refund is refused |
| capturePayment | capture the authorised order (full amount) |
| refundPayment | refund, partial amounts supported, Medusa refund id as `Idempotency-Key` |
| cancelPayment | cancel a pending or authorised order; refused once the order is paid, unless it was refunded in full |
| webhook | signature checked (HMAC-SHA256, `v1.{timestamp}.{body}`), then the order is read back and its state decides |
| refund made in Revolut | `ORDER_COMPLETED` of the refund order (`type: refund`, `related_order_id`) records the refund on the Medusa payment through the refund workflow; the provider reads the refund order back and sends nothing. Medusa's refund workflow refuses a cancelled order, so for one the subscriber writes the refund, a credit line and the order's refund line through the payment and order modules, then emits `payment.refunded` |

The refund subscriber needs the plugin in the `plugins` list of medusa-config
(`{ resolve: "@aiteklabs/medusa-plugin-revolut", options: {} }`), not only the
provider under the payment module.

The browser is never trusted: widget callbacks and webhook payloads only
trigger a read of the order from Revolut.

## Testing in the sandbox

Cards: `4929420573595709` (Visa) or `5281438801804148` (Mastercard), any
CVV, any future expiry. `4929573638125985` declines with
`insufficient_funds`. Revolut Pay: "Checkout as a guest", pay with a test
card, enter an unused phone number, autofill the OTP. Apple Pay does not work
in the sandbox. Full list:
https://developer.revolut.com/docs/guides/merchant/test-and-go-live/testing/test-cards

## License

MIT
