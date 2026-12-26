import type {
  IOrderModuleService,
  IPaymentModuleService,
  MedusaContainer,
} from "@medusajs/framework/types"
import {
  ContainerRegistrationKeys,
  MedusaError,
  Modules,
} from "@medusajs/framework/utils"
import { inrMajorUnits as major } from "./amounts"
import type { FinancialCoordinator } from "./financial-coordination"
import { createLogger } from "./logger"
import { operatorRecoveryExecution } from "./operator-recovery-context"
import { OperatorRefundRecoveryRequiredError } from "./operator-recovery-required-error"
import {
  gatewayReader,
  reconcileRazorpayPayment,
  type GatewayReader,
  type ReconciliationOptions,
} from "./reconciliation"
import { record } from "./records"
import {
  assertAccountingComplete,
  ensureCredit,
  ensureTransaction,
  notifyRefunded,
} from "./refund-import-accounting"
import { observedRefundExecution } from "./refund-import-context"
import { PendingRefundRecoveryError } from "./refund-recovery-error"
import {
  assertCapturedReport,
  assertGatewayTotals,
  assertRefundEvent,
  capturedPaymentSession,
  paise,
  readGatewayRefund,
  type RefundEvent,
} from "./refund-import-gateway"
import {
  assertVerifiedRefunds,
  fresh,
  linkedOrderId,
  listAttempts,
  nativePaymentId,
  observedKey,
  pendingBalance,
  readOrder,
  refundOrigin,
  statusOf,
  type NativeRefund,
  type RefundOrigin,
} from "./refund-import-native"

export type RefundImportOptions = ReconciliationOptions & {
  coordinate: FinancialCoordinator
}

/** The verified facts one native import row must record. */
type ImportIntent = {
  event: RefundEvent
  session: string
  nativeId: string
  orderId: string
  amount: number
  credit: number
  origin: RefundOrigin
}

// Internal worker API. The caller must authenticate the webhook (or be an
// authorized operator). Every remote entity is independently fetched/verified.
async function importRefund(
  scope: MedusaContainer,
  event: RefundEvent,
  options: RefundImportOptions
) {
  assertRefundEvent(event)
  const get = gatewayReader(options)
  const association = await capturedPaymentSession(get, event)
  if ("ignored" in association)
    return { status: "ignored", reason: association.ignored }
  const { session } = association
  return options.coordinate([session], () =>
    importSessionRefund(scope, event, options, session, get)
  )
}

/** Runs under the session's financial lock. */
async function importSessionRefund(
  scope: MedusaContainer,
  event: RefundEvent,
  options: RefundImportOptions,
  session: string,
  get: GatewayReader
) {
  const payments = scope.resolve<IPaymentModuleService>(Modules.PAYMENT)
  const nativeId = await nativePaymentId(payments, session)
  const report = await reconcileRazorpayPayment(scope, nativeId, options)
  assertCapturedReport(report, event)
  const gateway = await readGatewayRefund(get, event, report)
  const native = await payments.retrievePayment(nativeId, {
    ...fresh,
    relations: ["refunds"],
  })
  const refunds = native.refunds || []
  const attempts = await listAttempts(payments, nativeId)
  const origin = await refundOrigin(gateway, attempts, session)
  const gatewayStatus = String(gateway.detail.status)
  if ("acceptedRefundId" in origin)
    return {
      status: "native",
      refund_id: origin.acceptedRefundId,
      gateway_status: gatewayStatus,
    }
  if (gatewayStatus !== "processed")
    return { status: gatewayStatus, gateway_refund_id: event.refund_id }
  assertGatewayTotals(report)

  const key = observedKey(event.refund_id)
  const existing = attempts.find((r) => record(r).idempotency_key === key)
  const controlled = isControlledRecovery(session, event)
  if (existing && statusOf(existing) !== "succeeded" && !controlled)
    throw new OperatorRefundRecoveryRequiredError()
  await assertVerifiedRefunds(refunds, gateway, session)

  const orders = scope.resolve<IOrderModuleService>(Modules.ORDER)
  const query = scope.resolve(ContainerRegistrationKeys.QUERY)
  const orderId = await linkedOrderId(query, native.payment_collection_id)
  const order = await readOrder(query, orderId)
  const pending = pendingBalance(order, refunds, existing)
  const { amount } = gateway
  const credit = creditAmount(existing, amount, pending)
  // Match native refund-credit semantics: a previously granted credit is
  // paid out first, and only the excess receives a new credit line. A canceled
  // order can accept an already-owed payout, never a new order credit.
  if (order.status === "canceled" && credit > 0)
    throw new Error("Canceled order requires an existing refund credit")

  const intent = { event, session, nativeId, orderId, amount, credit, origin }
  if (existing) {
    assertStoredIntent(existing, intent)
    if (storedIntent(existing).original_native_refund_id !== origin.refundId)
      throw new Error("Native refund import intent mismatch")
  }
  const imported =
    existing && statusOf(existing) === "succeeded"
      ? existing
      : await writeNativeRefund(payments, intent, existing)
  assertStoredIntent(imported, intent)

  const accounting = {
    orders,
    query,
    orderId,
    refundId: imported.id,
    amount,
    credit,
  }
  if (existing && !controlled) await assertAccountingComplete(accounting, order)
  await ensureTransaction(accounting)
  await ensureCredit(accounting)
  await notifyRefunded(scope, accounting, {
    nativeId,
    gatewayRefundId: event.refund_id,
  })
  return {
    status: "imported",
    refund_id: imported.id,
    gateway_refund_id: event.refund_id,
    amount_paise: amount,
  }
}

function isControlledRecovery(session: string, event: RefundEvent) {
  const control = operatorRecoveryExecution.getStore()
  return (
    control?.session_id === session &&
    control.gateway_refund_id === event.refund_id
  )
}

const storedIntent = (refund: NativeRefund) =>
  record(record(record(refund).metadata).razorpay_import)

/** A resumed import keeps the credit it first recorded; later balances differ. */
function creditAmount(
  existing: NativeRefund | undefined,
  amount: number,
  pending: number
) {
  const credit = existing
    ? storedIntent(existing).credit_paise
    : Math.max(0, amount + Math.min(0, pending))
  if (
    typeof credit !== "number" ||
    !Number.isSafeInteger(credit) ||
    credit < 0 ||
    credit > amount
  )
    throw new Error("Invalid persisted import accounting intent")
  return credit
}

function assertStoredIntent(
  refund: NativeRefund,
  { event, orderId, amount }: ImportIntent
) {
  const stored = storedIntent(refund)
  if (
    paise(refund.amount) !== amount ||
    stored.gateway_refund_id !== event.refund_id ||
    stored.gateway_payment_id !== event.payment_id ||
    stored.order_id !== orderId ||
    stored.amount_paise !== amount
  )
    throw new Error("Native refund import intent mismatch")
}

/** Create the native row, or restore the same row after an interrupted attempt. */
async function writeNativeRefund(
  payments: IPaymentModuleService,
  intent: ImportIntent,
  existing: NativeRefund | undefined
) {
  const { event, session, nativeId, amount, origin } = intent
  const key = observedKey(event.refund_id)
  // Any other stored status is not ours to retry.
  if (existing && !["pending", "failed"].includes(String(statusOf(existing))))
    throw new Error("Native refund import has not completed")
  try {
    await observedRefundExecution.run(
      { session, key, origin_hash: origin.hash },
      () =>
        payments.refundPayment({
          payment_id: nativeId,
          amount: major(amount),
          idempotency_key: key,
          ...origin.details,
          note: origin.details.note || "Verified Razorpay processed refund",
          metadata: {
            razorpay_import: {
              gateway_refund_id: event.refund_id,
              gateway_payment_id: event.payment_id,
              order_id: intent.orderId,
              amount_paise: amount,
              credit_paise: intent.credit,
              original_native_refund_id: origin.refundId,
            },
          },
        })
    )
  } catch (error) {
    if (
      statusOf(existing) === "pending" &&
      error instanceof MedusaError &&
      error.type === MedusaError.Types.CONFLICT
    )
      throw new PendingRefundRecoveryError()
    throw error
  }
  const updated = await payments.retrievePayment(nativeId, {
    ...fresh,
    relations: ["refunds"],
  })
  const written = updated.refunds?.find(
    (r) => record(r).idempotency_key === key
  )
  if (
    !written ||
    statusOf(written) !== "succeeded" ||
    paise(written.amount) !== amount
  )
    throw new Error("Native refund import has not completed")
  return written
}

export async function importRazorpayRefund(
  scope: MedusaContainer,
  event: { refund_id: string; payment_id: string },
  options: RefundImportOptions
) {
  const logger = createLogger({
    sink: options.logger,
    level: options.log_level,
  })
  logger.debug("Razorpay refund import started")
  try {
    const result = await importRefund(scope, event, options)
    logger.info("Razorpay refund import completed")
    return result
  } catch (error) {
    logger.warning("Razorpay refund import failed")
    throw error
  }
}
