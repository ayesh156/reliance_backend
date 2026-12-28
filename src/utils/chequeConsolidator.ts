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
 * Formats any Date or date-string into local Sri Lanka (`Asia/Colombo`, UTC+5:30)
 * `YYYY-MM-DD`, preserving bare `YYYY-MM-DD` strings without UTC midnight drift.
 */
export function toColomboYMD(dateInput?: Date | string | null): string {
  if (!dateInput) return 'nodate';
  if (typeof dateInput === 'string') {
    const trimmed = dateInput.trim();
    const bareMatch = /^(\d{4}-\d{2}-\d{2})$/.exec(trimmed);
    if (bareMatch) return bareMatch[1];
  }
  const d = dateInput instanceof Date ? dateInput : new Date(dateInput);
  if (isNaN(d.getTime())) return 'nodate';
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Colombo',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(d);
  } catch {
    const colomboMs = d.getTime() + 5.5 * 60 * 60 * 1000;
    const cd = new Date(colomboMs);
    const y = cd.getUTCFullYear();
    const m = String(cd.getUTCMonth() + 1).padStart(2, '0');
    const day = String(cd.getUTCDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  }
}

/**
 * Normalizes a cheque description / party tag, treating null, undefined, whitespace,
 * and placeholder values (`-`, `—`, `–`, `n/a`, `none`, `null`, `undefined`) as `""`.
 */
export function normalizeChequeDescription(raw?: string | null): string {
  if (raw === null || raw === undefined) return '';
  const trimmed = String(raw).replace(/\s+/g, ' ').trim();
  if (!trimmed) return '';
  const lower = trimmed.toLowerCase();
  if (
    lower === '-' ||
    lower === '—' ||
    lower === '–' ||
    lower === 'n/a' ||
    lower === 'na' ||
    lower === 'none' ||
    lower === 'null' ||
    lower === 'undefined'
  ) {
    return '';
  }
  return trimmed;
}

/**
 * Extracts digits-only representation of a cheque number/string for resilient matching.
 */
function extractDigitsOnly(val?: string | null): string {
  return String(val || '').replace(/\D+/g, '');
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

  // Strip `| Bank: ...`, `| Mat: ...`, parentheses, and repeated "Cheque #" / "Chq #" / "No." prefixes
  let chqPart = withoutTags
    .replace(/\|\s*Bank:[^|]*/gi, '')
    .replace(/\|\s*Mat:[^|]*/gi, '')
    .replace(/\|/g, ' ')
    .replace(/\([^)]*\)/g, '')
    .trim();

  chqPart = chqPart
    .replace(/^(?:(?:cheque|chq)\s*(?:no\.?|num\.?)?\s*[:#-]?\s*)+/i, '')
    .replace(/^#+\s*/, '')
    .trim();

  return {
    chequeNumber: chqPart || '-',
    bankName,
  };
}

/**
 * Normalizes a cheque number or reference fragment for deterministic legacy grouping:
 * strips prefixes (`Chq #`, `Cheque #`, `No.`), `| Bank:...`, `| Mat:...`, spaces,
 * punctuation, and leading zeros on purely numeric values.
 */
export function normalizeChequeNumber(rawCheque?: string | null): string {
  const { chequeNumber } = parseChequeReference(rawCheque);
  if (!chequeNumber || chequeNumber === '-') return '';
  const cleaned = chequeNumber
    .replace(/^(?:(?:cheque|chq)\s*(?:no\.?|num\.?)?\s*[:#-]?\s*)+/i, '')
    .replace(/[\s\-_]+/g, '')
    .toLowerCase();
  if (/^\d+$/.test(cleaned)) {
    return cleaned.replace(/^0+/, '') || '0';
  }
  return cleaned;
}

/**
 * Checks whether a normalized cheque number is specific enough to safely group
 * legacy records without `chequeGroupId`. Generic placeholders (`#`, `000`, `cheque`)
 * return false so unrelated cheques are never merged, while valid short numeric
 * cheque numbers like `#000080` (normalized to `"80"`) are still consolidated.
 */
function isMeaningfulChequeNumber(normalized: string): boolean {
  if (!normalized) return false;
  const genericSet = new Set(['#', 'cheque', 'chq', '0', '00', '000', '0000', '00000', 'n/a', 'na', 'none', '---']);
  if (genericSet.has(normalized)) return false;
  if (/^0+$/.test(normalized)) return false;
  if (/^\d+$/.test(normalized)) {
    return normalized.length >= 2;
  }
  return normalized.length >= 3;
}

/**
 * Formats a Date or date-string into local Sri Lanka `YYYY-MM-DD`.
 */
function toYMD(dateInput?: Date | string | null): string {
  return toColomboYMD(dateInput);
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

      const desc = normalizeChequeDescription(row.chequeDescription);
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
    // Compute earliest received timestamp across sibling rows for deterministic Received Date display/sorting
    const earliestReceived = sortedRows.reduce((earliest: Date, r: any) => {
      const d = r.createdAt ? new Date(r.createdAt) : earliest;
      return !isNaN(d.getTime()) && d.getTime() < earliest.getTime() ? d : earliest;
    }, new Date(primary.createdAt));
    const receivedDateYmd = toYMD(earliestReceived);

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
      rawReference: primary.reference || '',
      amount: totalAmount,
      chequeStatus: effectiveStatus,
      status: effectiveStatus,
      statusLabel: effectiveStatus === 'CLEARED' ? 'REALIZED' : effectiveStatus === 'BOUNCED' ? 'RETURNED' : 'PENDING',
      chequeDescription,
      description: chequeDescription,
      chequeDate: chqDateYmd,
      maturityDate: maturityDate.toISOString(),
      receivedDate: earliestReceived.toISOString(),
      receivedDateYmd,
      createdAt: earliestReceived.toISOString(),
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
    const rawDesc = normalizeChequeDescription(chq.chequeDescription ?? chq.description);
    const amt = round2(chq.amount);
    if (!rawDesc) {
      emptyDescriptionCount += 1;
      emptyDescriptionAmount = round2(emptyDescriptionAmount + amt);
      continue;
    }

    const normKey = rawDesc.toLowerCase();
    const existing = tagMap.get(normKey);
    if (existing) {
      existing.count += 1;
      existing.totalAmount = round2(existing.totalAmount + amt);
    } else {
      tagMap.set(normKey, {
        label: rawDesc,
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
 *
 * Strips leading `#` from cheque queries, prevents short leading-zero-stripped
 * fragments (length < 3, e.g. `#000061` -> `61`) from falsely matching unrelated
 * cheques like `#118861`, and ranks exact/normalized cheque number matches first.
 */
export function filterConsolidatedCheques(
  cheques: any[],
  filters?: { description?: string; search?: string }
): any[] {
  const descFilter = (filters?.description || '').trim();
  const rawSearch = (filters?.search || '').trim();
  const cleanSearch = rawSearch.replace(/^#+/, '').trim().toLowerCase();
  const searchDigits = extractDigitsOnly(cleanSearch);
  const searchDigitsNoZero = searchDigits.replace(/^0+/, '');
  const normalizedQueryChq = normalizeChequeNumber(cleanSearch);

  const matchedWithRank: Array<{ item: any; rank: number }> = [];

  for (const item of cheques) {
    if (descFilter && descFilter.toUpperCase() !== 'ALL') {
      const itemDesc = normalizeChequeDescription(item.chequeDescription ?? item.description);
      if (descFilter === '__EMPTY__') {
        if (itemDesc !== '') continue;
      } else {
        const normItemDesc = itemDesc.toLowerCase();
        const normFilter = normalizeChequeDescription(descFilter).toLowerCase();
        if (normItemDesc !== normFilter && !normItemDesc.includes(normFilter)) {
          continue;
        }
      }
    }

    if (cleanSearch) {
      const chqNoLower = String(item.chequeNumber || '').trim().toLowerCase();
      const chqDigits = extractDigitsOnly(item.chequeNumber);
      const refDigits = extractDigitsOnly(item.reference || item.rawReference);
      const chqDigitsNoZero = chqDigits.replace(/^0+/, '');
      const itemNormalizedChq = normalizeChequeNumber(item.chequeNumber);

      // Rank 0: Exact or normalized cheque number match
      const isExactChqMatch =
        (chqNoLower !== '' && chqNoLower !== '-' && chqNoLower === cleanSearch) ||
        (normalizedQueryChq !== '' && itemNormalizedChq !== '' && itemNormalizedChq === normalizedQueryChq);

      if (isExactChqMatch) {
        matchedWithRank.push({ item, rank: 0 });
        continue;
      }

      // Rank 1: Substring match on cheque number or exact digit sequence (preserving leading zeros)
      const isChequeSubstringMatch =
        (chqNoLower !== '' && chqNoLower !== '-' && chqNoLower.includes(cleanSearch)) ||
        (searchDigits.length >= 2 && (chqDigits.includes(searchDigits) || refDigits.includes(searchDigits))) ||
        (searchDigitsNoZero.length >= 3 && chqDigitsNoZero.includes(searchDigitsNoZero));

      if (isChequeSubstringMatch) {
        matchedWithRank.push({ item, rank: 1 });
        continue;
      }

      // Rank 2: Customer, bank, description/given-to, invoice, receipt, or amount match
      const allocOrderIds = Array.isArray(item.allocations)
        ? item.allocations.flatMap((a: any) => [
            `#inv${a.orderId}`,
            `inv${a.orderId}`,
            String(a.orderId || ''),
            String(a.invoiceNumber || ''),
          ])
        : [];
      const amountNum = Number(item.amount) || 0;
      const haystacks = [
        item.bankName,
        item.reference,
        item.rawReference,
        item.chequeDescription,
        item.customerName,
        item.customerPhone,
        item.invoiceNumber,
        item.invoiceNumberText,
        item.receiptNumber || '',
        `#inv${item.orderId}`,
        `inv${item.orderId}`,
        String(amountNum),
        amountNum.toLocaleString('en-US'),
        ...allocOrderIds,
      ];
      const textMatch = haystacks.some((h) => String(h || '').toLowerCase().includes(cleanSearch));
      if (textMatch) {
        matchedWithRank.push({ item, rank: 2 });
      }
      continue;
    }

    matchedWithRank.push({ item, rank: 0 });
  }

  if (cleanSearch) {
    matchedWithRank.sort((a, b) => a.rank - b.rank);
  }

  return matchedWithRank.map((entry) => entry.item);
}
