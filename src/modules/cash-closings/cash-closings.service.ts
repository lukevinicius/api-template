import { db, type Executor } from '@/config/database'
import { AppError } from '@/shared/utils/errors/AppError'
import { formatBRL } from '@/shared/utils/money'
import { auditsService } from '../audits/audits.service'
import type { Actor } from '../audits/audits.types'
import { cashClosingsModel, cashSessionsModel } from './cash-closings.model'
import { summarizeMovements } from './cash-closings.summary'
import type {
  CashClosing,
  CashClosingFilters,
  CashClosingReport,
  CashMovement,
  CashSession,
  CreateCashClosingPayload,
  OpenCashSessionPayload,
  PendingBalance,
  PendingOrder,
} from './cash-closings.types'

type StoredClosing = NonNullable<
  Awaited<ReturnType<typeof cashClosingsModel.getById>>
>
type OpenSession = NonNullable<
  Awaited<ReturnType<typeof cashSessionsModel.getOpen>>
>

function toCashSession({ session, openedByName }: OpenSession): CashSession {
  return {
    id: session.id,
    code: session.code,
    openingCash: session.openingCash,
    notes: session.notes,
    openedAt: session.openedAt,
    openedBy: { id: session.openedById, name: openedByName },
  }
}

async function requireOpenSession(
  executor: Executor,
  lock?: 'share' | 'update',
) {
  const session = await cashSessionsModel.getOpen(executor, lock)

  if (!session) {
    throw new AppError('O caixa está fechado', 400)
  }

  return session
}

/** The period starts when the cashier was opened (or at an older movement). */
function periodStart(openedAt: Date, firstMovement: Date | null) {
  return firstMovement && firstMovement < openedAt ? firstMovement : openedAt
}

function balance(orders: PendingOrder[]): PendingBalance {
  return {
    total: orders.reduce((sum, order) => sum + order.amount, 0),
    count: orders.length,
    orders,
  }
}

/** Builds the report of a set of movements plus the current balances. */
async function buildReport(
  executor: Executor,
  movements: CashMovement[],
  cash: { opening: number; counted: number | null },
  exceptClosingId?: string,
): Promise<CashClosingReport> {
  const orderIds = [...new Set(movements.map((movement) => movement.orderId))]

  const [previousDebts, ordersInfo, receivables, pendingPayouts] =
    await Promise.all([
      cashClosingsModel.getPreviousDebts(executor, orderIds, exceptClosingId),
      cashClosingsModel.getOrdersInfo(executor, orderIds),
      cashClosingsModel.getReceivables(executor),
      cashClosingsModel.getPendingPayouts(executor),
    ])

  const { totals, orders } = summarizeMovements(
    movements,
    previousDebts,
    ordersInfo,
  )
  const expected = cash.opening + totals.received.cash - totals.payouts.cash
  const sumOf = (status: PendingOrder['status']) =>
    receivables
      .filter((order) => order.status === status)
      .reduce((sum, order) => sum + order.amount, 0)

  return {
    ...totals,
    receivables: {
      ...balance(receivables),
      open: sumOf('OPEN'),
      awaitingSettlement: sumOf('AWAITING_SETTLEMENT'),
    },
    pendingPayouts: balance(pendingPayouts),
    cash: {
      opening: cash.opening,
      received: totals.received.cash,
      paidOut: totals.payouts.cash,
      expected,
      counted: cash.counted,
      difference: cash.counted === null ? null : cash.counted - expected,
    },
    pix: {
      received: totals.received.pix,
      paidOut: totals.payouts.pix,
      net: totals.received.pix - totals.payouts.pix,
    },
    orders,
  }
}

function toCashClosing({
  closing,
  closedByName,
  sessionCode,
  sessionOpenedAt,
  sessionOpenedByName,
}: StoredClosing): CashClosing {
  const { receivables, pendingPayouts, orders } = closing.snapshot
  const sumOf = (status: PendingOrder['status']) =>
    receivables.orders
      .filter((order) => order.status === status)
      .reduce((sum, order) => sum + order.amount, 0)

  return {
    id: closing.id,
    code: closing.code,
    session:
      sessionCode !== null && sessionOpenedAt && sessionOpenedByName
        ? {
            code: sessionCode,
            openedAt: sessionOpenedAt,
            openedByName: sessionOpenedByName,
          }
        : null,
    closedBy: { id: closing.closedById, name: closedByName },
    notes: closing.notes,
    createdAt: closing.createdAt,
    movementsCount: closing.movementsCount,
    startedAt: closing.startedAt,
    endedAt: closing.endedAt,
    sales: {
      total: closing.salesAmount,
      paid: closing.salesPaidAmount,
      onCredit: closing.salesOnCreditAmount,
    },
    previousCreditReceived: closing.previousCreditReceivedAmount,
    received: {
      cash: closing.receivedCash,
      pix: closing.receivedPix,
      chips: closing.receivedChips,
      total: closing.receivedCash + closing.receivedPix + closing.receivedChips,
    },
    chipsReturned: closing.chipsReturnedAmount,
    fee: closing.feeAmount,
    payouts: {
      cash: closing.payoutCash,
      pix: closing.payoutPix,
      total: closing.payoutCash + closing.payoutPix,
    },
    receivables: {
      ...receivables,
      open: sumOf('OPEN'),
      awaitingSettlement: sumOf('AWAITING_SETTLEMENT'),
    },
    pendingPayouts,
    cash: {
      opening: closing.openingCash,
      received: closing.receivedCash,
      paidOut: closing.payoutCash,
      expected: closing.expectedCash,
      counted: closing.countedCash,
      difference: closing.cashDifference,
    },
    pix: {
      received: closing.receivedPix,
      paidOut: closing.payoutPix,
      net: closing.receivedPix - closing.payoutPix,
    },
    orders,
  }
}

async function getOrFail(cashClosingId: string, executor: Executor = db) {
  const found = await cashClosingsModel.getById(cashClosingId, executor)

  if (!found) {
    throw new AppError('Fechamento de caixa não encontrado', 404)
  }

  return toCashClosing(found)
}

export const cashClosingsService = {
  /** The open cashier, or null when it is closed. */
  session: async (): Promise<CashSession | null> => {
    const session = await cashSessionsModel.getOpen()

    return session ? toCashSession(session) : null
  },
  /** Opens the cashier with the fundo de troco: only one at a time. */
  open: async (
    payload: OpenCashSessionPayload,
    actor: Actor,
  ): Promise<CashSession> => {
    return db.transaction(async (tx) => {
      await cashClosingsModel.lock(tx)

      const current = await cashSessionsModel.getOpen(tx)

      if (current) {
        throw new AppError(
          `O caixa #${current.session.code} já está aberto por ${current.openedByName}`,
          400,
        )
      }

      const created = await cashSessionsModel.create(tx, {
        openedById: actor.id,
        openingCash: payload.openingCash,
        notes: payload.notes?.trim() || null,
      })

      await auditsService.log(
        {
          actor,
          action: 'CREATE',
          entity: 'CASH_SESSION',
          entityId: created.id,
          description: `Abriu o caixa #${created.code} com ${formatBRL(payload.openingCash)} de fundo de troco`,
          metadata: { openingCash: payload.openingCash },
        },
        tx,
      )

      return toCashSession(await requireOpenSession(tx))
    })
  },
  /** Preview of the open cashier: everything since it was opened. */
  current: async (): Promise<
    CashClosingReport & { session: CashSession | null }
  > => {
    const [movements, session] = await Promise.all([
      cashClosingsModel.getOpenMovements(),
      cashSessionsModel.getOpen(),
    ])
    const report = await buildReport(db, movements, {
      opening: session?.session.openingCash ?? 0,
      counted: null,
    })

    return {
      ...report,
      session: session ? toCashSession(session) : null,
      startedAt: session
        ? periodStart(session.session.openedAt, report.startedAt)
        : report.startedAt,
      endedAt: new Date(),
    }
  },
  fetch: async (filters: CashClosingFilters) => {
    return cashClosingsModel.fetch(filters)
  },
  get: async (cashClosingId: string): Promise<CashClosing> => {
    return getOrFail(cashClosingId)
  },
  /**
   * Closes the open cashier: every movement since it was opened is moved to
   * the closing, and the cash counted in the drawer is checked against the
   * expected (fundo de troco + cash received - cash payouts).
   */
  create: async (
    payload: CreateCashClosingPayload,
    actor: Actor,
  ): Promise<CashClosing> => {
    return db.transaction(async (tx) => {
      await cashClosingsModel.lock(tx)
      // Waits for the movements in progress; new ones wait for this closing
      const { session } = await requireOpenSession(tx, 'update')
      const openingCash = session.openingCash
      const closing = await cashClosingsModel.create(tx, {
        closedById: actor.id,
        endedAt: new Date(),
        movementsCount: 0,
        salesAmount: 0,
        salesPaidAmount: 0,
        salesOnCreditAmount: 0,
        previousCreditReceivedAmount: 0,
        receivedCash: 0,
        receivedPix: 0,
        receivedChips: 0,
        chipsReturnedAmount: 0,
        feeAmount: 0,
        payoutCash: 0,
        payoutPix: 0,
        receivablesAmount: 0,
        receivablesCount: 0,
        pendingPayoutsAmount: 0,
        pendingPayoutsCount: 0,
        openingCash,
        expectedCash: 0,
        countedCash: payload.countedCash,
        cashDifference: 0,
        snapshot: {
          receivables: { total: 0, count: 0, orders: [] },
          pendingPayouts: { total: 0, count: 0, orders: [] },
          orders: [],
        },
        notes: payload.notes?.trim() || null,
      })

      const movements = await cashClosingsModel.claimOpenMovements(
        tx,
        closing.id,
      )

      const report = await buildReport(
        tx,
        movements,
        { opening: openingCash, counted: payload.countedCash },
        closing.id,
      )

      await cashClosingsModel.update(tx, closing.id, {
        startedAt: periodStart(session.openedAt, report.startedAt),
        movementsCount: report.movementsCount,
        salesAmount: report.sales.total,
        salesPaidAmount: report.sales.paid,
        salesOnCreditAmount: report.sales.onCredit,
        previousCreditReceivedAmount: report.previousCreditReceived,
        receivedCash: report.received.cash,
        receivedPix: report.received.pix,
        receivedChips: report.received.chips,
        chipsReturnedAmount: report.chipsReturned,
        feeAmount: report.fee,
        payoutCash: report.payouts.cash,
        payoutPix: report.payouts.pix,
        receivablesAmount: report.receivables.total,
        receivablesCount: report.receivables.count,
        pendingPayoutsAmount: report.pendingPayouts.total,
        pendingPayoutsCount: report.pendingPayouts.count,
        expectedCash: report.cash.expected,
        cashDifference: report.cash.difference ?? 0,
        snapshot: {
          receivables: {
            total: report.receivables.total,
            count: report.receivables.count,
            orders: report.receivables.orders,
          },
          pendingPayouts: report.pendingPayouts,
          orders: report.orders,
        },
      })
      await cashSessionsModel.close(tx, session.id, closing.id)

      const difference = report.cash.difference ?? 0

      await auditsService.log(
        {
          actor,
          action: 'CREATE',
          entity: 'CASH_CLOSING',
          entityId: closing.id,
          description: `Fechou o caixa #${session.code} (fechamento #${closing.code}): ${formatBRL(report.sales.total)} vendidos (${formatBRL(report.sales.onCredit)} fiado), ${formatBRL(report.received.cash + report.received.pix)} recebidos, ${formatBRL(report.payouts.total)} repassados${difference ? `, diferença de ${formatBRL(difference)} no dinheiro` : ''}`,
          metadata: {
            cashSessionId: session.id,
            movementsCount: report.movementsCount,
            sales: report.sales,
            received: report.received,
            payouts: report.payouts,
            cash: report.cash,
            receivables: report.receivables.total,
            pendingPayouts: report.pendingPayouts.total,
          },
        },
        tx,
      )

      return getOrFail(closing.id, tx)
    })
  },
}
