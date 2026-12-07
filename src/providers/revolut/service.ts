import { createHmac, timingSafeEqual } from "node:crypto"
import { AbstractPaymentProvider, BigNumber, MedusaError, PaymentActions } from "@medusajs/framework/utils"
import type {
  AuthorizePaymentInput,
  AuthorizePaymentOutput,
  CancelPaymentInput,
  CancelPaymentOutput,
  CapturePaymentInput,
  CapturePaymentOutput,
  DeletePaymentInput,
  DeletePaymentOutput,
  GetPaymentStatusInput,
  GetPaymentStatusOutput,
  InitiatePaymentInput,
  InitiatePaymentOutput,
  Logger,
  PaymentSessionStatus,
  ProviderWebhookPayload,
  RefundPaymentInput,
  RefundPaymentOutput,
  RetrievePaymentInput,
  RetrievePaymentOutput,
  UpdatePaymentInput,
  UpdatePaymentOutput,
  WebhookActionResult,
} from "@medusajs/framework/types"

export type RevolutOptions = {
  /** Merchant API secret key (sk_...). Sandbox and production keys are separate. */
  secret_key: string
  /** "sandbox" (default) or "production". */
  environment?: "sandbox" | "production"
  /** Capture at checkout (true, default) or authorise now and capture from the admin (false). */
  auto_capture?: boolean
  /**
   * Signing secret(s) of the webhook created with POST /api/webhooks (wsk_...).
   * Comma separated while a secret is being rotated.
   */
  webhook_secret?: string
  /** Where Revolut Pay sends the buyer back on mobile, e.g. https://shop.example/checkout/revolut. */
  redirect_url?: string
  /** ISO 8601 duration after which an unpaid order fails, e.g. "PT24H". Revolut default when unset. */
  expire_pending_after?: string
  /** Merchant API version sent in Revolut-Api-Version. */
  api_version?: string
  /** Accepted age of a webhook timestamp in milliseconds, 30 minutes by default (Medusa queues the event before it is checked). */
  webhook_tolerance_ms?: number
}

type InjectedDependencies = {
  logger: Logger
}

type RevolutState = "pending" | "processing" | "authorised" | "completed" | "cancelled" | "failed"

type RevolutPayment = { id: string; state: string; decline_reason?: string }

export type RevolutOrder = {
  id: string
  token?: string
  type?: string
  /** On a refund order: the payment order it gives money back on. */
  related_order_id?: string
  state: RevolutState
  amount: number
  /** On a payment order: what was given back so far, in minor units. */
  refunded_amount?: number
  currency: string
  capture_mode?: "automatic" | "manual"
  checkout_url?: string
  metadata?: Record<string, string>
  merchant_order_data?: { reference?: string }
  payments?: RevolutPayment[]
}

/**
 * Session data written by this provider. It is public (the storefront reads
 * `token` to mount the Revolut widget) and the storefront can send its own
 * `data` when it creates a session, so every method rebuilds it from what
 * Revolut returned instead of spreading the input.
 */
type SessionData = {
  order_id: string
  /** Public order token for the Revolut Checkout widget. Expires once the order is authorised. */
  token?: string
  session_id?: string
  currency_code: string
  /** Amount of the Revolut order in minor units, checked against Revolut before authorising. */
  amount_minor: number
  state?: RevolutState
  checkout_url?: string
  refund_ids?: string[]
}

const BASE_URL = { production: "https://merchant.revolut.com", sandbox: "https://sandbox-merchant.revolut.com" }
const DEFAULT_API_VERSION = "2026-08-17"
const HTTP_TIMEOUT_MS = 15000

const decimals = (currency: string): number =>
  new Intl.NumberFormat("en", { style: "currency", currency: currency.toUpperCase() }).resolvedOptions().maximumFractionDigits ?? 2

export const toMinor = (amount: unknown, currency: string): number =>
  Math.round(new BigNumber(amount as number).numeric * 10 ** decimals(currency))

export const fromMinor = (amount: number, currency: string): number => amount / 10 ** decimals(currency)

const sessionData = (data: Record<string, unknown> | undefined): SessionData => {
  const d = (data ?? {}) as Partial<SessionData>
  if (!d.order_id || typeof d.order_id !== "string") {
    throw new MedusaError(MedusaError.Types.INVALID_DATA, "revolut: order id missing in session data")
  }
  return {
    order_id: d.order_id,
    token: typeof d.token === "string" ? d.token : undefined,
    session_id: typeof d.session_id === "string" ? d.session_id : undefined,
    currency_code: typeof d.currency_code === "string" ? d.currency_code : "",
    amount_minor: typeof d.amount_minor === "number" ? d.amount_minor : NaN,
    state: typeof d.state === "string" ? d.state : undefined,
    checkout_url: typeof d.checkout_url === "string" ? d.checkout_url : undefined,
    refund_ids: Array.isArray(d.refund_ids) ? d.refund_ids.filter((r): r is string => typeof r === "string") : [],
  }
}

/**
 * The webhook route hands the raw body over the event bus: a Buffer in
 * process, a { type: "Buffer", data } object once a Redis event bus has
 * serialized it. The signature needs the exact bytes, so both are accepted.
 */
export const rawBody = (raw: unknown): string | undefined => {
  if (typeof raw === "string") return raw
  if (Buffer.isBuffer(raw)) return raw.toString("utf8")
  const r = raw as { type?: string; data?: number[] } | undefined
  if (r?.type === "Buffer" && Array.isArray(r.data)) return Buffer.from(r.data).toString("utf8")
  return undefined
}

class RevolutApiError extends Error {
  constructor(readonly status: number, message: string) {
    super(message)
  }
}

/**
 * Idempotency key prefix of a refund that already exists at Revolut (made in
 * the Revolut Business app), followed by the id of the refund order. The
 * provider reads such a refund back and records it: that path never sends money.
 */
export const EXTERNAL_REFUND_KEY = "revolut-external-refund:"

/** One Merchant API call with these options, for the provider and for the code that runs outside the payment module. */
export const revolutRequest = async <T>(options: RevolutOptions, method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<T> => {
  const res = await fetch(`${BASE_URL[options.environment ?? "sandbox"]}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${options.secret_key}`,
      "Revolut-Api-Version": options.api_version ?? DEFAULT_API_VERSION,
      Accept: "application/json",
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
  })
  const text = await res.text()
  const json = text ? (JSON.parse(text) as T & { message?: string; code?: string }) : ({} as T & { message?: string })
  if (!res.ok) throw new RevolutApiError(res.status, json?.message ?? `${method} ${path} failed with ${res.status}`)
  return json
}

/** Checks Revolut-Signature: HMAC-SHA256 of "v1.{timestamp}.{raw body}" with any configured signing secret. */
export const verifyRevolutSignature = (options: RevolutOptions, logger: Pick<Logger, "warn">, headers: Record<string, unknown>, rawBody: string): boolean => {
  const secrets = (options.webhook_secret ?? "").split(",").map((s) => s.trim()).filter(Boolean)
  if (!secrets.length) {
    logger.warn("revolut: webhook_secret not configured, refusing unverified webhook")
    return false
  }
  const header = (name: string): string | undefined => {
    const key = Object.keys(headers).find((k) => k.toLowerCase() === name)
    const v = key ? headers[key] : undefined
    return Array.isArray(v) ? String(v[0]) : v === undefined ? undefined : String(v)
  }
  const timestamp = header("revolut-request-timestamp")
  const signatures = (header("revolut-signature") ?? "").split(",").map((s) => s.trim()).filter(Boolean)
  if (!timestamp || !signatures.length) return false
  // A non-numeric timestamp would make the age NaN and pass the comparison below.
  if (!Number.isFinite(Number(timestamp))) return false
  // Medusa queues webhooks (5 s delay, retries) before this runs, so the window is wider
  // than Revolut's 5 minute advice; a replay is harmless, the order is read back anyway.
  if (Math.abs(Date.now() - Number(timestamp)) > (options.webhook_tolerance_ms ?? 30 * 60 * 1000)) {
    logger.warn("revolut: webhook timestamp outside the accepted window")
    return false
  }
  const payload = `v1.${timestamp}.${rawBody}`
  return secrets.some((secret) => {
    const expected = Buffer.from(`v1=${createHmac("sha256", secret).update(payload).digest("hex")}`)
    return signatures.some((sig) => {
      const given = Buffer.from(sig)
      return given.length === expected.length && timingSafeEqual(given, expected)
    })
  })
}

/**
 * Revolut payment provider on the Merchant API (orders). initiatePayment
 * creates a Revolut order whose public token the storefront hands to the
 * Revolut Checkout widget (card field, Revolut Pay, Apple Pay, Google Pay).
 * When the buyer has paid, completing the cart calls authorizePayment, which
 * reads the order back from Revolut: Revolut is the only source of truth,
 * nothing the browser reports is trusted. Webhooks are a trigger to re-read
 * the order, for buyers who close the tab before the cart is completed.
 */
class RevolutPaymentProviderService extends AbstractPaymentProvider<RevolutOptions> {
  static identifier = "revolut"

  protected logger_: Logger
  protected options_: RevolutOptions

  static validateOptions(options: Record<string, unknown>): void {
    if (!options.secret_key) {
      throw new MedusaError(MedusaError.Types.INVALID_DATA, 'revolut: option "secret_key" is required')
    }
  }

  constructor(container: InjectedDependencies, options: RevolutOptions) {
    super(container as unknown as Record<string, unknown>, options)
    this.logger_ = container.logger
    this.options_ = { environment: "sandbox", auto_capture: true, api_version: DEFAULT_API_VERSION, ...options }
  }

  protected request<T>(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<T> {
    return revolutRequest<T>(this.options_, method, path, body, headers)
  }

  protected fail(what: string, error: unknown): never {
    throw new MedusaError(MedusaError.Types.UNEXPECTED_STATE, `revolut: ${what}: ${(error as Error)?.message ?? String(error)}`)
  }

  protected getOrder(orderId: string): Promise<RevolutOrder> {
    return this.request<RevolutOrder>("GET", `/api/orders/${encodeURIComponent(orderId)}`)
  }

  protected toData(order: RevolutOrder, prev: Partial<SessionData>): SessionData {
    return {
      order_id: order.id,
      // The token disappears once the order is authorised, keep the last one for the widget.
      token: order.token ?? prev.token,
      session_id: prev.session_id ?? order.metadata?.medusa_session_id,
      currency_code: order.currency.toLowerCase(),
      amount_minor: order.amount,
      state: order.state,
      checkout_url: order.checkout_url ?? prev.checkout_url,
      refund_ids: prev.refund_ids ?? [],
    }
  }

  protected async createOrder(amount: unknown, currencyCode: string, sessionId: string | undefined, email: string | undefined): Promise<SessionData> {
    const order = await this.request<RevolutOrder>("POST", "/api/orders", {
      amount: toMinor(amount, currencyCode),
      currency: currencyCode.toUpperCase(),
      capture_mode: this.options_.auto_capture ? "automatic" : "manual",
      ...(email ? { customer: { email } } : {}),
      ...(sessionId ? { merchant_order_data: { reference: sessionId }, metadata: { medusa_session_id: sessionId } } : {}),
      ...(this.options_.redirect_url ? { redirect_url: this.options_.redirect_url } : {}),
      ...(this.options_.expire_pending_after ? { expire_pending_after: this.options_.expire_pending_after } : {}),
    })
    if (!order?.id) this.fail("create order", new Error("no order id returned"))
    return this.toData(order, { session_id: sessionId })
  }

  async initiatePayment(input: InitiatePaymentInput): Promise<InitiatePaymentOutput> {
    // The payment module sets session_id after merging the storefront data, it cannot be spoofed.
    const sessionId = input.data?.session_id as string | undefined
    try {
      const data = await this.createOrder(input.amount, input.currency_code, sessionId, input.context?.customer?.email ?? undefined)
      return { id: data.order_id, data }
    } catch (e) {
      this.fail("create order", e)
    }
  }

  /** Medusa status for a Revolut order that belongs to this session. */
  protected status(order: RevolutOrder): PaymentSessionStatus {
    switch (order.state) {
      case "completed":
        return "captured"
      case "authorised":
        // Capture at checkout: the money is not taken yet and Revolut can still fail the
        // capture and put the order back to pending. The order waits for "completed",
        // which the next try of the storefront or the webhook reads.
        return this.options_.auto_capture ? "pending" : "authorized"
      case "cancelled":
        return "canceled"
      case "failed":
        return "error"
      default:
        // pending (nothing paid yet, or a declined attempt the buyer can retry) and processing.
        return "pending"
    }
  }

  async authorizePayment(input: AuthorizePaymentInput): Promise<AuthorizePaymentOutput> {
    const data = sessionData(input.data)
    let order: RevolutOrder
    try {
      order = await this.getOrder(data.order_id)
    } catch (e) {
      this.fail("read order", e)
    }
    // The order must be the one this provider created for this session, for the amount it asked for.
    if (
      (order.type && order.type !== "payment") ||
      (data.session_id && order.metadata?.medusa_session_id !== data.session_id) ||
      order.amount !== data.amount_minor ||
      order.currency.toLowerCase() !== data.currency_code.toLowerCase()
    ) {
      this.logger_.error(`revolut: order ${order.id} does not match payment session ${data.session_id}`)
      // The stored data stays as it is: Medusa saves what is returned here, and the
      // amount Revolut holds would replace the one this session has to be paid with.
      return { status: "error" as PaymentSessionStatus, data }
    }
    // Money given back before Medusa had a payment for it (a refund made in Revolut on a
    // charge with no order): the order is "completed" at Revolut and paid by nobody.
    if ((order.refunded_amount ?? 0) > 0) {
      this.logger_.error(`revolut: order ${order.id} of payment session ${data.session_id} has a refund, it is not accepted as a payment`)
      return { status: "error" as PaymentSessionStatus, data: this.toData(order, data) }
    }
    return { status: this.status(order), data: this.toData(order, data) }
  }

  async capturePayment(input: CapturePaymentInput): Promise<CapturePaymentOutput> {
    const data = sessionData(input.data)
    try {
      const order = await this.getOrder(data.order_id)
      if (order.state === "completed") return { data: this.toData(order, data) }
      if (order.state !== "authorised") {
        throw new MedusaError(MedusaError.Types.NOT_ALLOWED, `revolut: order ${order.id} is ${order.state}, nothing to capture`)
      }
      // Full capture. Revolut answers a retry with the same amount with the current order.
      const captured = await this.request<RevolutOrder>("POST", `/api/orders/${encodeURIComponent(order.id)}/capture`, {})
      return { data: this.toData(captured, data) }
    } catch (e) {
      if (e instanceof MedusaError) throw e
      this.fail("capture", e)
    }
  }

  async refundPayment(input: RefundPaymentInput): Promise<RefundPaymentOutput> {
    const data = sessionData(input.data)
    const amount = toMinor(input.amount, data.currency_code)
    if (input.context?.idempotency_key?.startsWith(EXTERNAL_REFUND_KEY)) {
      return this.adoptRefund(data, input.context.idempotency_key.slice(EXTERNAL_REFUND_KEY.length), amount)
    }
    // Medusa passes its refund id: a retry of the same refund never refunds twice.
    const key = (input.context?.idempotency_key ?? `${data.order_id}-${(data.refund_ids ?? []).length}-${amount}`).slice(0, 50)
    try {
      const refund = await this.request<RevolutOrder>(
        "POST",
        `/api/orders/${encodeURIComponent(data.order_id)}/refund`,
        { amount, currency: data.currency_code.toUpperCase(), description: "Refund" },
        { "Idempotency-Key": key }
      )
      if (!refund?.id) this.fail("refund", new Error("no refund returned"))
      // Only a final failure is refused: a pending or processing refund is still on its way.
      if (refund.state === "failed" || refund.state === "cancelled") {
        this.fail("refund", new Error(`refund ${refund.id} is ${refund.state}`))
      }
      return { data: { ...data, refund_ids: [...(data.refund_ids ?? []), refund.id] } }
    } catch (e) {
      this.fail("refund", e)
    }
  }

  /**
   * Records a refund that already exists at Revolut (made in the Revolut
   * Business app and reported by the ORDER_COMPLETED webhook of its refund
   * order). Revolut is read back and nothing is sent: this path never moves
   * money, it refuses anything that is not a completed refund of this order
   * for this amount.
   */
  protected async adoptRefund(data: SessionData, refundId: string, amount: number): Promise<RefundPaymentOutput> {
    const refunds = data.refund_ids ?? []
    if (refunds.includes(refundId)) {
      throw new MedusaError(MedusaError.Types.NOT_ALLOWED, `revolut: refund ${refundId} is already recorded on this payment`)
    }
    let refund: RevolutOrder
    try {
      refund = await this.getOrder(refundId)
    } catch (e) {
      this.fail("read refund", e)
    }
    if (
      refund.id !== refundId ||
      refund.type !== "refund" ||
      refund.state !== "completed" ||
      refund.related_order_id !== data.order_id ||
      refund.currency.toLowerCase() !== data.currency_code.toLowerCase() ||
      refund.amount !== amount
    ) {
      throw new MedusaError(MedusaError.Types.INVALID_DATA, `revolut: order ${refundId} is not a completed refund of ${amount} ${data.currency_code.toUpperCase()} (minor units) on order ${data.order_id}`)
    }
    return { data: { ...data, refund_ids: [...refunds, refundId] } }
  }

  async cancelPayment(input: CancelPaymentInput): Promise<CancelPaymentOutput> {
    const data = sessionData(input.data)
    try {
      const order = await this.getOrder(data.order_id)
      // Money taken or being taken: refusing keeps the Medusa session, so the webhook
      // can still complete the cart; a silent success would delete the session and
      // leave a charge with no order behind it.
      if (order.state === "processing" || order.state === "completed") {
        // Given back in full (Medusa refunds a capture whose cart completion failed): Revolut
        // holds nothing any more, so the session can go and the buyer can pay again.
        if (order.state === "completed" && (order.refunded_amount ?? 0) >= order.amount) return { data: this.toData(order, data) }
        throw new MedusaError(MedusaError.Types.NOT_ALLOWED, `revolut: order ${order.id} is ${order.state}, it cannot be cancelled`)
      }
      // Only pending and authorised orders can be cancelled; cancelled and failed are final.
      if (order.state !== "pending" && order.state !== "authorised") return { data: this.toData(order, data) }
      const cancelled = await this.request<RevolutOrder>("POST", `/api/orders/${encodeURIComponent(order.id)}/cancel`)
      return { data: this.toData(cancelled, data) }
    } catch (e) {
      if (e instanceof MedusaError) throw e
      this.fail("cancel", e)
    }
  }

  async deletePayment(input: DeletePaymentInput): Promise<DeletePaymentOutput> {
    if (!input.data?.order_id) return { data: input.data }
    return this.cancelPayment(input)
  }

  async updatePayment(input: UpdatePaymentInput): Promise<UpdatePaymentOutput> {
    const data = sessionData(input.data)
    const amount = toMinor(input.amount, input.currency_code)
    try {
      const order = await this.getOrder(data.order_id)
      if (order.amount === amount && order.currency.toLowerCase() === input.currency_code.toLowerCase()) {
        return { data: this.toData(order, data) }
      }
      if (order.state === "pending") {
        // The amount can only change while nothing is paid.
        const updated = await this.request<RevolutOrder>("PATCH", `/api/orders/${encodeURIComponent(order.id)}`, {
          amount,
          currency: input.currency_code.toUpperCase(),
        })
        return { data: this.toData(updated, data) }
      }
      if (order.state === "processing" || order.state === "completed") {
        throw new MedusaError(MedusaError.Types.NOT_ALLOWED, `revolut: order ${order.id} is ${order.state}, the amount cannot change`)
      }
      // Authorised for the old amount: release it, then start a fresh order for the new one.
      if (order.state === "authorised") {
        await this.request("POST", `/api/orders/${encodeURIComponent(order.id)}/cancel`)
      }
      const fresh = await this.createOrder(input.amount, input.currency_code, data.session_id, input.context?.customer?.email ?? undefined)
      return { data: fresh }
    } catch (e) {
      if (e instanceof MedusaError) throw e
      this.fail("update order", e)
    }
  }

  async retrievePayment(input: RetrievePaymentInput): Promise<RetrievePaymentOutput> {
    const data = sessionData(input.data)
    try {
      return { data: this.toData(await this.getOrder(data.order_id), data) }
    } catch (e) {
      this.fail("retrieve order", e)
    }
  }

  async getPaymentStatus(input: GetPaymentStatusInput): Promise<GetPaymentStatusOutput> {
    const orderId = input.data?.order_id as string | undefined
    if (!orderId) return { status: "pending" as PaymentSessionStatus }
    try {
      const order = await this.getOrder(orderId)
      return { status: this.status(order), data: this.toData(order, sessionData(input.data)) }
    } catch {
      return { status: "pending" as PaymentSessionStatus }
    }
  }

  protected verifySignature(headers: Record<string, unknown>, rawBody: string): boolean {
    return verifyRevolutSignature(this.options_, this.logger_, headers, rawBody)
  }

  async getWebhookActionAndData(payload: ProviderWebhookPayload["payload"]): Promise<WebhookActionResult> {
    const empty = { session_id: "", amount: new BigNumber(0) }
    const { data, rawData, headers } = payload
    const raw = rawBody(rawData) ?? JSON.stringify(data)
    if (!this.verifySignature((headers ?? {}) as Record<string, unknown>, raw)) {
      this.logger_.error("revolut: webhook signature verification failed")
      return { action: PaymentActions.NOT_SUPPORTED, data: empty }
    }
    let event: { event?: string; order_id?: string }
    try {
      event = JSON.parse(raw)
    } catch {
      return { action: PaymentActions.NOT_SUPPORTED, data: empty }
    }
    if (!event.order_id) return { action: PaymentActions.NOT_SUPPORTED, data: empty }

    // The event is only a trigger: Revolut does not guarantee their order, so
    // the order is read back and its current state decides. A transport
    // failure throws on purpose so Medusa retries the webhook.
    const order = await this.getOrder(event.order_id)
    const sessionId = order.metadata?.medusa_session_id ?? order.merchant_order_data?.reference
    if (!sessionId || (order.type && order.type !== "payment")) return { action: PaymentActions.NOT_SUPPORTED, data: empty }
    const out = { session_id: sessionId, amount: new BigNumber(fromMinor(order.amount, order.currency)) }
    switch (order.state) {
      case "authorised":
        // Capture at checkout: only "completed" is a payment, see status().
        return { action: this.options_.auto_capture ? PaymentActions.NOT_SUPPORTED : PaymentActions.AUTHORIZED, data: out }
      case "completed":
        return { action: PaymentActions.SUCCESSFUL, data: out }
      case "cancelled":
        return { action: PaymentActions.CANCELED, data: out }
      case "failed":
        return { action: PaymentActions.FAILED, data: out }
      default:
        return { action: PaymentActions.NOT_SUPPORTED, data: out }
    }
  }
}

export default RevolutPaymentProviderService
