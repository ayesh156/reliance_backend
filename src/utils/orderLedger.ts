/**
 * Shared financial ledger reconciliation utility for Orders.
 * Ensures that embedded item returns in `Order.notes` and valid non-BOUNCED
 * `OrderPayment` rows (including realized/cleared cheques) are consistently
 * reflected in `effectiveTotal`, `effectivePaid`, and `effectiveDue` without
 * ever double-subtracting already-applied returns or counting bounced cheques.
 */

export interface OrderLedgerPaymentInput {
  amount?: number | string | null;
  method?: string | null;
  chequeStatus?: string | null;
}

export interface OrderLedgerInput {
  totalAmount: number | string | null | undefined;
  paidAmount: number | string | null | undefined;
  subtotal?: number | string | null | undefined;
  discount?: number | string | null | undefined;
  isReturnBill?: boolean | null;
  notes?: string | null;
  payments?: OrderLedgerPaymentInput[];
}

export interface ReconciledOrderAmounts {
  isReturnBill: boolean;
  effectiveTotal: number;
  effectivePaid: number;
  effectiveDue: number;
  storedDue: number;
  healedDueDelta: number;
  needsOrderSync: boolean;
}

const round2 = (val: number): number => Math.round((Number(val) || 0) * 100) / 100;

/**
 * Parses `Order.notes` JSON safely to extract embedded `returns` and `originalTotalAmount`
 * as well as legacy `cheques` metadata.
 */
function parseNotesForLedger(notes: string | null | undefined): {
  returnsTotal: number;
  originalTotalAmount?: number;
  legacyClearedChequeTotal: number;
} {
  if (!notes) {
    return { returnsTotal: 0, legacyClearedChequeTotal: 0 };
  }

  try {
    let current: any = notes;
    while (typeof current === 'string' && current.trim().startsWith('{')) {
      current = JSON.parse(current);
    }
    if (typeof current !== 'object' || current === null) {
      return { returnsTotal: 0, legacyClearedChequeTotal: 0 };
    }

    const returnsArr = Array.isArray(current.returns) ? current.returns : [];
    const returnsTotal = round2(
      returnsArr.reduce((sum: number, r: any) => sum + Math.max(0, Number(r?.totalReturnRefund) || 0), 0)
    );
    const originalTotalAmount =
      typeof current.originalTotalAmount === 'number' && !isNaN(current.originalTotalAmount)
        ? round2(current.originalTotalAmount)
        : undefined;

    const chequesArr = Array.isArray(current.cheques) ? current.cheques : [];
    const legacyClearedChequeTotal = round2(
      chequesArr.reduce((sum: number, c: any) => {
        const st = String(c?.status || '').toUpperCase();
        if (st === 'CLEARED' || st === 'REALIZED') {
          return sum + Math.max(0, Number(c?.amount) || 0);
        }
        return sum;
      }, 0)
    );

    return { returnsTotal, originalTotalAmount, legacyClearedChequeTotal };
  } catch {
    return { returnsTotal: 0, legacyClearedChequeTotal: 0 };
  }
}

/**
 * Computes reconciled `effectiveTotal`, `effectivePaid`, and `effectiveDue` for an Order.
 * Detects un-subtracted embedded returns in `Order.notes` (comparing against `originalTotalAmount`
 * or `subtotal - discount` to guarantee zero double-subtraction) and syncs `effectivePaid`
 * with valid non-BOUNCED `OrderPayment` rows.
 */
export function computeReconciledOrderAmounts(order: OrderLedgerInput): ReconciledOrderAmounts {
  const storedTotal = round2(Number(order.totalAmount) || 0);
  const storedPaid = round2(Number(order.paidAmount) || 0);
  const isReturnBill = Boolean(order.isReturnBill || storedTotal < 0);

  if (isReturnBill) {
    return {
      isReturnBill: true,
      effectiveTotal: storedTotal,
      effectivePaid: 0,
      effectiveDue: 0,
      storedDue: 0,
      healedDueDelta: 0,
      needsOrderSync: false,
    };
  }

  const storedDue = Math.max(0, round2(storedTotal - storedPaid));
  const { returnsTotal, originalTotalAmount, legacyClearedChequeTotal } = parseNotesForLedger(order.notes);

  let effectiveTotal = storedTotal;
  if (returnsTotal > 0) {
    const subtotalVal = Number(order.subtotal);
    const discountVal = Number(order.discount) || 0;
    const expectedPreReturnTotal =
      !isNaN(subtotalVal) && subtotalVal > 0 ? Math.max(0, round2(subtotalVal - discountVal)) : undefined;

    // Only subtract embedded returns if storedTotal still equals the pre-return total
    const matchesOriginal =
      originalTotalAmount !== undefined && Math.abs(storedTotal - originalTotalAmount) < 0.01;
    const matchesSubtotal =
      originalTotalAmount === undefined &&
      expectedPreReturnTotal !== undefined &&
      Math.abs(storedTotal - expectedPreReturnTotal) < 0.01;

    if (matchesOriginal || matchesSubtotal) {
      effectiveTotal = Math.max(0, round2(storedTotal - returnsTotal));
    }
  }

  // Sum all valid non-BOUNCED OrderPayment rows
  const payments = Array.isArray(order.payments) ? order.payments : [];
  const validPaymentsSum = round2(
    payments.reduce((sum, p) => {
      const method = String(p.method || '').toUpperCase();
      const chqStatus = String(p.chequeStatus || '').toUpperCase();
      if (method === 'CHEQUE' && chqStatus === 'BOUNCED') {
        return sum;
      }
      return sum + (Number(p.amount) || 0);
    }, 0)
  );

  // Fallback to legacy cleared cheques in notes only if no CHEQUE OrderPayment rows exist
  const hasChequeOrderPayments = payments.some((p) => String(p.method || '').toUpperCase() === 'CHEQUE');
  const effectivePaymentLedgerSum =
    !hasChequeOrderPayments && legacyClearedChequeTotal > 0
      ? round2(validPaymentsSum + legacyClearedChequeTotal)
      : validPaymentsSum;

  const rawPaid = Math.max(storedPaid, effectivePaymentLedgerSum);
  const effectivePaid = Math.min(effectiveTotal, Math.max(0, round2(rawPaid)));
  const effectiveDue = Math.max(0, round2(effectiveTotal - effectivePaid));
  const healedDueDelta = Math.max(0, round2(storedDue - effectiveDue));
  const needsOrderSync =
    Math.abs(effectiveTotal - storedTotal) > 0.01 || Math.abs(effectivePaid - storedPaid) > 0.01;

  return {
    isReturnBill: false,
    effectiveTotal,
    effectivePaid,
    effectiveDue,
    storedDue,
    healedDueDelta,
    needsOrderSync,
  };
}
