import type { SubscriberArgs, SubscriberConfig } from "@medusajs/framework"
import { ContainerRegistrationKeys, PaymentWebhookEvents } from "@medusajs/framework/utils"
import { refundPaymentWorkflow } from "@medusajs/medusa/core-flows"
import { recordRefundOnCancelledOrder } from "../lib/cancelled-order-refund"
import { REVOLUT_PROVIDER_ID, revolutOptions } from "../lib/options"
import { EXTERNAL_REFUND_KEY, fromMinor, rawBody, revolutRequest, verifyRevolutSignature, type RevolutOrder } from "../providers/revolut/service"

type WebhookEvent = { provider?: string; payload?: { data?: unknown; rawData?: unknown; headers?: Record<string, unknown> } }

type PaymentRow = {
  id: string
  provider_id: string
  currency_code: string
  data?: { order_id?: unknown; refund_ids?: unknown } | null
  amount: number
  refunds?: ({ id: string; amount: number; status?: string; idempotency_key?: string | null; created_at?: string | Date | null; updated_at?: string | Date | null } | null)[] | null
  payment_collection?: { order?: { id: string; status: string } | null } | null
}

/** As long as Medusa itself treats a pending refund as live (PENDING_REFUND_RECOVERY_MS in its payment module). */
const PENDING_REFUND_LIVE_MS = 15 * 60 * 1000

/**
 * A refund made in the Revolut Business app lands on the Medusa payment.
 * Revolut announces a refund with ORDER_COMPLETED on a new order of type
 * "refund" that names the payment order it belongs to. Medusa's own refund
 * workflow records it, so the order totals, the refund list and the customer's
 * refund email are the same as for a refund made from the order page. The
 * workflow runs with a key that makes the provider read the Revolut refund
 * back instead of sending one. A refund Medusa made itself comes back through
 * the same event and is left alone: its id is already on the payment.
 */
export default async function revolutRefundWebhookHandler({ event: { data }, container }: SubscriberArgs<WebhookEvent>) {
  const provider = data.provider ?? ""
  if ((provider.startsWith("pp_") ? provider : `pp_${provider}`) !== REVOLUT_PROVIDER_ID) return
  const raw = rawBody(data.payload?.rawData) ?? JSON.stringify(data.payload?.data ?? {})
  let event: { event?: string; order_id?: string }
  try {
    event = JSON.parse(raw)
  } catch {
    return
  }
  if (event.event !== "ORDER_COMPLETED" || !event.order_id) return

  const logger = container.resolve(ContainerRegistrationKeys.LOGGER)
  const options = revolutOptions(container)
  if (!options) return
  // The provider logs a refused signature for the same delivery.
  if (!verifyRevolutSignature(options, { warn: () => undefined }, data.payload?.headers ?? {}, raw)) return

  // A transport failure throws on purpose: the event bus delivers the event again.
  const getOrder = (id: string) => revolutRequest<RevolutOrder>(options, "GET", `/api/orders/${encodeURIComponent(id)}`)
  const refund = await getOrder(event.order_id)
  if (refund.type !== "refund" || refund.state !== "completed" || !refund.related_order_id) return
  const original = await getOrder(refund.related_order_id)
  const sessionId = original.metadata?.medusa_session_id
  if (!sessionId) {
    logger.warn(`revolut: refund ${refund.id} on order ${original.id}: not a Medusa payment, not recorded`)
    return
  }

  const query = container.resolve(ContainerRegistrationKeys.QUERY)
  const { data: rows } = await query.graph({
    entity: "payment",
    fields: ["id", "provider_id", "currency_code", "amount", "data", "refunds.id", "refunds.amount", "refunds.status", "refunds.idempotency_key", "refunds.created_at", "refunds.updated_at", "payment_collection.order.id", "payment_collection.order.status"],
    filters: { payment_session_id: sessionId },
  })
  const payment = (rows as PaymentRow[]).find((p) => p.provider_id === REVOLUT_PROVIDER_ID && p.data?.order_id === original.id)
  if (!payment) {
    logger.warn(`revolut: refund ${refund.id} on order ${original.id}: no Medusa payment found, not recorded`)
    return
  }

  const key = `${EXTERNAL_REFUND_KEY}${refund.id}`
  const known = Array.isArray(payment.data?.refund_ids) ? payment.data.refund_ids : []
  // The id reaches the payment before the order gets its refund line. An earlier try that
  // stopped in between left a recorded refund with no line on the order: that one is run
  // again, Medusa finds the refund by its key and writes only what is missing.
  const recorded = (payment.refunds ?? []).find((r) => r?.idempotency_key === key && r.status === "succeeded")
  let unfinished = false
  if (known.includes(refund.id)) {
    if (!recorded) return
    const { data: lines } = await query.graph({ entity: "order_transaction", fields: ["id"], filters: { reference: "refund", reference_id: recorded.id } })
    if (lines.length) return
    unfinished = true
  }
  if (refund.currency.toLowerCase() !== payment.currency_code.toLowerCase()) {
    logger.warn(`revolut: refund ${refund.id} is in ${refund.currency}, payment ${payment.id} in ${payment.currency_code}, not recorded`)
    return
  }
  const amount = fromMinor(refund.amount, refund.currency)
  // A refund Medusa is sending right now: its Revolut id reaches the payment a moment after Revolut's answer.
  // An older pending row was left by a crash: it must not hide a refund made in Revolut for ever.
  const now = Date.now()
  if ((payment.refunds ?? []).some((r) => r?.status === "pending" && Number(r.amount) === amount && !(now - new Date(r.updated_at ?? r.created_at ?? "").getTime() > PENDING_REFUND_LIVE_MS))) {
    logger.warn(`revolut: refund ${refund.id} on payment ${payment.id}: a Medusa refund of the same amount is in progress, not recorded`)
    return
  }

  const note = `Refunded in Revolut (refund ${refund.id}), recorded from the Revolut webhook`
  const order = payment.payment_collection?.order
  if (order?.status === "canceled") {
    // Medusa's refund workflow refuses a cancelled order: see lib/cancelled-order-refund.ts.
    await recordRefundOnCancelledOrder(container, { order_id: order.id, payment_id: payment.id, amount, currency_code: payment.currency_code, idempotency_key: key, note })
  } else {
    await refundPaymentWorkflow(container).run({
      input: {
        payment_id: payment.id,
        // Medusa checks an amount against what is left to refund, and on a second run the refund
        // is already counted: a full refund is run again without its amount, which means the same.
        amount: unfinished && amount === Number(payment.amount) ? undefined : amount,
        idempotency_key: key,
        note,
      },
    })
  }
  logger.info(`revolut: refund ${refund.id} of ${amount} ${refund.currency} made in Revolut recorded on payment ${payment.id}`)
}

export const config: SubscriberConfig = {
  event: PaymentWebhookEvents.WebhookReceived,
  context: { subscriberId: "revolut-refund-webhook" },
}
