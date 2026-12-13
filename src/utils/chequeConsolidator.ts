/**
 * Shared Physical Cheque Consolidation & Normalization Utility
 *
 * Eliminates split cheque rows caused by multi-invoice FIFO settlements (where a single
 * physical cheque creates multiple `OrderPayment` allocation rows) by deterministically
 * grouping them into one unified physical cheque record.
 */

export type UnifiedChequeStatus = 'PENDING' | 'CLEARED' | 'BOUNCED';

export interface ChequeAllocationItem {
  paymentId: number;
  orderId: number;
  invoiceNumber: string;
  amount: number;
  chequeStatus: UnifiedChequeStatus;
}

export interface DescriptionTagSummary {
  label: string;
  count: number;
  totalAmount: number;
}

/**
 * Generates a unique shared group identifier stamped onto every `OrderPayment` row
 * created from a single physical cheque allocation.
 */
export function generateChequeGroupId(): string {
  return `CHQGRP-${Date.now()}-${Math.random().toString(36).slice(2, 8).toUpperCase()}`;
}

/**
 * Rounds a numeric value to 2 decimal places for exact currency arithmetic.
 */
function round2(val: unknown): number {
  return Math.round((Number(val) || 0) * 100) / 100;
}

/**
 * Parses a raw `OrderPayment.reference` string (supporting both `Cheque #12345 (BOC)`
 * and bulk-settlement `Chq #631066 | Bank: HNB | Mat: 2026-11-30` formats) into clean
 * `chequeNumber` and `bankName` values.
 */
export function parseChequeReference(
  reference?: string | null,
  explicitBankName?: string | null
): {
  chequeNumber: string;
  bankName: string;
} {
  const raw = (reference || '').trim();
  const cleanExplicitBank = (explicitBankName || '').trim();

  if (!raw) {
    return {
      chequeNumber: '-',
      bankName: cleanExplicitBank && cleanExplicitBank !== '-' ? cleanExplicitBank : '-',
    };
  }

  // Remove bracketed tags like [CANCELLED: ...] or [Replacement for #...]
  const withoutTags = raw.replace(/\[[^\]]*\]/g, '').trim();

  // Extract bank name from `| Bank: XYZ` suffix OR `(XYZ)` parentheses
  let bankName = cleanExplicitBank && cleanExplicitBank !== '-' ? cleanExplicitBank : '-';
  const pipeBankMatch = /\|\s*Bank:\s*([^|]+)/i.exec(withoutTags);
  if (pipeBankMatch && pipeBankMatch[1]?.trim()) {
    bankName = pipeBankMatch[1].trim();
  } else {
    const parenBankMatch = /\(([^)]+)\)/.exec(withoutTags);
    if (parenBankMatch && parenBankMatch[1]?.trim() && bankName === '-') {
      bankName = parenBankMatch[1].trim();
    }
  }

  // Strip `| Bank: ...`, `| Mat: ...`, parentheses, and repeated "Cheque #" / "Chq #" prefixes
  let chqPart = withoutTags
    .replace(/\|\s*Bank:[^|]*/gi, '')
    .replace(/\|\s*Mat:[^|]*/gi, '')
    .replace(/\|/g, ' ')
    .replace(/\([^)]*\)/g, '')
    .trim();

  chqPart = chqPart.replace(/^(?:(?:cheque|chq)\s*#?\s*)+/i, '').trim();

  return {
    chequeNumber: chqPart || '-',
    bankName,
  };
}

/**
 * Normalizes a cheque number or reference fragment for deterministic legacy grouping:
 * strips prefixes (`Chq #`, `Cheque #`), `| Bank:...`, `| Mat:...`, spaces, and lowercases.
 */
export function normalizeChequeNumber(rawCheque?: string | null): string {
  const { chequeNumber } = parseChequeReference(rawCheque);
  if (!chequeNumber || chequeNumber === '-') return '';
  return chequeNumber
    .replace(/^(?:(?:cheque|chq)\s*#?\s*)+/i, '')
    .replace(/\s+/g, '')
    .toLowerCase();
}

/**
 * Checks whether a normalized cheque number is specific enough to safely group
 * legacy records without `chequeGroupId`. Generic placeholders (`#`, `000`, `cheque`)
 * return false so unrelated cheques are never merged.
 */
function isMeaningfulChequeNumber(normalized: string): boolean {
  if (!normalized || normalized.length < 3) return false;
  const genericSet = new Set(['#', 'cheque', 'chq', '000', '0000', '00000', 'n/a', 'na', 'none', '---']);
  if (genericSet.has(normalized)) return false;
  if (/^0+$/.test(normalized)) return false;
  return true;
}

/**
 * Formats a Date or date-string into `YYYY-MM-DD` (UTC-safe date slice).
 */
function toYMD(dateInput?: Date | string | null): string {
  if (!dateInput) return 'nodate';
  const d = dateInput instanceof Date ? dateInput : new Date(dateInput);
  if (isNaN(d.getTime())) return 'nodate';
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/**
 * Computes the deterministic physical cheque grouping key for any raw `OrderPayment` row:
 * 1. Explicit `chequeGroupId` (`grp:<chequeGroupId>`)
 * 2. Legacy heuristic: same customer + meaningful normalized cheque number + maturity date
 * 3. Fallback: unique per `OrderPayment.id` (`single:<id>`)
 */
export function computePhysicalChequeGroupKey(payment: any): string {
  const explicitGroupId = payment?.chequeGroupId ? String(payment.chequeGroupId).trim() : '';
  if (explicitGroupId) {
    return `grp:${explicitGroupId}`;
  }

  const parsed = parseChequeReference(payment?.reference, payment?.bankName);
  const rawChqInput = payment?.chequeNumber && payment.chequeNumber !== '-' ? payment.chequeNumber : parsed.chequeNumber;
  const normalizedNo = normalizeChequeNumber(rawChqInput);

  if (isMeaningfulChequeNumber(normalizedNo)) {
    const customerKey =
      payment?.order?.customerId ??
      payment?.customerId ??
      (payment?.order?.customer?.name || payment?.order?.customerName || payment?.customerName || 'walkin');
    const dateKey = toYMD(payment?.chequeDate || payment?.createdAt);
    return `legacy:${String(customerKey).trim().toLowerCase()}|${normalizedNo}|${dateKey}`;
  }

  return `single:${payment?.id}`;
}

/**
 * Resolves the unified status across all allocation rows of a physical cheque:
 * - Any `BOUNCED` row -> `BOUNCED`
 * - All `CLEARED` rows -> `CLEARED`
 * - Otherwise -> `PENDING`
 */
export function resolveGroupChequeStatus(statuses: Array<string | null | undefined>): UnifiedChequeStatus {
  const normalized = statuses.map((s) => String(s || 'PENDING').toUpperCase());
  if (normalized.includes('BOUNCED')) return 'BOUNCED';
  if (normalized.length > 0 && normalized.every((s) => s === 'CLEARED')) return 'CLEARED';
  return 'PENDING';
}

/**
 * Consolidates raw `OrderPayment` cheque allocation rows belonging to the same physical cheque
 * into unified physical cheque records with summed amounts, combined invoice lists,
 * parsed bank names, and per-invoice allocation breakdowns.
 */
export function consolidatePhysicalCheques(
  payments: any[],
  options?: {
    /** When provided, PENDING cheques maturing on or before `todayEnd` are treated as CLEARED for reporting. */
    maturedAsClearedBefore?: Date;
  }
) {
  const groups = new Map<string, any[]>();

  for (const p of payments) {
    const key = computePhysicalChequeGroupKey(p);
    const list = groups.get(key);
    if (list) {
      list.push(p);
    } else {
      groups.set(key, [p]);
    }
  }

  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0);
  const endOf7Days = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 7, 23, 59, 59, 999);
  const maturedCutoff = options?.maturedAsClearedBefore;

  const consolidated: any[] = [];

  for (const [groupKey, rows] of groups.entries()) {
    // Sort deterministically by OrderPayment.id ASC so primary id is always the lowest id
    const sortedRows = [...rows].sort((a, b) => (Number(a.id) || 0) - (Number(b.id) || 0));
    const primary = sortedRows[0];

    let chequeNumber = '-';
    let bankName = '-';
    let chequeDescription = '';
    let totalAmount = 0;
    const invoiceNumbers: string[] = [];
    const paymentIds: number[] = [];
    const allocations: ChequeAllocationItem[] = [];

    for (const row of sortedRows) {
      paymentIds.push(Number(row.id));
      const rowAmt = round2(row.amount);
      totalAmount = round2(totalAmount + rowAmt);

      const parsed = parseChequeReference(row.reference, row.bankName);
      if (chequeNumber === '-' && parsed.chequeNumber !== '-') {
        chequeNumber = parsed.chequeNumber;
      }
      if (bankName === '-' && parsed.bankName !== '-') {
        bankName = parsed.bankName;
      }

      const desc = typeof row.chequeDescription === 'string' ? row.chequeDescription.trim() : '';
      if (!chequeDescription && desc) {
        chequeDescription = desc;
      }

      const invNo = row.order?.invoiceNumber || `INV${row.orderId}`;
      if (invNo && !invoiceNumbers.includes(invNo)) {
        invoiceNumbers.push(invNo);
      }

      allocations.push({
        paymentId: Number(row.id),
        orderId: Number(row.orderId),
        invoiceNumber: invNo,
        amount: rowAmt,
        chequeStatus: String(row.chequeStatus || 'PENDING').toUpperCase() as UnifiedChequeStatus,
      });
    }

    const rawGroupStatus = resolveGroupChequeStatus(sortedRows.map((r) => r.chequeStatus));
    const maturityDate = primary.chequeDate ? new Date(primary.chequeDate) : new Date(primary.createdAt);
    const isPastMaturity = maturedCutoff ? maturityDate.getTime() <= maturedCutoff.getTime() : false;
    const effectiveStatus: UnifiedChequeStatus =
      rawGroupStatus === 'PENDING' && isPastMaturity ? 'CLEARED' : rawGroupStatus;

    const mDayStart = new Date(maturityDate.getFullYear(), maturityDate.getMonth(), maturityDate.getDate(), 0, 0, 0, 0);
    const isOverdue = effectiveStatus === 'PENDING' && mDayStart < startOfToday;
    const daysUntilMaturity = Math.round((mDayStart.getTime() - startOfToday.getTime()) / (1000 * 60 * 60 * 24));
    const isDueWithin7Days =
      effectiveStatus === 'PENDING' && maturityDate >= startOfToday && maturityDate <= endOf7Days;

    let maturityAlert: 'OVERDUE' | 'DUE_THIS_WEEK' | 'UPCOMING' | 'N/A' = 'N/A';
    if (effectiveStatus === 'PENDING') {
      if (isOverdue) {
        maturityAlert = 'OVERDUE';
      } else if (isDueWithin7Days) {
        maturityAlert = 'DUE_THIS_WEEK';
      } else {
        maturityAlert = 'UPCOMING';
      }
    }

    const customerName = primary.order?.customer?.name || primary.order?.customerName || 'Walk-in Customer';
    const customerPhone = primary.order?.customer?.phone || primary.order?.customerPhone || '-';
    const invoiceNumberText = invoiceNumbers.join(', ') || '-';
    const chqDateYmd = toYMD(maturityDate);

    consolidated.push({
      id: Number(primary.id),
      paymentIds,
      chequeGroupId: primary.chequeGroupId || groupKey,
      orderId: Number(primary.orderId),
      invoiceNumber: invoiceNumberText,
      invoiceNumberText,
      invoiceNumbers,
      allocations,
      customerId: primary.order?.customerId ?? null,
      customerName,
      customerPhone,
      customerAddress: primary.order?.customer?.address || null,
      customerCity: primary.order?.customer?.city || null,
      customerCurrentDue: round2(primary.order?.customer?.outstandingBalance),
      receiptId: primary.customerReceiptId ?? null,
      receiptNumber: primary.customerReceipt?.receiptNumber || null,
      chequeNumber,
      bankName,
      reference: primary.reference || '',
      amount: totalAmount,
      chequeStatus: effectiveStatus,
      status: effectiveStatus,
      statusLabel: effectiveStatus === 'CLEARED' ? 'REALIZED' : effectiveStatus === 'BOUNCED' ? 'RETURNED' : 'PENDING',
      chequeDescription,
      description: chequeDescription,
      chequeDate: chqDateYmd,
      maturityDate: maturityDate.toISOString(),
      receivedDate: new Date(primary.createdAt).toISOString(),
      createdAt: new Date(primary.createdAt).toISOString(),
      isOverdue,
      daysUntilMaturity,
      daysToMaturity: daysUntilMaturity,
      isDueWithin7Days,
      maturityAlert,
    });
  }

  return consolidated;
}

/**
 * Extracts a clean, case-insensitively deduplicated list of party/description tags
 * from consolidated cheques, plus untagged counts.
 */
export function extractDescriptionTags(cheques: any[]): {
  descriptionTags: DescriptionTagSummary[];
  emptyDescriptionCount: number;
  emptyDescriptionAmount: number;
} {
  const tagMap = new Map<string, DescriptionTagSummary>();
  let emptyDescriptionCount = 0;
  let emptyDescriptionAmount = 0;

  for (const chq of cheques) {
    const rawDesc = String(chq.chequeDescription || chq.description || '').trim();
    const amt = round2(chq.amount);
    if (!rawDesc) {
      emptyDescriptionCount += 1;
      emptyDescriptionAmount = round2(emptyDescriptionAmount + amt);
      continue;
    }

    const normKey = rawDesc.replace(/\s+/g, ' ').toLowerCase();
    const existing = tagMap.get(normKey);
    if (existing) {
      existing.count += 1;
      existing.totalAmount = round2(existing.totalAmount + amt);
    } else {
      tagMap.set(normKey, {
        label: rawDesc.replace(/\s+/g, ' '),
        count: 1,
        totalAmount: amt,
      });
    }
  }

  const descriptionTags = Array.from(tagMap.values()).sort((a, b) => {
    if (b.count !== a.count) return b.count - a.count;
    return a.label.localeCompare(b.label);
  });

  return {
    descriptionTags,
    emptyDescriptionCount,
    emptyDescriptionAmount,
  };
}

/**
 * Filters consolidated cheques by an optional description/party tag filter
 * (`__EMPTY__` for untagged cheques, or case-insensitive tag/partial match)
 * and/or a free-text search query.
 */
export function filterConsolidatedCheques(
  cheques: any[],
  filters?: { description?: string; search?: string }
): any[] {
  const descFilter = (filters?.description || '').trim();
  const searchQ = (filters?.search || '').trim().toLowerCase();

  return cheques.filter((item) => {
    if (descFilter && descFilter.toUpperCase() !== 'ALL') {
      const itemDesc = String(item.chequeDescription || item.description || '').trim();
      if (descFilter === '__EMPTY__') {
        if (itemDesc !== '') return false;
      } else {
        const normItemDesc = itemDesc.replace(/\s+/g, ' ').toLowerCase();
        const normFilter = descFilter.replace(/\s+/g, ' ').toLowerCase();
        if (normItemDesc !== normFilter && !normItemDesc.includes(normFilter)) {
          return false;
        }
      }
    }

    if (searchQ) {
      const allocOrderIds = Array.isArray(item.allocations)
        ? item.allocations.flatMap((a: any) => [`#inv${a.orderId}`, `inv${a.orderId}`, String(a.invoiceNumber || '')])
        : [];
      const haystacks = [
        item.chequeNumber,
        item.bankName,
        item.reference,
        item.chequeDescription,
        item.customerName,
        item.customerPhone,
        item.invoiceNumber,
        item.receiptNumber || '',
        `#inv${item.orderId}`,
        `inv${item.orderId}`,
        ...allocOrderIds,
      ];
      if (!haystacks.some((h) => String(h || '').toLowerCase().includes(searchQ))) {
        return false;
      }
    }

    return true;
  });
}
