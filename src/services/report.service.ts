import { prisma } from '../lib/prisma.ts';
import { RawMaterialMovementService } from './rawMaterialMovement.service.ts';
import productionService, { parseTargetProducts } from './production.service.ts';
import { HttpException } from '../middleware/error.middleware.ts';
import { parseOrderStructuredNotes } from './order.service.ts';
import { PaymentService } from './payment.service.ts';
import { OrderStatus } from '@prisma/client';
import { computeReconciledOrderAmounts } from '../utils/orderLedger.ts';
import {
  consolidatePhysicalCheques,
  extractDescriptionTags,
  filterConsolidatedCheques,
} from '../utils/chequeConsolidator.ts';
import {
  parseSizeBreakdownJson,
  formatSizeBreakdownCompact,
  expandSizeRange,
  parseSizeStockJson,
  sortSizeLabels,
} from '../utils/sizeMatrix.ts';

export type ReportPreset = 'daily' | 'weekly' | 'monthly' | 'yearly' | 'next_year' | 'custom';
export type ReportModule =
  | 'sales'
  | 'returns'
  | 'inventory'
  | 'product-shops'
  | 'products'
  | 'materials'
  | 'production'
  | 'suppliers'
  | 'audit'
  | 'cheques'
  | 'expenses'
  | 'customers'
  | 'monthly_invoices';

/**
 * Rounds a numeric value cleanly to 2 decimal places to prevent floating-point drift.
 */
function round2(val: number): number {
  return Math.round((Number(val) || 0) * 100) / 100;
}

/**
 * Formats any Date into YYYY-MM-DD strictly in the Asia/Colombo (+05:30) business timezone.
 */
export function formatColomboYMD(date: Date | string | number): string {
  const d = date instanceof Date ? date : new Date(date);
  if (isNaN(d.getTime())) return '';
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Colombo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(d);
}

/**
 * Returns the current calendar year, 1-based month, day, and day-of-week (0=Sun..6=Sat)
 * in the Asia/Colombo (+05:30) timezone.
 */
function getColomboNowParts(): { year: number; month: number; day: number; weekday: number } {
  const now = new Date();
  const ymd = formatColomboYMD(now);
  const [y, m, d] = ymd.split('-').map(Number);
  const weekdayStr = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Colombo',
    weekday: 'short',
  }).format(now);
  const weekdayMap: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  return {
    year: y,
    month: m,
    day: d,
    weekday: weekdayMap[weekdayStr] ?? 0,
  };
}

/**
 * Constructs a Date representing 00:00:00.000 or 23:59:59.999 in Asia/Colombo (+05:30).
 */
export function makeColomboBoundary(year: number, month1Based: number, day: number, isEnd: boolean): Date {
  // Handle day/month overflow cleanly via UTC calendar arithmetic, then apply +05:30 offset
  const utcRef = new Date(Date.UTC(year, month1Based - 1, day));
  const yyyy = utcRef.getUTCFullYear();
  const mm = String(utcRef.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(utcRef.getUTCDate()).padStart(2, '0');
  const time = isEnd ? '23:59:59.999' : '00:00:00.000';
  return new Date(`${yyyy}-${mm}-${dd}T${time}+05:30`);
}

/**
 * Formats customer street address and city cleanly without duplicate city names or stray commas.
 * Returns '-' when both address and city are empty.
 */
function formatCustomerFullAddress(address?: string | null, city?: string | null): string {
  const cleanAddr = String(address || '').trim().replace(/,+$/, '').trim();
  const cleanCity = String(city || '').trim().replace(/^,+|,+$/g, '').trim();

  if (!cleanAddr && !cleanCity) return '-';
  if (!cleanAddr) return cleanCity;
  if (!cleanCity) return cleanAddr;
  if (cleanAddr.toLowerCase().includes(cleanCity.toLowerCase())) {
    return cleanAddr;
  }
  return `${cleanAddr}, ${cleanCity}`;
}

export interface DateFilterResult {
  startDate: Date;
  endDate: Date;
  preset: ReportPreset;
  presetLabel: string;
}

/**
 * Safely parses input date strings supporting YYYY-MM-DD, UTC ISO, and Local ISO formats.
 * Normalizes start to 00:00:00.000 and end to 23:59:59.999 in Asia/Colombo (+05:30).
 */
function parseBoundaryDate(raw?: string | null, isEnd: boolean = false): Date | null {
  if (!raw || typeof raw !== 'string' || !raw.trim()) return null;
  const str = raw.trim();

  // 1. Check for pure calendar date YYYY-MM-DD in Sri Lanka timezone (+05:30) to avoid timezone shifts
  const ymdMatch = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(str);
  if (ymdMatch) {
    const yr = Number(ymdMatch[1]);
    const mo = Number(ymdMatch[2]);
    const dy = Number(ymdMatch[3]);
    const d = makeColomboBoundary(yr, mo, dy, isEnd);
    return isNaN(d.getTime()) ? null : d;
  }

  // 2. Parse general ISO or timestamp strings and normalize to Asia/Colombo calendar date
  const parsed = new Date(str);
  if (isNaN(parsed.getTime())) return null;

  const colomboYmd = formatColomboYMD(parsed);
  if (!colomboYmd) return null;
  const [yr, mo, dy] = colomboYmd.split('-').map(Number);
  return makeColomboBoundary(yr, mo, dy, isEnd);
}

/**
 * Defensive Date Boundary Normalization & Security Safeguard:
 * - Parses startDate and endDate query parameters safely (handling UTC and Local ISO strings).
 * - Normalizes start to 00:00:00.000 beginning of day and end to 23:59:59.999 end of day in Asia/Colombo (+05:30).
 * - Auto-swaps if startDate > endDate or clamps if needed without throwing 400/500 errors.
 * - Defaults safely to the current calendar month if dates are missing, undefined, or invalid without crashing.
 * - Clamps excessive custom date ranges to 366 days defensively instead of throwing errors.
 */
export function resolveDateFilter(params: {
  preset?: string;
  startDate?: string;
  endDate?: string;
  from?: string;
  to?: string;
  month?: number | string;
  year?: number | string;
}): DateFilterResult {
  const { year: colYear, month: colMonth, day: colDay, weekday: colWeekday } = getColomboNowParts();
  const rawPreset = (params.preset || '').toLowerCase();
  const rawStartDate = params.startDate || params.from;
  const rawEndDate = params.endDate || params.to;

  // Explicit month + year filter (e.g. Month-wise Invoice Report or Customers Monthly View)
  if (params.month !== undefined && params.year !== undefined) {
    const reqMonth = Math.min(12, Math.max(1, Number(params.month) || colMonth));
    const reqYear = Math.min(2100, Math.max(2000, Number(params.year) || colYear));
    const start = makeColomboBoundary(reqYear, reqMonth, 1, false);
    const lastDay = new Date(Date.UTC(reqYear, reqMonth, 0)).getUTCDate();
    const end = makeColomboBoundary(reqYear, reqMonth, lastDay, true);
    const startStr = formatColomboYMD(start);
    const endStr = formatColomboYMD(end);
    const monthName = new Intl.DateTimeFormat('en-US', {
      timeZone: 'Asia/Colombo',
      month: 'long',
    }).format(start);
    return {
      startDate: start,
      endDate: end,
      preset: 'monthly',
      presetLabel: `${monthName} ${reqYear} (${startStr} to ${endStr})`,
    };
  }

  if (rawPreset === 'daily') {
    const start = makeColomboBoundary(colYear, colMonth, colDay, false);
    const end = makeColomboBoundary(colYear, colMonth, colDay, true);
    const startStr = formatColomboYMD(start);
    return {
      startDate: start,
      endDate: end,
      preset: 'daily',
      presetLabel: `Today (${startStr})`,
    };
  }

  if (rawPreset === 'weekly') {
    const diff = colDay - colWeekday + (colWeekday === 0 ? -6 : 1);
    const start = makeColomboBoundary(colYear, colMonth, diff, false);
    const end = makeColomboBoundary(colYear, colMonth, diff + 6, true);
    const startStr = formatColomboYMD(start);
    const endStr = formatColomboYMD(end);
    return {
      startDate: start,
      endDate: end,
      preset: 'weekly',
      presetLabel: `This Week (${startStr} to ${endStr})`,
    };
  }

  if (rawPreset === 'yearly') {
    const start = makeColomboBoundary(colYear, 1, 1, false);
    const end = makeColomboBoundary(colYear, 12, 31, true);
    const startStr = formatColomboYMD(start);
    const endStr = formatColomboYMD(end);
    return {
      startDate: start,
      endDate: end,
      preset: 'yearly',
      presetLabel: `Year ${colYear} (${startStr} to ${endStr})`,
    };
  }

  if (rawPreset === 'next_year') {
    const nextYear = colYear + 1;
    const start = makeColomboBoundary(nextYear, 1, 1, false);
    const end = makeColomboBoundary(nextYear, 12, 31, true);
    const startStr = formatColomboYMD(start);
    const endStr = formatColomboYMD(end);
    return {
      startDate: start,
      endDate: end,
      preset: 'next_year',
      presetLabel: `Next Year ${nextYear} (${startStr} to ${endStr})`,
    };
  }

  if (rawPreset === 'custom' || rawStartDate || rawEndDate) {
    let parsedStart = parseBoundaryDate(rawStartDate, false);
    let parsedEnd = parseBoundaryDate(rawEndDate, true);

    // Single-date selection handling: if only one boundary provided, set end = start or start = end
    if (parsedStart && !parsedEnd) {
      const ymd = formatColomboYMD(parsedStart);
      const [y, m, d] = ymd.split('-').map(Number);
      parsedEnd = makeColomboBoundary(y, m, d, true);
    } else if (!parsedStart && parsedEnd) {
      const ymd = formatColomboYMD(parsedEnd);
      const [y, m, d] = ymd.split('-').map(Number);
      parsedStart = makeColomboBoundary(y, m, d, false);
    }

    // Fallback: If both dates missing or invalid, default safely to current calendar month
    if (!parsedStart || !parsedEnd || isNaN(parsedStart.getTime()) || isNaN(parsedEnd.getTime())) {
      const defaultStart = makeColomboBoundary(colYear, colMonth, 1, false);
      const lastDay = new Date(Date.UTC(colYear, colMonth, 0)).getUTCDate();
      const defaultEnd = makeColomboBoundary(colYear, colMonth, lastDay, true);
      const startStr = formatColomboYMD(defaultStart);
      const endStr = formatColomboYMD(defaultEnd);
      return {
        startDate: defaultStart,
        endDate: defaultEnd,
        preset: 'monthly',
        presetLabel: `${startStr} to ${endStr}`,
      };
    }

    // Safe Guard: If start > end, swap them instead of throwing 400/500 errors
    if (parsedStart.getTime() > parsedEnd.getTime()) {
      const tempYmd = formatColomboYMD(parsedStart);
      const endYmd = formatColomboYMD(parsedEnd);
      const [sy, sm, sd] = endYmd.split('-').map(Number);
      const [ey, em, ed] = tempYmd.split('-').map(Number);
      parsedStart = makeColomboBoundary(sy, sm, sd, false);
      parsedEnd = makeColomboBoundary(ey, em, ed, true);
    }

    // DoS Safeguard: Clamping max range to 366 days defensively without crashing
    const MAX_DAYS = 366;
    const diffDays = (parsedEnd.getTime() - parsedStart.getTime()) / (1000 * 60 * 60 * 24);
    if (diffDays > MAX_DAYS) {
      const clampedEnd = new Date(parsedStart.getTime() + MAX_DAYS * 24 * 60 * 60 * 1000);
      const [ey, em, ed] = formatColomboYMD(clampedEnd).split('-').map(Number);
      parsedEnd = makeColomboBoundary(ey, em, ed, true);
    }

    const startStr = formatColomboYMD(parsedStart);
    const endStr = formatColomboYMD(parsedEnd);
    return {
      startDate: parsedStart,
      endDate: parsedEnd,
      preset: 'custom',
      presetLabel: `${startStr} to ${endStr}`,
    };
  }

  // Default: 'monthly' (1st of month to end of current month in Asia/Colombo)
  const start = makeColomboBoundary(colYear, colMonth, 1, false);
  const lastDay = new Date(Date.UTC(colYear, colMonth, 0)).getUTCDate();
  const end = makeColomboBoundary(colYear, colMonth, lastDay, true);
  const startStr = formatColomboYMD(start);
  const endStr = formatColomboYMD(end);
  const monthName = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Colombo',
    month: 'long',
  }).format(start);
  return {
    startDate: start,
    endDate: end,
    preset: 'monthly',
    presetLabel: `${monthName} ${colYear} (${startStr} to ${endStr})`,
  };
}

export class ReportService {
  /**
   * 1. SALES & INVOICES REPORT
   * Aggregates gross revenue, discounts, net sales, paid amounts, credit/debt accumulation,
   * and payment method splits across POS retail, wholesale, and ecommerce orders.
   */
  async getSalesReport(dateFilter: DateFilterResult, repUserId?: number) {
    const { startDate, endDate } = dateFilter;

    // Trigger automated reconciliation of matured post-dated cheques before calculating sales & collections
    try {
      await PaymentService.reconcileMaturedCheques();
    } catch (err) {
      console.error('[ReportService.getSalesReport] Warning: reconcileMaturedCheques failed:', err);
    }

    // Use strictly indexed createdAt & status filters (with standardized repUserId filter matching created/assigned rep)
    // Accrual Revenue Standard: Includes ALL non-cancelled invoices regardless of payment method (CASH, CHEQUE, CREDIT, CARD, BANK_TRANSFER).
    const whereClause: any = {
      createdAt: { gte: startDate, lte: endDate },
      status: { not: OrderStatus.CANCELLED },
    };
    if (repUserId && !isNaN(Number(repUserId)) && Number(repUserId) > 0) {
      const uId = Number(repUserId);
      whereClause.AND = whereClause.AND || [];
      whereClause.AND.push({
        OR: [
          { userId: uId },
          { customer: { is: { repId: uId } } },
        ],
      });
    }

    const orders = await prisma.order.findMany({
      where: whereClause,
      orderBy: { createdAt: 'desc' },
      include: {
        customer: { select: { id: true, name: true, phone: true, address: true, city: true } },
        items: {
          select: {
            id: true,
            variantId: true,
            quantity: true,
            price: true,
            isReturn: true,
            variant: {
              select: {
                id: true,
                size: true,
                color: true,
                sku: true,
                costPrice: true,
                retailPrice: true,
                wholesalePrice: true,
                product: { select: { id: true, name: true } },
              },
            },
          },
        },
        payments: {
          select: { id: true, method: true, amount: true },
        },
        user: { select: { id: true, name: true, role: true } },
      },
    });

    // ── 1. Accrual Returns & Adjustments Pre-scan ──
    // Query orders that logged return activity during this date range (including returns against prior-period invoices)
    const returnWhereClause: any = {
      notes: { contains: 'returns' },
      updatedAt: { gte: startDate, lte: endDate },
      status: { not: OrderStatus.CANCELLED },
    };
    if (repUserId && !isNaN(Number(repUserId)) && Number(repUserId) > 0) {
      const uId = Number(repUserId);
      returnWhereClause.AND = [
        {
          OR: [
            { userId: uId },
            { customer: { is: { repId: uId } } },
          ],
        },
      ];
    }
    const returnActivityOrders = await prisma.order.findMany({
      where: returnWhereClause,
      select: {
        id: true,
        invoiceNumber: true,
        customerId: true,
        customerName: true,
        customerPhone: true,
        customer: { select: { id: true, name: true, phone: true } },
        user: { select: { id: true, name: true, role: true } },
        notes: true,
        updatedAt: true,
        createdAt: true,
      },
    });

    // Track processed return events by ID to avoid duplicate counting across queries
    const seenReturnIds = new Set<string>();
    let periodReturnsTotal = 0;
    const returnedUnitsByVariant: Record<number, number> = {};

    const processReturnNotes = (orderId: number, notes?: string | null, fallbackDate?: Date) => {
      if (!notes || !notes.includes('returns')) return;
      const parsed = parseOrderStructuredNotes(notes);
      if (Array.isArray(parsed.returns)) {
        for (const ret of parsed.returns) {
          const retId = ret.returnId || `${orderId}-${ret.returnDate}`;
          if (seenReturnIds.has(retId)) continue;
          const retDate = new Date(ret.returnDate || fallbackDate || new Date());
          if (!isNaN(retDate.getTime()) && retDate >= startDate && retDate <= endDate) {
            seenReturnIds.add(retId);
            periodReturnsTotal += Number(ret.totalReturnRefund || 0);
            for (const rit of (ret.returnedItems || [])) {
              const vId = Number(rit.variantId);
              const q = Number(rit.returnQty || 0);
              if (vId && q > 0) {
                returnedUnitsByVariant[vId] = (returnedUnitsByVariant[vId] || 0) + q;
              }
            }
          }
        }
      }
    };

    // Scan returns from return activity orders and current period orders
    for (const rOrder of returnActivityOrders) {
      processReturnNotes(rOrder.id, rOrder.notes, rOrder.updatedAt || rOrder.createdAt);
    }
    for (const order of orders) {
      processReturnNotes(order.id, order.notes, order.updatedAt || order.createdAt);
    }

    let grossRevenue = 0;
    let totalDiscount = 0;
    let grossBilledSales = 0;
    let totalPaid = 0;
    let totalDue = 0;
    let periodReturnBillsTotal = 0;

    const variantGrossSoldUnits: Record<number, number> = {};
    const variantUnitCostMap: Record<number, number> = {};

    const paymentSplit: Record<string, { count: number; amount: number }> = {
      CASH: { count: 0, amount: 0 },
      CARD: { count: 0, amount: 0 },
      CHEQUE: { count: 0, amount: 0 },
      CREDIT: { count: 0, amount: 0 },
      OTHER: { count: 0, amount: 0 },
    };

    const allMappedItems = orders.map((order) => {
      const isReturnBill = Boolean(order.isReturnBill || Number(order.totalAmount || 0) < 0);
      const sub = Number(order.subtotal || order.totalAmount + (order.discount || 0));
      const disc = Number(order.discount || 0);
      const total = Number(order.totalAmount || 0);
      const rawPaid = Number(order.paidAmount || 0);
      const returnCreditOnOrder = (order.payments || [])
        .filter((p) => String(p.method || '').toUpperCase() === 'RETURN_CREDIT')
        .reduce((s, p) => s + Math.max(0, Number(p.amount || 0)), 0);
      // Actual cash/card/cheque/bank paid (excluding RETURN_CREDIT non-cash offsets)
      const actualPaid = isReturnBill ? 0 : Math.max(0, round2(rawPaid - returnCreditOnOrder));
      // Return bills never create positive outstanding due
      const due = isReturnBill ? 0 : Math.max(0, round2(total - rawPaid));

      grossRevenue += sub;
      totalDiscount += disc;
      totalPaid += actualPaid;
      totalDue += due;

      if (isReturnBill) {
        // Dedicated Return Bill / Credit Note created in this period
        const returnVal = Math.abs(total);
        periodReturnBillsTotal += returnVal;
        for (const it of (order.items || [])) {
          const vId = Number(it.variantId || it.variant?.id);
          const q = Math.abs(Number(it.quantity || 0));
          if (vId && q > 0) {
            returnedUnitsByVariant[vId] = (returnedUnitsByVariant[vId] || 0) + q;
          }
        }
      } else {
        // Standard Billed Sales Order (Wholesale or Retail)
        const parsed = parseOrderStructuredNotes(order.notes);
        const originalBilled = parsed.originalTotalAmount !== undefined ? Number(parsed.originalTotalAmount) : total;
        grossBilledSales += originalBilled;

        // Tally sold units for COGS (excluding line items flagged as isReturn or negative qty; strictly uses costPrice, never selling price)
        for (const it of (order.items || [])) {
          const vId = Number(it.variantId || it.variant?.id);
          const qty = Number(it.quantity || 0);
          if (it.isReturn || qty < 0) {
            if (vId && qty !== 0) {
              returnedUnitsByVariant[vId] = (returnedUnitsByVariant[vId] || 0) + Math.abs(qty);
            }
          } else if (vId && qty > 0) {
            variantGrossSoldUnits[vId] = (variantGrossSoldUnits[vId] || 0) + qty;
            // Strictly resolve unit cost from costPrice (never fallback to retailPrice/wholesalePrice/price)
            variantUnitCostMap[vId] = Number(it.variant?.costPrice ?? 0);
          }
        }
      }

      const rawMethod = (order.paymentMethod || (due > 0 ? 'CREDIT' : 'CASH')).toUpperCase();
      let normalizedMethod = 'OTHER';
      if (rawMethod.includes('CASH')) normalizedMethod = 'CASH';
      else if (rawMethod.includes('CARD')) normalizedMethod = 'CARD';
      else if (rawMethod.includes('CHEQUE')) normalizedMethod = 'CHEQUE';
      else if (rawMethod.includes('CREDIT') || due > 0) normalizedMethod = 'CREDIT';

      if (!paymentSplit[normalizedMethod]) {
        paymentSplit[normalizedMethod] = { count: 0, amount: 0 };
      }
      paymentSplit[normalizedMethod].count += 1;
      paymentSplit[normalizedMethod].amount += total;

      const itemCount = (order.items || []).reduce((s, it) => s + it.quantity, 0);

      const customerAddr = order.customer?.address || (order as any).shippingAddress || [order.customer?.address, order.customer?.city].filter(Boolean).join(', ') || '-';

      let orderReturns = isReturnBill ? Math.abs(total) : 0;
      if (!isReturnBill && order.notes && order.notes.includes('returns')) {
        const parsed = parseOrderStructuredNotes(order.notes);
        if (Array.isArray(parsed.returns)) {
          for (const ret of parsed.returns) {
            orderReturns += Number(ret.totalReturnRefund || 0);
          }
        }
      }

      const orderSizesSet = new Set<string>();
      const itemsDetail = (order.items || [])
        .map((it: any) => {
          const prodName = it.variant?.product?.name || 'Item';
          const specs = [it.variant?.size, it.variant?.color].filter(Boolean).join('/');
          const specLabel = specs ? ` (${specs})` : '';
          const bd = parseSizeBreakdownJson(it.sizeBreakdownJson);
          const bdStr = formatSizeBreakdownCompact(bd, true);
          if (Object.keys(bd).length > 0) {
            Object.keys(bd).forEach((s) => orderSizesSet.add(s));
          } else if (it.variant?.size) {
            expandSizeRange(it.variant.size, it.variant.sizeStep ?? 2).forEach((s) => orderSizesSet.add(s));
          }
          return `${prodName}${specLabel}${bdStr ? ` [${bdStr}]` : ''} x ${it.quantity}`;
        })
        .join('; ');

      const paymentMethodsList = (order.payments && order.payments.length > 0)
        ? Array.from(new Set(order.payments.map((p: any) => p.method))).join(', ')
        : rawMethod;

      const orderType = order.source
        ? (order.source.toUpperCase().includes('WHOLESALE') ? 'Wholesale' : order.source.toUpperCase().includes('RETAIL') ? 'Retail' : order.source)
        : 'Retail';

      return {
        id: order.id,
        invoiceNumber: order.invoiceNumber || `INV${order.id}`,
        createdAt: order.createdAt.toISOString(),
        dateYmd: formatColomboYMD(order.createdAt),
        isReturnBill,
        customerId: order.customerId || order.customer?.id || null,
        customerName: order.customer?.name || order.customerName || 'Walk-in Customer',
        customerPhone: order.customer?.phone || order.customerPhone || '-',
        customerAddress: customerAddr,
        customerCity: order.customer?.city || order.city || '-',
        customer: order.customer,
        source: order.source,
        orderType,
        itemsDetail: itemsDetail || `${itemCount} items`,
        sizesList: sortSizeLabels(Array.from(orderSizesSet)),
        subtotal: Math.round(sub * 100) / 100,
        discount: Math.round(disc * 100) / 100,
        discountType: (order as any).discountType || 'FIXED',
        returnedAmount: Math.round(orderReturns * 100) / 100,
        returnCreditApplied: isReturnBill
          ? round2(Number(order.returnCreditApplied || Math.abs(total)))
          : round2(returnCreditOnOrder),
        totalAmount: Math.round(total * 100) / 100,
        paidAmount: actualPaid,
        dueAmount: due,
        paymentMethod: rawMethod,
        paymentMethods: paymentMethodsList,
        salesRep: order.user?.name || '-',
        userRole: order.user?.role || 'SYSTEM',
        role: order.user?.role || 'SYSTEM',
        status: order.status,
        itemCount,
      };
    });

    // Separate genuine sales invoices from return bills / negative invoices
    const tableItems = allMappedItems.filter(
      (item) => !item.isReturnBill && Number(item.totalAmount || 0) >= 0
    );

    const returnItems: Array<{
      id: string;
      invoiceNumber: string;
      createdAt: string;
      dateYmd: string;
      customerId: number | null;
      customerName: string;
      customerPhone: string;
      salesRep: string;
      userRole: string;
      type: 'RETURN_BILL' | 'INLINE_RETURN';
      returnAmount: number;
      reason: string;
    }> = [];

    for (const item of allMappedItems) {
      if (item.isReturnBill || Number(item.totalAmount || 0) < 0) {
        returnItems.push({
          id: `rb-${item.id}`,
          invoiceNumber: item.invoiceNumber,
          createdAt: item.createdAt,
          dateYmd: item.dateYmd,
          customerId: item.customerId,
          customerName: item.customerName,
          customerPhone: item.customerPhone,
          salesRep: item.salesRep,
          userRole: item.userRole,
          type: 'RETURN_BILL',
          returnAmount: round2(Math.abs(Number(item.totalAmount || 0))),
          reason: 'Return Invoice / Credit Note',
        });
      }
    }

    // Also include inline return events recorded in notes during the period
    const seenInlineRetIds = new Set<string>();
    const collectInlineReturns = (ord: any) => {
      if (!ord.notes || !ord.notes.includes('returns')) return;
      const parsed = parseOrderStructuredNotes(ord.notes);
      if (!Array.isArray(parsed.returns)) return;
      for (const ret of parsed.returns) {
        const retId = ret.returnId || `${ord.id}-${ret.returnDate}`;
        if (seenInlineRetIds.has(retId)) continue;
        const retDate = new Date(ret.returnDate || ord.updatedAt || ord.createdAt);
        if (!isNaN(retDate.getTime()) && retDate >= startDate && retDate <= endDate) {
          seenInlineRetIds.add(retId);
          returnItems.push({
            id: String(retId),
            invoiceNumber: ord.invoiceNumber || `INV${ord.id}`,
            createdAt: retDate.toISOString(),
            dateYmd: formatColomboYMD(retDate),
            customerId: ord.customerId || ord.customer?.id || null,
            customerName: ord.customer?.name || ord.customerName || 'Walk-in Customer',
            customerPhone: ord.customer?.phone || ord.customerPhone || '-',
            salesRep: ret.recordedBy || ord.user?.name || '-',
            userRole: ord.user?.role || 'SYSTEM',
            type: 'INLINE_RETURN',
            returnAmount: round2(Number(ret.totalReturnRefund || 0)),
            reason: ret.reason || 'Item Return',
          });
        }
      }
    };
    for (const rOrder of returnActivityOrders) collectInlineReturns(rOrder);
    for (const order of orders) collectInlineReturns(order);
    returnItems.sort((a, b) => b.dateYmd.localeCompare(a.dateYmd));

    const orderCount = tableItems.length;

    // ── 2. Single Source of Truth Period Reconciliation ──
    // Compute KPIs directly from the exact normalized tableItems & returnItems arrays
    // so every KPI card reconciles 100% (0.00 variance) with the table row sums.
    const tableSubtotal = round2(tableItems.reduce((s, r) => s + Number(r.subtotal || 0), 0));
    const tableDiscount = round2(tableItems.reduce((s, r) => s + Number(r.discount || 0), 0));
    const grossSales = round2(tableItems.reduce((s, r) => s + Number(r.totalAmount || 0), 0));
    const totalReturns = round2(returnItems.reduce((s, r) => s + Number(r.returnAmount || 0), 0));
    const netSales = Math.max(0, round2(grossSales - totalReturns));
    totalPaid = round2(tableItems.reduce((s, r) => s + Number(r.paidAmount || 0), 0));
    totalDue = round2(tableItems.reduce((s, r) => s + Number(r.dueAmount || 0), 0));
    const priorCreditsApplied = round2(Math.max(0, (netSales - totalPaid) - totalDue));
    const averageOrderValue = orderCount > 0 ? round2(netSales / orderCount) : 0;

    // ── 3. Accrual Cost of Goods Sold (COGS) Calculation ──
    // Invariant: COGS = Sum of (Sold Qty * Unit Cost) - Sum of (Returned Qty * Unit Cost)
    // Direct production cost of actual goods sold, subtracting cost of returned goods recovered to stock
    // Absolutely NO GRN or raw material bulk purchases leak into this calculation (Unsold inventory remains an asset)
    const missingCostVariantIds = Object.keys(returnedUnitsByVariant)
      .map(Number)
      .filter((id) => id && variantUnitCostMap[id] === undefined);

    if (missingCostVariantIds.length > 0) {
      const missingVariants = await prisma.productVariant.findMany({
        where: { id: { in: missingCostVariantIds } },
        select: { id: true, costPrice: true },
      });
      for (const mv of missingVariants) {
        variantUnitCostMap[mv.id] = Number(mv.costPrice || 0);
      }
    }

    let grossSoldCost = 0;
    for (const [vIdStr, soldQty] of Object.entries(variantGrossSoldUnits)) {
      const vId = Number(vIdStr);
      const unitCost = variantUnitCostMap[vId] || 0;
      grossSoldCost += soldQty * unitCost;
    }

    let returnedCost = 0;
    for (const [vIdStr, retQty] of Object.entries(returnedUnitsByVariant)) {
      const vId = Number(vIdStr);
      const unitCost = variantUnitCostMap[vId] || 0;
      returnedCost += retQty * unitCost;
    }

    const totalCostOfGoodsSold = Math.max(0, Math.round((grossSoldCost - returnedCost) * 100) / 100);

    const [periodMaterialUsages, periodGrnPurchases, periodExpenses] = await Promise.all([
      prisma.productionMaterialUsage.findMany({
        where: {
          productionOrder: {
            OR: [
              { productionDate: { gte: startDate, lte: endDate } },
              { createdAt: { gte: startDate, lte: endDate } },
            ],
            status: { not: 'CANCELLED' },
          },
        },
        select: {
          netConsumedQty: true,
          unitCost: true,
        },
      }),
      prisma.buyRawMaterial.findMany({
        where: {
          OR: [
            { purchaseDate: { gte: startDate, lte: endDate } },
            { createdAt: { gte: startDate, lte: endDate } },
          ],
        },
        select: {
          totalAmount: true,
          paidAmount: true,
        },
      }),
      prisma.expense.findMany({
        where: {
          date: { gte: startDate, lte: endDate },
        },
        include: {
          category: {
            select: { id: true, name: true },
          },
        },
      }),
    ]);

    const totalProductionCost = periodMaterialUsages.reduce(
      (sum, u) => sum + Number(u.netConsumedQty || 0) * Number(u.unitCost || 0),
      0
    );

    const totalGrnExpenses = periodGrnPurchases.reduce(
      (sum, p) => sum + Number(p.totalAmount || 0),
      0
    );
    const totalGrnPaid = periodGrnPurchases.reduce(
      (sum, p) => sum + Number(p.paidAmount || 0),
      0
    );
    const totalGrnLiabilities = Math.max(0, totalGrnExpenses - totalGrnPaid);

    const totalExpenses = periodExpenses.reduce(
      (sum, e) => sum + Number(e.amount || 0),
      0
    );

    const expensesByCategoryMap: Record<string, { count: number; total: number; name: string }> = {};
    for (const exp of periodExpenses) {
      const catName = exp.category?.name || 'General';
      if (!expensesByCategoryMap[catName]) {
        expensesByCategoryMap[catName] = { count: 0, total: 0, name: catName };
      }
      expensesByCategoryMap[catName].count += 1;
      expensesByCategoryMap[catName].total += Number(exp.amount || 0);
    }
    const expensesByCategory = Object.values(expensesByCategoryMap).sort((a, b) => b.total - a.total);

    // ══════════════════════════════════════════════════════════════════════
    // CORE FINANCIAL ENGINE & ACCRUAL ACCOUNTING STANDARD (PERMANENT INVARIANTS):
    // 1. Net Sales = Sum of Billed Invoices - Sum of Returns
    // 2. Cost of Sale (COGS) = Sum of (Sold Qty * Unit Cost) - Sum of (Returned Qty * Unit Cost)
    // 3. Gross Profit = Net Sales - Cost of Sale
    // 4. Expenses = Period sum strictly from Expense table (Overheads)
    // 5. Net Profit = Gross Profit - Expenses
    // ══════════════════════════════════════════════════════════════════════
    const grossProfit = Math.round((netSales - totalCostOfGoodsSold) * 100) / 100;
    const grossProfitMargin =
      netSales > 0 ? Math.round(((netSales - totalCostOfGoodsSold) / netSales) * 10000) / 100 : 0;
    const netProfit = Math.round((grossProfit - totalExpenses) * 100) / 100;
    const netProfitMargin =
      netSales > 0 ? Math.round((netProfit / netSales) * 10000) / 100 : 0;

    // Legacy operational surplus aliases (preserved for backward compatibility)
    const netOperationalRevenue = netProfit;
    const netOperationalProfit = netProfit;

    return {
      module: 'sales',
      dateFilter: {
        ...dateFilter,
        startDateYmd: formatColomboYMD(startDate),
        endDateYmd: formatColomboYMD(endDate),
      },
      summary: {
        orderCount,
        returnCount: returnItems.length,
        tableSubtotal,
        tableDiscount,
        grossSales,
        grossRevenue: Math.round(grossRevenue * 100) / 100,
        totalDiscount: tableDiscount,
        totalReturns,
        netSales,
        totalPaid,
        priorCreditsApplied,
        totalDue,
        averageOrderValue,
        paymentSplit,
        totalCostOfGoodsSold: Math.round(totalCostOfGoodsSold * 100) / 100,
        costOfGoodsSold: Math.round(totalCostOfGoodsSold * 100) / 100,
        costOfSale: Math.round(totalCostOfGoodsSold * 100) / 100,
        cogs: Math.round(totalCostOfGoodsSold * 100) / 100,
        grossProfit,
        grossProfitMargin,
        totalExpenses: Math.round(totalExpenses * 100) / 100,
        netProfit,
        netProfitMargin,
        expensesByCategory,
        totalProductionCost: Math.round(totalProductionCost * 100) / 100,
        totalGrnPurchases: Math.round(totalGrnExpenses * 100) / 100,
        totalGrnExpenses: Math.round(totalGrnExpenses * 100) / 100,
        totalGrnPaid: Math.round(totalGrnPaid * 100) / 100,
        totalGrnLiabilities: Math.round(totalGrnLiabilities * 100) / 100,
        netOperationalRevenue,
        netOperationalProfit,
      },
      tableItems,
      returnItems,
    };
  }

  /**
   * 2. RETURNS & ADJUSTMENTS REPORT
   * Extracts return records from Order notes JSON and aggregates restocked garment quantities,
   * refund reasons, cash refunds, and customer credit adjustments.
   */
  async getReturnsReport(dateFilter: DateFilterResult) {
    const { startDate, endDate } = dateFilter;

    // Fetch orders containing return records within clamped date window
    const orders = await prisma.order.findMany({
      where: {
        notes: { contains: 'returns' },
        OR: [
          { createdAt: { gte: startDate, lte: endDate } },
          { updatedAt: { gte: startDate, lte: endDate } },
        ],
      },
      orderBy: { updatedAt: 'desc' },
      include: {
        customer: { select: { id: true, name: true, phone: true } },
      },
    });

    let totalReturnEvents = 0;
    let totalItemsReturned = 0;
    let totalReturnValue = 0;
    let totalCashRefund = 0;
    let totalCreditAdjustment = 0;
    const reasonsBreakdown: Record<string, { count: number; refund: number; qty: number }> = {};

    interface ReturnReportItem {
      returnId: string;
      invoiceId: number;
      invoiceNumber: string;
      returnDate: string;
      customerName: string;
      reason: string;
      recordedBy: string;
      itemsCount: number;
      itemsSummary: string;
      totalRefund: number;
      cashRefund: number;
      creditAdjustment: number;
    }

    const tableItems: ReturnReportItem[] = [];

    for (const order of orders) {
      const parsed = parseOrderStructuredNotes(order.notes);
      const returns = parsed.returns || [];

      for (const ret of returns) {
        const retDate = new Date(ret.returnDate || order.updatedAt || order.createdAt);
        // Date window check for this return event
        if (isNaN(retDate.getTime()) || retDate < startDate || retDate > endDate) {
          continue;
        }

        totalReturnEvents += 1;
        const refundAmount = Number(ret.totalReturnRefund || 0);
        const cashRefund = Number(ret.cashRefundAmount || 0);
        const creditAdj = Number(ret.creditDueAdjustment || (refundAmount - cashRefund));

        totalReturnValue += refundAmount;
        totalCashRefund += cashRefund;
        totalCreditAdjustment += creditAdj;

        const reason = (ret.reason || 'General Return').trim();
        if (!reasonsBreakdown[reason]) {
          reasonsBreakdown[reason] = { count: 0, refund: 0, qty: 0 };
        }
        reasonsBreakdown[reason].count += 1;
        reasonsBreakdown[reason].refund += refundAmount;

        let itemsCount = 0;
        const itemDescriptions: string[] = [];

        (ret.returnedItems || []).forEach((rit: any) => {
          const qty = Number(rit.returnQty || 0);
          itemsCount += qty;
          totalItemsReturned += qty;
          reasonsBreakdown[reason].qty += qty;
          const label = rit.productName
            ? `${rit.productName}${rit.variantName ? ` (${rit.variantName})` : ''} x${qty}`
            : `Variant #${rit.variantId} x${qty}`;
          itemDescriptions.push(label);
        });

        tableItems.push({
          returnId: ret.returnId || `RET-${order.id}-${tableItems.length + 1}`,
          invoiceId: order.id,
          invoiceNumber: order.invoiceNumber || `INV${order.id}`,
          returnDate: retDate.toISOString(),
          customerName: order.customer?.name || order.customerName || 'Walk-in Customer',
          reason,
          recordedBy: ret.recordedBy || 'Cashier',
          itemsCount,
          itemsSummary: itemDescriptions.join(', ') || 'Returned Items',
          totalRefund: Math.round(refundAmount * 100) / 100,
          cashRefund: Math.round(cashRefund * 100) / 100,
          creditAdjustment: Math.round(creditAdj * 100) / 100,
        });
      }
    }

    // Sort descending by returnDate
    tableItems.sort((a, b) => new Date(b.returnDate).getTime() - new Date(a.returnDate).getTime());

    return {
      module: 'returns',
      dateFilter,
      summary: {
        totalReturnEvents,
        totalItemsReturned,
        totalReturnValue: Math.round(totalReturnValue * 100) / 100,
        totalCashRefund: Math.round(totalCashRefund * 100) / 100,
        totalCreditAdjustment: Math.round(totalCreditAdjustment * 100) / 100,
        reasonsBreakdown,
      },
      tableItems,
    };
  }

  /**
   * 3. INVENTORY & STOCK VALUATION REPORT
   * Real-time warehouse inventory valuation (Cost vs Retail), low-stock warning detection,
   * and potential gross profit margin calculation.
   */
  async getInventoryReport(dateFilter: DateFilterResult) {
    const { startDate, endDate } = dateFilter;
    const variants = await prisma.productVariant.findMany({
      where: {
        OR: [
          { createdAt: { gte: startDate, lte: endDate } },
          { updatedAt: { gte: startDate, lte: endDate } },
        ],
      },
      include: {
        product: {
          select: {
            id: true,
            name: true,
            category: { select: { id: true, name: true } },
            isActive: true,
          },
        },
      },
      orderBy: [{ updatedAt: 'desc' }, { stock: 'asc' }, { id: 'asc' }],
    });

    let totalSkus = 0;
    let totalStockUnits = 0;
    let totalCostValuation = 0;
    let totalRetailValuation = 0;
    let lowStockCount = 0;
    let outOfStockCount = 0;

    const tableItems = variants.map((v) => {
      totalSkus += 1;
      const stock = Number(v.stock || 0);
      const cost = Number(v.costPrice || 0);
      const retail = Number(v.retailPrice || 0);

      totalStockUnits += stock;
      const costVal = stock * cost;
      const retailVal = stock * retail;
      totalCostValuation += costVal;
      totalRetailValuation += retailVal;

      let status: 'In Stock' | 'Low Stock' | 'Out of Stock' = 'In Stock';
      if (stock <= 0) {
        status = 'Out of Stock';
        outOfStockCount += 1;
      } else if (stock <= 5) {
        status = 'Low Stock';
        lowStockCount += 1;
      }

      const variantName = [v.size, v.color].filter(Boolean).join(' / ') || 'Standard';

      return {
        id: v.id,
        sku: v.sku || `SKU-${v.id}`,
        barcode: v.barcode || '-',
        productName: v.product?.name || 'Unnamed Product',
        categoryName: v.product?.category?.name || 'Uncategorized',
        variant: variantName,
        size: v.size || null,
        sizeStep: v.sizeStep || 2,
        sizeStockJson: v.sizeStockJson || null,
        stock,
        costPrice: cost,
        retailPrice: retail,
        costValuation: Math.round(costVal * 100) / 100,
        retailValuation: Math.round(retailVal * 100) / 100,
        status,
      };
    });

    const potentialGrossProfit = totalRetailValuation - totalCostValuation;

    return {
      module: 'inventory',
      dateFilter,
      summary: {
        totalSkus,
        totalStockUnits,
        totalCostValuation: Math.round(totalCostValuation * 100) / 100,
        totalRetailValuation: Math.round(totalRetailValuation * 100) / 100,
        potentialGrossProfit: Math.round(potentialGrossProfit * 100) / 100,
        lowStockCount,
        outOfStockCount,
      },
      tableItems,
    };
  }

  /**
   * 4A. PRODUCT-WISE SHOP QUANTITY DISTRIBUTION REPORT
   * Aggregates exact outbound sold quantities, returned quantities, net quantities,
   * per-date dispatch/return breakdowns, size breakdowns, invoice counts, and net
   * sales value per shop/customer for a selected Date Range and optional Product / Variant / Size filter.
   */
  async getProductShopDistributionReport(params: {
    dateFilter: DateFilterResult;
    productId?: number;
    variantId?: number;
    size?: string;
    search?: string;
  }) {
    const { dateFilter, productId, variantId, size, search } = params;
    const { startDate, endDate } = dateFilter;
    const cleanSize = size && size !== 'ALL' ? String(size).trim() : undefined;
    const cleanSearch = search ? String(search).trim().toLowerCase() : '';

    // 1. Fetch all non-cancelled orders in the period with items, variant, product, and customer
    const orders = await prisma.order.findMany({
      where: {
        createdAt: { gte: startDate, lte: endDate },
        status: { not: OrderStatus.CANCELLED },
      },
      select: {
        id: true,
        invoiceNumber: true,
        createdAt: true,
        isReturnBill: true,
        customerId: true,
        customerName: true,
        customerPhone: true,
        shippingAddress: true,
        city: true,
        customer: {
          select: {
            id: true,
            name: true,
            phone: true,
            city: true,
            address: true,
          },
        },
        items: {
          select: {
            id: true,
            variantId: true,
            quantity: true,
            unitPrice: true,
            price: true,
            isReturn: true,
            sizeBreakdownJson: true,
            variant: {
              select: {
                id: true,
                productId: true,
                sku: true,
                size: true,
                sizeStep: true,
                color: true,
                product: {
                  select: {
                    id: true,
                    name: true,
                    slug: true,
                    searchKey: true,
                    category: { select: { name: true } },
                  },
                },
              },
            },
          },
        },
      },
      orderBy: { createdAt: 'desc' },
    });

    // 2. Fetch active products for the searchable Product dropdown & track period volume per product
    const activeProducts = await prisma.product.findMany({
      where: { isActive: true },
      select: {
        id: true,
        name: true,
        slug: true,
        searchKey: true,
        category: { select: { name: true } },
        variants: { select: { sku: true, barcode: true } },
      },
      orderBy: { name: 'asc' },
    });

    const productPeriodQtyMap = new Map<number, number>();
    for (const order of orders) {
      for (const item of order.items) {
        const pId = item.variant?.productId;
        if (!pId) continue;
        const absQty = Math.abs(Number(item.quantity || 0));
        const isRet = Boolean(item.isReturn || order.isReturnBill);
        productPeriodQtyMap.set(pId, (productPeriodQtyMap.get(pId) || 0) + (isRet ? -absQty : absQty));
      }
    }

    const productsList = activeProducts.map((p) => {
      const skus = Array.from(new Set((p.variants || []).map((v) => String(v.sku || '').trim()).filter(Boolean)));
      const barcodes = Array.from(new Set((p.variants || []).map((v) => String(v.barcode || '').trim()).filter(Boolean)));
      return {
        id: p.id,
        name: p.name,
        styleCode: p.searchKey || p.slug || '',
        skus,
        barcodes,
        skuText: skus.join(', '),
        category: p.category?.name || 'General',
        periodQty: productPeriodQtyMap.get(p.id) || 0,
      };
    });

    // 3. Aggregate shop-wise distribution rows (including exact per-date sold/returned breakdown)
    interface DateEntryAccumulator {
      date: string;
      soldQty: number;
      returnedQty: number;
      invoiceNumbersSet: Set<string>;
      invoiceNumbers: string[];
    }

    interface ShopDistAccumulator {
      key: string;
      customerId: number | null;
      shopName: string;
      phone: string;
      town: string;
      address: string;
      productId: number;
      productName: string;
      styleCode: string;
      sku: string;
      variantLabels: Set<string>;
      invoiceIds: Set<number>;
      invoiceNumbers: string[];
      invoiceNumbersSet: Set<string>;
      soldQty: number;
      returnedQty: number;
      soldAmount: number;
      returnedAmount: number;
      sizeBreakdownMap: Record<string, number>;
      saleDatesSet: Set<string>;
      dateEntriesMap: Map<string, DateEntryAccumulator>;
      lastPurchaseDate: Date;
    }

    const grouped = new Map<string, ShopDistAccumulator>();
    const globalInvoiceIds = new Set<number>();

    for (const order of orders) {
      const custId = order.customerId ?? null;
      const shopName = String(order.customer?.name || order.customerName || 'Walk-in Customer').trim();
      const phone = String(order.customer?.phone || order.customerPhone || '-').trim() || '-';
      const town =
        String(
          order.customer?.city?.trim() ||
            order.city?.trim() ||
            order.customer?.address?.trim() ||
            order.shippingAddress?.trim() ||
            '-'
        ) || '-';
      const address = formatCustomerFullAddress(
        order.customer?.address || order.shippingAddress,
        order.customer?.city || order.city
      );
      const invRef = String(order.invoiceNumber || `INV${order.id}`);

      for (const item of order.items) {
        const v = item.variant;
        const p = v?.product;
        if (!v || !p) continue;

        if (productId && p.id !== productId) continue;
        if (variantId && v.id !== variantId) continue;

        const rawQty = Math.abs(Number(item.quantity || 0));
        if (rawQty <= 0) continue;

        const rawLineAmount = Math.abs(
          Number(item.price ?? Number(item.unitPrice || 0) * rawQty)
        );
        const itemBd = parseSizeBreakdownJson(item.sizeBreakdownJson);
        const hasBd = Object.keys(itemBd).length > 0;

        let effectiveQty = rawQty;
        let effectiveAmount = rawLineAmount;
        let effectiveBd: Record<string, number> = itemBd;

        // Apply optional size filter accurately against sizeBreakdownJson or expanded variant.size
        if (cleanSize) {
          if (hasBd) {
            const matchedSizeQty = Number(itemBd[cleanSize] || 0);
            if (matchedSizeQty <= 0) continue;
            effectiveQty = matchedSizeQty;
            effectiveAmount = rawLineAmount * (matchedSizeQty / Math.max(1, rawQty));
            effectiveBd = { [cleanSize]: matchedSizeQty };
          } else {
            const expanded = expandSizeRange(v.size, v.sizeStep || 2);
            if (!expanded.includes(cleanSize)) continue;
          }
        }

        const isRet = Boolean(item.isReturn || order.isReturnBill);
        const shopKey = custId ? `C:${custId}` : `W:${shopName.toLowerCase()}`;
        const groupKey = `${p.id}::${shopKey}`;
        const vLabel = [v.size, v.color].filter(Boolean).join(' • ') || 'Standard';

        let acc = grouped.get(groupKey);
        if (!acc) {
          acc = {
            key: groupKey,
            customerId: custId,
            shopName,
            phone,
            town,
            address,
            productId: p.id,
            productName: p.name,
            styleCode: p.searchKey || p.slug || '',
            sku: v.sku || `SKU-${v.id}`,
            variantLabels: new Set<string>([vLabel]),
            invoiceIds: new Set<number>(),
            invoiceNumbers: [],
            invoiceNumbersSet: new Set<string>(),
            soldQty: 0,
            returnedQty: 0,
            soldAmount: 0,
            returnedAmount: 0,
            sizeBreakdownMap: {},
            saleDatesSet: new Set<string>(),
            dateEntriesMap: new Map<string, DateEntryAccumulator>(),
            lastPurchaseDate: order.createdAt,
          };
          grouped.set(groupKey, acc);
        } else {
          acc.variantLabels.add(vLabel);
          if (order.createdAt > acc.lastPurchaseDate) {
            acc.lastPurchaseDate = order.createdAt;
          }
        }

        acc.invoiceIds.add(order.id);
        const orderYmd = formatColomboYMD(order.createdAt);
        if (orderYmd) {
          acc.saleDatesSet.add(orderYmd);
          let dateAcc = acc.dateEntriesMap.get(orderYmd);
          if (!dateAcc) {
            dateAcc = {
              date: orderYmd,
              soldQty: 0,
              returnedQty: 0,
              invoiceNumbersSet: new Set<string>(),
              invoiceNumbers: [],
            };
            acc.dateEntriesMap.set(orderYmd, dateAcc);
          }
          if (!dateAcc.invoiceNumbersSet.has(invRef)) {
            dateAcc.invoiceNumbersSet.add(invRef);
            dateAcc.invoiceNumbers.push(invRef);
          }
          if (isRet) {
            dateAcc.returnedQty += effectiveQty;
          } else {
            dateAcc.soldQty += effectiveQty;
          }
        }
        if (!acc.invoiceNumbersSet.has(invRef)) {
          acc.invoiceNumbersSet.add(invRef);
          acc.invoiceNumbers.push(invRef);
        }

        if (isRet) {
          acc.returnedQty += effectiveQty;
          acc.returnedAmount += effectiveAmount;
          for (const [sz, q] of Object.entries(effectiveBd)) {
            acc.sizeBreakdownMap[sz] = (acc.sizeBreakdownMap[sz] || 0) - Number(q || 0);
          }
        } else {
          acc.soldQty += effectiveQty;
          acc.soldAmount += effectiveAmount;
          for (const [sz, q] of Object.entries(effectiveBd)) {
            acc.sizeBreakdownMap[sz] = (acc.sizeBreakdownMap[sz] || 0) + Number(q || 0);
          }
        }
      }
    }

    // 4. Format, filter by search, and sort rows by netQty DESC, tie-break totalValue DESC
    let rows = Array.from(grouped.values()).map((acc) => {
      const netQty = acc.soldQty - acc.returnedQty;
      const totalValue = round2(acc.soldAmount - acc.returnedAmount);

      // Clean non-zero size breakdown entries sorted naturally
      const cleanedBd: Record<string, number> = {};
      const sortedSizes = sortSizeLabels(Object.keys(acc.sizeBreakdownMap));
      for (const sz of sortedSizes) {
        const val = acc.sizeBreakdownMap[sz];
        if (val !== 0) {
          cleanedBd[sz] = val;
        }
      }
      const sizeBreakdown = Object.keys(cleanedBd).length > 0
        ? Object.entries(cleanedBd).map(([sz, q]) => `${sz}:${q}`).join(', ')
        : '';

      // Build chronological ASC (earliest-to-latest) per-date sold/returned breakdown
      // Note: `orders` is queried `createdAt: 'desc'`, so reverse each day's invoiceNumbers for ASC order
      const dateEntries = Array.from(acc.dateEntriesMap.values())
        .filter((entry) => Boolean(entry.date))
        .sort((a, b) => a.date.localeCompare(b.date))
        .map((entry) => ({
          date: entry.date,
          soldQty: entry.soldQty,
          returnedQty: entry.returnedQty,
          netQty: entry.soldQty - entry.returnedQty,
          invoiceNumbers: [...entry.invoiceNumbers].reverse(),
        }));

      // Derive saleDates, invoiceNumbers, and dateBreakdownLines in matching chronological ASC order
      const saleDates = dateEntries.map((entry) => entry.date);
      const saleDateText = saleDates.join(', ');

      const chronologicalInvoiceNumbers: string[] = [];
      const seenInvoices = new Set<string>();
      for (const entry of dateEntries) {
        for (const inv of entry.invoiceNumbers) {
          if (!seenInvoices.has(inv)) {
            seenInvoices.add(inv);
            chronologicalInvoiceNumbers.push(inv);
          }
        }
      }

      const dateBreakdownLines = dateEntries.map((entry) => {
        if (entry.soldQty > 0 && entry.returnedQty > 0) {
          return `${entry.date} (+${entry.soldQty} / -${entry.returnedQty} Ret)`;
        }
        if (entry.returnedQty > 0) {
          return `${entry.date} (-${entry.returnedQty} Ret)`;
        }
        return `${entry.date} (${entry.soldQty})`;
      });
      const dateBreakdownText = dateBreakdownLines.join(', ');

      const firstPurchaseDate = dateEntries[0]?.date || formatColomboYMD(acc.lastPurchaseDate);
      const lastPurchaseDate = dateEntries[dateEntries.length - 1]?.date || formatColomboYMD(acc.lastPurchaseDate);

      return {
        customerId: acc.customerId,
        shopName: acc.shopName,
        phone: acc.phone,
        town: acc.town,
        address: acc.address,
        productId: acc.productId,
        productName: acc.productName,
        styleCode: acc.styleCode,
        sku: acc.sku,
        variantLabel: Array.from(acc.variantLabels).slice(0, 3).join(', '),
        invoiceCount: acc.invoiceIds.size,
        invoiceIds: Array.from(acc.invoiceIds),
        invoiceNumbers: chronologicalInvoiceNumbers,
        soldQty: acc.soldQty,
        returnedQty: acc.returnedQty,
        netQty,
        sizeBreakdownMap: cleanedBd,
        sizeBreakdown,
        totalValue,
        saleDates,
        saleDateText,
        dateEntries,
        dateBreakdownLines,
        dateBreakdownText,
        firstPurchaseDate,
        lastPurchaseDate,
      };
    });

    if (cleanSearch) {
      rows = rows.filter((r) => {
        const hay = [
          r.shopName,
          r.phone,
          r.town,
          r.productName,
          r.styleCode,
          r.sku,
          ...r.invoiceNumbers,
        ]
          .join(' ')
          .toLowerCase();
        return hay.includes(cleanSearch);
      });
    }

    rows.sort((a, b) => {
      if (b.netQty !== a.netQty) return b.netQty - a.netQty;
      return b.totalValue - a.totalValue;
    });

    // 5. Build Product-First Grouped Distribution Ledger (`productGroups`)
    const productCategoryMap = new Map<number, string>();
    for (const p of activeProducts) {
      productCategoryMap.set(p.id, p.category?.name || 'General');
    }

    const groupMap = new Map<
      number,
      {
        productId: number;
        productName: string;
        styleCode: string;
        category: string;
        invoiceIds: Set<number>;
        totalSoldQty: number;
        totalReturnedQty: number;
        totalNetQty: number;
        totalNetValue: number;
        shops: Array<{
          customerId: number | null;
          shopName: string;
          phone: string;
          town: string;
          invoiceCount: number;
          invoiceIds: number[];
          invoiceNumbers: string[];
          sizeBreakdown: Record<string, number>;
          sizeBreakdownText: string;
          soldQty: number;
          returnedQty: number;
          netQty: number;
          sharePercent: number;
          netValue: number;
          saleDates: string[];
          saleDateText: string;
          dateEntries: Array<{
            date: string;
            soldQty: number;
            returnedQty: number;
            netQty: number;
            invoiceNumbers: string[];
          }>;
          dateBreakdownLines: string[];
          dateBreakdownText: string;
          firstPurchaseDate: string;
          lastPurchaseDate: string;
        }>;
      }
    >();

    for (const r of rows) {
      let pg = groupMap.get(r.productId);
      if (!pg) {
        pg = {
          productId: r.productId,
          productName: r.productName,
          styleCode: r.styleCode,
          category: productCategoryMap.get(r.productId) || 'General',
          invoiceIds: new Set<number>(),
          totalSoldQty: 0,
          totalReturnedQty: 0,
          totalNetQty: 0,
          totalNetValue: 0,
          shops: [],
        };
        groupMap.set(r.productId, pg);
      }

      for (const invId of r.invoiceIds) {
        pg.invoiceIds.add(invId);
      }
      pg.totalSoldQty += r.soldQty;
      pg.totalReturnedQty += r.returnedQty;
      pg.totalNetQty += r.netQty;
      pg.totalNetValue += r.totalValue;

      pg.shops.push({
        customerId: r.customerId,
        shopName: r.shopName,
        phone: r.phone,
        town: r.town,
        invoiceCount: r.invoiceCount,
        invoiceIds: r.invoiceIds,
        invoiceNumbers: r.invoiceNumbers,
        sizeBreakdown: r.sizeBreakdownMap,
        sizeBreakdownText: r.sizeBreakdown,
        soldQty: r.soldQty,
        returnedQty: r.returnedQty,
        netQty: r.netQty,
        sharePercent: 0,
        netValue: r.totalValue,
        saleDates: r.saleDates,
        saleDateText: r.saleDateText,
        dateEntries: r.dateEntries,
        dateBreakdownLines: r.dateBreakdownLines,
        dateBreakdownText: r.dateBreakdownText,
        firstPurchaseDate: r.firstPurchaseDate,
        lastPurchaseDate: r.lastPurchaseDate,
      });
    }

    const productGroups = Array.from(groupMap.values())
      .map((pg) => {
        const denom = pg.totalNetQty > 0 ? pg.totalNetQty : 0;
        // Sort shops strictly chronologically ASC (earliest sale date first -> latest last)
        const shopsSorted = [...pg.shops]
          .map((s) => ({
            ...s,
            sharePercent: denom > 0 ? Math.round((Math.max(0, s.netQty) / denom) * 1000) / 10 : 0,
          }))
          .sort((a, b) => {
            const firstCmp = a.firstPurchaseDate.localeCompare(b.firstPurchaseDate);
            if (firstCmp !== 0) return firstCmp;
            const lastCmp = a.lastPurchaseDate.localeCompare(b.lastPurchaseDate);
            if (lastCmp !== 0) return lastCmp;
            if (b.netQty !== a.netQty) return b.netQty - a.netQty;
            return a.shopName.localeCompare(b.shopName);
          });

        return {
          productId: pg.productId,
          productName: pg.productName,
          styleCode: pg.styleCode,
          category: pg.category,
          totalShops: shopsSorted.length,
          totalInvoices: pg.invoiceIds.size,
          totalSoldQty: pg.totalSoldQty,
          totalReturnedQty: pg.totalReturnedQty,
          totalNetQty: pg.totalNetQty,
          totalNetValue: round2(pg.totalNetValue),
          shops: shopsSorted,
        };
      })
      .sort((a, b) => {
        if (b.totalNetQty !== a.totalNetQty) return b.totalNetQty - a.totalNetQty;
        return b.totalNetValue - a.totalNetValue;
      });

    // 6. Compute executive KPI summary across filtered rows
    const uniqueShopKeys = new Set<string>();
    let totalSoldQty = 0;
    let totalReturnedQty = 0;
    let totalNetQty = 0;
    let totalRevenue = 0;

    for (const r of rows) {
      uniqueShopKeys.add(r.customerId ? `C:${r.customerId}` : `W:${r.shopName.toLowerCase()}`);
      for (const invId of r.invoiceIds) {
        globalInvoiceIds.add(invId);
      }
      totalSoldQty += r.soldQty;
      totalReturnedQty += r.returnedQty;
      totalNetQty += r.netQty;
      totalRevenue += r.totalValue;
    }

    const selectedProduct = productId
      ? productsList.find((p) => p.id === productId)
      : undefined;

    return {
      module: 'product-shops',
      dateFilter,
      summary: {
        totalProducts: productGroups.length,
        totalShops: uniqueShopKeys.size,
        totalInvoices: globalInvoiceIds.size,
        totalSoldQty,
        totalReturnedQty,
        totalNetQty,
        totalRevenue: round2(totalRevenue),
        selectedProductName: selectedProduct ? selectedProduct.name : 'All Products',
      },
      productsList,
      productGroups,
      tableItems: rows,
      rows,
    };
  }

  /**
   * 4. PRODUCTS & VARIANTS SALES VELOCITY REPORT
   * Evaluates velocity (fast/slow moving SKUs), units sold, and revenue generated per product category.
   */
  async getProductsReport(dateFilter: DateFilterResult) {
    const { startDate, endDate } = dateFilter;

    // Fetch order items sold during the period
    const orderItems = await prisma.orderItem.findMany({
      where: {
        order: {
          createdAt: { gte: startDate, lte: endDate },
          status: { not: OrderStatus.CANCELLED },
        },
      },
      include: {
        variant: {
          include: {
            product: {
              select: {
                id: true,
                name: true,
                category: { select: { id: true, name: true } },
              },
            },
          },
        },
      },
    });

    // Aggregate by variantId
    const aggregatedMap = new Map<number, {
      variantId: number;
      sku: string;
      productName: string;
      categoryName: string;
      variantName: string;
      size: string | null;
      sizeStep: number;
      sizeStockJson: string | null;
      soldSizeBreakdown: Record<string, number>;
      soldQty: number;
      totalRevenue: number;
      currentStock: number;
    }>();

    const categoryRevenueMap: Record<string, { revenue: number; qty: number }> = {};
    let totalProductsSold = 0;
    let totalRevenue = 0;

    for (const item of orderItems) {
      const v = item.variant;
      if (!v) continue;

      const variantId = v.id;
      const qty = item.quantity || 0;
      const rev = item.price || 0;

      totalProductsSold += qty;
      totalRevenue += rev;

      const catName = v.product?.category?.name || 'General';
      if (!categoryRevenueMap[catName]) {
        categoryRevenueMap[catName] = { revenue: 0, qty: 0 };
      }
      categoryRevenueMap[catName].revenue += rev;
      categoryRevenueMap[catName].qty += qty;

      const existing = aggregatedMap.get(variantId);
      const itemBd = parseSizeBreakdownJson((item as any).sizeBreakdownJson);
      if (existing) {
        existing.soldQty += qty;
        existing.totalRevenue += rev;
        Object.entries(itemBd).forEach(([sz, q]) => {
          existing.soldSizeBreakdown[sz] = (existing.soldSizeBreakdown[sz] || 0) + q;
        });
      } else {
        const vDesc = [v.size, v.color].filter(Boolean).join(' / ') || 'Standard';
        aggregatedMap.set(variantId, {
          variantId,
          sku: v.sku || `SKU-${v.id}`,
          productName: v.product?.name || 'Garment Product',
          categoryName: catName,
          variantName: vDesc,
          size: v.size || null,
          sizeStep: v.sizeStep || 2,
          sizeStockJson: v.sizeStockJson || null,
          soldSizeBreakdown: { ...itemBd },
          soldQty: qty,
          totalRevenue: rev,
          currentStock: v.stock || 0,
        });
      }
    }

    const tableItems = Array.from(aggregatedMap.values()).map((row) => {
      let velocity: 'Fast' | 'Moderate' | 'Slow' = 'Moderate';
      if (row.soldQty >= 20) velocity = 'Fast';
      else if (row.soldQty <= 3) velocity = 'Slow';

      return {
        ...row,
        totalRevenue: Math.round(row.totalRevenue * 100) / 100,
        velocity,
      };
    });

    // Sort by soldQty descending
    tableItems.sort((a, b) => b.soldQty - a.soldQty);

    const categoryBreakdown = Object.entries(categoryRevenueMap).map(([category, val]) => ({
      category,
      revenue: Math.round(val.revenue * 100) / 100,
      quantity: val.qty,
    }));

    const topProduct = tableItems.length > 0 ? tableItems[0].productName : 'None';
    const topCategory = categoryBreakdown.length > 0
      ? [...categoryBreakdown].sort((a, b) => b.revenue - a.revenue)[0].category
      : 'None';

    return {
      module: 'products',
      dateFilter,
      summary: {
        totalProductsSold,
        totalRevenue: Math.round(totalRevenue * 100) / 100,
        topProduct,
        topCategory,
        categoryBreakdown,
      },
      tableItems,
    };
  }

  /**
   * 5. RAW MATERIALS & FABRIC LEDGER REPORT
  /**
   * 5. RAW MATERIALS & PRODUCTION FABRIC TRACKING REPORT
   * Aggregates warehouse inventory, total cut amount vs remaining balance,
   * weighted average cost valuation, and scrap/wastage logs dynamically filtered by date range.
   */
  async getMaterialsReport(dateFilter: DateFilterResult) {
    const { startDate, endDate } = dateFilter;

    const materials = await prisma.rawMaterialItem.findMany({
      where: {
        isActive: true,
      },
      orderBy: { name: 'asc' },
    });

    const syncedBalances = await RawMaterialMovementService.syncMaterialBalancesBatch(materials);

    // Fetch movements, MaterialLogs, cutLogs, and usages within the date filter
    const [movements, materialLogs, cutLogs, materialUsages] = await Promise.all([
      prisma.rawMaterialMovement.findMany({
        where: {
          createdAt: { gte: startDate, lte: endDate },
        },
      }),
      prisma.materialLog.findMany({
        where: {
          processDate: { gte: startDate, lte: endDate },
        },
      }),
      prisma.materialCutLog.findMany({
        where: {
          cutDate: { gte: startDate, lte: endDate },
        },
      }),
      prisma.productionMaterialUsage.findMany({
        where: {
          OR: [
            { processDate: { gte: startDate, lte: endDate } },
            { createdAt: { gte: startDate, lte: endDate } },
          ],
        },
      }),
    ]);

    let totalMaterials = materials.length;
    let totalStockUnits = 0;
    let totalValuation = 0;
    let lowStockCount = 0;
    let totalCutAmount = 0;
    let totalRemainingAmount = 0;
    let totalWasteAmount = 0;
    let periodScrapQty = 0;
    let periodDamageWasteQty = 0;
    let periodScrapValuation = 0;

    // Movement & Cut aggregation maps per material ID
    const materialScrapMap = new Map<number, number>();
    const materialCutMap = new Map<number, number>();
    const materialWasteMap = new Map<number, number>();

    // 1. Process movement logs
    for (const m of movements) {
      if (m.movementType === 'SCRAP_RETURN') {
        periodScrapQty += m.quantity;
        materialScrapMap.set(m.rawMaterialItemId, (materialScrapMap.get(m.rawMaterialItemId) || 0) + m.quantity);
      } else if (m.movementType === 'DAMAGE_WASTE') {
        periodDamageWasteQty += m.quantity;
        materialWasteMap.set(m.rawMaterialItemId, (materialWasteMap.get(m.rawMaterialItemId) || 0) + m.quantity);
      } else if (m.movementType === 'PRODUCTION_USE') {
        materialCutMap.set(m.rawMaterialItemId, (materialCutMap.get(m.rawMaterialItemId) || 0) + m.quantity);
      }
    }

    // 2. Process MaterialLog entries
    for (const ml of materialLogs) {
      if (ml.cutAmount > 0) {
        materialCutMap.set(ml.rawMaterialId, (materialCutMap.get(ml.rawMaterialId) || 0) + ml.cutAmount);
      }
      if (ml.wasteAmount > 0) {
        materialWasteMap.set(ml.rawMaterialId, (materialWasteMap.get(ml.rawMaterialId) || 0) + ml.wasteAmount);
      }
    }

    // 3. Process MaterialCutLog entries
    for (const cl of cutLogs) {
      if (cl.quantityCut > 0) {
        materialCutMap.set(cl.rawMaterialId, (materialCutMap.get(cl.rawMaterialId) || 0) + cl.quantityCut);
      }
    }

    // 4. Process ProductionMaterialUsage entries
    for (const mu of materialUsages) {
      const cut = mu.cutAmount > 0 ? mu.cutAmount : Number(mu.netConsumedQty || 0);
      if (cut > 0) {
        materialCutMap.set(mu.rawMaterialId, (materialCutMap.get(mu.rawMaterialId) || 0) + cut);
      }
      if (mu.returnedQty > 0 || (mu.returnedScrap && mu.returnedScrap > 0)) {
        const scrap = Number(mu.returnedQty || 0) + Number(mu.returnedScrap || 0);
        materialScrapMap.set(mu.rawMaterialId, (materialScrapMap.get(mu.rawMaterialId) || 0) + scrap);
      }
    }

    const tableItems = materials.map((mat) => {
      const rawStock = syncedBalances.get(mat.id) ?? Number(mat.currentStock || 0);
      const availableStock = Math.max(0, rawStock);
      const deficitQty = rawStock < 0 ? Math.round(Math.abs(rawStock) * 100) / 100 : 0;
      const unitCost = Number(mat.unitCostAverage || 0);
      const val = availableStock * unitCost; // Never allow negative inventory valuation

      const cutForMat = materialCutMap.get(mat.id) || 0;
      const scrapForMat = materialScrapMap.get(mat.id) || 0;
      const wasteForMat = (materialWasteMap.get(mat.id) || 0) + scrapForMat;
      const remainingForMat = availableStock;

      totalStockUnits += availableStock;
      totalValuation += val;
      totalCutAmount += cutForMat;
      totalRemainingAmount += remainingForMat;
      totalWasteAmount += wasteForMat;

      const isLow = rawStock <= mat.alertThreshold;
      if (isLow) lowStockCount += 1;

      periodScrapValuation += scrapForMat * unitCost;

      return {
        id: mat.id,
        code: mat.code || `RM-${mat.id}`,
        name: mat.name,
        unit: mat.unit,
        currentStock: Math.round(availableStock * 100) / 100,
        actualBalance: Math.round(rawStock * 100) / 100,
        deficitQty,
        alertThreshold: mat.alertThreshold,
        unitCostAverage: Math.round(unitCost * 100) / 100,
        totalValuation: Math.round(val * 100) / 100,
        cutAmount: Math.round(cutForMat * 100) / 100,
        remainingAmount: Math.round(remainingForMat * 100) / 100,
        wasteAmount: Math.round(wasteForMat * 100) / 100,
        periodUsage: Math.round(cutForMat * 100) / 100,
        periodScrap: Math.round(scrapForMat * 100) / 100,
        status:
          deficitQty > 0
            ? ('Stock Deficit' as const)
            : isLow
              ? ('Low Stock' as const)
              : ('Optimal' as const),
      };
    });

    return {
      module: 'materials',
      dateFilter,
      summary: {
        totalMaterials,
        totalStockUnits: Math.round(totalStockUnits * 100) / 100,
        totalValuation: Math.round(totalValuation * 100) / 100,
        totalCutAmount: Math.round(totalCutAmount * 100) / 100,
        totalRemainingAmount: Math.round(totalRemainingAmount * 100) / 100,
        totalWasteAmount: Math.round(totalWasteAmount * 100) / 100,
        lowStockCount,
        periodScrapQty: Math.round(periodScrapQty * 100) / 100,
        periodDamageWasteQty: Math.round(periodDamageWasteQty * 100) / 100,
        periodScrapValuation: Math.round(periodScrapValuation * 100) / 100,
      },
      tableItems,
    };
  }

  /**
   * 6. GARMENT PRODUCTION REPORT
   * Comprehensive 6-stage production funnel evaluation using stage-specific timestamp aggregations.
   * Multi-stage date filtering:
   *  - Total Cut: Sum of quantityCut from MaterialCutLog where cutDate is within range
   *  - Total Sewn: Sum of quantity from BatchActivityLog (action='SEWN' / 'LOG_SEWN') where timestamp is within range
   *  - In Wash / Washed: Sum of quantity from BatchActivityLog (stage='WASHING' or wash action) where timestamp is within range
   *  - Ironed & Packed / Finished: Sum of quantityFinished / quantity from GarmentFinishLog / FinishingLog where date is within range
   *  - Trend Chart: Maps multi-stage throughput (Cut, Sewn, Wash, Finish) by their respective execution dates
   */
  /**
   * Generates the Garment Production Report across all 6 stages.
   * Supports both Historical Audit mode ('all') and Live Remaining WIP mode ('active' / 'current'),
   * ensuring any batch with >= 1 piece remaining at a stage is included even after partial sync/transfer.
   */
  async getProductionReport(
    dateFilter: DateFilterResult,
    stageFilter?: string,
    viewMode: string = 'all',
    productId?: number,
    sizeFilter?: string
  ) {
    const { startDate, endDate } = dateFilter;
    const rawViewMode = String(viewMode || 'all').toLowerCase().trim();
    const normalizedViewMode: 'active' | 'all' =
      rawViewMode === 'active' || rawViewMode === 'current' ? 'active' : 'all';

    // 1. Stage-specific timestamp queries across the active date range
    const [
      periodCutLogs,
      periodLineIntakeLogs,
      periodSewnLogs,
      periodWashDispatchLogs,
      periodWashLogs,
      periodGarmentFinishLogs,
      periodFinishingLogs,
      dailySewnReport,
    ] = await Promise.all([
      // Total Cut: MaterialCutLog within range
      prisma.materialCutLog.findMany({
        where: { cutDate: { gte: startDate, lte: endDate } },
        select: { id: true, quantityCut: true, cutDate: true, productionOrderId: true },
      }),
      // Line Intake: BatchActivityLog (action='SEND_TO_LINE' / 'LINE_INTAKE') within range
      prisma.batchActivityLog.findMany({
        where: {
          timestamp: { gte: startDate, lte: endDate },
          OR: [
            { action: { in: ['SEND_TO_LINE', 'LINE_INTAKE'] } },
            { stage: 'LINE', action: { in: ['SEND_TO_LINE', 'LINE_INTAKE'] } },
          ],
        },
        select: { id: true, quantity: true, timestamp: true, productionOrderId: true },
      }),
      // Total Sewn: BatchActivityLog (action='SEWN' / 'LOG_SEWN' or stage='LINE' with sewn action) within range
      prisma.batchActivityLog.findMany({
        where: {
          timestamp: { gte: startDate, lte: endDate },
          OR: [
            { action: { in: ['SEWN', 'LOG_SEWN'] } },
            { stage: 'LINE', action: { contains: 'SEWN' } },
          ],
        },
        select: { id: true, quantity: true, timestamp: true, productionOrderId: true },
      }),
      // Forwarded to Wash: BatchActivityLog (action='SEND_TO_WASH') within range
      prisma.batchActivityLog.findMany({
        where: {
          timestamp: { gte: startDate, lte: endDate },
          OR: [
            { action: 'SEND_TO_WASH' },
            { stage: 'WASHING', action: 'SEND_TO_WASH' },
          ],
        },
        select: { id: true, quantity: true, timestamp: true, productionOrderId: true },
      }),
      // In Wash / Washed: BatchActivityLog (stage='WASHING' or wash action) within range
      prisma.batchActivityLog.findMany({
        where: {
          timestamp: { gte: startDate, lte: endDate },
          OR: [
            { stage: 'WASHING' },
            { action: { in: ['WASH', 'SEND_TO_WASH', 'WASH_COMPLETED'] } },
          ],
        },
        select: { id: true, quantity: true, timestamp: true, productionOrderId: true, action: true, stage: true },
      }),
      // Finished: GarmentFinishLog within range
      prisma.garmentFinishLog.findMany({
        where: { finishDate: { gte: startDate, lte: endDate } },
        select: { id: true, quantityFinished: true, finishDate: true, productionOrderId: true, isSyncedToStock: true, syncedAt: true },
      }),
      // Finished: FinishingLog (Iron / Pack) within range
      prisma.finishingLog.findMany({
        where: { date: { gte: startDate, lte: endDate } },
        orderBy: { date: 'desc' },
        include: {
          product: {
            select: {
              id: true,
              name: true,
              variants: { take: 1, select: { sku: true } },
              images: { take: 1, select: { imageUrl: true } },
            },
          },
        },
      }),
      productionService.getDailySewnLogReport({ startDate, endDate }),
    ]);

    const formatColomboDateAndTime = (dt: Date | string) => {
      const d = typeof dt === 'string' ? new Date(dt) : dt;
      const dateDisplay = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Colombo',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      }).format(d);
      const timeDisplay = new Intl.DateTimeFormat('en-US', {
        timeZone: 'Asia/Colombo',
        hour: '2-digit',
        minute: '2-digit',
        hour12: true,
      }).format(d);
      return { dateDisplay, timeDisplay };
    };

    // Filter periodFinishingLogs & dailySewnReport by productId when a specific product is selected
    const scopedFinishingLogs = productId
      ? periodFinishingLogs.filter((f) => f.productId === productId)
      : periodFinishingLogs;

    const totalIronedQty = scopedFinishingLogs.reduce(
      (acc, f) => acc + (String(f.actionType || '').toUpperCase() === 'IRON' ? Number(f.quantity) || 0 : 0),
      0
    );
    const totalPackedQty = scopedFinishingLogs.reduce(
      (acc, f) => acc + (String(f.actionType || '').toUpperCase() === 'PACK' ? Number(f.quantity) || 0 : 0),
      0
    );
    const totalFinishingOutput = totalIronedQty + totalPackedQty;
    const finishingRecordCount = scopedFinishingLogs.length;

    const finishingItems = scopedFinishingLogs.map((f) => {
      const actionType: 'IRON' | 'PACK' =
        String(f.actionType || '').toUpperCase() === 'PACK' ? 'PACK' : 'IRON';
      const qty = Number(f.quantity) || 0;
      const { dateDisplay, timeDisplay } = formatColomboDateAndTime(f.date);
      const imgUrl = f.product?.images?.[0]?.imageUrl || null;
      return {
        id: f.id,
        date: f.date instanceof Date ? f.date.toISOString() : String(f.date),
        dateDisplay,
        timeDisplay,
        productId: f.productId,
        productName: f.product?.name || `Product #${f.productId}`,
        sku: f.product?.variants?.[0]?.sku || '',
        imageUrl: imgUrl,
        productImage: imgUrl,
        actionType,
        ironedQty: actionType === 'IRON' ? qty : 0,
        packedQty: actionType === 'PACK' ? qty : 0,
        quantity: qty,
      };
    });

    const normStageUpper = String(stageFilter || '').toUpperCase().trim();
    const isAllStages = !normStageUpper || normStageUpper === 'ALL' || normStageUpper === 'ALL STAGES';
    const isCuttingOrAll = normStageUpper === 'CUTTING' || isAllStages;
    const isFinishingStage =
      normStageUpper === 'FINISHING / PACKING' ||
      normStageUpper === 'FINISHING' ||
      normStageUpper === 'PACKING';
    const isUpstreamOnlyStage = [
      'CUTTING',
      'SEWING LINE',
      'SEWING',
      'LINE',
      'SEWING_SEWN',
      'SEWING_WASH_READY',
      'WASHING',
      'WASH',
    ].includes(normStageUpper);

    // Sum stage logs directly executed within the date range
    const logCutTotal = periodCutLogs.reduce((acc, c) => acc + (Number(c.quantityCut) || 0), 0);
    const logLineIntakeTotal = periodLineIntakeLogs.reduce((acc, l) => acc + (Number(l.quantity) || 0), 0);
    const logSewnTotal = periodSewnLogs.reduce((acc, s) => acc + (Number(s.quantity) || 0), 0);
    const logWashDispatchTotal = periodWashDispatchLogs.reduce((acc, w) => acc + (Number(w.quantity) || 0), 0);
    const logWashTotal = periodWashLogs.reduce((acc, w) => acc + (Number(w.quantity) || 0), 0);
    const logFinishTotal =
      periodGarmentFinishLogs.reduce((acc, f) => acc + (Number(f.quantityFinished) || 0), 0) +
      periodFinishingLogs.reduce((acc, f) => acc + (Number(f.quantity) || 0), 0);

    // 2. Fetch Production Orders:
    // - In Current WIP mode ('active'), include ALL non-cancelled, non-completed (or unsynced) batches
    //   created up to endDate so cross-month live WIP (e.g. partial wash/sync) is never hidden.
    // - In Historical mode ('all') or Completed stage, scope to activity inside [startDate, endDate].
    const isCompletedStageQuery =
      normStageUpper === 'IN STOCK / COMPLETED' ||
      normStageUpper === 'COMPLETED' ||
      normStageUpper === 'IN STOCK';
    const productionOrders = await prisma.productionOrder.findMany({
      where:
        normalizedViewMode === 'active' && !isCompletedStageQuery
          ? {
              status: { not: 'CANCELLED' },
              createdAt: { lte: endDate },
              OR: [{ status: { not: 'COMPLETED' } }, { isStockSynced: false }],
            }
          : {
              OR: [
                { productionDate: { gte: startDate, lte: endDate } },
                { createdAt: { gte: startDate, lte: endDate } },
                { updatedAt: { gte: startDate, lte: endDate } },
                { cutLogs: { some: { cutDate: { gte: startDate, lte: endDate } } } },
                { activityLogs: { some: { timestamp: { gte: startDate, lte: endDate } } } },
                { finishLogs: { some: { finishDate: { gte: startDate, lte: endDate } } } },
              ],
            },
      include: {
        product: {
          select: {
            id: true,
            name: true,
            images: { select: { id: true, imageUrl: true } },
          },
        },
        variant: { select: { id: true, size: true, color: true, sku: true } },
        materialUsages: {
          include: {
            rawMaterial: { select: { id: true, name: true, code: true, unit: true } },
          },
        },
        cutLogs: {
          orderBy: { cutDate: 'desc' },
          include: {
            rawMaterial: { select: { id: true, name: true, code: true, unit: true } },
          },
        },
        finishLogs: {
          orderBy: { finishDate: 'desc' },
        },
        activityLogs: {
          orderBy: { timestamp: 'desc' },
        },
      },
      orderBy: { createdAt: 'desc' },
    });

    // 2b. Build searchable productsList across all production orders & finishing logs in the period
    const prodMetaMap = new Map<
      number,
      { id: number; name: string; styleCode: string; skus: string[]; barcodes: string[]; batchIds: Set<number>; totalPieces: number }
    >();
    const activeCatalogProducts = await prisma.product.findMany({
      where: { isActive: true },
      select: {
        id: true,
        name: true,
        slug: true,
        searchKey: true,
        variants: { select: { sku: true, barcode: true } },
      },
    });
    const catalogById = new Map<number, { name: string; styleCode: string; skus: string[]; barcodes: string[] }>();
    for (const cp of activeCatalogProducts) {
      const skus = Array.from(new Set((cp.variants || []).map((v) => String(v.sku || '').trim()).filter(Boolean)));
      const barcodes = Array.from(new Set((cp.variants || []).map((v) => String(v.barcode || '').trim()).filter(Boolean)));
      catalogById.set(cp.id, { name: cp.name, styleCode: cp.searchKey || cp.slug || '', skus, barcodes });
    }

    for (const batch of productionOrders) {
      const tpEntries = parseTargetProducts((batch as any).targetProducts);
      if (tpEntries.length > 0) {
        for (const tp of tpEntries) {
          const pid = Number(tp?.productId || batch.productId || 0);
          if (!pid) continue;
          const cat = catalogById.get(pid);
          const pname = String(tp?.productName || cat?.name || batch.product?.name || `Product #${pid}`);
          const pstyle = String(cat?.styleCode || '');
          const qty = Number(tp?.quantity || 0);
          let entry = prodMetaMap.get(pid);
          if (!entry) {
            entry = {
              id: pid,
              name: pname,
              styleCode: pstyle,
              skus: cat?.skus || [],
              barcodes: cat?.barcodes || [],
              batchIds: new Set<number>(),
              totalPieces: 0,
            };
            prodMetaMap.set(pid, entry);
          }
          entry.batchIds.add(batch.id);
          entry.totalPieces += qty;
        }
      } else if (batch.productId) {
        const pid = batch.productId;
        const cat = catalogById.get(pid);
        const pname = String(batch.product?.name || cat?.name || `Product #${pid}`);
        const pstyle = String(cat?.styleCode || '');
        let entry = prodMetaMap.get(pid);
        if (!entry) {
          entry = {
            id: pid,
            name: pname,
            styleCode: pstyle,
            skus: cat?.skus || [],
            barcodes: cat?.barcodes || [],
            batchIds: new Set<number>(),
            totalPieces: 0,
          };
          prodMetaMap.set(pid, entry);
        }
        entry.batchIds.add(batch.id);
        entry.totalPieces += Number(batch.targetQuantity || 0);
      }
    }

    for (const fl of periodFinishingLogs) {
      if (!fl.productId) continue;
      if (!prodMetaMap.has(fl.productId)) {
        const cat = catalogById.get(fl.productId);
        prodMetaMap.set(fl.productId, {
          id: fl.productId,
          name: String(fl.product?.name || cat?.name || `Product #${fl.productId}`),
          styleCode: String(cat?.styleCode || ''),
          skus: cat?.skus || [],
          barcodes: cat?.barcodes || [],
          batchIds: new Set<number>(),
          totalPieces: 0,
        });
      }
    }

    const productsList = Array.from(prodMetaMap.values())
      .map((p) => ({
        id: p.id,
        name: p.name,
        styleCode: p.styleCode,
        skus: p.skus,
        barcodes: p.barcodes,
        skuText: p.skus.join(', '),
        batchCount: p.batchIds.size,
        totalPieces: p.totalPieces,
      }))
      .sort((a, b) => {
        if (b.totalPieces !== a.totalPieces) return b.totalPieces - a.totalPieces;
        return a.name.localeCompare(b.name);
      });

    // Filter productionOrders by productId when provided, computing proportional split ratio for multi-product batches
    const productScopedBatches = productId
      ? productionOrders
          .map((batch) => {
            const tpEntries = parseTargetProducts((batch as any).targetProducts);
            const matchedEntries = tpEntries.filter((tp: any) => Number(tp?.productId) === productId);
            const matchesPrimary = batch.productId === productId;
            if (!matchesPrimary && matchedEntries.length === 0) return null;

            const totalTpQty = tpEntries.reduce((s: number, tp: any) => s + (Number(tp?.quantity) || 0), 0);
            const matchedTpQty = matchedEntries.reduce((s: number, tp: any) => s + (Number(tp?.quantity) || 0), 0);
            const ratio =
              tpEntries.length > 1 && totalTpQty > 0 && matchedTpQty > 0
                ? Math.min(1, matchedTpQty / totalTpQty)
                : 1;

            return { batch, ratio, matchedEntries };
          })
          .filter(Boolean) as Array<{ batch: (typeof productionOrders)[number]; ratio: number; matchedEntries: any[] }>
      : productionOrders.map((batch) => ({ batch, ratio: 1, matchedEntries: [] as any[] }));

    let totalBatches = productScopedBatches.length;
    let targetQuantity = 0;
    let totalMaterialCost = 0;
    let scrapVariance = 0;
    let pendingStockSync = 0;
    let syncedToInventory = 0;
    let batchFullyFinishedSyncedTotal = 0;

    // 3. Resolve Production Order Table Items with strict (+05:30) period-scoped stage activity & quantities
    const startMs = startDate.getTime();
    const endMs = endDate.getTime();
    const isInRange = (d: Date | string | null | undefined): boolean => {
      if (!d) return false;
      const t = new Date(d).getTime();
      return !Number.isNaN(t) && t >= startMs && t <= endMs;
    };

    const tableItems = productScopedBatches.map(({ batch, ratio, matchedEntries }) => {
      const scaleVal = (val: number) => (ratio < 1 ? Math.round(val * ratio * 100) / 100 : val);
      const scaleInt = (val: number) => (ratio < 1 ? Math.round(val * ratio) : val);
      const target = scaleInt(Number(batch.targetQuantity || 0));
      const logs: any[] = Array.isArray(batch.activityLogs) ? batch.activityLogs : [];

      // Period-specific Sewing Line logs inside [startDate, endDate]
      const batchSewnLogsInRange = logs.filter((l: any) => {
        const act = String(l.action || '').toUpperCase();
        const isSewn = act === 'SEWN' || act === 'LOG_SEWN' || (l.stage === 'LINE' && act.includes('SEWN'));
        return isSewn && isInRange(l.timestamp);
      });
      const batchPeriodSewn = batchSewnLogsInRange.reduce((acc: number, l: any) => acc + (Number(l.quantity) || 0), 0);

      // Identify latest ROLLBACK_LINE event so pre-rollback SEND_TO_LINE logs never inflate intake
      const latestLineRollbackTs = logs.reduce((latest: number, l: any) => {
        const act = String(l.action || '').toUpperCase();
        const stg = String(l.stage || '').toUpperCase();
        if (act === 'ROLLBACK_LINE' || (act.includes('ROLLBACK') && stg === 'LINE')) {
          const ts = new Date(l.timestamp).getTime();
          return !Number.isNaN(ts) && ts > latest ? ts : latest;
        }
        return latest;
      }, -Infinity);

      // Authoritative batch-level lineSentQty (falls back to summed targetProducts[].lineSentQty when order.lineSentQty === 0 and status !== 'CUTTING')
      const tpList = parseTargetProducts((batch as any).targetProducts);
      const tpLineSentSum = tpList.reduce(
        (acc: number, tp: any) => acc + (Number(tp?.lineSentQty ?? tp?.sentToLineQty ?? 0) || 0),
        0
      );
      const batchStatusUpper = String(batch.status || '').toUpperCase();
      const rawOrderLineSent = Number(batch.lineSentQty || 0);
      const authoritativeLineSentQty =
        rawOrderLineSent > 0
          ? rawOrderLineSent
          : batchStatusUpper !== 'CUTTING' && tpLineSentSum > 0
          ? tpLineSentSum
          : 0;

      const batchIntakeLogsInRange = logs.filter((l: any) => {
        const act = String(l.action || '').toUpperCase();
        const isIntake = act === 'SEND_TO_LINE' || act === 'LINE_INTAKE' || (l.stage === 'LINE' && act === 'SEND_TO_LINE');
        if (!isIntake || !isInRange(l.timestamp)) return false;
        if (latestLineRollbackTs > -Infinity) {
          const ts = new Date(l.timestamp).getTime();
          if (!Number.isNaN(ts) && ts <= latestLineRollbackTs) return false;
        }
        return true;
      });
      const rawPeriodIntake = batchIntakeLogsInRange.reduce((acc: number, l: any) => acc + (Number(l.quantity) || 0), 0);
      // Cap period intake at authoritative order.lineSentQty so rollbacks can never inflate intake
      const batchPeriodIntake = Math.min(rawPeriodIntake, authoritativeLineSentQty);

      const batchWashDispatchLogsInRange = logs.filter((l: any) => {
        const act = String(l.action || '').toUpperCase();
        const isWashDispatch = act === 'SEND_TO_WASH' || (l.stage === 'WASHING' && act.includes('SEND'));
        return isWashDispatch && isInRange(l.timestamp);
      });
      const batchPeriodWashDispatch = batchWashDispatchLogsInRange.reduce((acc: number, l: any) => acc + (Number(l.quantity) || 0), 0);

      const batchWashedLogsInRange = logs.filter((l: any) => {
        const act = String(l.action || '').toUpperCase();
        const isWashed = l.stage === 'WASHING' && ['WASH', 'LOG_WASH', 'WASH_COMPLETED', 'STOCK_SYNC'].includes(act);
        return isWashed && isInRange(l.timestamp);
      });
      const batchPeriodWashed = batchWashedLogsInRange.reduce((acc: number, l: any) => acc + (Number(l.quantity) || 0), 0);

      const batchLineLogsInRange = logs.filter((l: any) => {
        const act = String(l.action || '').toUpperCase();
        const stg = String(l.stage || '').toUpperCase();
        return (stg === 'LINE' || ['SEND_TO_LINE', 'LINE_INTAKE', 'LOG_SEWN', 'SEWN', 'SEND_TO_WASH'].includes(act)) && isInRange(l.timestamp);
      });
      const batchWashLogsInRange = logs.filter((l: any) => {
        const act = String(l.action || '').toUpperCase();
        const stg = String(l.stage || '').toUpperCase();
        return (stg === 'WASHING' || act.includes('WASH')) && isInRange(l.timestamp);
      });

      // Period-specific Cutting logs / productionDate inside [startDate, endDate]
      const cutLogsInRange = (batch.cutLogs || []).filter((c) => isInRange(c.cutDate));
      const isProdDateInRange = isInRange(batch.productionDate);
      const hasCutInRange = isProdDateInRange || cutLogsInRange.length > 0;
      const hasLineInRange = batchLineLogsInRange.length > 0;
      const hasWashInRange = batchWashLogsInRange.length > 0;

      // Period-specific Finishing & Stock Sync inside [startDate, endDate]
      const finishLogsInRange = (batch.finishLogs || []).filter((f) => isInRange(f.finishDate));
      const finishActivityLogsInRange = logs.filter((l: any) => {
        const act = String(l.action || '').toUpperCase();
        const stg = String(l.stage || '').toUpperCase();
        return (stg === 'FINISHING' || act.includes('FINISH') || act === 'STOCK_SYNC' || act === 'FINALIZED') && isInRange(l.timestamp);
      });
      const isStockSyncedInRange = Boolean(batch.isStockSynced) && (
        (batch.stockSyncedAt && isInRange(batch.stockSyncedAt)) ||
        (!batch.stockSyncedAt && (finishLogsInRange.length > 0 || finishActivityLogsInRange.length > 0))
      );
      const hasFinishInRange = finishLogsInRange.length > 0 || finishActivityLogsInRange.length > 0 || isStockSyncedInRange;
      const hasCompletedInRange = (Boolean(batch.isStockSynced) || String(batch.status || '').toUpperCase() === 'COMPLETED') && (
        isStockSyncedInRange ||
        finishLogsInRange.length > 0 ||
        finishActivityLogsInRange.length > 0 ||
        (!batch.stockSyncedAt && isInRange(batch.updatedAt))
      );

      // Stage 1: Materials Cut / Total Intake - primary cutQty, falling back to cut logs or target
      const loggedCutUnits = (batch.cutLogs || []).reduce((acc, c) => acc + (Number(c.quantityCut) || 0), 0);
      const batchCutUnits = Number(batch.cutQty > 0 ? batch.cutQty : (loggedCutUnits > 0 ? loggedCutUnits : (target || 0)));

      // Stage 2: In Sewing Line (WIP) -> cutQty - sewnQty
      const sewnUnits = Number(batch.sewnQty || 0);
      const batchSewingWip = batch.status !== 'CANCELLED' && batch.status !== 'COMPLETED'
        ? Math.max(0, (batchCutUnits || Number(batch.lineSentQty || 0)) - sewnUnits)
        : 0;

      // Stage 3: Total Sewn Output
      const batchSewnOutput = sewnUnits;

      // Stage 4: In Wash / Washed — count each washed piece strictly ONCE (never sentToWashQty + washedQty)
      const batchWashTotal = Math.max(Number(batch.sentToWashQty || 0), Number(batch.washedQty || 0));

      // Stage 5: Ironed & Packed / Finished (FinishingLog aggregate or completedQty or washedQty)
      const loggedFinishedUnits = (batch.finishLogs || []).reduce((acc, f) => acc + (Number(f.quantityFinished) || 0), 0);
      const batchFinishedUnits = loggedFinishedUnits > 0
        ? loggedFinishedUnits
        : (Number(batch.completedQty || 0) > 0
          ? Number(batch.completedQty)
          : Number(batch.washedQty || 0));

      const batchIronedPacked = batchFinishedUnits;

      // Stage 6: Fully Finished / Synced to Inventory
      const batchSynced = (batch.isStockSynced && batch.status !== 'CANCELLED')
        ? (Number(batch.completedQty || 0) > 0 ? Number(batch.completedQty) : batchFinishedUnits)
        : 0;

      // Accumulate synced stock metrics for the active period
      batchFullyFinishedSyncedTotal += batchSynced;

      targetQuantity += target;

      // Overall WIP across sewing & wash
      const batchWip = batch.status !== 'CANCELLED' && batch.status !== 'COMPLETED'
        ? Math.max(0, batchCutUnits - batchFinishedUnits)
        : 0;

      // Stage 6: Inventory Sync State
      if (batch.status !== 'CANCELLED') {
        if (batch.isStockSynced) {
          syncedToInventory += batchFinishedUnits;
        } else if (batchFinishedUnits > 0) {
          pendingStockSync += batchFinishedUnits;
        }
      }

      // Material cost & scrap calculation
      let batchCost = 0;
      let batchReturned = 0;
      batch.materialUsages.forEach((u) => {
        const netConsumed = Number(u.netConsumedQty || 0);
        const cost = Number(u.unitCost || 0);
        batchCost += netConsumed * cost;
        const scrap = Number(u.returnedScrap ?? u.returnedQty ?? 0);
        batchReturned += scrap;
      });

      if (batchReturned === 0 && Array.isArray(batch.activityLogs)) {
        batchReturned = batch.activityLogs
          .filter((a) => a.action === 'RETURNED_SCRAP' || a.action === 'RETURNED' || a.stage === 'SCRAP_RETURN')
          .reduce((sum, a) => sum + (Number(a.quantity) || 0), 0);
      }

      totalMaterialCost += batchCost;
      scrapVariance += batchReturned;

      const vDesc = batch.variant
        ? [batch.variant.size, batch.variant.color].filter(Boolean).join(' / ')
        : 'All Sizes';

      // Extract fabric yards (cutQtyYards), roll count (rolls), and raw material name(s)
      let rawYards = Number((batch as any).yaraAllocated || 0);
      if (rawYards === 0 && Array.isArray(batch.materialUsages) && batch.materialUsages.length > 0) {
        rawYards = batch.materialUsages.reduce((s, u) => s + Number(u.issuedQty || 0), 0);
      }
      if (rawYards === 0 && loggedCutUnits > 0) {
        rawYards = loggedCutUnits;
      }
      if (rawYards === 0 && Array.isArray(batch.activityLogs)) {
        for (const al of batch.activityLogs) {
          const m = String(al.notes || '').match(/Cut\s+([\d.]+)\s*(?:YARDS|Meters|units|yds)?/i);
          if (m) {
            rawYards = parseFloat(m[1]) || 0;
            if (rawYards > 0) break;
          }
        }
      }
      const cutQtyYards = Math.round(rawYards * 100) / 100;

      let rolls = 0;
      if (Array.isArray(batch.materialUsages) && batch.materialUsages.length > 0) {
        rolls = batch.materialUsages.reduce((s, u) => s + Number(u.piecesCount || 0), 0);
      }
      if (rolls === 0 && Array.isArray(batch.activityLogs)) {
        for (const al of batch.activityLogs) {
          const m = String(al.notes || '').match(/(\d+(?:\.\d+)?)\s*Rolls?/i);
          if (m) {
            rolls = parseFloat(m[1]) || 0;
            if (rolls > 0) break;
          }
        }
      }
      if (rolls === 0 && Array.isArray(batch.materialUsages) && batch.materialUsages.length > 0) {
        rolls = 1;
      }

      const matNamesSet = new Set<string>();
      (batch.materialUsages || []).forEach((u) => {
        if (u.rawMaterial?.name) matNamesSet.add(u.rawMaterial.name);
      });
      if (matNamesSet.size === 0) {
        (batch.cutLogs || []).forEach((c) => {
          if (c.rawMaterial?.name) matNamesSet.add(c.rawMaterial.name);
        });
      }
      const rawMaterialName = matNamesSet.size > 0 ? Array.from(matNamesSet).join(', ') : '-';

      // Stage 1: Period-scoped Cut Yards & Rolls
      const periodCutQtyYards = hasCutInRange
        ? (isProdDateInRange
            ? cutQtyYards
            : Math.round(cutLogsInRange.reduce((s, c) => s + Number(c.quantityCut || 0), 0) * 100) / 100)
        : 0;
      const periodRolls = hasCutInRange ? rolls : 0;

      // Stage 2 & 3: CUTTING & ALL views use authoritative order.lineSentQty (cross-month & rollback-safe);
      // dedicated LINE / LINE_INTAKE stages use rollback-filtered period SEND_TO_LINE logs capped at order.lineSentQty.
      const periodLineIntakeQty = isCuttingOrAll ? authoritativeLineSentQty : batchPeriodIntake;
      const periodSewnQty = batchPeriodSewn;
      const periodRemainingToSew = Math.max(0, periodLineIntakeQty - periodSewnQty);

      // Stage 4: Period-scoped Wash Dispatch & Washed Output
      const periodSentToWashQty = batchPeriodWashDispatch;
      const periodWashedQty = batchPeriodWashed;
      const periodPendingAtWash = Math.max(0, periodSentToWashQty - periodWashedQty);

      // Stage 5 & 6: Period-scoped Finished & Synced to Stock
      const periodLoggedFinished = finishLogsInRange.reduce((acc, f) => acc + (Number(f.quantityFinished) || 0), 0);
      const periodFinishedQty = periodLoggedFinished > 0
        ? periodLoggedFinished
        : (hasFinishInRange ? batchFinishedUnits : 0);
      const periodSyncedToStockQty = isStockSyncedInRange && batch.status !== 'CANCELLED'
        ? (periodFinishedQty > 0 ? periodFinishedQty : batchSynced)
        : 0;
      const periodPendingSyncQty = (!batch.isStockSynced && batch.status !== 'CANCELLED' && hasFinishInRange)
        ? periodFinishedQty
        : 0;
      const periodReceivedForFinishingQty = periodWashedQty > 0 ? periodWashedQty : periodSentToWashQty;

      // Resolve stage-specific activity dates
      const findLatestLogDate = (predicate: (l: any) => boolean): string | null => {
        const matched = (batch.activityLogs || []).filter(predicate);
        if (matched.length > 0 && matched[0].timestamp) {
          return new Date(matched[0].timestamp).toISOString();
        }
        return null;
      };

      const lineActivityDate =
        findLatestLogDate((l) => l.stage === 'LINE' || ['SEND_TO_LINE', 'LINE_INTAKE', 'LOG_SEWN', 'SEWN'].includes(String(l.action || '').toUpperCase())) ||
        batch.productionDate.toISOString();
      const washDate =
        findLatestLogDate((l) => l.stage === 'WASHING' || String(l.action || '').toUpperCase().includes('WASH')) ||
        batch.productionDate.toISOString();
      const finishingDate =
        (batch.finishLogs && batch.finishLogs[0] ? batch.finishLogs[0].finishDate.toISOString() : null) ||
        findLatestLogDate((l) => l.stage === 'FINISHING' || String(l.action || '').toUpperCase().includes('FINISH')) ||
        batch.productionDate.toISOString();
      const completionDate =
        (batch.stockSyncedAt ? batch.stockSyncedAt.toISOString() : null) ||
        finishingDate ||
        batch.productionDate.toISOString();

      const normStage = String(stageFilter || '').toUpperCase();
      let stageDate = batch.productionDate.toISOString();
      if (normStage === 'CUTTING') {
        stageDate = (batch.cutLogs && batch.cutLogs[0] ? batch.cutLogs[0].cutDate.toISOString() : null) || batch.productionDate.toISOString();
      } else if (
        normStage === 'SEWING LINE' ||
        normStage === 'SEWING' ||
        normStage === 'LINE' ||
        normStage === 'SEWING_SEWN' ||
        normStage === 'SEWING_WASH_READY'
      ) {
        stageDate = lineActivityDate;
      } else if (normStage === 'WASHING' || normStage === 'WASH') {
        stageDate = washDate;
      } else if (normStage === 'FINISHING / PACKING' || normStage === 'FINISHING' || normStage === 'PACKING') {
        stageDate = finishingDate;
      } else if (normStage === 'IN STOCK / COMPLETED' || normStage === 'COMPLETED' || normStage === 'IN STOCK') {
        stageDate = completionDate;
      }

      const periodWashReadyQty = Math.max(0, periodSewnQty - periodSentToWashQty);
      const cumulativeWashReadyQty = Math.max(0, batchSewnOutput - Number(batch.sentToWashQty || 0));

      // Per-stage cumulative Live Remaining WIP (>= 0) across all 5 production stages
      const totalBatchLineSent = authoritativeLineSentQty;
      const totalBatchSentToWash = Number(batch.sentToWashQty || 0);
      const totalBatchWashed = Number(batch.washedQty || 0);
      const isBatchClosed =
        batchStatusUpper === 'CANCELLED' || batchStatusUpper === 'COMPLETED' || Boolean(batch.isStockSynced);

      const baseCutPcs =
        Number(batch.cutQty || 0) > 0
          ? Number(batch.cutQty)
          : target > 0
          ? target
          : Math.round(cutQtyYards);

      // 1. Remaining at Cutting: cut pieces not yet transferred to Sewing Line
      const remainingAtCutting = isBatchClosed
        ? 0
        : totalBatchLineSent > 0
        ? Math.max(0, baseCutPcs - totalBatchLineSent)
        : batchStatusUpper === 'CUTTING' || cutQtyYards > 0 || loggedCutUnits > 0
        ? Math.max(1, baseCutPcs)
        : 0;

      // 2. Remaining at Sewing Line: unsewn + sewn-but-wash-ready pieces not yet sent to Wash Plant
      const hasEnteredLine =
        totalBatchLineSent > 0 ||
        batchSewnOutput > 0 ||
        batch.status === 'LINE' ||
        (batch.activityLogs || []).some(
          (l: any) =>
            l.stage === 'LINE' ||
            ['SEND_TO_LINE', 'LINE_INTAKE', 'LOG_SEWN', 'SEWN'].includes(String(l.action || '').toUpperCase())
        );
      const remainingAtSewingLine =
        !isBatchClosed && hasEnteredLine
          ? Math.max(0, Math.max(totalBatchLineSent, batchSewnOutput) - totalBatchSentToWash)
          : 0;
      const cumulativeRemainingToSew = Math.max(0, totalBatchLineSent - batchSewnOutput);

      // 3. Remaining at Wash Plant: sent to wash minus washed/synced to stock (e.g. 372 - 184 = 188 Pcs)
      const remainingAtWash = isBatchClosed
        ? 0
        : totalBatchSentToWash > 0
        ? Math.max(0, totalBatchSentToWash - totalBatchWashed)
        : batchStatusUpper === 'WASHING'
        ? Math.max(0, (target || batchSewnOutput) - totalBatchWashed)
        : 0;
      const isPartialWashSync = remainingAtWash >= 1 && totalBatchWashed > 0;

      // 4. Remaining at Ironing & 5. Remaining at Packing
      const remainingAtIroning = isBatchClosed
        ? 0
        : batchStatusUpper === 'FINISHING' || loggedFinishedUnits > 0
        ? Math.max(0, totalBatchWashed - loggedFinishedUnits)
        : 0;
      const remainingAtPacking = isBatchClosed
        ? 0
        : batchStatusUpper === 'FINISHED_PENDING_STOCK' || (!batch.isStockSynced && loggedFinishedUnits > 0)
        ? Math.max(1, loggedFinishedUnits || Number(batch.completedQty || 0))
        : 0;

      const batchLineWipQty = remainingAtSewingLine;

      const selectedProductMeta = productId ? prodMetaMap.get(productId) : undefined;
      const resolvedProductName =
        productId && matchedEntries.length > 0
          ? String(matchedEntries[0]?.productName || selectedProductMeta?.name || batch.product?.name || 'Garment Production Order')
          : productId && selectedProductMeta
          ? selectedProductMeta.name
          : batch.product?.name || 'Garment Production Order';

      const isActiveMode = normalizedViewMode === 'active';
      const scaledCutQtyYards = scaleVal(isActiveMode ? cutQtyYards : periodCutQtyYards);
      const scaledTotalCutQtyYards = scaleVal(cutQtyYards);
      const scaledFinishedQty = scaleInt(isActiveMode ? batchFinishedUnits : periodFinishedQty);
      const scaledWashedQty = scaleInt(isActiveMode ? totalBatchWashed : periodWashedQty);
      const scaledSentToWashQty = scaleInt(isActiveMode ? totalBatchSentToWash : periodSentToWashQty);
      const scaledPendingAtWash = scaleInt(isActiveMode ? remainingAtWash : periodPendingAtWash);
      const scaledSewnQty = scaleInt(isActiveMode ? batchSewnOutput : periodSewnQty);
      const scaledLineIntakeQty = scaleInt(isActiveMode ? totalBatchLineSent : periodLineIntakeQty);
      const scaledRemainingToSew = scaleInt(isActiveMode ? cumulativeRemainingToSew : periodRemainingToSew);
      const scaledAuthoritativeLineSent = scaleInt(authoritativeLineSentQty);
      const scaledSyncedToStockQty = scaleInt(periodSyncedToStockQty);
      const scaledPendingSyncQty = scaleInt(periodPendingSyncQty);
      const scaledLineWipQty = scaleInt(batchLineWipQty);
      const scaledWashReadyQty = scaleInt(
        isActiveMode ? cumulativeWashReadyQty : periodWashReadyQty
      );
      const scaledCumulativeWashReadyQty = scaleInt(cumulativeWashReadyQty);

      return {
        id: batch.id,
        cuttingNo: batch.productionNo,
        productionNo: batch.productionNo,
        date: batch.productionDate.toISOString(),
        stageDate,
        lineActivityDate,
        washDate,
        finishingDate,
        completionDate,
        product: batch.product,
        productName: resolvedProductName,
        productImage: batch.product?.images?.[0]?.imageUrl || null,
        sku: batch.variant?.sku || '-',
        variant: vDesc,
        targetProducts: productId && matchedEntries.length > 0 ? matchedEntries : tpList,
        rawMaterialName,
        rolls: isActiveMode ? rolls : periodRolls,
        targetQuantity: target,
        cutQtyYards: scaledCutQtyYards,
        cutQty: scaledCutQtyYards,
        totalCutQtyYards: scaledTotalCutQtyYards,
        completedQty: scaledFinishedQty,
        finishedQty: scaledFinishedQty,
        washedQty: scaledWashedQty,
        sentToWashQty: scaledSentToWashQty,
        washReadyQty: scaledWashReadyQty,
        cumulativeWashReadyQty: scaledCumulativeWashReadyQty,
        pendingAtWash: scaledPendingAtWash,
        remainingAtCutting: scaleInt(remainingAtCutting),
        remainingAtSewingLine: scaleInt(remainingAtSewingLine),
        remainingAtWash: scaleInt(remainingAtWash),
        remainingAtIroning: scaleInt(remainingAtIroning),
        remainingAtPacking: scaleInt(remainingAtPacking),
        isPartialWashSync,
        sewnQty: scaledSewnQty,
        lineSentQty: scaledLineIntakeQty,
        sentToLineQty: scaledLineIntakeQty,
        lineIntakeQty: scaledLineIntakeQty,
        totalLineIntakeQty: scaledAuthoritativeLineSent,
        remainingToSew: scaledRemainingToSew,
        receivedForFinishingQty: scaleInt(periodReceivedForFinishingQty),
        syncedToStockQty: scaledSyncedToStockQty,
        pendingSyncQty: scaledPendingSyncQty,
        periodSewnQty: scaleInt(batchPeriodSewn),
        periodLineSentQty: scaleInt(batchPeriodIntake),
        periodWashDispatchQty: scaleInt(batchPeriodWashDispatch),
        hasCutInRange,
        hasLineInRange,
        hasWashInRange,
        hasFinishInRange,
        hasCompletedInRange,
        inSewingWip: scaledLineWipQty,
        lineWipQty: scaledLineWipQty,
        ironedAndPacked: scaledFinishedQty,
        isStockSynced: batch.isStockSynced,
        stockSyncedAt: batch.stockSyncedAt ? batch.stockSyncedAt.toISOString() : null,
        stockSyncedByRole: batch.stockSyncedByRole,
        totalCutUnits: scaledCutQtyYards,
        totalFinishedUnits: scaledFinishedQty,
        wipUnits: scaleInt(batchWip),
        cutLogsCount: batch.cutLogs?.length || 0,
        finishLogsCount: batch.finishLogs?.length || 0,
        lastCutDate: batch.cutLogs && batch.cutLogs[0] ? batch.cutLogs[0].cutDate.toISOString() : null,
        lastFinishDate: batch.finishLogs && batch.finishLogs[0] ? batch.finishLogs[0].finishDate.toISOString() : null,
        materialCost: Math.round(scaleVal(batchCost) * 100) / 100,
        productionDate: batch.productionDate.toISOString(),
        status: batch.status || 'CUTTING',
        notes: batch.notes,
        reason: batch.reason,
        materialUsages: batch.materialUsages,
        cutLogs: batch.cutLogs,
        finishLogs: batch.finishLogs,
        activityLogs: batch.activityLogs,
      };
    });

    // Apply stage, viewMode, and optional size filtering:
    // - 'active' (Current WIP Mode): includes EVERY batch with >= 1 piece remaining at the selected stage
    //   (even if part of the batch moved to the next stage or was partially synced to sellable stock).
    // - 'all' (Historical Stage-Activity Audit Mode): includes batches with activity inside [startDate, endDate].
    const normSizeFilter = sizeFilter && sizeFilter.toUpperCase() !== 'ALL' ? sizeFilter.trim().toLowerCase() : '';
    const rowMatchesSizeFilter = (r: any): boolean => {
      if (!normSizeFilter) return true;
      const tps = Array.isArray(r.targetProducts) ? r.targetProducts : [];
      for (const tp of tps) {
        if (tp?.sizeBreakdown && Object.keys(tp.sizeBreakdown).some((s) => s.toLowerCase() === normSizeFilter)) {
          return true;
        }
      }
      if (r.variant && String(r.variant).toLowerCase().includes(normSizeFilter)) return true;
      return false;
    };

    const filteredTableItems = (() => {
      const norm = String(stageFilter || 'ALL STAGES').toUpperCase();
      return tableItems.filter((r) => {
        if (!rowMatchesSizeFilter(r)) return false;
        const st = String(r.status || '').toUpperCase();
        const isSynced = Boolean(r.isStockSynced);

        if (normalizedViewMode === 'active') {
          if (norm === 'ALL' || norm === 'ALL STAGES') {
            return (
              r.remainingAtCutting >= 1 ||
              r.remainingAtSewingLine >= 1 ||
              r.remainingAtWash >= 1 ||
              r.remainingAtIroning >= 1 ||
              r.remainingAtPacking >= 1
            );
          }
          if (norm === 'CUTTING') {
            return r.remainingAtCutting >= 1;
          }
          if (norm === 'SEWING LINE' || norm === 'SEWING' || norm === 'LINE') {
            return r.remainingAtSewingLine >= 1;
          }
          if (norm === 'SEWING_SEWN') {
            return r.sewnQty > 0 && !isSynced && st !== 'COMPLETED' && st !== 'CANCELLED';
          }
          if (norm === 'SEWING_WASH_READY') {
            return r.cumulativeWashReadyQty >= 1;
          }
          if (norm === 'WASHING' || norm === 'WASH') {
            return r.remainingAtWash >= 1;
          }
          if (norm === 'IRONING') {
            return r.remainingAtIroning >= 1;
          }
          if (norm === 'FINISHING / PACKING' || norm === 'FINISHING' || norm === 'PACKING') {
            return r.remainingAtIroning >= 1 || r.remainingAtPacking >= 1;
          }
          if (norm === 'IN STOCK / COMPLETED' || norm === 'COMPLETED' || norm === 'IN STOCK') {
            return r.hasCompletedInRange && (isSynced || st === 'COMPLETED');
          }
          return (
            r.remainingAtCutting >= 1 ||
            r.remainingAtSewingLine >= 1 ||
            r.remainingAtWash >= 1 ||
            r.remainingAtIroning >= 1 ||
            r.remainingAtPacking >= 1
          );
        }

        // Historical Stage-Activity Audit Mode ('all') — strict in-range stage activity
        if (!stageFilter || norm === 'ALL' || norm === 'ALL STAGES') {
          return r.hasCutInRange || r.hasLineInRange || r.hasWashInRange || r.hasFinishInRange || r.hasCompletedInRange;
        }
        if (norm === 'CUTTING') {
          return r.hasCutInRange;
        }
        if (norm === 'SEWING LINE' || norm === 'SEWING' || norm === 'LINE') {
          return r.hasLineInRange;
        }
        if (norm === 'SEWING_SEWN') {
          return r.hasLineInRange && r.sewnQty > 0;
        }
        if (norm === 'SEWING_WASH_READY') {
          return r.washReadyQty > 0;
        }
        if (norm === 'WASHING' || norm === 'WASH') {
          return r.hasWashInRange;
        }
        if (norm === 'IRONING') {
          return r.hasFinishInRange || r.remainingAtIroning >= 1;
        }
        if (norm === 'FINISHING / PACKING' || norm === 'FINISHING' || norm === 'PACKING') {
          return r.hasFinishInRange;
        }
        if (norm === 'IN STOCK / COMPLETED' || norm === 'COMPLETED' || norm === 'IN STOCK') {
          return r.hasCompletedInRange;
        }
        return true;
      });
    })();

    // 5. Compute true funnel totals strictly from filteredTableItems
    // Guarantees 100% parity between top KPI cards, table TOTAL footer row, CSV, PDF, and section floor pages.
    const finalTotalCut = Math.round(filteredTableItems.reduce((s, r) => s + Number(r.cutQtyYards || 0), 0) * 100) / 100;
    const finalTotalLineIntake = Math.round(filteredTableItems.reduce((s, r) => s + Number(r.lineIntakeQty || 0), 0) * 100) / 100;
    const finalTotalSewn = Math.round(filteredTableItems.reduce((s, r) => s + Number(r.sewnQty || 0), 0) * 100) / 100;
    const finalTotalWashDispatch = Math.round(filteredTableItems.reduce((s, r) => s + Number(r.sentToWashQty || 0), 0) * 100) / 100;
    const finalPendingAtWash = Math.round(
      filteredTableItems.reduce((s, r) => s + Number(r.remainingAtWash ?? r.pendingAtWash ?? 0), 0) * 100
    ) / 100;
    const finalWashedTotal = Math.round(
      filteredTableItems.reduce((s, r) => s + Number(r.washedQty || 0), 0) * 100
    ) / 100;
    const finalInWash =
      normalizedViewMode === 'active'
        ? finalPendingAtWash
        : Math.round(
            filteredTableItems.reduce(
              (s, r) => s + Math.max(Number(r.sentToWashQty || 0), Number(r.washedQty || 0)),
              0
            ) * 100
          ) / 100;
    const finalIronedPacked = Math.round(filteredTableItems.reduce((s, r) => s + Number(r.finishedQty || 0), 0) * 100) / 100;
    const finalInSewingWip = Math.round(filteredTableItems.reduce((s, r) => s + Number(r.lineWipQty || 0), 0) * 100) / 100;
    const finalWashReadyOnLine = Math.round(
      filteredTableItems.reduce(
        (s, r) => (Number(r.lineWipQty || 0) > 0 ? s + Number(r.cumulativeWashReadyQty || 0) : s),
        0
      ) * 100
    ) / 100;
    const finalUnsewnOnLine = Math.max(0, Math.round((finalInSewingWip - finalWashReadyOnLine) * 100) / 100);
    const finalWashReadyTotal = Math.round(filteredTableItems.reduce((s, r) => s + Number(r.washReadyQty || 0), 0) * 100) / 100;
    const finalFullyFinishedSynced = Math.round(filteredTableItems.reduce((s, r) => s + Number(r.syncedToStockQty || 0), 0) * 100) / 100;
    totalBatches = filteredTableItems.length;

    // 5b. Build Daily Trends strictly from filteredTableItems so chart honors viewMode ('active' vs 'all') and stageFilter 1-to-1
    const dateTrendsMap: Record<string, { date: string; cutQty: number; sewnQty: number; washedQty: number; finishedQty: number; batchesCount: number }> = {};
    const getOrInitTrend = (dStr: string) => {
      if (!dateTrendsMap[dStr]) {
        dateTrendsMap[dStr] = { date: dStr, cutQty: 0, sewnQty: 0, washedQty: 0, finishedQty: 0, batchesCount: 0 };
      }
      return dateTrendsMap[dStr];
    };

    filteredTableItems.forEach((row) => {
      if (isInRange(row.productionDate)) {
        const pDate = new Date(row.productionDate).toISOString().split('T')[0];
        getOrInitTrend(pDate).batchesCount++;
      }

      const cutLogs: any[] = Array.isArray(row.cutLogs) ? row.cutLogs : [];
      cutLogs.forEach((cl) => {
        if (isInRange(cl.cutDate)) {
          const dStr = new Date(cl.cutDate).toISOString().split('T')[0];
          getOrInitTrend(dStr).cutQty += Number(cl.quantityCut) || 0;
        }
      });

      const actLogs: any[] = Array.isArray(row.activityLogs) ? row.activityLogs : [];
      actLogs.forEach((al) => {
        if (!isInRange(al.timestamp)) return;
        const dStr = new Date(al.timestamp).toISOString().split('T')[0];
        const act = String(al.action || '').toUpperCase();
        if (act === 'SEWN' || act === 'LOG_SEWN' || (al.stage === 'LINE' && act.includes('SEWN'))) {
          getOrInitTrend(dStr).sewnQty += Number(al.quantity) || 0;
        }
        if (al.stage === 'WASHING' || act.includes('WASH')) {
          getOrInitTrend(dStr).washedQty += Number(al.quantity) || 0;
        }
      });

      const finLogs: any[] = Array.isArray(row.finishLogs) ? row.finishLogs : [];
      finLogs.forEach((fl) => {
        if (isInRange(fl.finishDate)) {
          const dStr = new Date(fl.finishDate).toISOString().split('T')[0];
          getOrInitTrend(dStr).finishedQty += Number(fl.quantityFinished) || 0;
        }
      });
    });

    if (isFinishingStage) {
      // Populate 4. Finished / Packed trends strictly from scopedFinishingLogs grouped by Colombo YYYY-MM-DD
      Object.keys(dateTrendsMap).forEach((k) => delete dateTrendsMap[k]);
      scopedFinishingLogs.forEach((fl) => {
        const { dateDisplay } = formatColomboDateAndTime(fl.date);
        getOrInitTrend(dateDisplay).finishedQty += Number(fl.quantity) || 0;
      });
    } else if (isAllStages || normalizedViewMode === 'all') {
      scopedFinishingLogs.forEach((fl) => {
        const { dateDisplay } = formatColomboDateAndTime(fl.date);
        getOrInitTrend(dateDisplay).finishedQty += Number(fl.quantity) || 0;
      });
    }

    const dailyTrends = Object.values(dateTrendsMap).sort((a, b) => b.date.localeCompare(a.date));

    // Scope dailySewnReport items by productId when a specific product is selected
    const scopedSewnItems = productId
      ? (dailySewnReport.items || []).filter((item: any) => Number(item?.productId || 0) === productId)
      : dailySewnReport.items || [];
    const scopedSewnSummary = productId
      ? {
          ...dailySewnReport.summary,
          totalSewnQty: scopedSewnItems.reduce((s: number, i: any) => s + Number(i.sewnQty ?? i.quantity ?? 0), 0),
          totalEntries: scopedSewnItems.length,
        }
      : dailySewnReport.summary;

    // 5c. Build 5-Stage Sequential Pipeline Journey (`stageJourney`) for selected product (or all products)
    const formatDateRangeText = (dates: Array<string | Date | null | undefined>): string => {
      const ymds = dates
        .map((d) => (d ? formatColomboYMD(d) : ''))
        .filter(Boolean)
        .sort();
      if (ymds.length === 0) return 'No activity';
      const first = ymds[0];
      const last = ymds[ymds.length - 1];
      return first === last ? first : `${first} → ${last}`;
    };

    const cutBatches = filteredTableItems.filter(
      (r) => Number(r.cutQtyYards || 0) > 0 || Number(r.remainingAtCutting || 0) > 0 || r.hasCutInRange
    );
    const sewingBatches = filteredTableItems.filter(
      (r) => Number(r.lineIntakeQty || 0) > 0 || Number(r.sewnQty || 0) > 0 || Number(r.remainingAtSewingLine || 0) > 0 || r.hasLineInRange
    );
    const washBatches = filteredTableItems.filter(
      (r) => Number(r.sentToWashQty || 0) > 0 || Number(r.washedQty || 0) > 0 || Number(r.remainingAtWash || 0) > 0 || r.hasWashInRange
    );
    const ironLogs = finishingItems.filter((f) => f.actionType === 'IRON');
    const packLogs = finishingItems.filter((f) => f.actionType === 'PACK');

    const cuttingWipPcs =
      normalizedViewMode === 'active'
        ? filteredTableItems.reduce((s, r) => s + Number(r.remainingAtCutting || 0), 0)
        : filteredTableItems
            .filter((r) => String(r.status || '').toUpperCase() === 'CUTTING' && !r.isStockSynced)
            .reduce((s, r) => s + Number(r.targetQuantity || 0), 0);
    const washWipPcs = finalPendingAtWash;
    const ironingOutput = totalIronedQty > 0 ? totalIronedQty : finalIronedPacked;
    const ironingWip =
      normalizedViewMode === 'active'
        ? filteredTableItems.reduce((s, r) => s + Number(r.remainingAtIroning || 0), 0)
        : Math.max(0, finalInWash - ironingOutput);
    const packingOutput = totalPackedQty > 0 ? totalPackedQty : finalFullyFinishedSynced;
    const packingWip =
      normalizedViewMode === 'active'
        ? filteredTableItems.reduce((s, r) => s + Number(r.remainingAtPacking || 0), 0)
        : Math.max(0, ironingOutput - packingOutput);

    const stageJourney = [
      {
        stageKey: 'CUTTING' as const,
        label: 'Cutting',
        batchCount: cutBatches.length,
        inputQty: finalTotalCut,
        outputQty: finalTotalCut,
        wipQty: cuttingWipPcs,
        unit: 'Yards' as const,
        completionPercent: finalTotalCut > 0 ? 100 : 0,
        dateRangeText: formatDateRangeText(cutBatches.map((b) => b.lastCutDate || b.productionDate)),
      },
      {
        stageKey: 'SEWING' as const,
        label: 'Sewing Line',
        batchCount: sewingBatches.length,
        inputQty: finalTotalLineIntake,
        outputQty: finalTotalSewn,
        wipQty: finalInSewingWip,
        unit: 'Pcs' as const,
        completionPercent:
          finalTotalLineIntake > 0
            ? Math.min(100, Math.round((finalTotalSewn / finalTotalLineIntake) * 1000) / 10)
            : 0,
        dateRangeText: formatDateRangeText(sewingBatches.map((b) => b.lineActivityDate || b.stageDate)),
      },
      {
        stageKey: 'WASH' as const,
        label: 'Wash',
        batchCount: washBatches.length,
        inputQty: finalTotalWashDispatch,
        outputQty: finalInWash,
        wipQty: washWipPcs,
        unit: 'Pcs' as const,
        completionPercent:
          finalTotalSewn > 0
            ? Math.min(100, Math.round((finalInWash / finalTotalSewn) * 1000) / 10)
            : finalInWash > 0
            ? 100
            : 0,
        dateRangeText: formatDateRangeText(washBatches.map((b) => b.washDate || b.stageDate)),
      },
      {
        stageKey: 'IRONING' as const,
        label: 'Ironing',
        batchCount: ironLogs.length > 0 ? ironLogs.length : filteredTableItems.filter((r) => Number(r.finishedQty || 0) > 0).length,
        inputQty: finalInWash,
        outputQty: ironingOutput,
        wipQty: ironingWip,
        unit: 'Pcs' as const,
        completionPercent:
          finalInWash > 0
            ? Math.min(100, Math.round((ironingOutput / finalInWash) * 1000) / 10)
            : ironingOutput > 0
            ? 100
            : 0,
        dateRangeText: formatDateRangeText(ironLogs.map((l) => l.dateDisplay || l.date)),
      },
      {
        stageKey: 'PACKING' as const,
        label: 'Packed / Finished',
        batchCount: packLogs.length > 0 ? packLogs.length : filteredTableItems.filter((r) => Boolean(r.isStockSynced)).length,
        inputQty: ironingOutput,
        outputQty: packingOutput,
        wipQty: packingWip,
        unit: 'Pcs' as const,
        completionPercent:
          ironingOutput > 0
            ? Math.min(100, Math.round((packingOutput / ironingOutput) * 1000) / 10)
            : packingOutput > 0
            ? 100
            : 0,
        dateRangeText: formatDateRangeText(packLogs.map((l) => l.dateDisplay || l.date)),
      },
    ];

    const selectedProductObj = productId ? prodMetaMap.get(productId) : undefined;
    const selectedProductName = selectedProductObj
      ? selectedProductObj.name
      : productId
      ? catalogById.get(productId)?.name || `Product #${productId}`
      : 'All Products';

    // Authoritative KPI Card #5 (IRONED & PACKED) uses finishing_logs for ALL STAGES and FINISHING / PACKING,
    // and 0 for strictly upstream-only stages (CUTTING, SEWING LINE, WASHING).
    const effectiveIronedPacked =
      isFinishingStage || isAllStages
        ? totalFinishingOutput
        : isUpstreamOnlyStage
        ? 0
        : finalIronedPacked;
    const effectiveTotalIronedQty = isFinishingStage || isAllStages ? totalIronedQty : 0;
    const effectiveTotalPackedQty = isFinishingStage || isAllStages ? totalPackedQty : 0;
    const effectiveTotalBatches = isFinishingStage ? finishingRecordCount : totalBatches;

    const normalizedStageUpper = (stageFilter || '').trim().toUpperCase();
    const isSewnStage = normalizedStageUpper === 'SEWING_SEWN';

    return {
      module: 'production',
      stageFilter: stageFilter || 'ALL STAGES',
      viewMode: normalizedViewMode,
      productId: productId ?? null,
      selectedProductName,
      productsList,
      stageJourney,
      dateFilter,
      finishingSummary: {
        totalIronedQty,
        totalPackedQty,
        totalFinishingOutput,
        recordCount: finishingRecordCount,
      },
      finishingItems,
      sewnLogSummary: scopedSewnSummary,
      sewnLogItems: scopedSewnItems,
      summary: {
        totalBatches: effectiveTotalBatches,
        targetQuantity,
        selectedProductName,
        completedQuantity: effectiveIronedPacked,
        totalMaterialCost: Math.round(totalMaterialCost * 100) / 100,
        // 6-Stage Production Funnel Metrics
        totalCutQtyYards: finalTotalCut,
        totalCutPieces: finalTotalCut,
        totalLineIntake: finalTotalLineIntake,
        inSewingWip: finalInSewingWip,
        washReadyOnLine: finalWashReadyOnLine,
        unsewnOnLine: finalUnsewnOnLine,
        totalWashReady: finalWashReadyTotal,
        totalSewnOutput: finalTotalSewn,
        totalForwardedToWash: finalTotalWashDispatch,
        inWashTotal: finalInWash,
        pendingAtWashTotal: finalPendingAtWash,
        washedTotal: finalWashedTotal,
        washBatchCount: washBatches.length,
        ironedAndPacked: effectiveIronedPacked,
        totalIronedQty: effectiveTotalIronedQty,
        totalPackedQty: effectiveTotalPackedQty,
        finishingRecordCount,
        fullyFinishedSynced: finalFullyFinishedSynced,
        // Legacy/backward compatibility keys
        totalMaterialsCut: finalTotalCut,
        totalGarmentsFinished: effectiveIronedPacked,
        pendingStockSync,
        syncedToInventory: finalFullyFinishedSynced,
        currentWip: finalInSewingWip,
        dailyTrends,
      },
      tableItems: isFinishingStage
        ? finishingItems
        : isSewnStage
          ? scopedSewnItems
          : filteredTableItems,
    };
  }

  /**
   * 7. SUPPLIERS & GRN (GOODS RECEIVED NOTES) REPORT
   * Inward stock purchases, supplier payment records, and outstanding payables ledger.
   */
  async getSuppliersReport(dateFilter: DateFilterResult) {
    const { startDate, endDate } = dateFilter;

    const suppliers = await prisma.rawMaterialShop.findMany({
      where: {
        isActive: true,
        OR: [
          { createdAt: { gte: startDate, lte: endDate } },
          { updatedAt: { gte: startDate, lte: endDate } },
          {
            purchases: {
              some: {
                OR: [
                  { purchaseDate: { gte: startDate, lte: endDate } },
                  { createdAt: { gte: startDate, lte: endDate } },
                ],
              },
            },
          },
        ],
      },
      include: {
        purchases: {
          where: {
            OR: [
              { purchaseDate: { gte: startDate, lte: endDate } },
              { createdAt: { gte: startDate, lte: endDate } },
            ],
          },
        },
      },
      orderBy: { name: 'asc' },
    });

    // Also get recent purchases for the breakdown
    const recentPurchases = await prisma.buyRawMaterial.findMany({
      where: {
        OR: [
          { purchaseDate: { gte: startDate, lte: endDate } },
          { createdAt: { gte: startDate, lte: endDate } },
        ],
      },
      include: {
        shop: { select: { id: true, name: true, phone: true } },
      },
      orderBy: { purchaseDate: 'desc' },
      take: 100,
    });

    let totalSuppliers = suppliers.length;
    let totalPurchases = 0;
    let totalPaid = 0;
    let totalOutstandingPayables = 0;

    const tableItems = suppliers.map((sup) => {
      let supPurchases = 0;
      let supPaid = 0;

      sup.purchases.forEach((p) => {
        supPurchases += Number(p.totalAmount || 0);
        supPaid += Number(p.paidAmount || 0);
      });

      totalPurchases += supPurchases;
      totalPaid += supPaid;
      const creditBal = Number(sup.creditBalance || 0);
      totalOutstandingPayables += creditBal;

      return {
        supplierId: sup.id,
        supplierName: sup.name,
        contactPerson: sup.contactPerson || '-',
        phone: sup.phone || '-',
        grnCount: sup.purchases.length,
        totalPurchases: Math.round(supPurchases * 100) / 100,
        totalPaid: Math.round(supPaid * 100) / 100,
        outstandingBalance: Math.round(creditBal * 100) / 100,
      };
    });

    const recentPurchaseLogs = recentPurchases.map((p) => {
      const tot = Number(p.totalAmount || 0);
      const paid = Number(p.paidAmount || 0);
      return {
        id: p.id,
        grnNo: p.invoiceNumber || `GRN-${String(p.id).padStart(4, '0')}`,
        supplierName: p.shop?.name || 'Unknown Supplier',
        date: p.purchaseDate.toISOString(),
        totalAmount: tot,
        paidAmount: paid,
        balanceDue: Math.max(0, tot - paid),
        paymentStatus: p.paymentStatus,
      };
    });

    return {
      module: 'suppliers',
      dateFilter,
      summary: {
        totalSuppliers,
        totalPurchases: Math.round(totalPurchases * 100) / 100,
        totalPaid: Math.round(totalPaid * 100) / 100,
        totalOutstandingPayables: Math.round(totalOutstandingPayables * 100) / 100,
        grnCount: recentPurchases.length,
      },
      tableItems,
      recentPurchaseLogs,
    };
  }

  /**
   * 8. AUDIT & INVOICE EDITS REPORT
   * Modifications audit trail, cashier revision frequency, and financial reconciliations.
   */
  async getAuditReport(dateFilter: DateFilterResult) {
    const { startDate, endDate } = dateFilter;

    // Fetch invoices within the window (filtering revisions by updatedAt with fallback to createdAt)
    const orders = await prisma.order.findMany({
      where: {
        OR: [
          { updatedAt: { gte: startDate, lte: endDate } },
          { createdAt: { gte: startDate, lte: endDate } },
        ],
      },
      include: {
        user: { select: { id: true, name: true, role: true } },
        customer: { select: { id: true, name: true, phone: true } },
      },
      orderBy: { updatedAt: 'desc' },
    });

    let totalInvoicesInPeriod = orders.length;
    let modifiedInvoicesCount = 0;
    const cashierEditsMap: Record<string, number> = {};

    const tableItems = orders
      .filter((order) => {
        // Condition for modified invoice:
        // updatedAt differs from createdAt by > 30 seconds, or notes indicate history
        const diffSeconds = Math.abs(order.updatedAt.getTime() - order.createdAt.getTime()) / 1000;
        const parsed = parseOrderStructuredNotes(order.notes);
        const hasReturns = parsed.returns.length > 0;
        const isModified = diffSeconds > 30 || hasReturns;
        return isModified;
      })
      .map((order) => {
        modifiedInvoicesCount += 1;
        const cashierName = order.user?.name || 'Cashier Terminal';
        cashierEditsMap[cashierName] = (cashierEditsMap[cashierName] || 0) + 1;

        const diffMinutes = Math.round(
          (Math.abs(order.updatedAt.getTime() - order.createdAt.getTime()) / (1000 * 60)) * 10
        ) / 10;

        const parsed = parseOrderStructuredNotes(order.notes);

        return {
          id: order.id,
          invoiceNumber: order.invoiceNumber || `INV${order.id}`,
          customerName: order.customer?.name || order.customerName || 'Walk-in Customer',
          cashier: cashierName,
          createdAt: order.createdAt.toISOString(),
          updatedAt: order.updatedAt.toISOString(),
          timeDeltaMinutes: diffMinutes,
          totalAmount: Number(order.totalAmount || 0),
          paidAmount: Number(order.paidAmount || 0),
          status: order.status,
          hasReturn: parsed.returns.length > 0,
          returnCount: parsed.returns.length,
          userNotes: parsed.userNotes || '-',
        };
      });

    const modificationRate =
      totalInvoicesInPeriod > 0
        ? Math.round((modifiedInvoicesCount / totalInvoicesInPeriod) * 1000) / 10
        : 0;

    const topCashierEntry = Object.entries(cashierEditsMap).sort((a, b) => b[1] - a[1])[0];
    const topCashierWithEdits = topCashierEntry ? `${topCashierEntry[0]} (${topCashierEntry[1]} revisions)` : 'None';

    return {
      module: 'audit',
      dateFilter,
      summary: {
        totalInvoicesInPeriod,
        modifiedInvoicesCount,
        modificationRate,
        topCashierWithEdits,
        cashierEditsBreakdown: cashierEditsMap,
      },
      tableItems,
    };
  }

  /**
   * 9. CHEQUE LEDGER & REALIZATION FORECAST REPORT
   * Consolidates multi-invoice cheque allocations into single physical cheque rows,
   * extracts party/description tags, supports scoped description/search filtering,
   * and computes realization KPIs & alerts strictly over the filtered physical cheques.
   */
  async getChequesReport(
    dateFilter: DateFilterResult,
    repUserId?: number,
    descriptionFilter?: string,
    searchFilter?: string,
    customerId?: number
  ) {
    const { startDate, endDate } = dateFilter;
    const validCustomerId =
      customerId && !isNaN(Number(customerId)) && Number(customerId) > 0
        ? Number(customerId)
        : undefined;

    // 1. Trigger automated reconciliation of matured post-dated cheques before compiling report
    try {
      await PaymentService.reconcileMaturedCheques(
        validCustomerId ? { customerId: validCustomerId } : undefined
      );
    } catch (err) {
      console.error('[ReportService.getChequesReport] Warning: reconcileMaturedCheques failed:', err);
    }

    // Fetch selected customer metadata when customerId filter is active
    const selectedCustomer = validCustomerId
      ? await prisma.customer.findUnique({
          where: { id: validCustomerId },
          select: {
            id: true,
            name: true,
            phone: true,
            address: true,
            city: true,
          },
        })
      : null;

    // Fetch all cheque payments linked to non-cancelled orders matching created/assigned rep & optional customer
    const repCondition = repUserId && !isNaN(Number(repUserId)) && Number(repUserId) > 0
      ? {
          OR: [
            { userId: Number(repUserId) },
            { customer: { repId: Number(repUserId) } },
          ],
        }
      : {};

    const whereClause: any = {
      method: 'CHEQUE',
      order: {
        status: { not: OrderStatus.CANCELLED },
        ...(validCustomerId ? { customerId: validCustomerId } : {}),
        ...repCondition,
      },
      // Strict Maturity Date (chequeDate) period filtering:
      // Selecting a period (e.g. "This Month") returns all cheques maturing in that window,
      // regardless of when the cheque was originally received.
      chequeDate: {
        gte: startDate,
        lte: endDate,
      },
    };

    const chequePayments = await prisma.orderPayment.findMany({
      where: whereClause,
      include: {
        order: {
          select: {
            id: true,
            invoiceNumber: true,
            totalAmount: true,
            paidAmount: true,
            status: true,
            createdAt: true,
            notes: true,
            customerId: true,
            customerName: true,
            customerPhone: true,
            customer: {
              select: {
                id: true,
                name: true,
                phone: true,
              },
            },
          },
        },
        customerReceipt: {
          select: {
            id: true,
            receiptNumber: true,
          },
        },
      },
      orderBy: [
        { chequeDate: 'asc' },
        { createdAt: 'desc' },
      ],
    });

    const now = new Date();
    const todayEnd = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 23, 59, 59, 999);

    // 2. Consolidate split allocation rows into 1 record per physical cheque
    const consolidatedAll = consolidatePhysicalCheques(chequePayments, {
      maturedAsClearedBefore: todayEnd,
    });

    // 3. Extract deduplicated party/description tags before applying description/search filter
    const { descriptionTags, emptyDescriptionCount, emptyDescriptionAmount } =
      extractDescriptionTags(consolidatedAll);

    // 4. Apply optional description/party tag and free-text search filters
    const filteredItems = filterConsolidatedCheques(consolidatedAll, {
      description: descriptionFilter,
      search: searchFilter,
    });

    let totalChequesCount = 0;
    let totalPendingAmount = 0;
    let pendingCount = 0;
    let totalRealizedAmount = 0;
    let realizedCount = 0;
    let totalBouncedAmount = 0;
    let bounceCount = 0;

    let overdueCount = 0;
    let overdueAmount = 0;
    let dueThisWeekCount = 0;
    let dueThisWeekAmount = 0;
    let upcomingCount = 0;
    let upcomingAmount = 0;

    const realizedCheques: any[] = [];
    const pendingCheques: any[] = [];
    const bouncedCheques: any[] = [];
    const tableItems: any[] = [];

    for (const chequeEntry of filteredItems) {
      totalChequesCount += 1;
      const amt = Number(chequeEntry.amount) || 0;
      const isRealized = chequeEntry.status === 'CLEARED';
      const isBounced = chequeEntry.status === 'BOUNCED';
      const isPending = chequeEntry.status === 'PENDING';

      if (isPending) {
        if (chequeEntry.maturityAlert === 'OVERDUE') {
          overdueCount += 1;
          overdueAmount += amt;
        } else if (chequeEntry.maturityAlert === 'DUE_THIS_WEEK') {
          dueThisWeekCount += 1;
          dueThisWeekAmount += amt;
        } else {
          upcomingCount += 1;
          upcomingAmount += amt;
        }
        totalPendingAmount += amt;
        pendingCount += 1;
      } else if (isRealized) {
        totalRealizedAmount += amt;
        realizedCount += 1;
      } else if (isBounced) {
        totalBouncedAmount += amt;
        bounceCount += 1;
      }

      tableItems.push(chequeEntry);
      if (isRealized) {
        realizedCheques.push(chequeEntry);
      } else if (isBounced) {
        bouncedCheques.push(chequeEntry);
      } else {
        pendingCheques.push(chequeEntry);
      }
    }

    // Enforce strict Maturity Date Ascending (ASC) order (earliest/soonest date first, nulls last, id ASC tie-breaker)
    const sortChequesAsc = (a: any, b: any) => {
      const tA = a.chequeDate && a.chequeDate !== '-' ? new Date(a.chequeDate).getTime() : Infinity;
      const tB = b.chequeDate && b.chequeDate !== '-' ? new Date(b.chequeDate).getTime() : Infinity;
      const safeA = isNaN(tA) ? Infinity : tA;
      const safeB = isNaN(tB) ? Infinity : tB;
      if (safeA !== safeB) return safeA - safeB;
      return (Number(a.id) || 0) - (Number(b.id) || 0);
    };

    tableItems.sort(sortChequesAsc);
    realizedCheques.sort(sortChequesAsc);
    pendingCheques.sort(sortChequesAsc);
    bouncedCheques.sort(sortChequesAsc);

    return {
      module: 'cheques',
      dateFilter,
      selectedCustomer: selectedCustomer || null,
      filterDescription: descriptionFilter && descriptionFilter.toUpperCase() !== 'ALL' ? descriptionFilter.trim() : undefined,
      filterSearch: searchFilter?.trim() || undefined,
      descriptionTags,
      emptyDescriptionCount,
      emptyDescriptionAmount,
      summary: {
        totalChequesCount,
        totalPendingAmount: Math.round(totalPendingAmount * 100) / 100,
        pendingCount,
        totalRealizedAmount: Math.round(totalRealizedAmount * 100) / 100,
        realizedCount,
        totalBouncedAmount: Math.round(totalBouncedAmount * 100) / 100,
        bounceCount,
        overdueCount,
        overdueAmount: Math.round(overdueAmount * 100) / 100,
        dueThisWeekCount,
        dueThisWeekAmount: Math.round(dueThisWeekAmount * 100) / 100,
        upcomingCount,
        upcomingAmount: Math.round(upcomingAmount * 100) / 100,
      },
      realizedCheques,
      pendingCheques,
      bouncedCheques,
      returnedCheques: bouncedCheques,
      tableItems,
    };
  }

  /**
   * 10. EXPENSES & OPERATIONAL OUTFLOWS REPORT
   * Aggregates period operational expenses, 2-level category breakdown (Primary and Sub),
   * transaction count, and ledger items.
   */
  async getExpensesReport(dateFilter: DateFilterResult, categoryId?: number, subCategoryId?: number) {
    const { startDate, endDate } = dateFilter;
    const where: any = {
      date: { gte: startDate, lte: endDate },
    };

    let filterCategoryName: string | null = null;
    let filterSubCategoryName: string | null = null;

    if (categoryId && !isNaN(Number(categoryId)) && Number(categoryId) > 0) {
      where.categoryId = Number(categoryId);
      const cat = await prisma.expenseCategory.findUnique({
        where: { id: Number(categoryId) },
        select: { name: true },
      });
      if (cat) filterCategoryName = cat.name;
    }

    if (subCategoryId && !isNaN(Number(subCategoryId)) && Number(subCategoryId) > 0) {
      where.subCategoryId = Number(subCategoryId);
      const subCat = await prisma.expenseCategory.findUnique({
        where: { id: Number(subCategoryId) },
        select: { name: true },
      });
      if (subCat) filterSubCategoryName = subCat.name;
    }

    const expenses = await prisma.expense.findMany({
      where,
      orderBy: { date: 'desc' },
      include: {
        category: {
          select: { id: true, name: true },
        },
        subCategory: {
          select: { id: true, name: true },
        },
        createdBy: {
          select: { id: true, name: true, role: true },
        },
      },
    });

    const totalExpenses = expenses.reduce((sum, item) => sum + Number(item.amount || 0), 0);
    const transactionCount = expenses.length;
    const avgExpense = transactionCount > 0 ? Math.round((totalExpenses / transactionCount) * 100) / 100 : 0;

    // Primary Category Breakdown
    const categoryMap: Record<string, { count: number; total: number; name: string }> = {};
    // Sub-Category Breakdown
    const subCategoryMap: Record<string, { count: number; total: number; name: string; parentName: string }> = {};

    for (const exp of expenses) {
      const catName = exp.category?.name || 'Uncategorized';
      if (!categoryMap[catName]) {
        categoryMap[catName] = { count: 0, total: 0, name: catName };
      }
      categoryMap[catName].count += 1;
      categoryMap[catName].total += Number(exp.amount || 0);

      const subName = exp.subCategory?.name;
      if (subName) {
        const subKey = `${catName} › ${subName}`;
        if (!subCategoryMap[subKey]) {
          subCategoryMap[subKey] = { count: 0, total: 0, name: subName, parentName: catName };
        }
        subCategoryMap[subKey].count += 1;
        subCategoryMap[subKey].total += Number(exp.amount || 0);
      }
    }

    const categoryBreakdown = Object.values(categoryMap).sort((a, b) => b.total - a.total);
    const subCategoryBreakdown = Object.values(subCategoryMap).sort((a, b) => b.total - a.total);
    const topCategory = categoryBreakdown[0]?.name || 'N/A';

    const tableItems = expenses.map((exp) => ({
      id: exp.id,
      code: exp.code,
      date: exp.date.toISOString(),
      categoryId: exp.categoryId,
      categoryName: exp.category?.name || '-',
      subCategoryId: exp.subCategoryId || null,
      subCategoryName: exp.subCategory?.name || '-',
      description: exp.description || '',
      amount: Math.round(Number(exp.amount || 0) * 100) / 100,
      createdByName: exp.createdBy?.name || 'Staff',
      createdByRole: exp.createdBy?.role || 'STAFF',
      createdAt: exp.createdAt.toISOString(),
    }));

    return {
      module: 'expenses' as const,
      dateFilter,
      filterCategoryName,
      filterSubCategoryName,
      summary: {
        totalExpenses: Math.round(totalExpenses * 100) / 100,
        transactionCount,
        avgExpense,
        categoryCount: categoryBreakdown.length,
        subCategoryCount: subCategoryBreakdown.length,
        topCategory,
        categoryBreakdown,
        subCategoryBreakdown,
      },
      tableItems,
    };
  }

  /**
   * Master Consolidated Audit Compiler:
   * Aggregates all domain modules (Sales, Returns, Inventory, Products, Materials, Production, GRN, Audit Edits, Expenses)
   * into a single unified analytical report payload with master executive summary.
   */
  async getConsolidatedReportData(dateFilter: DateFilterResult) {
    const [sales, returns, inventory, products, materials, production, suppliers, audit, expenses] = await Promise.all([
      this.getSalesReport(dateFilter),
      this.getReturnsReport(dateFilter),
      this.getInventoryReport(dateFilter),
      this.getProductsReport(dateFilter),
      this.getMaterialsReport(dateFilter),
      this.getProductionReport(dateFilter),
      this.getSuppliersReport(dateFilter),
      this.getAuditReport(dateFilter),
      this.getExpensesReport(dateFilter),
    ]);

    const masterSummary = {
      grossRevenue: sales.summary?.grossRevenue || 0,
      netSales: sales.summary?.netSales || 0,
      totalPaid: sales.summary?.totalPaid || 0,
      totalDue: sales.summary?.totalDue || 0,
      totalReturnValue: returns.summary?.totalReturnValue || 0,
      totalItemsReturned: returns.summary?.totalItemsReturned || 0,
      totalSkus: inventory.summary?.totalSkus || 0,
      totalStockUnits: inventory.summary?.totalStockUnits || 0,
      inventoryCostValuation: inventory.summary?.totalCostValuation || 0,
      inventoryRetailValuation: inventory.summary?.totalRetailValuation || 0,
      materialsValuation: materials.summary?.totalValuation || 0,
      supplierPurchases: suppliers.summary?.totalPurchases || 0,
      supplierDebt: suppliers.summary?.totalOutstandingPayables || 0,
      productionCompletedQty: production.summary?.completedQuantity || 0,
      productionCutYards: production.summary?.totalCutQtyYards || 0,
      auditedInvoices: audit.summary?.totalInvoicesInPeriod || 0,
      modifiedInvoices: audit.summary?.modifiedInvoicesCount || 0,

      // Core Financial Engine Standards (Permanent Invariants: Sales - COGS = GP | GP - Overheads = NP)
      totalProductionCost: production.summary?.totalMaterialCost || sales.summary?.totalProductionCost || 0,
      costOfGoodsSold: sales.summary?.totalCostOfGoodsSold || 0,
      grossProfit: sales.summary?.grossProfit || 0,
      grossProfitMargin: sales.summary?.grossProfitMargin || 0,
      totalExpenses: expenses.summary?.totalExpenses || sales.summary?.totalExpenses || 0,
      netProfit: sales.summary?.netProfit ?? Math.round(((sales.summary?.grossProfit || 0) - (expenses.summary?.totalExpenses || 0)) * 100) / 100,
      netProfitMargin: sales.summary?.netProfitMargin || 0,
      grnExpenses: suppliers.summary?.totalPurchases || sales.summary?.totalGrnExpenses || 0,
      grnLiabilities: suppliers.summary?.totalOutstandingPayables || sales.summary?.totalGrnLiabilities || 0,
      appliedDiscounts: sales.summary?.totalDiscount || 0,
      customerCredits: sales.summary?.totalDue || 0,
      netOperationalRevenue: sales.summary?.netProfit || 0,
      netOperationalProfit: sales.summary?.netProfit || 0,
    };

    return {
      module: 'consolidated' as const,
      dateFilter,
      masterSummary,
      sections: {
        sales,
        returns,
        inventory,
        products,
        materials,
        production,
        suppliers,
        audit,
        expenses,
      },
    };
  }

  /**
   * 11. CUSTOMERS & DUE BALANCES REPORT
   * Authoritative live directory with reconciled outstanding dues, billing volume,
   * contact details, and server-side filtering/sorting.
   */
  async getCustomersReport(
    filters: {
      search?: string;
      customerType?: string;
      dueStatus?: string;
      repId?: number;
      sortBy?: string;
    } = {}
  ) {
    const normType = String(filters.customerType || 'ALL').toUpperCase();
    const normDueStatus = String(filters.dueStatus || 'ALL').toUpperCase();
    const normSort = String(filters.sortBy || 'due_desc').toLowerCase();
    const cleanSearch = String(filters.search || '').trim().toLowerCase();

    const customers = await prisma.customer.findMany({
      where: {
        isActive: true,
        ...(filters.repId ? { repId: Number(filters.repId) } : {}),
        ...(normType === 'WHOLESALE' || normType === 'RETAIL' ? { type: normType } : {}),
      },
      select: {
        id: true,
        name: true,
        type: true,
        phone: true,
        email: true,
        address: true,
        city: true,
        nic: true,
        creditLimit: true,
        outstandingBalance: true,
        createdAt: true,
        rep: {
          select: { id: true, name: true },
        },
        orders: {
          where: { status: { not: 'CANCELLED' } },
          select: {
            id: true,
            totalAmount: true,
            paidAmount: true,
            subtotal: true,
            discount: true,
            notes: true,
            isReturnBill: true,
            returnCreditApplied: true,
            paymentMethod: true,
            createdAt: true,
            payments: {
              select: {
                method: true,
                amount: true,
                chequeStatus: true,
              },
            },
          },
          orderBy: { createdAt: 'desc' },
        },
      },
    });

    // Reconcile live due balances consistently with CustomerService.getCustomers
    let mapped = customers.map((c) => {
      let positiveInvoiceDue = 0;
      let totalReturnCreditAppliedToOrders = 0;
      let totalCreditReturnBills = 0;
      let totalHealedDueDelta = 0;
      let totalBilled = 0;
      let unpaidInvoicesCount = 0;

      for (const o of c.orders) {
        const reconciled = computeReconciledOrderAmounts(o);
        if (reconciled.isReturnBill) {
          const method = String(o.paymentMethod || '').toUpperCase();
          if (method !== 'CASH') {
            totalCreditReturnBills += Math.abs(reconciled.effectiveTotal);
          }
        } else {
          if (reconciled.effectiveTotal > 0) {
            totalBilled += reconciled.effectiveTotal;
          }
          if (reconciled.effectiveDue > 0.01) {
            unpaidInvoicesCount += 1;
          }
          positiveInvoiceDue += reconciled.effectiveDue;
          totalHealedDueDelta += reconciled.healedDueDelta;
          for (const p of (o.payments || [])) {
            if (String(p.method || '').toUpperCase() === 'RETURN_CREDIT') {
              totalReturnCreditAppliedToOrders += Math.max(0, Number(p.amount) || 0);
            }
          }
        }
      }

      // Deduct any credit return bills that were not already applied via RETURN_CREDIT OrderPayment rows
      const unappliedReturnCredit = Math.max(0, round2(totalCreditReturnBills - totalReturnCreditAppliedToOrders));
      const reconciledDebt = Math.max(0, round2(positiveInvoiceDue - unappliedReturnCredit));
      const storedBal = round2(Number(c.outstandingBalance) || 0);
      const adjustedStoredBal = Math.max(0, round2(storedBal - totalHealedDueDelta));
      const liveDueBalance = round2(Math.max(adjustedStoredBal, reconciledDebt));

      totalBilled = round2(totalBilled);
      const totalInvoices = c.orders.length;

      const fullAddress = formatCustomerFullAddress(c.address, c.city);
      const lastOrderDate = c.orders.length > 0 ? c.orders[0].createdAt : null;

      return {
        id: c.id,
        name: c.name,
        type: c.type,
        phone: c.phone || '-',
        address: c.address || '',
        city: c.city || '',
        fullAddress,
        nic: c.nic || '',
        repName: c.rep?.name || '-',
        creditLimit: round2(Number(c.creditLimit) || 0),
        totalInvoices,
        unpaidInvoicesCount,
        totalBilled,
        outstandingBalance: liveDueBalance,
        lastOrderDate,
        createdAt: c.createdAt,
      };
    });

    // Apply dueStatus filter
    if (normDueStatus === 'WITH_DUE') {
      mapped = mapped.filter((c) => c.outstandingBalance > 0);
    } else if (normDueStatus === 'SETTLED') {
      mapped = mapped.filter((c) => c.outstandingBalance <= 0);
    }

    // Apply case-insensitive search filter across name, phone, address, city, nic
    if (cleanSearch) {
      mapped = mapped.filter((c) =>
        [c.name, c.phone, c.address, c.city, c.fullAddress, c.nic]
          .filter(Boolean)
          .some((field) => String(field).toLowerCase().includes(cleanSearch))
      );
    }

    // Sort according to sortBy preference (default: highest due first, then name ASC)
    mapped.sort((a, b) => {
      if (normSort === 'due_asc') {
        if (a.outstandingBalance !== b.outstandingBalance) {
          return a.outstandingBalance - b.outstandingBalance;
        }
        return a.name.localeCompare(b.name);
      }
      if (normSort === 'name_asc') {
        return a.name.localeCompare(b.name);
      }
      if (normSort === 'billed_desc') {
        if (b.totalBilled !== a.totalBilled) {
          return b.totalBilled - a.totalBilled;
        }
        return a.name.localeCompare(b.name);
      }
      // Default: 'due_desc'
      if (b.outstandingBalance !== a.outstandingBalance) {
        return b.outstandingBalance - a.outstandingBalance;
      }
      return a.name.localeCompare(b.name);
    });

    const summary = {
      totalCustomers: mapped.length,
      wholesaleCount: mapped.filter((c) => c.type === 'WHOLESALE').length,
      retailCount: mapped.filter((c) => c.type === 'RETAIL').length,
      customersWithDueCount: mapped.filter((c) => c.outstandingBalance > 0).length,
      settledCustomersCount: mapped.filter((c) => c.outstandingBalance <= 0).length,
      totalOutstandingDue: round2(mapped.reduce((sum, c) => sum + c.outstandingBalance, 0)),
      totalCreditLimit: round2(mapped.reduce((sum, c) => sum + c.creditLimit, 0)),
      totalBilledVolume: round2(mapped.reduce((sum, c) => sum + c.totalBilled, 0)),
    };

    return {
      module: 'customers' as const,
      filters: {
        search: filters.search || '',
        customerType: normType,
        dueStatus: normDueStatus,
        repId: filters.repId || null,
        sortBy: normSort,
      },
      summary,
      tableItems: mapped,
    };
  }

  /**
   * 12. MONTH-WISE INVOICE REPORT
   * Filterable by Month, Year, Town, Customer, and Sales Rep.
   * Uses unified return deduction and Asia/Colombo timezone normalization.
   */
  async getMonthlyInvoicesReport(params: {
    month?: number;
    year?: number;
    town?: string;
    customerId?: number;
    repUserId?: number;
  } = {}) {
    try {
      await PaymentService.reconcileMaturedCheques();
    } catch (err) {
      console.error('[ReportService.getMonthlyInvoicesReport] Warning: reconcileMaturedCheques failed:', err);
    }

    const dateFilter = resolveDateFilter({
      month: params.month,
      year: params.year,
    });
    const { startDate, endDate } = dateFilter;

    const whereClause: any = {
      createdAt: { gte: startDate, lte: endDate },
      status: { not: OrderStatus.CANCELLED },
    };

    if (params.customerId && !isNaN(Number(params.customerId)) && Number(params.customerId) > 0) {
      whereClause.customerId = Number(params.customerId);
    }

    if (params.repUserId && !isNaN(Number(params.repUserId)) && Number(params.repUserId) > 0) {
      const uId = Number(params.repUserId);
      whereClause.AND = [
        {
          OR: [
            { userId: uId },
            { customer: { is: { repId: uId } } },
          ],
        },
      ];
    }

    const orders = await prisma.order.findMany({
      where: whereClause,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      include: {
        customer: { select: { id: true, name: true, phone: true, address: true, city: true } },
        payments: { select: { id: true, method: true, amount: true } },
        user: { select: { id: true, name: true, role: true } },
      },
    });

    const cleanTown = (params.town || '').trim().toLowerCase();
    const townSet = new Set<string>();
    const customerMap = new Map<number, string>();

    let totalSubtotal = 0;
    let totalDiscount = 0;
    let totalReturns = 0;
    let grossBilledSales = 0;
    let totalPaid = 0;

    const tableItems: any[] = [];

    for (const order of orders) {
      const townLabel =
        (
          order.customer?.city?.trim() ||
          order.city?.trim() ||
          order.customer?.address?.trim() ||
          order.shippingAddress?.trim() ||
          ''
        ) || 'Unassigned';
      townSet.add(townLabel);
      if (order.customer?.id && order.customer?.name) {
        customerMap.set(order.customer.id, order.customer.name);
      }

      if (cleanTown && cleanTown !== 'all' && townLabel.toLowerCase() !== cleanTown) {
        continue;
      }

      const isReturnBill = Boolean(order.isReturnBill || Number(order.totalAmount || 0) < 0);
      const sub = Number(order.subtotal || order.totalAmount + (order.discount || 0));
      const disc = Number(order.discount || 0);
      const total = Number(order.totalAmount || 0);
      const rawPaid = Number(order.paidAmount || 0);
      const returnCreditOnOrder = (order.payments || [])
        .filter((p) => String(p.method || '').toUpperCase() === 'RETURN_CREDIT')
        .reduce((s, p) => s + Math.max(0, Number(p.amount) || 0), 0);
      const actualPaid = isReturnBill ? 0 : Math.max(0, round2(rawPaid - returnCreditOnOrder));
      const due = isReturnBill ? 0 : Math.max(0, round2(total - rawPaid));

      let orderReturns = isReturnBill ? Math.abs(total) : 0;
      if (!isReturnBill && order.notes && order.notes.includes('returns')) {
        const parsed = parseOrderStructuredNotes(order.notes);
        if (Array.isArray(parsed.returns)) {
          for (const ret of parsed.returns) {
            orderReturns += Number(ret.totalReturnRefund || 0);
          }
        }
      }

      if (isReturnBill) {
        totalReturns += Math.abs(total);
      } else {
        const parsed = parseOrderStructuredNotes(order.notes);
        const originalBilled = parsed.originalTotalAmount !== undefined ? Number(parsed.originalTotalAmount) : total;
        grossBilledSales += originalBilled;
        totalReturns += orderReturns;
      }

      totalSubtotal += sub;
      totalDiscount += disc;
      totalPaid += actualPaid;

      const repName = order.user?.name || '-';
      const userRole = order.user?.role || 'SYSTEM';

      tableItems.push({
        id: order.id,
        invoiceNumber: order.invoiceNumber || `INV${order.id}`,
        createdAt: order.createdAt.toISOString(),
        dateYmd: formatColomboYMD(order.createdAt),
        town: townLabel,
        customerId: order.customerId || order.customer?.id || null,
        customerName: order.customer?.name || order.customerName || 'Walk-in Customer',
        customerPhone: order.customer?.phone || order.customerPhone || '-',
        salesRep: repName,
        userRole,
        repRoleLabel: `${repName} (${userRole})`,
        isReturnBill,
        subtotal: round2(sub),
        discount: round2(disc),
        returnedAmount: round2(orderReturns),
        totalAmount: round2(total),
        paidAmount: actualPaid,
        dueAmount: due,
        paymentMethod: order.paymentMethod || (due > 0 ? 'CREDIT' : 'CASH'),
        status: order.status,
      });
    }

    const netSales = Math.max(0, round2(grossBilledSales - totalReturns));
    const finalPaid = round2(totalPaid);
    const totalDue = round2(tableItems.reduce((s, r) => s + Number(r.dueAmount || 0), 0));
    const priorCreditsApplied = round2(Math.max(0, (netSales - finalPaid) - totalDue));

    const availableTowns = Array.from(townSet).sort((a, b) => {
      if (a === 'Unassigned') return 1;
      if (b === 'Unassigned') return -1;
      return a.localeCompare(b, undefined, { sensitivity: 'base' });
    });

    const availableCustomers = Array.from(customerMap.entries())
      .map(([id, name]) => ({ id, name }))
      .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));

    return {
      module: 'monthly_invoices' as const,
      dateFilter: {
        ...dateFilter,
        startDateYmd: formatColomboYMD(startDate),
        endDateYmd: formatColomboYMD(endDate),
      },
      filters: {
        month: params.month,
        year: params.year,
        town: params.town || 'all',
        customerId: params.customerId || null,
        repUserId: params.repUserId || null,
      },
      availableTowns,
      availableCustomers,
      summary: {
        orderCount: tableItems.length,
        totalSubtotal: round2(totalSubtotal),
        totalDiscount: round2(totalDiscount),
        totalReturns: round2(totalReturns),
        netSales,
        totalPaid: finalPaid,
        priorCreditsApplied,
        totalDue,
      },
      tableItems,
    };
  }

  /**
   * Router Dispatcher: Delegates to domain-specific analytical aggregation service
   */
  async getReportData(
    module: ReportModule,
    filter: DateFilterResult,
    repUserId?: number,
    categoryId?: number,
    subCategoryId?: number,
    stageFilter?: string,
    viewMode?: string,
    productId?: number,
    sizeFilter?: string,
    descriptionFilter?: string,
    searchFilter?: string,
    customerId?: number
  ) {
    switch (module) {
      case 'sales':
        return this.getSalesReport(filter, repUserId);
      case 'returns':
        return this.getReturnsReport(filter);
      case 'inventory':
        return this.getInventoryReport(filter);
      case 'product-shops':
        return this.getProductShopDistributionReport({ dateFilter: filter });
      case 'products':
        return this.getProductsReport(filter);
      case 'materials':
        return this.getMaterialsReport(filter);
      case 'production':
        return this.getProductionReport(filter, stageFilter, viewMode, productId, sizeFilter);
      case 'suppliers':
        return this.getSuppliersReport(filter);
      case 'audit':
        return this.getAuditReport(filter);
      case 'cheques':
        return this.getChequesReport(filter, repUserId, descriptionFilter, searchFilter, customerId);
      case 'expenses':
        return this.getExpensesReport(filter, categoryId, subCategoryId);
      case 'customers':
        return this.getCustomersReport({ repId: repUserId });
      case 'monthly_invoices':
        return this.getMonthlyInvoicesReport({ repUserId });
      default:
        throw new HttpException(400, `Unsupported report domain module: ${module}`);
    }
  }
}

export const reportService = new ReportService();

/**
 * Automated Period Reconciliation Verifier:
 * Asserts 0.00 discrepancy across all 6 core accounting invariants for any Sales Report payload.
 */
export function verifySalesReconciliation(report: {
  summary: any;
  tableItems: any[];
  returnItems?: any[];
}): { ok: boolean; errors: string[] } {
  const s = report.summary || {};
  const salesRows = report.tableItems || [];
  const returnRows = report.returnItems || [];

  const sumNetAmt = round2(salesRows.reduce((acc, r) => acc + Number(r.totalAmount || 0), 0));
  const sumReturns = round2(returnRows.reduce((acc, r) => acc + Number(r.returnAmount || 0), 0));
  const sumPaid = round2(salesRows.reduce((acc, r) => acc + Number(r.paidAmount || 0), 0));
  const sumDue = round2(salesRows.reduce((acc, r) => acc + Number(r.dueAmount || 0), 0));
  const cogs = Number(s.cogs ?? s.totalCostOfGoodsSold ?? 0);
  const expenses = Number(s.totalExpenses ?? 0);

  const errors: string[] = [];
  if (Math.abs(Number(s.grossSales || 0) - sumNetAmt) >= 0.01) {
    errors.push(`grossSales (${s.grossSales}) !== sum(salesRows.netAmount) (${sumNetAmt})`);
  }
  if (Math.abs(Number(s.totalReturns || 0) - sumReturns) >= 0.01) {
    errors.push(`totalReturns (${s.totalReturns}) !== sum(returnRows.amount) (${sumReturns})`);
  }
  if (Math.abs(Number(s.netSales || 0) - Math.max(0, round2(Number(s.grossSales || 0) - Number(s.totalReturns || 0)))) >= 0.01) {
    errors.push(`netSales (${s.netSales}) !== grossSales - totalReturns`);
  }
  if (Math.abs(Number(s.totalPaid || 0) - sumPaid) >= 0.01) {
    errors.push(`totalPaid (${s.totalPaid}) !== sum(salesRows.paidAmount) (${sumPaid})`);
  }
  if (Math.abs(Number(s.totalDue || 0) - sumDue) >= 0.01) {
    errors.push(`totalDue (${s.totalDue}) !== sum(salesRows.dueAmount) (${sumDue})`);
  }
  if (Math.abs(Number(s.grossProfit || 0) - round2(Number(s.netSales || 0) - cogs)) >= 0.01) {
    errors.push(`grossProfit (${s.grossProfit}) !== netSales - cogs`);
  }
  if (Math.abs(Number(s.netProfit || 0) - round2(Number(s.grossProfit || 0) - expenses)) >= 0.01) {
    errors.push(`netProfit (${s.netProfit}) !== grossProfit - expenses`);
  }

  return { ok: errors.length === 0, errors };
}
