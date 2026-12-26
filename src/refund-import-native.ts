import { createHash } from "node:crypto"
import type {
  IPaymentModuleService,
  RemoteQueryFunction,
} from "@medusajs/framework/types"
import { SoftDeletableFilterKey } from "@medusajs/framework/utils"
import { OperatorRefundRecoveryRequiredError } from "./operator-recovery-required-error"
import { record } from "./records"
import { paise, type GatewayRefund } from "./refund-import-gateway"

// Public FindConfig ORM options force current relations after another worker commits.
export const fresh = { options: { refresh: true } }
const observedPrefix = "razorpay-observed:"
export const observedKey = (gatewayRefundId: string) =>
  observedPrefix + gatewayRefundId

export type NativeRefund = Awaited<
  ReturnType<IPaymentModuleService["listRefunds"]>
>[number]
const operationKey = (refund: NativeRefund) =>
  String(record(refund).idempotency_key || refund.id)
export const statusOf = (refund: NativeRefund | undefined) =>
  record(refund).status

function refundKeyHash(order: string, key: string) {
  return createHash("sha256")
    .update(order + ":" + key)
    .digest("hex")
}

export async function nativePaymentId(
  payments: IPaymentModuleService,
  session: string
) {
  const sessions = await payments.listPaymentSessions(
    { id: session },
    { ...fresh, relations: ["payment"], take: 1 }
  )
  const id = record(record(sessions[0]).payment).id
  if (typeof id !== "string")
    throw new Error("Native payment association not yet available")
  return id
}

/** Every native refund attempt, including failed ones Medusa soft-deleted. */
export async function listAttempts(
  payments: IPaymentModuleService,
  paymentId: string
) {
  const attempts = await payments.listRefunds(
    { payment_id: paymentId },
    {
      ...fresh,
      filters: { [SoftDeletableFilterKey]: { withDeleted: true } },
      take: 501,
    }
  )
  if (attempts.length > 500)
    throw new Error("Native refund attempt review limit exceeded")
  return attempts
}

export type RefundOrigin = {
  hash?: string
  refundId?: string
  details: { created_by?: string; note?: string; refund_reason_id?: string }
}

// Native-created gateway refunds carry an opaque operation hash. This
// separates them from Dashboard refunds even if the webhook races commit.
export async function refundOrigin(
  gateway: GatewayRefund,
  attempts: NativeRefund[],
  session: string
): Promise<RefundOrigin | { acceptedRefundId: string }> {
  const { detail, amount, report } = gateway
  const hash = record(detail.notes).medusa_refund_key
  if (hash === undefined) return { details: {} }
  if (
    typeof hash !== "string" ||
    (await gateway.forOperation(hash)).length !== 1
  )
    throw new Error("Ambiguous native gateway refund operation")
  const matches = attempts.filter(
    (r) =>
      refundKeyHash(String(report.gateway_order_id), operationKey(r)) === hash
  )
  if (
    matches.length !== 1 ||
    paise(matches[0].amount) !== amount ||
    record(detail.notes).medusa_payment_session_id !== session
  )
    throw new Error(
      "Native refund operation has not committed or mismatches gateway"
    )
  const match = matches[0]
  const status = statusOf(match)
  if (status === "succeeded") {
    if (detail.status !== "processed")
      throw new Error(
        "Accepted native refund is not processed at gateway; accounting review required"
      )
    return { acceptedRefundId: match.id }
  }
  if (status === "pending") throw new OperatorRefundRecoveryRequiredError()
  if (status !== "failed" || !record(match).deleted_at)
    throw new Error("Native refund attempt is not safely recoverable")
  // The failed native attempt remains an audit record. A processed gateway
  // request receives one canonical successful native import, GET-only.
  const details: RefundOrigin["details"] = {}
  for (const field of ["created_by", "note", "refund_reason_id"] as const) {
    const value = record(match)[field]
    if (typeof value === "string") details[field] = value
  }
  return { hash, refundId: match.id, details }
}

/**
 * All existing refunds must have individual verified associations, not just
 * matching totals. No amount-based adoption or historical fallback.
 */
export async function assertVerifiedRefunds(
  refunds: NativeRefund[],
  gateway: GatewayRefund,
  session: string
) {
  for (const refund of refunds) {
    const key = operationKey(refund)
    if (key.startsWith(observedPrefix))
      assertObservedRefund(refund, key.slice(observedPrefix.length), gateway)
    else await assertOperationRefund(refund, key, gateway, session)
  }
}
function assertObservedRefund(
  refund: NativeRefund,
  gatewayRefundId: string,
  { report }: GatewayRefund
) {
  const mapped = report.gateway_refunds.filter((r) => r.id === gatewayRefundId)
  if (
    mapped.length !== 1 ||
    mapped[0].amount_paise !== paise(refund.amount) ||
    mapped[0].status !== "processed"
  )
    throw new Error("Imported native refund association mismatch")
}
async function assertOperationRefund(
  refund: NativeRefund,
  key: string,
  gateway: GatewayRefund,
  session: string
) {
  const matches = await gateway.forOperation(
    refundKeyHash(String(gateway.report.gateway_order_id), key)
  )
  if (!matches.length)
    throw new Error(
      "Native refund lacks a verified gateway operation association"
    )
  if (
    matches.length !== 1 ||
    matches[0].amount !== paise(refund.amount) ||
    matches[0].status !== "processed" ||
    record(matches[0].notes).medusa_payment_session_id !== session
  )
    throw new Error("Native gateway refund association mismatch")
}

export type NativeQuery = Omit<RemoteQueryFunction, symbol>

export async function linkedOrderId(query: NativeQuery, collectionId: string) {
  const { data: links } = await query.graph({
    entity: "order_payment_collection",
    fields: ["order.id"],
    filters: { payment_collection_id: collectionId },
  })
  const orderId = record(record(links[0]).order).id
  if (links.length !== 1 || typeof orderId !== "string")
    throw new Error("Unique native order association required")
  return orderId
}

// Query applies Medusa's current-version order projection. Refreshing a
// populated versioned Order entity directly can include historical items.
export async function readOrder(query: NativeQuery, orderId: string) {
  const { data } = await query.graph({
    entity: "order",
    fields: [
      "id",
      "status",
      "currency_code",
      "summary",
      "metadata",
      "total",
      "credit_lines.*",
      "transactions.*",
    ],
    filters: { id: orderId },
  })
  if (data.length !== 1 || data[0].id !== orderId)
    throw new Error("Current native order projection required")
  return data[0]
}
export type NativeOrder = Awaited<ReturnType<typeof readOrder>>

/** Return the order balance after proving its other refunds are fully recorded. */
export function pendingBalance(
  order: NativeOrder,
  refunds: NativeRefund[],
  existing: NativeRefund | undefined
) {
  if (order.currency_code !== "inr")
    throw new Error("Order cannot accept refund import")
  const summary = record(order.summary)
  const value = summary.raw_pending_difference ?? summary.pending_difference
  if (value === undefined || value === null)
    throw new Error("Native order accounting summary is incomplete")
  const pending = paise(value)
  if (!existing && pending > 0)
    throw new Error("Native refund accounting is incomplete; retry import")
  for (const refund of refunds) {
    if (refund.id === existing?.id) continue
    if (
      !(order.transactions || []).some(
        (t: { reference?: string; reference_id?: string; amount?: unknown }) =>
          t.reference === "refund" &&
          t.reference_id === refund.id &&
          paise(t.amount) === -paise(refund.amount)
      )
    )
      throw new Error("Native refund order transaction not yet available")
  }
  return pending
}
