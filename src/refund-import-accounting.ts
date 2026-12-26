import type {
  IEventBusModuleService,
  IOrderModuleService,
  MedusaContainer,
} from "@medusajs/framework/types"
import {
  ChangeActionType,
  Modules,
  OrderChangeType,
  PaymentEvents,
} from "@medusajs/framework/utils"
import { inrMajorUnits as major } from "./amounts"
import { OperatorRefundRecoveryRequiredError } from "./operator-recovery-required-error"
import { record, records } from "./records"
import { paise } from "./refund-import-gateway"
import {
  fresh,
  readOrder,
  type NativeOrder,
  type NativeQuery,
} from "./refund-import-native"

const reference = "razorpay_refund"

/** One succeeded native refund whose order accounting must be completed. */
export type RefundAccounting = {
  orders: IOrderModuleService
  query: NativeQuery
  orderId: string
  refundId: string
  amount: number
  credit: number
}

const refundTransactions = ({ orders, orderId, refundId }: RefundAccounting) =>
  orders.listOrderTransactions({
    order_id: orderId,
    reference: "refund",
    reference_id: refundId,
  })
const refundCredits = (order: NativeOrder, refundId: string) =>
  records(order.credit_lines).filter(
    (line) => line.reference === reference && line.reference_id === refundId
  )

/** An automatic replay may only confirm finished accounting, never repair it. */
export async function assertAccountingComplete(
  accounting: RefundAccounting,
  order: NativeOrder
) {
  const { refundId, amount, credit } = accounting
  const transactions = await refundTransactions(accounting)
  const credits = refundCredits(order, refundId)
  if (
    transactions.length !== 1 ||
    paise(transactions[0].amount) !== -amount ||
    credits.length !== (credit > 0 ? 1 : 0) ||
    (credits[0] && paise(credits[0].amount) !== credit)
  )
    throw new OperatorRefundRecoveryRequiredError()
}

// Controlled recovery rechecks each committed stage through its native reference.
// A crash after either public API commits is recovered by querying it again.
export async function ensureTransaction(accounting: RefundAccounting) {
  const { orders, orderId, refundId, amount } = accounting
  const transactions = await refundTransactions(accounting)
  if (
    transactions.length > 1 ||
    (transactions[0] && paise(transactions[0].amount) !== -amount)
  )
    throw new Error("Refund transaction mismatch")
  if (!transactions.length)
    await orders.addOrderTransactions({
      order_id: orderId,
      amount: major(-amount),
      currency_code: "inr",
      reference: "refund",
      reference_id: refundId,
    })
}

export async function ensureCredit(accounting: RefundAccounting) {
  const { orders, query, orderId, refundId, credit } = accounting
  const credits = refundCredits(await readOrder(query, orderId), refundId)
  if (credits.length > 1 || (credits[0] && paise(credits[0].amount) !== credit))
    throw new Error("Refund credit mismatch")
  if (credit === 0 || credits.length) return
  // Native OrderChange records are the durable stage markers. Resume our
  // own change/action after a crash; never select another user's pending
  // order change or create an unversioned credit-line row.
  const owned = await ownedChanges(accounting, ["actions"])
  if (owned.length > 1) throw new Error("Duplicate refund accounting changes")
  const change =
    owned[0] ||
    (await orders.createOrderChange({
      order_id: orderId,
      change_type: OrderChangeType.CREDIT_LINE,
      metadata: { razorpay_refund_import: refundId },
    }))
  if (change.status !== "pending")
    throw new Error("Refund credit change requires review")
  const actions = change.actions || []
  if (
    actions.length > 1 ||
    actions.some(
      (a) =>
        a.reference !== reference ||
        a.reference_id !== refundId ||
        a.action !== ChangeActionType.CREDIT_LINE_ADD ||
        paise(record(a).amount) !== credit
    )
  )
    throw new Error("Refund credit action mismatch")
  if (!actions.length)
    await orders.addOrderAction([
      {
        order_change_id: change.id,
        order_id: orderId,
        version: change.version,
        action: ChangeActionType.CREDIT_LINE_ADD,
        reference,
        reference_id: refundId,
        amount: major(credit),
      },
    ])
  await orders.confirmOrderChange(change.id)
}

async function ownedChanges(
  { orders, orderId, refundId }: RefundAccounting,
  relations?: string[]
) {
  const changes = await orders.listOrderChanges(
    { order_id: orderId },
    { ...fresh, ...(relations && { relations }), take: 501 }
  )
  if (changes.length > 500)
    throw new Error("Order change review limit exceeded")
  return changes.filter(
    (c) => record(c.metadata).razorpay_refund_import === refundId
  )
}

/** Announce the refund once; a crash before the checkpoint repeats the same job ID. */
export async function notifyRefunded(
  scope: MedusaContainer,
  accounting: RefundAccounting,
  payment: { nativeId: string; gatewayRefundId: string }
) {
  const { refundId, credit } = accounting
  const notification = await (credit > 0
    ? changeCheckpoint(accounting)
    : orderCheckpoint(accounting))
  if (notification.emitted) return
  await scope.resolve<IEventBusModuleService>(Modules.EVENT_BUS).emit({
    name: PaymentEvents.REFUNDED,
    data: {
      id: payment.nativeId,
      refund_id: refundId,
      gateway_refund_id: payment.gatewayRefundId,
    },
    options: { jobId: "razorpay-import-refund-" + refundId },
  })
  await notification.checkpoint()
}

async function changeCheckpoint(accounting: RefundAccounting) {
  const owned = await ownedChanges(accounting)
  if (owned.length !== 1)
    throw new Error("Unique refund notification checkpoint required")
  const metadata = record(owned[0].metadata)
  return {
    emitted: metadata.razorpay_refund_event_emitted === true,
    checkpoint: () =>
      accounting.orders.updateOrderChanges({
        id: owned[0].id,
        metadata: { ...metadata, razorpay_refund_event_emitted: true },
      }),
  }
}

// A payout against an existing credit must not create a zero-value
// financial change solely as a notification marker. Native order metadata
// checkpoints enqueue only; it is never financial authority.
async function orderCheckpoint({
  orders,
  query,
  orderId,
  refundId,
}: RefundAccounting) {
  const metadata = record((await readOrder(query, orderId)).metadata)
  const notifications = record(metadata.razorpay_refund_notifications)
  return {
    emitted: notifications[refundId] === true,
    checkpoint: () =>
      orders.updateOrders([
        {
          id: orderId,
          metadata: {
            ...metadata,
            razorpay_refund_notifications: {
              ...notifications,
              [refundId]: true,
            },
          },
        },
      ]),
  }
}
