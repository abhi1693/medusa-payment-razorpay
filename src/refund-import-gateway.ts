import { inrMinorUnits } from "./amounts"
import { record } from "./records"
import type { GatewayReader, reconcileRazorpayPayment } from "./reconciliation"

export type RefundEvent = { refund_id: string; payment_id: string }
type GatewayRecord = Record<string, unknown>
export type ReconciliationReport = Awaited<
  ReturnType<typeof reconcileRazorpayPayment>
>
export type GatewayRefund = {
  /** Independently fetched refund detail. */
  detail: GatewayRecord
  amount: number
  report: ReconciliationReport
  /** Verified gateway refunds that carry this native operation hash. */
  forOperation: (hash: string) => Promise<GatewayRecord[]>
}
export const paise = (value: unknown) =>
  inrMinorUnits(value, { allowNegative: true })

export function assertRefundEvent(event: RefundEvent) {
  if (
    !/^rfnd_[A-Za-z0-9]+$/.test(event.refund_id) ||
    !/^pay_[A-Za-z0-9]+$/.test(event.payment_id)
  )
    throw new Error("Invalid refund import identity")
}

/** Find the Medusa session behind a captured gateway payment, or why there is none. */
export async function capturedPaymentSession(
  get: GatewayReader,
  event: RefundEvent
): Promise<{ session: string } | { ignored: string }> {
  const payment = await get("payments/" + event.payment_id)
  if (
    payment.id !== event.payment_id ||
    !/^order_[A-Za-z0-9]+$/.test(String(payment.order_id))
  )
    throw new Error("Refund payment identity mismatch")
  if (
    payment.captured === false ||
    !["captured", "refunded"].includes(String(payment.status))
  )
    return { ignored: "Uncaptured automatic refund" }
  const order = await get("orders/" + payment.order_id)
  if (order.id !== payment.order_id)
    throw new Error("Refund order identity mismatch")
  const session = record(order.notes).medusa_payment_session_id
  if (typeof session !== "string" || !/^payses_[A-Za-z0-9]+$/.test(session))
    return { ignored: "Unassociated gateway order" }
  return { session }
}

export function assertCapturedReport(
  report: ReconciliationReport,
  event: RefundEvent
) {
  if (
    !report.complete ||
    report.gateway_payment_id !== event.payment_id ||
    report.native_captured_paise !== report.amount_paise ||
    !["captured", "refunded"].includes(String(report.gateway_status))
  )
    throw new Error("Incomplete captured payment reconciliation")
}

export async function readGatewayRefund(
  get: GatewayReader,
  event: RefundEvent,
  report: ReconciliationReport
): Promise<GatewayRefund> {
  const detail = await get("refunds/" + event.refund_id)
  if (
    detail.id !== event.refund_id ||
    detail.payment_id !== event.payment_id ||
    detail.currency !== "INR" ||
    !Number.isSafeInteger(detail.amount) ||
    Number(detail.amount) <= 0 ||
    Number(detail.amount) > Number(report.amount_paise) ||
    !["pending", "processed", "failed"].includes(String(detail.status))
  )
    throw new Error("Refund identity, currency, amount or status mismatch")
  const listed = report.gateway_refunds.find((r) => r.id === event.refund_id)
  if (
    !listed ||
    listed.amount_paise !== detail.amount ||
    listed.status !== detail.status
  )
    throw new Error("Gateway refund changed during import; retry observation")
  return {
    detail,
    amount: Number(detail.amount),
    report,
    forOperation: operationIndex(get, event, report, detail),
  }
}

// Index each independently verified gateway detail once per import. This
// avoids repeated network reads for every existing native refund and rejects
// duplicate operation hashes rather than silently adopting one.
function operationIndex(
  get: GatewayReader,
  event: RefundEvent,
  report: ReconciliationReport,
  refund: GatewayRecord
) {
  let operations: Map<string, GatewayRecord[]> | undefined
  const build = async () => {
    const index = new Map<string, GatewayRecord[]>()
    for (const listed of report.gateway_refunds) {
      const detail =
        listed.id === refund.id ? refund : await get("refunds/" + listed.id)
      if (
        detail.id !== listed.id ||
        detail.payment_id !== event.payment_id ||
        detail.currency !== "INR" ||
        detail.amount !== listed.amount_paise ||
        detail.status !== listed.status
      )
        throw new Error(
          "Gateway refund detail changed during import; retry observation"
        )
      const operation = record(detail.notes).medusa_refund_key
      if (typeof operation === "string")
        index.set(operation, [...(index.get(operation) || []), detail])
    }
    return index
  }
  return async (hash: string) => {
    operations ??= await build()
    return operations.get(hash) || []
  }
}

export function assertGatewayTotals(report: ReconciliationReport) {
  if (
    report.gateway_reported_refunded_paise !==
      report.gateway_accepted_refunded_paise ||
    report.gateway_accepted_refunded_paise > Number(report.amount_paise)
  )
    throw new Error(
      "Gateway refund totals are inconsistent; retry reconciliation"
    )
}
