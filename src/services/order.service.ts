import { prisma } from '../lib/prisma.ts';
import { HttpException } from '../middleware/error.middleware.ts';
import { OrderSource, OrderStatus, ChequeStatus } from '@prisma/client';
import { InvoicePdfService } from './invoice-pdf.service.ts';
import { PaymentService } from './payment.service.ts';
import { broadcastLiveEvent } from '../gateways/sse.gateway.ts';
import { computeReconciledOrderAmounts } from '../utils/orderLedger.ts';
import { generateChequeGroupId, toColomboYMD } from '../utils/chequeConsolidator.ts';
import notificationService from './notification.service.ts';
import {
  parseSizeStockJson,
  serializeSizeStockJson,
  parseSizeBreakdownJson,
  serializeSizeBreakdownJson,
  sumSizeStocks,
  deductHybridSizeStock,
  applySizeStockRestoration,
  type SizeBreakdownMap,
} from '../utils/sizeMatrix.ts';

export interface ReturnedItemRecord {
  variantId: number;
  productId?: number;
  productName?: string;
  variantName?: string;
  sku?: string;
  returnQty: number;
  unitPrice: number;
  amount: number;
}

export interface ReturnRecord {
  returnId: string;
  returnDate: string; // ISO timestamp
  returnedItems: ReturnedItemRecord[];
  totalReturnRefund: number;
  reason: string;
  recordedBy: string;
  creditDueAdjustment?: number;
  cashRefundAmount?: number;
}

export interface ProcessReturnInput {
  returnedItems: {
    variantId: number;
    productId?: number;
    returnQty: number;
    unitPrice?: number;
    amount?: number;
  }[];
  reason?: string;
  recordedBy?: string;
}

/**
 * Universal helper to parse structured metadata stored within `Order.notes` JSON.
 * Preserves user text notes while extracting return logs, split payments, and cheques.
 */
export function parseOrderStructuredNotes(notes: any) {
  let userNotes = '';
  let splitPayments: any[] = [];
  let cheques: any[] = [];
  let itemVariants: any[] = [];
  let returns: ReturnRecord[] = [];
  let originalTotalAmount: number | undefined = undefined;
  let discountType: string | undefined = undefined;
  let discountInput: number | undefined = undefined;
  let discountRate: number | undefined = undefined;
  let itemDiscounts: any[] | undefined = undefined;
  let rawParsed: any = {};

  if (notes) {
    try {
      let current: any = notes;
      while (typeof current === 'string' && current.trim().startsWith('{')) {
        current = JSON.parse(current);
      }
      if (typeof current === 'object' && current !== null) {
        rawParsed = current;
        if (Array.isArray(current.splitPayments)) splitPayments = current.splitPayments;
        if (Array.isArray(current.cheques)) cheques = current.cheques;
        if (Array.isArray(current.itemVariants)) itemVariants = current.itemVariants;
        if (Array.isArray(current.returns)) returns = current.returns;
        if (typeof current.originalTotalAmount === 'number') originalTotalAmount = current.originalTotalAmount;
        if (typeof current.discountType === 'string') discountType = current.discountType;
        if (typeof current.discountInput === 'number' || (typeof current.discountInput === 'string' && current.discountInput !== '')) {
          discountInput = Number(current.discountInput);
        }
        if (typeof current.discountRate === 'number') discountRate = current.discountRate;
        if (Array.isArray(current.itemDiscounts)) itemDiscounts = current.itemDiscounts;
        userNotes = current.userNotes || '';
      } else {
        userNotes = String(current || '');
      }
    } catch {
      userNotes = typeof notes === 'string' && notes.trim().startsWith('{') ? '' : String(notes || '');
    }
  }

  return {
    rawParsed,
    userNotes,
    splitPayments,
    cheques,
    itemVariants,
    returns,
    originalTotalAmount,
    discountType,
    discountInput,
    discountRate,
    itemDiscounts,
  };
}

/**
 * Atomically deducts stock from a ProductVariant inside a Prisma transaction.
 * Strictly validates total stock (`variant.stock >= qty`) and per-size / hybrid
 * availability (`deductHybridSizeStock`) before updating `ProductVariant`.
 */
async function deductVariantStockTx(
  tx: any,
  variant: { id: number; stock: number; size?: string | null; color?: string | null; sizeStockJson?: string | null; product?: { name: string } },
  qty: number,
  sizeBreakdownRaw?: string | SizeBreakdownMap | null
) {
  if (variant.stock < qty) {
    throw new HttpException(
      400,
      `Insufficient stock for "${variant.product?.name || 'Product'}" (${variant.size || 'N/A'}/${variant.color || 'N/A'}). Available: ${variant.stock}, Requested: ${qty}`
    );
  }

  const sizeEntries = parseSizeStockJson(variant.sizeStockJson);
  if (sizeEntries.length > 0) {
    const breakdownMap = parseSizeBreakdownJson(sizeBreakdownRaw);
    let result;
    try {
      result = deductHybridSizeStock(variant.stock, sizeEntries, breakdownMap, qty);
    } catch (err: any) {
      throw new HttpException(400, err?.message || `Insufficient size stock for "${variant.product?.name || 'Product'}"`);
    }
    await tx.productVariant.update({
      where: { id: variant.id },
      data: {
        stock: result.newTotalStock,
        sizeStockJson: serializeSizeStockJson(result.updatedEntries),
      },
    });
    return;
  }

  await tx.productVariant.update({
    where: { id: variant.id },
    data: { stock: { decrement: qty } },
  });
}

/**
 * Atomically restores stock back to a ProductVariant inside a Prisma transaction.
 * Syncs `sizeStockJson` and `ProductVariant.stock` when size-wise stock is configured.
 */
async function restoreVariantStockTx(
  tx: any,
  variantId: number,
  qty: number,
  sizeBreakdownRaw?: string | SizeBreakdownMap | null
) {
  const variant = await tx.productVariant.findUnique({
    where: { id: variantId },
    select: { id: true, stock: true, sizeStockJson: true },
  });
  if (!variant) return;

  const sizeEntries = parseSizeStockJson(variant.sizeStockJson);
  const existingTotalStock = Math.max(0, Number(variant.stock || 0));
  const restoreQty = Math.max(0, Math.floor(Number(qty) || 0));
  if (sizeEntries.length > 0) {
    const breakdownMap = parseSizeBreakdownJson(sizeBreakdownRaw);
    const hasBreakdown = Object.keys(breakdownMap).length > 0;
    if (hasBreakdown) {
      const updatedEntries = applySizeStockRestoration(sizeEntries, restoreQty, breakdownMap);
      await tx.productVariant.update({
        where: { id: variantId },
        data: {
          stock: existingTotalStock + restoreQty,
          sizeStockJson: serializeSizeStockJson(updatedEntries),
        },
      });
      return;
    }
    // Unsized restore: increment total stock cleanly without disturbing sizeStockJson
    await tx.productVariant.update({
      where: { id: variantId },
      data: { stock: { increment: restoreQty } },
    });
    return;
  }

  await tx.productVariant.update({
    where: { id: variantId },
    data: { stock: { increment: qty } },
  });
}

/**
 * Safely decrements previously restocked return quantities during invoice edit/delete rollback.
 * Clamps per-size stock at 0 to avoid blocking rollbacks if returned units were subsequently sold.
 */
async function decrementRestockedVariantStockTx(
  tx: any,
  variantId: number,
  qty: number,
  sizeBreakdownRaw?: string | SizeBreakdownMap | null
) {
  const variant = await tx.productVariant.findUnique({
    where: { id: variantId },
    select: { id: true, stock: true, sizeStockJson: true },
  });
  if (!variant) return;

  const sizeEntries = parseSizeStockJson(variant.sizeStockJson);
  const existingTotalStock = Math.max(0, Number(variant.stock || 0));
  const revertQty = Math.max(0, Math.floor(Number(qty) || 0));
  if (sizeEntries.length > 0) {
    const breakdownMap = parseSizeBreakdownJson(sizeBreakdownRaw);
    const next = sizeEntries.map((e) => ({ ...e }));
    const keys = Object.keys(breakdownMap).filter((k) => (breakdownMap[k] || 0) > 0);
    if (keys.length > 0) {
      for (const size of keys) {
        const entry = next.find((e) => e.size === size);
        if (entry) {
          entry.stock = Math.max(0, entry.stock - (breakdownMap[size] || 0));
        }
      }
    } else {
      const unsized = Math.max(0, existingTotalStock - sumSizeStocks(next));
      let rem = Math.max(0, revertQty - unsized);
      for (const entry of next) {
        if (rem <= 0) break;
        const take = Math.min(entry.stock, rem);
        entry.stock -= take;
        rem -= take;
      }
    }
    await tx.productVariant.update({
      where: { id: variantId },
      data: {
        stock: Math.max(0, existingTotalStock - revertQty),
        sizeStockJson: serializeSizeStockJson(next),
      },
    });
    return;
  }

  await tx.productVariant.update({
    where: { id: variantId },
    data: { stock: { decrement: qty } },
  });
}

export class OrderService {
  /**
   * Create POS Order with transactional atomic stock deduction
   */
  async createPosOrder(data: {
    userId: number;
    source: OrderSource; // POS_RETAIL or POS_WHOLESALE
    customerId?: number;
    customerName?: string;
    customerPhone?: string;
    items: {
      variantId: number;
      quantity: number;
      unitPrice: number;
      discount?: number;
      price: number;
      isReturn?: boolean;
      sizeBreakdown?: SizeBreakdownMap | null;
      sizeBreakdownJson?: string | null;
    }[];
    subtotal: number;
    discount?: number;
    discountType?: string;
    discountValue?: number;
    totalAmount: number;
    paidAmount?: number;
    settledDueAmount?: number;
    excessMode?: string;
    paymentMethod: string; // CASH, CARD, CREDIT, CHEQUE, BANK_TRANSFER
    notes?: string;
    isReturnBill?: boolean;
    returnCreditApplied?: number;
    refundedCashAmount?: number;
    returnTargetOrderId?: number | null;
    returnAllocationMode?: 'FIFO' | 'SPECIFIC_INVOICE';
    splitPayments?: Array<{
      id?: string;
      method: string;
      amount: number | string;
      date?: string | Date;
      chequeNumber?: string;
      bankName?: string;
      reference?: string;
    }>;
    cheques?: Array<{
      chequeNumber?: string;
      bankName?: string;
      chequeDate?: string | Date;
      amount: number | string;
    }>;
  }) {
    try {
      const rawItems = Array.isArray(data.items) ? data.items : [];
      if (rawItems.length === 0) {
        throw new HttpException(400, 'Order must contain at least one valid line item');
      }

      const createdOrder = await prisma.$transaction(async (tx) => {
        // 1. Verify and adjust variant inventory stock with strict input sanitization
        for (const item of rawItems) {
          const rawVariantId = Number(item.variantId);
          if (!rawVariantId || isNaN(rawVariantId) || rawVariantId <= 0) {
            throw new HttpException(400, `Invalid line item: missing or invalid variant ID`);
          }

          const rawQty = parseInt(String(item.quantity), 10);
          const qty = isNaN(rawQty) || Math.abs(rawQty) <= 0 ? 1 : Math.abs(rawQty);
          const isReturnItem = Boolean(data.isReturnBill || item.isReturn || rawQty < 0);

          const variant = await tx.productVariant.findUnique({
            where: { id: rawVariantId },
            include: { product: { select: { name: true } } },
          });

          if (!variant) {
            throw new HttpException(404, `Product variant #${rawVariantId} not found`);
          }

          if (isReturnItem) {
            // ⭐ Return item: Staged into dedicated Return Inventory (ReturnInventoryItem)
            // Do NOT immediately increment main sellable stock.
          } else {
            // Normal sale item: Check per-size / total availability and decrement inventory atomically
            const itemBreakdown = (item as any).sizeBreakdownJson ?? (item as any).sizeBreakdown ?? null;
            await deductVariantStockTx(tx, variant, qty, itemBreakdown);
          }
        }

        // 2. Financial Calculations & Return Analysis
        const returnItems = rawItems.filter((i) => Boolean(i.isReturn || Number(i.quantity) < 0));
        const saleItems = rawItems.filter((i) => !i.isReturn && Number(i.quantity) > 0);
        const isReturnOnlyBill = returnItems.length > 0 && saleItems.length === 0;

        const totalReturnValue = returnItems.reduce((sum, i) => {
          const uPrice = isNaN(Number(i.unitPrice)) ? 0 : Math.abs(Number(i.unitPrice));
          const q = isNaN(Number(i.quantity)) ? 1 : Math.abs(Number(i.quantity));
          const d = isNaN(Number(i.discount)) ? 0 : Number(i.discount);
          const lineNet = uPrice * q - d;
          return sum + Math.max(0, isNaN(lineNet) ? 0 : lineNet);
        }, 0);

        const totalSaleValue = saleItems.reduce((sum, i) => {
          const uPrice = isNaN(Number(i.unitPrice)) ? 0 : Math.abs(Number(i.unitPrice));
          const q = isNaN(Number(i.quantity)) ? 1 : Math.abs(Number(i.quantity));
          const d = isNaN(Number(i.discount)) ? 0 : Number(i.discount);
          const lineNet = uPrice * q - d;
          return sum + Math.max(0, isNaN(lineNet) ? 0 : lineNet);
        }, 0);

        // Proportional Return Credit Calculation (Discount Adjustment):
        // When processing an item return, dynamically calculate the proportional discount applied to that specific item
        // Formula: Net Return Credit = (Returned Qty * Unit Price) - ((Returned Qty * Unit Price) * Global Bill Discount %)
        // Example: For 25 items at Rs. 2,090 with a 5% global bill discount:
        // 52,250 - (52,250 * 0.05) = 49,637.50.
        let returnBillDiscountShare = 0;
        if (data.discountType === 'PERCENT' && Number(data.discountValue) > 0) {
          const pct = Number(data.discountValue);
          returnBillDiscountShare = Math.round((totalReturnValue * (pct / 100)) * 100) / 100;
        } else if (data.discount && Number(data.discount) > 0) {
          const totalNet = totalSaleValue + totalReturnValue;
          if (totalNet > 0) {
            const globalPct = Number(data.discount) / totalNet;
            returnBillDiscountShare = Math.round((totalReturnValue * globalPct) * 100) / 100;
          }
        }
        const netReturnCredit = Math.max(0, Math.round((totalReturnValue - returnBillDiscountShare) * 100) / 100);
        const sanitizedDiscount = isNaN(Number(data.discount)) ? 0 : Math.max(0, Number(data.discount));
        const computedNet = totalSaleValue - sanitizedDiscount - netReturnCredit;
        const isReturnBill = Boolean(data.isReturnBill || isReturnOnlyBill || data.totalAmount < 0 || computedNet < 0);

        // Financials with strict NaN guards
        const rawTotal = Number(data.totalAmount);
        let total = 0;
        if (isReturnBill) {
          if (!isNaN(rawTotal) && rawTotal < 0) {
            total = rawTotal;
          } else if (!isNaN(rawTotal) && rawTotal > 0) {
            total = -rawTotal;
          } else {
            total = computedNet < 0 ? computedNet : -Math.abs(netReturnCredit);
          }
        } else {
          total = !isNaN(rawTotal) && rawTotal >= 0 ? rawTotal : Math.max(0, computedNet);
        }
        if (isNaN(total)) total = 0;

        const rawPaid = Number(data.paidAmount);
        const safePaid = isNaN(rawPaid) ? 0 : Math.max(0, rawPaid);
        const paid = isReturnBill ? 0 : Math.min(Math.max(0, total), safePaid);
        const sanitizedSettledDue = isNaN(Number(data.settledDueAmount)) ? 0 : Math.max(0, Number(data.settledDueAmount));
        const sanitizedRefundedCash = isNaN(Number(data.refundedCashAmount)) ? 0 : Math.max(0, Number(data.refundedCashAmount));
        const rawSubtotal = Number(data.subtotal);
        const subtotal = !isNaN(rawSubtotal) && rawSubtotal >= 0 ? rawSubtotal : totalSaleValue;
        const isFullPaid = isReturnBill ? true : (paid >= total);

        // 2.5. Explicit Return Bill Payment-Method Classification (CREDIT vs CASH)
        const normalizedReturnMethod = String(data.paymentMethod || '').toUpperCase();
        const isReturnCreditMode = isReturnBill && (normalizedReturnMethod === 'CREDIT' || normalizedReturnMethod === 'RETURN_CREDIT');
        const isReturnCashMode = isReturnBill && !isReturnCreditMode;
        const absReturnVal = isReturnBill ? Math.abs(total) : 0;

        // Prepare Multi-Split, Multi-Cheque or standard payments with safe date parsing
        let paymentCreateEntries: any[] = [];
        if (isReturnBill) {
          if (isReturnCashMode && absReturnVal > 0) {
            // Direct Cash Refund to Customer: record negative cash outflow in OrderPayment
            paymentCreateEntries = [
              {
                amount: -absReturnVal,
                method: 'CASH',
                reference: 'Cash refund for Return Bill',
              },
            ];
          }
        } else {
          if (Array.isArray(data.splitPayments) && data.splitPayments.length > 0) {
            paymentCreateEntries = data.splitPayments
              .filter((s) => s && !isNaN(Number(s.amount)) && Number(s.amount) > 0)
              .map((s) => {
                let ref = (s.reference || '').trim();
                const sMethod = String(s.method || 'CASH').toUpperCase();
                if (sMethod === 'CHEQUE') {
                  ref = `Cheque #${s.chequeNumber || ''}${s.bankName ? ` (${s.bankName})` : ''}`.trim() || ref || 'Cheque Payment';
                } else if (sMethod === 'BANK_TRANSFER' && s.bankName) {
                  ref = `Bank Transfer (${s.bankName})${ref ? `: ${ref}` : ''}`;
                }

                let parsedDate: Date | undefined = undefined;
                const rawDate = (sMethod === 'CHEQUE' && s.date) ? s.date : (s.date || (s as any).chequeDate);
                if (rawDate) {
                  const d = new Date(rawDate);
                  if (!isNaN(d.getTime())) {
                    parsedDate = d;
                  }
                }
                if (sMethod === 'CHEQUE' && !parsedDate) {
                  throw new HttpException(400, 'Maturity Date is required for cheque payments.');
                }

                return {
                  amount: Number(s.amount),
                  method: sMethod,
                  reference: ref || `${sMethod} Payment`,
                  chequeDate: parsedDate,
                  ...(sMethod === 'CHEQUE'
                    ? {
                        chequeStatus: ChequeStatus.PENDING,
                        chequeGroupId: (s as any).chequeGroupId || generateChequeGroupId(),
                      }
                    : {}),
                };
              });
          } else if (Array.isArray(data.cheques) && data.cheques.length > 0) {
            paymentCreateEntries = data.cheques
              .filter((c) => c && !isNaN(Number(c.amount)) && Number(c.amount) > 0)
              .map((c) => {
                let parsedDate: Date | undefined = undefined;
                if (c.chequeDate) {
                  const d = new Date(c.chequeDate);
                  if (!isNaN(d.getTime())) {
                    parsedDate = d;
                  }
                }
                if (!parsedDate) {
                  throw new HttpException(400, 'Maturity Date is required for cheque payments.');
                }
                return {
                  amount: Number(c.amount),
                  method: 'CHEQUE',
                  reference: `Cheque #${c.chequeNumber || ''}${c.bankName ? ` (${c.bankName})` : ''}`.trim() || 'Cheque Payment',
                  chequeDate: parsedDate,
                  chequeStatus: ChequeStatus.PENDING,
                  chequeGroupId: (c as any).chequeGroupId || generateChequeGroupId(),
                };
              });
          } else if (paid > 0) {
            const singleMethod = String(data.paymentMethod || 'CASH').toUpperCase();
            paymentCreateEntries = [
              {
                amount: paid,
                method: singleMethod,
                ...(singleMethod === 'CHEQUE'
                  ? {
                      chequeStatus: ChequeStatus.PENDING,
                      chequeGroupId: generateChequeGroupId(),
                    }
                  : {}),
              },
            ];
          }
        }

        // Structure notes if split payments, multi-cheques, or discounts are included
        let cleanUserNote = data.notes || '';
        while (typeof cleanUserNote === 'string' && cleanUserNote.trim().startsWith('{')) {
          try {
            const parsed = JSON.parse(cleanUserNote);
            cleanUserNote = parsed.userNotes || '';
          } catch {
            break;
          }
        }

        const itemVariants = (rawItems || []).map((i: any) => ({
          variantId: Number(i.variantId) || 0,
          size: i.size || i.selectedSize || '',
          color: i.color || i.selectedColor || '',
        }));

        const itemDiscounts = (rawItems || []).map((i: any) => ({
          discountType: (i as any).discountType || 'FIXED',
          discountInput: (i as any).discountInput !== undefined && (i as any).discountInput !== '' && !isNaN(Number((i as any).discountInput))
            ? Number((i as any).discountInput)
            : 0,
          discount: isNaN(Number(i.discount)) ? 0 : Number(i.discount),
        }));

        const hasItemVariants = itemVariants.some((iv: any) => iv.size || iv.color);
        const hasItemDiscounts = itemDiscounts.some((id: any) => id.discount > 0 || id.discountInput > 0);
        const hasOrderDiscount = (data as any).discountType || (data as any).discountInput !== undefined;

        let finalOrderNotes: string | null = cleanUserNote || null;
        if (
          (data.splitPayments && data.splitPayments.length > 0) ||
          (data.cheques && data.cheques.length > 0) ||
          hasItemVariants ||
          hasItemDiscounts ||
          hasOrderDiscount ||
          isReturnBill
        ) {
          try {
            finalOrderNotes = JSON.stringify({
              userNotes: cleanUserNote,
              splitPayments: data.splitPayments || [],
              cheques: data.cheques || (data.splitPayments ? data.splitPayments.filter((s) => s.method === 'CHEQUE') : []),
              itemVariants: hasItemVariants ? itemVariants : undefined,
              discountType: (data as any).discountType,
              discountInput: (data as any).discountInput,
              discountRate: (data as any).discountRate,
              itemDiscounts: hasItemDiscounts ? itemDiscounts : undefined,
              isReturnBill,
              totalReturnValue: totalReturnValue > 0 ? totalReturnValue : undefined,
            });
          } catch {
            finalOrderNotes = cleanUserNote || null;
          }
        }

        // Automatic customer lookup & address backfill if customerId is missing or shippingAddress is empty
        let targetCustomerId: number | null = null;
        if (data.customerId !== undefined && data.customerId !== null && String(data.customerId).trim() !== '') {
          const parsedId = Number(data.customerId);
          if (!isNaN(parsedId) && parsedId > 0) {
            targetCustomerId = parsedId;
          }
        }

        let targetCustomer: any = null;

        if (targetCustomerId) {
          targetCustomer = await tx.customer.findUnique({
            where: { id: targetCustomerId },
            select: { id: true, name: true, phone: true, address: true, city: true, type: true, outstandingBalance: true, creditLimit: true },
          });
        } else if (data.customerPhone || data.customerName) {
          const cleanPhone = data.customerPhone ? String(data.customerPhone).replace(/[^0-9]/g, '').slice(-9) : '';
          const rawName = data.customerName ? String(data.customerName).trim() : '';

          targetCustomer = await tx.customer.findFirst({
            where: {
              OR: [
                ...(data.customerPhone ? [{ phone: data.customerPhone }] : []),
                ...(cleanPhone ? [{ phone: { contains: cleanPhone } }] : []),
                ...(rawName && rawName.toLowerCase() !== 'walk-in customer' ? [{ name: rawName }] : []),
              ],
            },
            select: { id: true, name: true, phone: true, address: true, city: true, type: true, outstandingBalance: true, creditLimit: true },
          });

          if (targetCustomer) {
            targetCustomerId = targetCustomer.id;
          }
        }

        const resolvedShippingAddress = (data as any).shippingAddress || (data as any).customerAddress || targetCustomer?.address || null;
        const resolvedCity = (data as any).city || (data as any).customerCity || targetCustomer?.city || null;

        // Enforce registered customer when settling a Return Bill against CREDIT balance
        if (isReturnCreditMode && !targetCustomerId) {
          throw new HttpException(
            400,
            'Please select a registered customer to settle return credit against existing credit balance, or switch Payment Method to Cash Refund.'
          );
        }

        const initialRefundedCash = isReturnBill
          ? (isReturnCashMode ? absReturnVal : 0)
          : sanitizedRefundedCash;
        const resolvedOrderPaymentMethod = isReturnBill
          ? (isReturnCashMode ? 'CASH' : (normalizedReturnMethod === 'RETURN_CREDIT' ? 'RETURN_CREDIT' : 'CREDIT'))
          : (data.paymentMethod || 'CASH');

        const rawTargetOrderId =
          data.returnTargetOrderId !== undefined && data.returnTargetOrderId !== null
            ? Number(data.returnTargetOrderId)
            : null;
        const isSpecificReturnTarget =
          isReturnCreditMode &&
          rawTargetOrderId !== null &&
          !isNaN(rawTargetOrderId) &&
          rawTargetOrderId > 0 &&
          data.returnAllocationMode !== 'FIFO';

        const rawDiscVal = Number((data as any).discountValue ?? (data as any).discountInput);
        const safeOrderDiscountValue = isNaN(rawDiscVal) ? 0 : Math.max(0, rawDiscVal);

        // 3. Create parent order entry with bulletproof fallback numbers
        const order = await tx.order.create({
          data: {
            source: data.source || OrderSource.POS_RETAIL,
            userId: data.userId,
            customerId: targetCustomerId,
            customerName: data.customerName || targetCustomer?.name || 'Walk-in Customer',
            customerPhone: data.customerPhone || targetCustomer?.phone || null,
            shippingAddress: resolvedShippingAddress,
            city: resolvedCity,
            subtotal: subtotal,
            discount: sanitizedDiscount,
            discountType: (data as any).discountType === 'PERCENT' ? 'PERCENT' : 'AMOUNT',
            discountValue: safeOrderDiscountValue,
            totalAmount: total,
            paidAmount: isReturnBill ? 0 : paid,
            settledDueAmount: sanitizedSettledDue,
            status: isReturnBill ? OrderStatus.PAID : (isFullPaid ? OrderStatus.PAID : OrderStatus.PROCESSING),
            paymentMethod: resolvedOrderPaymentMethod,
            notes: finalOrderNotes,
            isReturnBill: isReturnBill,
            returnCreditApplied: 0,
            refundedCashAmount: initialRefundedCash,
            returnTargetOrderId: isSpecificReturnTarget ? rawTargetOrderId : null,
            items: {
              create: rawItems.map((i) => {
                const rawVarId = Number(i.variantId);
                const absQty = Math.abs(Number(i.quantity));
                const safeQty = isNaN(absQty) || absQty <= 0 ? 1 : Math.round(absQty);
                const isRet = Boolean(i.isReturn || Number(i.quantity) < 0 || Number(i.price) < 0);
                const safeUnitPrice = isNaN(Number(i.unitPrice)) ? 0 : Math.max(0, Number(i.unitPrice));
                const safeItemDisc = isNaN(Number(i.discount)) ? 0 : Math.max(0, Number(i.discount));
                const rawItemDiscVal = Number((i as any).discountValue ?? (i as any).discountInput);
                const safeItemDiscVal = isNaN(rawItemDiscVal) ? 0 : Math.max(0, rawItemDiscVal);
                const itemDiscType = (i as any).discountType === 'PERCENT' ? 'PERCENT' : 'AMOUNT';

                let absPrice = 0;
                if (i.price !== undefined && !isNaN(Number(i.price))) {
                  absPrice = Math.abs(Number(i.price));
                } else {
                  absPrice = Math.max(0, (safeQty * safeUnitPrice) - safeItemDisc);
                }
                if (isNaN(absPrice)) absPrice = 0;

                return {
                  variantId: rawVarId,
                  quantity: safeQty,
                  unitPrice: safeUnitPrice,
                  discount: safeItemDisc,
                  discountType: itemDiscType,
                  discountValue: safeItemDiscVal,
                  price: isRet ? -absPrice : absPrice,
                  isReturn: isRet,
                  returnReason: (i as any).returnReason || 'UNSOLD',
                  restockedToMain: false,
                  sizeBreakdownJson: serializeSizeBreakdownJson(
                    parseSizeBreakdownJson((i as any).sizeBreakdownJson ?? (i as any).sizeBreakdown)
                  ),
                };
              }),
            },
            payments: paymentCreateEntries.length > 0 ? { create: paymentCreateEntries } : undefined,
          },
          include: {
            items: {
              include: {
                variant: {
                  include: {
                    product: { select: { name: true } },
                  },
                },
              },
            },
            customer: true,
            user: { select: { id: true, name: true, role: true } },
          },
        });

        // 3.5. Stage returned items into dedicated Return Inventory ledger
        for (const createdItem of order.items) {
          if (createdItem.isReturn) {
            await tx.returnInventoryItem.create({
              data: {
                orderId: order.id,
                orderItemId: createdItem.id,
                productId: createdItem.variant.productId,
                variantId: createdItem.variantId,
                quantity: createdItem.quantity,
                restockedQty: 0,
                reason: createdItem.returnReason || 'UNSOLD',
                status: 'IN_RETURN_STOCK',
                sizeBreakdownJson: createdItem.sizeBreakdownJson || null,
              },
            });
          }
        }

        // 4. Return Credit Auto-Deduction & Customer Outstanding Debt Synchronization
        if (targetCustomerId) {
          const custId = Number(targetCustomerId);
          const customerRecord = targetCustomer || (await tx.customer.findUnique({
            where: { id: custId },
          }));

          if (!customerRecord) {
            throw new HttpException(404, `Linked customer #${targetCustomerId} not found`);
          }

          // ⭐ DEDICATED RETURN BILL SETTLEMENT: CREDIT (FIFO Due Offset) vs CASH (Direct Refund)
          // Only settle against existing unpaid invoices & Customer.outstandingBalance when paymentMethod is CREDIT / RETURN_CREDIT.
          // When paymentMethod is CASH, existing customer credit bills and outstandingBalance remain completely untouched.
          if (isReturnCreditMode && absReturnVal > 0) {
            const currentOutstandingBalance = Math.max(0, Number(customerRecord.outstandingBalance || 0));
            const excessAmt = Math.max(0, Math.round((absReturnVal - currentOutstandingBalance) * 100) / 100);
            const requestedExcessCash = Math.max(0, Number((data as any).excessCashRefund ?? sanitizedRefundedCash) || 0);
            const finalRefundedCash = excessAmt > 0 ? Math.min(excessAmt, requestedExcessCash) : 0;
            const finalReturnCreditApplied = Math.round((absReturnVal - finalRefundedCash) * 100) / 100;

            let remainingCredit = Math.min(absReturnVal, currentOutstandingBalance > 0 ? currentOutstandingBalance : absReturnVal);
            let appliedToInvoices = 0;

            /**
             * Apply return credit to a single invoice row and record its RETURN_CREDIT OrderPayment.
             */
            const applyReturnCreditToOrder = async (
              targetOrd: { id: number; invoiceNumber: string | null; totalAmount: number; paidAmount: number; status: OrderStatus },
              availableCredit: number,
              isTargeted: boolean
            ): Promise<number> => {
              const due = Math.max(0, Math.round((Number(targetOrd.totalAmount) - Number(targetOrd.paidAmount)) * 100) / 100);
              if (due <= 0 || availableCredit <= 0) return 0;

              const creditForThisOrder = Math.min(due, availableCredit);
              const newPaid = Math.round((Number(targetOrd.paidAmount) + creditForThisOrder) * 100) / 100;
              const isFullyPaid = newPaid >= Number(targetOrd.totalAmount) - 0.01;

              await tx.order.update({
                where: { id: targetOrd.id },
                data: {
                  paidAmount: newPaid,
                  status: isFullyPaid ? OrderStatus.PAID : targetOrd.status,
                  updatedAt: new Date(),
                },
              });

              await tx.orderPayment.create({
                data: {
                  orderId: targetOrd.id,
                  amount: creditForThisOrder,
                  method: 'RETURN_CREDIT',
                  reference: isTargeted
                    ? `Return credit applied from Invoice #${order.invoiceNumber || order.id} (Targeted)`
                    : `Return credit applied from Invoice #${order.invoiceNumber || order.id}`,
                  createdAt: new Date(),
                },
              });

              return creditForThisOrder;
            };

            // Case B: Specific Target Invoice mode — apply credit to the chosen invoice first, then cascade any overflow FIFO
            if (isSpecificReturnTarget && rawTargetOrderId) {
              const targetOrder = await tx.order.findUnique({
                where: { id: rawTargetOrderId },
              });
              if (!targetOrder) {
                throw new HttpException(404, `Target invoice #${rawTargetOrderId} not found`);
              }
              if (targetOrder.customerId !== custId) {
                throw new HttpException(
                  400,
                  `Target invoice #${targetOrder.invoiceNumber || targetOrder.id} does not belong to this customer`
                );
              }
              if (targetOrder.status === OrderStatus.CANCELLED) {
                throw new HttpException(
                  400,
                  `Target invoice #${targetOrder.invoiceNumber || targetOrder.id} is cancelled`
                );
              }
              if (targetOrder.isReturnBill || Number(targetOrder.totalAmount) < 0) {
                throw new HttpException(400, 'Cannot apply return credit to another Return Bill');
              }
              const targetDue = Math.max(
                0,
                Math.round((Number(targetOrder.totalAmount) - Number(targetOrder.paidAmount)) * 100) / 100
              );
              if (targetDue <= 0.01) {
                throw new HttpException(
                  400,
                  `Target invoice #${targetOrder.invoiceNumber || targetOrder.id} has no remaining unpaid due`
                );
              }

              const appliedToTarget = await applyReturnCreditToOrder(targetOrder, remainingCredit, true);
              remainingCredit = Math.round((remainingCredit - appliedToTarget) * 100) / 100;
              appliedToInvoices = Math.round((appliedToInvoices + appliedToTarget) * 100) / 100;
            }

            // Case A (Auto FIFO) & Safe Overflow Cascade: apply any remaining credit oldest-due-first
            if (remainingCredit > 0) {
              const unpaidOrders = await tx.order.findMany({
                where: {
                  customerId: custId,
                  id: { notIn: isSpecificReturnTarget && rawTargetOrderId ? [order.id, rawTargetOrderId] : [order.id] },
                  status: { not: OrderStatus.CANCELLED },
                  isReturnBill: false,
                },
                orderBy: { createdAt: 'asc' },
              });

              for (const prevOrder of unpaidOrders) {
                if (remainingCredit <= 0) break;
                const applied = await applyReturnCreditToOrder(prevOrder, remainingCredit, false);
                if (applied > 0) {
                  remainingCredit = Math.round((remainingCredit - applied) * 100) / 100;
                  appliedToInvoices = Math.round((appliedToInvoices + applied) * 100) / 100;
                }
              }
            }

            // Decrement customer's overall credit/due balance by exact credit applied (zero drift)
            await tx.customer.update({
              where: { id: custId },
              data: {
                outstandingBalance: { decrement: finalReturnCreditApplied },
              },
            });

            // Record excess cash refund outflow if any excess was refunded in cash
            if (finalRefundedCash > 0) {
              await tx.orderPayment.create({
                data: {
                  orderId: order.id,
                  amount: -finalRefundedCash,
                  method: 'CASH',
                  reference: 'Excess cash refund for Return Bill',
                },
              });
            }

            // Persist exact credit applied & cash refunded on this return order
            await tx.order.update({
              where: { id: order.id },
              data: {
                returnCreditApplied: finalReturnCreditApplied,
                refundedCashAmount: finalRefundedCash,
              },
            });
            order.returnCreditApplied = finalReturnCreditApplied;
            order.refundedCashAmount = finalRefundedCash;
          }

          // Standard Sale Debt Settlement & Outstanding Balance Propagation (for non-return purchases)
          if (!isReturnBill && computedNet > 0) {
            const unpaidBalance = Math.max(0, Math.round((total - paid) * 100) / 100);
            const custCreditLimit = Number(targetCustomer?.creditLimit || 0);
            const currentOutstanding = Number(targetCustomer?.outstandingBalance || 0);

            // Check if customer exceeds allowable credit limit
            if (unpaidBalance > 0 && custCreditLimit > 0 && (currentOutstanding + unpaidBalance) > custCreditLimit) {
              throw new HttpException(
                400,
                `Transaction exceeds allowed credit limit of Rs. ${custCreditLimit}. Current outstanding: Rs. ${currentOutstanding}`
              );
            }

            // Directly decrement customer outstanding if settledDueAmount > 0
            if (sanitizedSettledDue > 0) {
              await tx.customer.update({
                where: { id: custId },
                data: { outstandingBalance: { decrement: sanitizedSettledDue } },
              });

              // Create Master Receipt record for bulk payment settlement
              const masterReceiptNumber = `REC-${Date.now().toString(36).toUpperCase()}`;
              const masterReceipt = await tx.customerReceipt.create({
                data: {
                  receiptNumber: masterReceiptNumber,
                  customerId: custId,
                  totalAmount: sanitizedSettledDue,
                  paymentMethod: data.paymentMethod || 'CASH',
                  reference: `Settled from POS Invoice #${order.invoiceNumber || order.id}`,
                  receiptDate: new Date(),
                  notes: `Allocated to previous unpaid invoices from Invoice #${order.invoiceNumber || order.id}`,
                },
              });

              // FIFO Settlement on previous unpaid/partially paid credit invoices
              // Reuse the primary CHEQUE's chequeGroupId, reference, and chequeDate so 1 physical cheque
              // spanning the current POS invoice + previous due invoices never splits into separate rows.
              let remainingToSettle = sanitizedSettledDue;
              const primaryChequeEntry = paymentCreateEntries.find(
                (pe: any) => String(pe?.method || '').toUpperCase() === 'CHEQUE'
              );
              const posSettleMethod = primaryChequeEntry
                ? 'CHEQUE'
                : String(data.paymentMethod || 'CASH').toUpperCase();
              const posSettleChequeGroupId = primaryChequeEntry?.chequeGroupId
                || (posSettleMethod === 'CHEQUE' ? generateChequeGroupId() : undefined);
              const posSettleChequeDate = primaryChequeEntry?.chequeDate ?? undefined;
              const posSettleRef = primaryChequeEntry?.reference
                ? String(primaryChequeEntry.reference)
                : `Settled from POS Invoice #${order.invoiceNumber || order.id}`;
              const unpaidOrders = await tx.order.findMany({
                where: {
                  customerId: custId,
                  id: { not: order.id },
                  status: { not: OrderStatus.CANCELLED },
                },
                orderBy: { createdAt: 'asc' },
              });

              for (const prevOrder of unpaidOrders) {
                if (remainingToSettle <= 0) break;
                const unpaidAmount = Math.max(0, prevOrder.totalAmount - prevOrder.paidAmount);
                if (unpaidAmount > 0 && remainingToSettle > 0) {
                  const settleForThis = Math.min(unpaidAmount, remainingToSettle);
                  const newPrevPaid = prevOrder.paidAmount + settleForThis;
                  const isPrevPaid = newPrevPaid >= prevOrder.totalAmount;

                  await tx.order.update({
                    where: { id: prevOrder.id },
                    data: {
                      paidAmount: { increment: settleForThis },
                      status: isPrevPaid ? OrderStatus.PAID : prevOrder.status,
                    },
                  });

                  await tx.orderPayment.create({
                    data: {
                      orderId: prevOrder.id,
                      amount: settleForThis,
                      method: posSettleMethod,
                      reference: posSettleRef,
                      ...(posSettleChequeGroupId
                        ? {
                            chequeDate: posSettleChequeDate,
                            chequeStatus: ChequeStatus.PENDING,
                            chequeGroupId: posSettleChequeGroupId,
                          }
                        : {}),
                      customerReceiptId: masterReceipt.id,
                    },
                  });

                  remainingToSettle -= settleForThis;
                }
              }
            }

            // Atomic Customer Debt Synchronization:
            // Increments Customer.outstandingBalance whenever unpaid balance remains on ANY payment method
            if (unpaidBalance > 0) {
              await tx.customer.update({
                where: { id: custId },
                data: { outstandingBalance: { increment: unpaidBalance } },
              });
            }
          }

          const freshCustomer = await tx.customer.findUnique({
            where: { id: custId },
          });

          (order as any).customer = freshCustomer;
        }

        return order;
      });

      /**
       * SSE REAL-TIME CROSS-DEVICE BROADCAST HOOK
       */
      try {
        broadcastLiveEvent('invoice_created', createdOrder);
      } catch (sseErr) {
        console.error('[SSE Broadcast] Failed to broadcast invoice_created after transaction commit:', sseErr);
      }

      // Persist & broadcast lightweight notification for ALL roles (non-blocking)
      void (async () => {
        try {
          const invNo = createdOrder.invoiceNumber || `INV${createdOrder.id}`;
          const customerLabel =
            (createdOrder as any).customer?.name || createdOrder.customerName || 'Walk-in Customer';
          const amt = Math.abs(Number(createdOrder.totalAmount || 0));
          const formattedAmt = amt.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
          const actorId = createdOrder.userId || data.userId || null;
          let actorName = (createdOrder as any).user?.name || null;
          let actorRole = (createdOrder as any).user?.role ? String((createdOrder as any).user.role) : null;

          if (actorId && (!actorName || !actorRole)) {
            const actorUser = await prisma.user.findUnique({
              where: { id: Number(actorId) },
              select: { name: true, role: true },
            });
            if (actorUser) {
              actorName = actorName || actorUser.name;
              actorRole = actorRole || String(actorUser.role);
            }
          }

          const byLabel = actorName ? ` • by ${actorName}${actorRole ? ` (${actorRole})` : ''}` : '';
          const isRet = Boolean(createdOrder.isReturnBill || Number(createdOrder.totalAmount) < 0);

          await notificationService.emitAndPersistNotification({
            type: isRet ? 'RETURN_BILL_CREATED' : 'INVOICE_CREATED',
            title: isRet ? `Return Bill #${invNo} Recorded` : `New Invoice #${invNo} Generated`,
            message: `${customerLabel} • Rs. ${formattedAmt}${byLabel}`,
            entityType: 'INVOICE',
            entityId: createdOrder.id,
            actorId,
            actorName,
            actorRole,
            amount: amt,
          });
        } catch (notifErr) {
          console.error('[OrderService] Notification emit warning:', notifErr);
        }
      })();

      return createdOrder;
    } catch (err: any) {
      console.error('[createPosOrder Service Error]:', err?.message || err);
      if (err instanceof HttpException) throw err;
      throw new HttpException(
        err?.status || 500,
        err?.message || 'Failed to process POS checkout transaction'
      );
    }
  }

  /**
   * Retrieve active catalog variants optimized for POS terminal:
   * 1. Resolves exact variant-tagged image priority (fallback to color match, then product image)
   * 2. Excludes depleted/unconfigured stock to keep cashier terminal responsive
   */
  /**
   * ⭐ POS Grid Catalog:
   * Only fetches product variants belonging to active, non-deleted products.
   * Soft-deleted/archived products are automatically hidden from the cashier.
   */
  async getPosCatalog() {
    const variants = await prisma.productVariant.findMany({
      where: {
        stock: { gt: 0 }, // Filter out items with zero stock from active POS checkout
        product: {
          isActive: true, // ⭐ Delete කළ හෝ inactive කළ භාණ්ඩ POS grid එකෙන් සඟවයි
        },
      },
      select: {
        id: true,
        size: true,
        color: true,
        sku: true,
        barcode: true,
        costPrice: true,
        retailPrice: true,
        wholesalePrice: true,
        stock: true,
        sizeStockJson: true,
        sizeStep: true,
        product: {
          select: {
            id: true,
            name: true,
            searchKey: true,
            category: { select: { name: true } },
            images: { 
              orderBy: { order: 'asc' }, 
              select: { id: true, imageUrl: true, variantId: true } 
            },
          },
        },
      },
      orderBy: { product: { name: 'asc' } },
      take: 300, // Safeguard against unbounded memory consumption
    });

    // World-class asset resolution: accurately link tagged variant image to variant entity
    return variants.map((v) => {
      const allProductImages = v.product?.images || [];
      
      // 1. First priority: Image specifically tagged with this variant's foreign key
      const directVariantImg = allProductImages.find(
        (img) => img.variantId && Number(img.variantId) === Number(v.id)
      )?.imageUrl;

      // 2. Second priority: Match by variant color keyword if present
      const colorKey = (v.color || '').toLowerCase().trim();
      const colorMatchedImg = colorKey && colorKey !== 'default'
        ? allProductImages.find((img) => img.imageUrl.toLowerCase().includes(colorKey))?.imageUrl
        : null;

      // 3. Third priority: Primary product catalog photo
      const resolvedImg = directVariantImg || colorMatchedImg || allProductImages[0]?.imageUrl || null;

      return {
        id: v.id,
        size: v.size,
        color: v.color,
        sku: v.sku,
        barcode: v.barcode,
        costPrice: v.costPrice,
        retailPrice: v.retailPrice,
        wholesalePrice: v.wholesalePrice,
        stock: v.stock,
        sizeStockJson: v.sizeStockJson,
        sizeStep: v.sizeStep,
        imageUrl: resolvedImg,
        images: resolvedImg ? [{ imageUrl: resolvedImg }] : [],
        product: {
          id: v.product.id,
          name: v.product.name,
          searchKey: v.product.searchKey,
          category: v.product.category,
          images: allProductImages.map((img) => ({ imageUrl: img.imageUrl })),
        },
      };
    });
  }

  /**
   * Get paginated & filtered Invoices list with multi-word search, customer filter & Sri Lanka timezone date boundaries.
   * Supports RBAC data-scoping: strictly constrains where clause when `userId` is passed for Sales Representatives (REP).
   */
  async getInvoices(params: {
    search?: string;
    customerId?: number;
    paymentMethod?: string;
    source?: OrderSource;
    startDate?: string;
    endDate?: string;
    sortBy?: string;
    page?: number;
    limit?: number;
    userId?: number;
  }) {
    // Automatically reconcile matured post-dated cheques before returning invoice query results
    try {
      await PaymentService.reconcileMaturedCheques(params.customerId ? { customerId: Number(params.customerId) } : undefined);
    } catch (reconcileErr) {
      console.error('[OrderService.getInvoices] Warning: Failed to reconcile matured cheques:', reconcileErr);
    }

    const page = Math.max(1, Number(params.page) || 1);
    const limit = Math.max(1, Number(params.limit) || 15);
    const skip = (page - 1) * limit;

    const where: any = {};

    // Exclude cancelled invoices from active reporting and listings
    where.status = { not: OrderStatus.CANCELLED };

    // Role-Based Access Control (RBAC): Enforce strict scoping to authoring user or customer's assigned rep
    if (params.userId !== undefined && !isNaN(Number(params.userId)) && Number(params.userId) > 0) {
      const uId = Number(params.userId);
      where.AND = where.AND || [];
      where.AND.push({
        OR: [
          { userId: uId },
          { customer: { is: { repId: uId } } },
        ],
      });
    }

    if (params.source) {
      where.source = params.source;
    }

    if (params.customerId) {
      where.customerId = Number(params.customerId);
    }

    if (params.paymentMethod && params.paymentMethod !== 'ALL') {
      where.paymentMethod = params.paymentMethod;
    }

    // Date range boundaries normalized in Sri Lanka timezone (UTC+05:30)
    if (params.startDate || params.endDate) {
      const parseBoundary = (raw: string | undefined, isEnd: boolean): Date | null => {
        if (!raw || !raw.trim()) return null;
        const str = raw.trim();
        const ymdMatch = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(str);
        if (ymdMatch) {
          const yr = ymdMatch[1];
          const mo = ymdMatch[2].padStart(2, '0');
          const dy = ymdMatch[3].padStart(2, '0');
          const time = isEnd ? '23:59:59.999' : '00:00:00.000';
          const d = new Date(`${yr}-${mo}-${dy}T${time}+05:30`);
          return isNaN(d.getTime()) ? null : d;
        }
        const d = new Date(str);
        return isNaN(d.getTime()) ? null : d;
      };

      let startBound = parseBoundary(params.startDate, false);
      let endBound = parseBoundary(params.endDate, true);

      if (startBound && endBound && startBound > endBound) {
        const temp = startBound;
        startBound = endBound;
        endBound = temp;
      }

      if (startBound || endBound) {
        where.createdAt = {};
        if (startBound) where.createdAt.gte = startBound;
        if (endBound) where.createdAt.lte = endBound;
      }
    }

    /**
     * Helper to sanitize and parse numerical invoice IDs from search queries.
     * Matches patterns: #INV123, INV123, INV-123, #123, raw digits 123, or space-separated #INV 123.
     */
    const parseInvoiceId = (term: string): number | null => {
      const cleaned = term.trim();
      const match = cleaned.match(/^(?:#\s*)?(?:INV[-_\s]*|ORD[-_\s]*)?(\d+)$/i);
      if (match) {
        const parsed = parseInt(match[1], 10);
        return !isNaN(parsed) && parsed > 0 ? parsed : null;
      }
      return null;
    };

    /**
     * Builds comprehensive Prisma OR conditions for an individual search term.
     */
    const buildSearchConditions = (term: string) => {
      const parsedInvoiceId = parseInvoiceId(term);
      const cleanTerm = term.replace(/^#\s*/, '');

      const orConditions: any[] = [];

      // Include numerical invoice ID match if valid
      if (parsedInvoiceId) {
        orConditions.push({ id: parsedInvoiceId });
      }

      // Exact and sanitized invoice number contains matches
      orConditions.push({ invoiceNumber: { contains: term } });
      if (cleanTerm && cleanTerm !== term) {
        orConditions.push({ invoiceNumber: { contains: cleanTerm } });
      }

      // Customer name, phone, and payment method matches
      orConditions.push(
        { customerName: { contains: term } },
        { customerPhone: { contains: term } },
        { paymentMethod: { contains: term } },
        { customer: { is: { name: { contains: term } } } },
        { customer: { is: { phone: { contains: term } } } }
      );

      return orConditions;
    };

    // Instant Multi-word, Invoice Number, and Phone Number Matching across all order fields
    if (params.search && params.search.trim()) {
      const q = params.search.trim();
      const entireInvoiceId = parseInvoiceId(q);
      const terms = q.split(/\s+/).filter(Boolean);

      if (entireInvoiceId) {
        // Direct numerical ID priority condition
        const cleanQuery = q.replace(/^#\s*/, '');
        where.OR = [
          { id: entireInvoiceId },
          { invoiceNumber: { contains: q } },
          ...(cleanQuery !== q ? [{ invoiceNumber: { contains: cleanQuery } }] : []),
          { customerName: { contains: q } },
          { customerPhone: { contains: q } },
          { customer: { is: { name: { contains: q } } } },
          { customer: { is: { phone: { contains: q } } } },
        ];
      } else if (terms.length === 1) {
        where.OR = buildSearchConditions(terms[0]);
      } else if (terms.length > 1) {
        where.AND = terms.map((term) => ({
          OR: buildSearchConditions(term),
        }));
      }
    }

    let orderBy: any = { createdAt: 'desc' };
    const isOverdueOldest = params.sortBy === 'most_overdue' || params.sortBy === 'overdue_oldest';
    const isOverdueRecent = params.sortBy === 'least_overdue' || params.sortBy === 'overdue_newest';

    /**
     * Dual Overdue Sorting Options:
     * - 'most_overdue' / 'overdue_oldest': Filters unpaid/due invoices (creditDue > 0) and orders by oldest issue date first (createdAt ASC).
     * - 'least_overdue' / 'overdue_newest': Filters unpaid/due invoices (creditDue > 0) and orders by newest issue date first (createdAt DESC).
     */
    if (isOverdueOldest || isOverdueRecent) {
      where.status = { notIn: [OrderStatus.PAID, OrderStatus.CANCELLED] };
      orderBy = isOverdueOldest ? { createdAt: 'asc' } : { createdAt: 'desc' };
    } else if (params.sortBy === 'oldest') {
      orderBy = { createdAt: 'asc' };
    } else if (params.sortBy === 'highest_amount') {
      orderBy = { totalAmount: 'desc' };
    } else if (params.sortBy === 'lowest_amount') {
      orderBy = { totalAmount: 'asc' };
    } else if (params.sortBy === 'highest_due') {
      orderBy = [{ totalAmount: 'desc' }, { paidAmount: 'asc' }];
    }

    const [total, orders, aggregates] = await Promise.all([
      prisma.order.count({ where }),
      prisma.order.findMany({
        where,
        skip,
        take: limit,
        orderBy,
        include: {
          customer: { select: { id: true, name: true, phone: true, address: true, city: true, type: true, outstandingBalance: true, repId: true } },
          items: {
            include: {
              variant: {
                include: {
                  product: { select: { id: true, name: true } },
                },
              },
            },
          },
          payments: {
            orderBy: { createdAt: 'desc' },
          },
          user: { select: { id: true, name: true, role: true } },
        },
      }),
      prisma.order.aggregate({
        where,
        _sum: {
          totalAmount: true,
          paidAmount: true,
        },
      }),
    ]);

    const totalRevenue = Math.round((aggregates._sum.totalAmount || 0) * 100) / 100;
    const totalPaid = Math.round((aggregates._sum.paidAmount || 0) * 100) / 100;
    const totalDue = Math.max(0, Math.round((totalRevenue - totalPaid) * 100) / 100);

    // Backfill customer relation or missing shippingAddress/city by looking up matching customers
    const ordersNeedingCustomer = orders.filter(
      (o) => (!o.customer || !o.shippingAddress) && (o.customerPhone || o.customerName)
    );

    const customerLookupMap = new Map<string, any>();
    if (ordersNeedingCustomer.length > 0) {
      const phones = Array.from(
        new Set(
          ordersNeedingCustomer
            .map((o) => o.customerPhone?.trim())
            .filter((p): p is string => Boolean(p))
        )
      );
      const names = Array.from(
        new Set(
          ordersNeedingCustomer
            .map((o) => o.customerName?.trim())
            .filter((n): n is string => Boolean(n && n.toLowerCase() !== 'walk-in customer'))
        )
      );

      if (phones.length > 0 || names.length > 0) {
        const foundCustomers = await prisma.customer.findMany({
          where: {
            OR: [
              ...(phones.length > 0 ? [{ phone: { in: phones } }] : []),
              ...(names.length > 0 ? [{ name: { in: names } }] : []),
            ],
          },
          select: { id: true, name: true, phone: true, address: true, city: true, type: true, outstandingBalance: true },
        });

        for (const c of foundCustomers) {
          if (c.phone) customerLookupMap.set(`phone:${c.phone}`, c);
          if (c.name) customerLookupMap.set(`name:${c.name.toLowerCase()}`, c);
        }
      }
    }

    const mappedOrders = await Promise.all(orders.map(async (order) => {
      (order.items || []).forEach((it: any) => {
        it.isReturn = Boolean(it.isReturn || (typeof it.price === 'number' && it.price < 0));
      });
      const parsed = parseOrderStructuredNotes(order.notes);
      const originalTotalAmount = parsed.originalTotalAmount ?? (
        parsed.returns.length > 0
          ? order.totalAmount + parsed.returns.reduce((sum, r) => sum + (Number(r.totalReturnRefund) || 0), 0)
          : order.totalAmount
      );

      let resolvedCustomer = order.customer;
      if (!resolvedCustomer) {
        if (order.customerPhone && customerLookupMap.has(`phone:${order.customerPhone.trim()}`)) {
          resolvedCustomer = customerLookupMap.get(`phone:${order.customerPhone.trim()}`);
        } else if (order.customerName && customerLookupMap.has(`name:${order.customerName.trim().toLowerCase()}`)) {
          resolvedCustomer = customerLookupMap.get(`name:${order.customerName.trim().toLowerCase()}`);
        }
      }

      const resolvedShippingAddress =
        order.shippingAddress || resolvedCustomer?.address || null;
      const resolvedCity = order.city || resolvedCustomer?.city || null;

      const isReturnBill = Boolean(order.isReturnBill || Number(order.totalAmount) < 0);
      let appliedOffsets: any[] = [];
      if (isReturnBill) {
        const refConditions: any[] = [{ reference: { contains: String(order.id) } }];
        if (order.invoiceNumber) {
          refConditions.push({ reference: { contains: String(order.invoiceNumber) } });
        }
        appliedOffsets = await prisma.orderPayment.findMany({
          where: {
            method: 'RETURN_CREDIT',
            OR: refConditions,
          },
          include: {
            order: {
              select: { invoiceNumber: true, id: true },
            },
          },
        });
      }

      const trueReturnCreditApplied = order.returnCreditApplied > 0
        ? order.returnCreditApplied
        : (order.totalAmount < 0 ? Math.abs(order.totalAmount) - (order.refundedCashAmount || 0) : 0);

      // Reconcile effective bill total, paid amount, and due balance (handles embedded returns + realized cheques)
      const reconciled = computeReconciledOrderAmounts({
        totalAmount: order.totalAmount,
        paidAmount: order.paidAmount,
        subtotal: order.subtotal,
        discount: order.discount,
        isReturnBill,
        notes: order.notes,
        payments: order.payments,
      });

      const resolvedTotal = isReturnBill ? order.totalAmount : reconciled.effectiveTotal;
      const resolvedPaid = isReturnBill ? order.paidAmount : reconciled.effectivePaid;
      const resolvedDue = isReturnBill ? 0 : reconciled.effectiveDue;
      const resolvedStatus =
        !isReturnBill && order.status !== OrderStatus.CANCELLED && resolvedDue <= 0.01
          ? OrderStatus.PAID
          : order.status;

      return {
        ...order,
        totalAmount: resolvedTotal,
        paidAmount: resolvedPaid,
        dueAmount: resolvedDue,
        status: resolvedStatus,
        customer: resolvedCustomer,
        userRole: order.user?.role || 'SYSTEM',
        role: order.user?.role || 'SYSTEM',
        shippingAddress: resolvedShippingAddress,
        city: resolvedCity,
        returns: parsed.returns,
        originalTotalAmount,
        splitPayments: parsed.splitPayments.length > 0 ? parsed.splitPayments : undefined,
        cheques: parsed.cheques.length > 0 ? parsed.cheques : undefined,
        userNotes: parsed.userNotes,
        appliedOffsets,
        trueReturnCreditApplied,
      };
    }));

    let resultOrders = mappedOrders;
    if (isOverdueOldest || isOverdueRecent) {
      resultOrders = mappedOrders.filter(
        (order) => Math.max(0, (Number(order.totalAmount) || 0) - (Number(order.paidAmount) || 0)) > 0
      );
    }

    return {
      data: resultOrders,
      summary: {
        totalRevenue,
        totalPaid,
        totalDue,
        totalInvoices: total,
      },
      pagination: {
        total: isOverdueOldest || isOverdueRecent ? resultOrders.length : total,
        page,
        limit,
        totalPages: isOverdueOldest || isOverdueRecent ? Math.ceil(resultOrders.length / limit) || 1 : Math.ceil(total / limit) || 1,
      },
    };
  }

  /**
   * Get single invoice order details for editing in POS modal
   */
  async getInvoiceById(id: number) {
    // Automatically reconcile matured cheques for this order before returning details
    try {
      await PaymentService.reconcileMaturedCheques({ orderId: Number(id) });
    } catch (reconcileErr) {
      console.error('[OrderService.getInvoiceById] Warning: Failed to reconcile matured cheques:', reconcileErr);
    }

    const order = await prisma.order.findUnique({
      where: { id: Number(id) },
      include: {
        customer: {
          select: {
            id: true,
            name: true,
            phone: true,
            address: true,
            city: true,
            type: true,
            outstandingBalance: true,
            repId: true,
            rep: { select: { id: true, name: true } },
          },
        },
        payments: {
          orderBy: { createdAt: 'asc' },
        },
        items: {
          include: {
            variant: {
              include: {
                product: {
                  select: {
                    id: true,
                    name: true,
                    images: { orderBy: { order: 'asc' }, select: { imageUrl: true } },
                  },
                },
                images: { select: { imageUrl: true }, take: 1 },
              },
            },
          },
        },
        user: { select: { id: true, name: true, role: true } },
      },
    });

    if (!order) {
      throw new HttpException(404, `Invoice #${id} not found`);
    }

    // If order has no linked customer, automatically look up customer by phone or name
    if (!order.customer && (order.customerPhone || order.customerName)) {
      const cleanPhone = order.customerPhone ? String(order.customerPhone).replace(/[^0-9]/g, '').slice(-9) : '';
      const rawName = order.customerName ? String(order.customerName).trim() : '';

      const matchedCustomer = await prisma.customer.findFirst({
        where: {
          OR: [
            ...(order.customerPhone ? [{ phone: order.customerPhone }] : []),
            ...(cleanPhone ? [{ phone: { contains: cleanPhone } }] : []),
            ...(rawName && rawName.toLowerCase() !== 'walk-in customer' ? [{ name: rawName }] : []),
          ],
        },
        select: {
          id: true,
          name: true,
          phone: true,
          address: true,
          city: true,
          type: true,
          outstandingBalance: true,
          repId: true,
          rep: { select: { id: true, name: true } },
        },
      });

      if (matchedCustomer) {
        (order as any).customer = matchedCustomer;
        if (!order.customerId) (order as any).customerId = matchedCustomer.id;
      }
    }

    const targetCustId = order.customerId || (order as any).customer?.id;
    if (targetCustId) {
      const freshCustomer = await prisma.customer.findUnique({
        where: { id: Number(targetCustId) },
        select: {
          id: true,
          name: true,
          phone: true,
          address: true,
          city: true,
          type: true,
          outstandingBalance: true,
          repId: true,
          rep: { select: { id: true, name: true } },
        },
      });
      if (freshCustomer) {
        (order as any).customer = freshCustomer;
      }
    }

    // Attach resolved customer address into shippingAddress fallback for frontend print parities
    if (order.customer?.address && !order.shippingAddress) {
      (order as any).shippingAddress = order.customer.address;
    }
    if (order.customer?.city && !order.city) {
      (order as any).city = order.customer.city;
    }

    // Parse structured notes and return history if present
    const parsed = parseOrderStructuredNotes(order.notes);
    (order.items || []).forEach((it: any, idx: number) => {
      it.isReturn = Boolean(it.isReturn || (typeof it.price === 'number' && it.price < 0));
      if (parsed.itemVariants.length > 0 && parsed.itemVariants[idx]) {
        it.size = parsed.itemVariants[idx].size;
        it.color = parsed.itemVariants[idx].color;
        it.selectedSize = parsed.itemVariants[idx].size;
        it.selectedColor = parsed.itemVariants[idx].color;
      }
    });

    const originalTotalAmount = parsed.originalTotalAmount ?? (
      parsed.returns.length > 0
        ? order.totalAmount + parsed.returns.reduce((sum, r) => sum + (Number(r.totalReturnRefund) || 0), 0)
        : order.totalAmount
    );

    // Attach line-level discount properties if itemDiscounts array exists
    if (parsed.itemDiscounts && parsed.itemDiscounts.length > 0) {
      (order.items || []).forEach((it: any, idx: number) => {
        if (parsed.itemDiscounts && parsed.itemDiscounts[idx]) {
          it.discountType = parsed.itemDiscounts[idx].discountType;
          it.discountInput = parsed.itemDiscounts[idx].discountInput;
        }
      });
    }

    const isReturnBill = Boolean(order.isReturnBill || Number(order.totalAmount) < 0);
    let appliedOffsets: any[] = [];
    if (isReturnBill) {
      const refConditions: any[] = [{ reference: { contains: String(order.id) } }];
      if (order.invoiceNumber) {
        refConditions.push({ reference: { contains: String(order.invoiceNumber) } });
      }
      appliedOffsets = await prisma.orderPayment.findMany({
        where: {
          method: 'RETURN_CREDIT',
          OR: refConditions,
        },
        include: {
          order: {
            select: { invoiceNumber: true, id: true },
          },
        },
      });
    }

    const trueReturnCreditApplied = order.returnCreditApplied > 0
      ? order.returnCreditApplied
      : (order.totalAmount < 0 ? Math.abs(order.totalAmount) - (order.refundedCashAmount || 0) : 0);

    return {
      ...order,
      appliedOffsets,
      trueReturnCreditApplied,
      splitPayments: parsed.splitPayments.length > 0 ? parsed.splitPayments : undefined,
      cheques: parsed.cheques.length > 0 ? parsed.cheques : undefined,
      returns: parsed.returns,
      originalTotalAmount,
      userNotes: parsed.userNotes,
      discountType: parsed.discountType || (parsed.rawParsed?.discountType),
      discountInput: parsed.discountInput !== undefined ? parsed.discountInput : parsed.rawParsed?.discountInput,
      discountRate: parsed.discountRate !== undefined ? parsed.discountRate : parsed.rawParsed?.discountRate,
      itemDiscounts: parsed.itemDiscounts || parsed.rawParsed?.itemDiscounts,
    };
  }

  /**
   * Update existing invoice:
   * 1. Reverts previous item inventory stock and deducts updated item inventory stock.
   * 2. Recalculates credit due delta and increments/decrements customer outstandingBalance atomically.
   * 3. Performs FIFO allocation of settledDueAmount across older unpaid customer orders.
   */
  async updateInvoiceOrder(
    orderId: number,
    data: {
      source?: OrderSource; // Allows switching between POS_RETAIL and POS_WHOLESALE
      customerId?: number;
      customerName?: string;
      customerPhone?: string;
      items: {
        variantId: number;
        quantity: number;
        unitPrice: number;
        discount?: number;
        price: number;
      }[];
      subtotal: number;
      discount?: number;
      discountType?: string;
      discountInput?: number;
      discountRate?: number;
      totalAmount: number;
      paidAmount: number;
      settledDueAmount?: number;
      excessMode?: string;
      paymentMethod: string;
      notes?: string;
      splitPayments?: Array<{
        id?: string;
        method: string;
        amount: number | string;
        date?: string | Date;
        chequeNumber?: string;
        bankName?: string;
        reference?: string;
      }>;
      cheques?: Array<{
        chequeNumber?: string;
        bankName?: string;
        chequeDate?: string | Date;
        amount: number | string;
      }>;
    },
    currentUser?: { id?: number | string; userId?: number | string; role?: string; name?: string; email?: string }
  ) {
    const updatedOrder = await prisma.$transaction(async (tx) => {
      const existing = await tx.order.findUnique({
        where: { id: orderId },
        include: { items: true },
      });

      if (!existing) {
        throw new HttpException(404, `Invoice #${orderId} not found`);
      }

      // Role & Ownership Validation: REPs can only edit invoices they authored
      if (currentUser) {
        const userRole = String(currentUser.role || '').toUpperCase();
        const requestingUserId = Number(currentUser.id ?? currentUser.userId);

        if (userRole === 'REP') {
          const isOwner = Number(existing.userId) === requestingUserId;
          if (!isOwner) {
            throw new HttpException(
              403,
              'Unauthorized: Representatives can only edit invoices they authored'
            );
          }
        }
      }

      // 1. Revert previous stock (decrement returns if restocked, increment standard items)
      for (const oldItem of existing.items) {
        if (oldItem.isReturn) {
          if (oldItem.restockedToMain) {
            await decrementRestockedVariantStockTx(tx, oldItem.variantId, oldItem.quantity, oldItem.sizeBreakdownJson);
          }
          await tx.returnInventoryItem.deleteMany({
            where: { orderItemId: oldItem.id },
          });
        } else {
          await restoreVariantStockTx(tx, oldItem.variantId, oldItem.quantity, oldItem.sizeBreakdownJson);
        }
      }

      // 2. Validate and adjust new stock (deduct standard items, stage returns in return inventory)
      for (const newItem of data.items) {
        // Return items (isReturn === true or Return Bill mode) bypass warehouse stock availability checks
        const isRet = Boolean((data as any).isReturnBill || (newItem as any).isReturn || newItem.quantity < 0);
        const absQty = Math.abs(newItem.quantity);
        const variant = await tx.productVariant.findUnique({
          where: { id: newItem.variantId },
          include: { product: { select: { name: true } } },
        });

        if (!variant) {
          throw new HttpException(404, `Product variant #${newItem.variantId} not found`);
        }

        if (isRet) {
          // Staged into Return Inventory; do not directly increment variant stock
        } else {
          const itemBreakdown = (newItem as any).sizeBreakdownJson ?? (newItem as any).sizeBreakdown ?? null;
          await deductVariantStockTx(tx, variant, absQty, itemBreakdown);
        }
      }

      // 3. Bulletproof Financial and Customer Credit Delta Sync
      // Signed arithmetic: when an invoice is negative (returns), oldTotal/newTotal is signed negative.
      const isReturnBill = Boolean(
        (existing as any).isReturnBill ||
        (data as any).isReturnBill ||
        Number(data.totalAmount) < 0 ||
        Number(existing.totalAmount) < 0
      );

      const oldTotal = isReturnBill
        ? -Math.abs(Number(existing.totalAmount || 0))
        : Number(existing.totalAmount || 0);
      const oldPaid = isReturnBill ? 0 : Number(existing.paidAmount || 0);
      const oldCreditDue = isReturnBill ? oldTotal : Math.max(0, oldTotal - oldPaid);
      const oldSettledDue = Number((existing as any).settledDueAmount || 0);

      const newTotal = isReturnBill
        ? -Math.abs(Number(data.totalAmount ?? existing.totalAmount ?? 0))
        : Number(data.totalAmount || 0);
      const newPaid = isReturnBill ? 0 : Math.min(newTotal, Math.max(0, Number(data.paidAmount || 0)));
      const newCreditDue = isReturnBill ? newTotal : Math.max(0, newTotal - newPaid);
      const newSettledDue = data.settledDueAmount !== undefined ? Math.max(0, Number(data.settledDueAmount) || 0) : oldSettledDue;

      const normalizedReturnMethod = String(data.paymentMethod || existing.paymentMethod || '').toUpperCase();
      const isReturnCreditMode = isReturnBill && (normalizedReturnMethod === 'CREDIT' || normalizedReturnMethod === 'RETURN_CREDIT');
      const isReturnCashMode = isReturnBill && !isReturnCreditMode;
      const absNewReturnVal = isReturnBill ? Math.abs(newTotal) : 0;

      const requestedRefundCash = (data as any).excessCashRefund !== undefined
        ? Math.max(0, Number((data as any).excessCashRefund) || 0)
        : ((data as any).refundedCashAmount !== undefined
          ? Math.max(0, Number((data as any).refundedCashAmount) || 0)
          : Number(existing.refundedCashAmount || 0));

      const refundedCash = isReturnBill
        ? (isReturnCashMode ? absNewReturnVal : Math.min(absNewReturnVal, requestedRefundCash))
        : requestedRefundCash;
      const newReturnCreditApplied = isReturnBill
        ? (isReturnCashMode ? 0 : Math.max(0, Math.round((absNewReturnVal - refundedCash) * 100) / 100))
        : Number(existing.returnCreditApplied || 0);

      let targetCustomerId = data.customerId ? Number(data.customerId) : existing.customerId;
      let targetCustomer: any = null;

      if (targetCustomerId) {
        targetCustomer = await tx.customer.findUnique({
          where: { id: targetCustomerId },
          select: { id: true, name: true, phone: true, address: true, city: true, type: true, outstandingBalance: true, creditLimit: true },
        });
      } else if (data.customerPhone || data.customerName) {
        const cleanPhone = data.customerPhone ? String(data.customerPhone).replace(/[^0-9]/g, '').slice(-9) : '';
        const rawName = data.customerName ? String(data.customerName).trim() : '';

        targetCustomer = await tx.customer.findFirst({
          where: {
            OR: [
              ...(data.customerPhone ? [{ phone: data.customerPhone }] : []),
              ...(cleanPhone ? [{ phone: { contains: cleanPhone } }] : []),
              ...(rawName && rawName.toLowerCase() !== 'walk-in customer' ? [{ name: rawName }] : []),
            ],
          },
          select: { id: true, name: true, phone: true, address: true, city: true, type: true, outstandingBalance: true, creditLimit: true },
        });

        if (targetCustomer) {
          targetCustomerId = targetCustomer.id;
        }
      }

      const resolvedShippingAddress = (data as any).shippingAddress || (data as any).customerAddress || targetCustomer?.address || existing.shippingAddress || null;
      const resolvedCity = (data as any).city || (data as any).customerCity || targetCustomer?.city || existing.city || null;

      if (isReturnCreditMode && !targetCustomerId) {
        throw new HttpException(
          400,
          'Please select a registered customer to settle return credit against existing credit balance, or switch Payment Method to Cash Refund.'
        );
      }

      if (targetCustomerId || (isReturnBill && existing.customerId)) {
        const custId = Number(targetCustomerId || existing.customerId);
        const isCustomerChanged = Boolean(existing.customerId && targetCustomerId && existing.customerId !== targetCustomerId);

        if (isReturnBill) {
          // Determine prior credit applied to customer balance so switching CASH <-> CREDIT reverses cleanly
          const oldMethodUpper = String(existing.paymentMethod || '').toUpperCase();
          const oldWasCredit = oldMethodUpper === 'CREDIT' || oldMethodUpper === 'RETURN_CREDIT' || Number(existing.returnCreditApplied || 0) > 0;
          const oldCreditApplied = oldWasCredit
            ? (Number(existing.returnCreditApplied || 0) > 0
              ? Number(existing.returnCreditApplied)
              : Math.max(0, Math.abs(oldTotal) - Number(existing.refundedCashAmount || 0)))
            : 0;

          if (isCustomerChanged || !targetCustomerId) {
            if (existing.customerId && oldCreditApplied > 0) {
              await tx.customer.update({
                where: { id: existing.customerId },
                data: { outstandingBalance: { increment: oldCreditApplied } },
              });
            }
            if (targetCustomerId && newReturnCreditApplied > 0) {
              await tx.customer.update({
                where: { id: Number(targetCustomerId) },
                data: { outstandingBalance: { decrement: newReturnCreditApplied } },
              });
            }
          } else {
            // Same customer: apply exact net delta between newReturnCreditApplied and oldCreditApplied
            // (If switching CREDIT -> CASH, newReturnCreditApplied is 0 so creditDelta is negative, restoring balance)
            const creditDelta = Math.round((newReturnCreditApplied - oldCreditApplied) * 100) / 100;
            if (Math.abs(creditDelta) > 0.001) {
              await tx.customer.update({
                where: { id: custId },
                data: { outstandingBalance: { decrement: creditDelta } },
              });
            }
          }
        } else if (targetCustomerId) {
          // Standard Sales Invoice customer debt sync
          // 1. If settledDueAmount increased (or customer changed), apply incremental FIFO Settlement on previous unpaid invoices
          const settledDueToApply = isCustomerChanged
            ? newSettledDue
            : Math.max(0, Math.round((newSettledDue - oldSettledDue) * 100) / 100);

          if (settledDueToApply > 0) {
            // Master Receipt for bulk debt settlement during invoice update
            const masterReceiptNumber = `REC-${Date.now().toString(36).toUpperCase()}`;
            const masterReceipt = await tx.customerReceipt.create({
              data: {
                receiptNumber: masterReceiptNumber,
                customerId: custId,
                totalAmount: settledDueToApply,
                paymentMethod: data.paymentMethod || 'CASH',
                reference: `Settled from POS Invoice #${existing.invoiceNumber || orderId}`,
                receiptDate: new Date(),
                notes: `Allocated to previous unpaid invoices from Invoice #${existing.invoiceNumber || orderId}`,
              },
            });

            // Pre-resolve primary CHEQUE metadata from request payload so settled previous bills
            // share the exact same chequeGroupId, reference, and chequeDate as the current order.
            let remainingToSettle = settledDueToApply;
            const splitChq = Array.isArray(data.splitPayments)
              ? data.splitPayments.find((s: any) => String(s?.method || '').toUpperCase() === 'CHEQUE' && Number(s?.amount) > 0)
              : undefined;
            const directChq = Array.isArray(data.cheques)
              ? data.cheques.find((c: any) => Number(c?.amount) > 0)
              : undefined;
            const isChequeSettle =
              Boolean(splitChq || directChq) || String(data.paymentMethod || '').toUpperCase() === 'CHEQUE';
            const updateSettleMethod = isChequeSettle ? 'CHEQUE' : String(data.paymentMethod || 'CASH').toUpperCase();
            const updateSettleChequeGroupId = isChequeSettle
              ? ((splitChq as any)?.chequeGroupId || (directChq as any)?.chequeGroupId || generateChequeGroupId())
              : undefined;
            if (splitChq && updateSettleChequeGroupId) {
              (splitChq as any).chequeGroupId = updateSettleChequeGroupId;
            }
            if (directChq && updateSettleChequeGroupId) {
              (directChq as any).chequeGroupId = updateSettleChequeGroupId;
            }
            const rawUpdateChqDate = (splitChq as any)?.date || (splitChq as any)?.chequeDate || directChq?.chequeDate;
            const parsedUpdateChqDate = rawUpdateChqDate ? new Date(rawUpdateChqDate) : undefined;
            const updateSettleChequeDate =
              parsedUpdateChqDate && !isNaN(parsedUpdateChqDate.getTime()) ? parsedUpdateChqDate : undefined;
            const updateSettleRef = splitChq
              ? (`Cheque #${splitChq.chequeNumber || ''}${splitChq.bankName ? ` (${splitChq.bankName})` : ''}`.trim() || splitChq.reference || `Settled from POS Invoice #${orderId}`)
              : directChq
              ? (`Cheque #${directChq.chequeNumber || ''}${directChq.bankName ? ` (${directChq.bankName})` : ''}`.trim() || `Settled from POS Invoice #${orderId}`)
              : `Settled from POS Invoice #${orderId}`;
            const unpaidOrders = await tx.order.findMany({
              where: {
                customerId: custId,
                id: { not: orderId },
                status: { not: OrderStatus.CANCELLED },
              },
              orderBy: { createdAt: 'asc' },
            });

            for (const prevOrder of unpaidOrders) {
              if (remainingToSettle <= 0) break;
              const unpaidAmount = Math.max(0, Math.round((Number(prevOrder.totalAmount) - Number(prevOrder.paidAmount)) * 100) / 100);
              if (unpaidAmount > 0) {
                const settleForThis = Math.min(unpaidAmount, remainingToSettle);
                const newPrevPaid = Math.round((Number(prevOrder.paidAmount) + settleForThis) * 100) / 100;
                const isPrevPaid = newPrevPaid >= Number(prevOrder.totalAmount);

                await tx.order.update({
                  where: { id: prevOrder.id },
                  data: {
                    paidAmount: newPrevPaid,
                    status: isPrevPaid ? OrderStatus.PAID : prevOrder.status,
                    updatedAt: new Date(),
                  },
                });

                await tx.orderPayment.create({
                  data: {
                    orderId: prevOrder.id,
                    amount: settleForThis,
                    method: updateSettleMethod,
                    reference: updateSettleRef,
                    ...(updateSettleChequeGroupId
                      ? {
                          chequeDate: updateSettleChequeDate,
                          chequeStatus: ChequeStatus.PENDING,
                          chequeGroupId: updateSettleChequeGroupId,
                        }
                      : {}),
                    customerReceiptId: masterReceipt.id,
                    createdAt: new Date(),
                  },
                });

                remainingToSettle = Math.round((remainingToSettle - settleForThis) * 100) / 100;
              }
            }
          }

          // 2. Rollback previous customer's debt if customer was changed
          if (isCustomerChanged && existing.customerId) {
            const oldInvoiceDue = Math.max(0, oldTotal - oldPaid);
            await tx.customer.update({
              where: { id: existing.customerId },
              data: { outstandingBalance: { decrement: oldInvoiceDue } },
            });
            const targetCustBal = Number(targetCustomer?.outstandingBalance || 0);
            const newBal = Math.max(0, Math.round((targetCustBal + newCreditDue - settledDueToApply) * 100) / 100);
            await tx.customer.update({
              where: { id: custId },
              data: { outstandingBalance: newBal },
            });
          } else {
            const oldInvoiceDue = Math.max(0, oldTotal - oldPaid);
            const balanceDelta = (newCreditDue - oldInvoiceDue) - settledDueToApply;
            if (Math.abs(balanceDelta) > 0.001) {
              const currentCustBal = Number(targetCustomer?.outstandingBalance || 0);
              const newBal = Math.max(0, Math.round((currentCustBal + balanceDelta) * 100) / 100);
              await tx.customer.update({
                where: { id: custId },
                data: { outstandingBalance: newBal },
              });
            }
          }
        }
      }

      // 4. Update order items and sync payments ledger
      await tx.orderItem.deleteMany({ where: { orderId } });
      await tx.orderPayment.deleteMany({ where: { orderId } });

      let paymentCreateEntries: any[] = [];
      if (isReturnBill) {
        if (refundedCash > 0) {
          paymentCreateEntries = [
            {
              amount: -refundedCash,
              method: 'CASH',
              reference: isReturnCashMode ? 'Cash refund for Return Bill' : 'Excess cash refund for Return Bill',
            },
          ];
        }
      } else if (data.splitPayments && Array.isArray(data.splitPayments) && data.splitPayments.length > 0) {
        paymentCreateEntries = data.splitPayments
          .filter((s) => Number(s.amount) > 0)
          .map((s) => {
            let ref = s.reference || '';
            if (s.method === 'CHEQUE') {
              ref = `Cheque #${s.chequeNumber || ''}${s.bankName ? ` (${s.bankName})` : ''}`.trim() || ref || 'Cheque Payment';
            } else if (s.method === 'BANK_TRANSFER' && s.bankName) {
              ref = `Bank Transfer (${s.bankName})${ref ? `: ${ref}` : ''}`;
            }
            let parsedChequeDate: Date | undefined = undefined;
            const rawSplitDate = s.date || (s as any).chequeDate;
            if (rawSplitDate) {
              const d = new Date(rawSplitDate);
              if (!isNaN(d.getTime())) {
                parsedChequeDate = d;
              }
            }
            if (String(s.method || '').toUpperCase() === 'CHEQUE' && !parsedChequeDate) {
              throw new HttpException(400, 'Maturity Date is required for cheque payments.');
            }
            return {
              amount: Number(s.amount),
              method: s.method || 'CASH',
              reference: ref || `${s.method} Payment`,
              chequeDate: parsedChequeDate,
              ...(String(s.method || '').toUpperCase() === 'CHEQUE'
                ? {
                    chequeStatus: ChequeStatus.PENDING,
                    chequeGroupId: (s as any).chequeGroupId || generateChequeGroupId(),
                  }
                : {}),
            };
          });
      } else if (data.cheques && Array.isArray(data.cheques) && data.cheques.length > 0) {
        paymentCreateEntries = data.cheques
          .filter((c) => Number(c.amount) > 0)
          .map((c) => {
            const parsedChqDate = c.chequeDate ? new Date(c.chequeDate) : undefined;
            if (!parsedChqDate || isNaN(parsedChqDate.getTime())) {
              throw new HttpException(400, 'Maturity Date is required for cheque payments.');
            }
            return {
              amount: Number(c.amount),
              method: 'CHEQUE',
              reference: `Cheque #${c.chequeNumber || ''}${c.bankName ? ` (${c.bankName})` : ''}`.trim() || 'Cheque Payment',
              chequeDate: parsedChqDate,
              chequeStatus: ChequeStatus.PENDING,
              chequeGroupId: (c as any).chequeGroupId || generateChequeGroupId(),
            };
          });
      } else if (newPaid > 0) {
        const singleUpdateMethod = data.paymentMethod === 'CREDIT' ? 'CASH' : (data.paymentMethod || 'CASH');
        paymentCreateEntries = [
          {
            amount: newPaid,
            method: singleUpdateMethod,
            ...(String(singleUpdateMethod).toUpperCase() === 'CHEQUE'
              ? {
                  chequeStatus: ChequeStatus.PENDING,
                  chequeGroupId: generateChequeGroupId(),
                }
              : {}),
          },
        ];
      }

      let rawNoteCandidate = data.notes !== undefined ? data.notes : existing.notes;
      let cleanUserNote = rawNoteCandidate || '';
      while (typeof cleanUserNote === 'string' && cleanUserNote.trim().startsWith('{')) {
        try {
          const parsed = JSON.parse(cleanUserNote);
          cleanUserNote = parsed.userNotes || '';
        } catch {
          break;
        }
      }

      const itemVariants = (data.items || []).map((i: any) => ({
        variantId: Number(i.variantId),
        size: i.size || i.selectedSize || '',
        color: i.color || i.selectedColor || '',
      }));
      const hasItemVariants = itemVariants.some((iv: any) => iv.size || iv.color);

      const itemDiscounts = (data.items || []).map((i: any) => ({
        discountType: (i as any).discountType || 'FIXED',
        discountInput: (i as any).discountInput !== undefined && (i as any).discountInput !== '' ? Number((i as any).discountInput) : 0,
        discount: Number(i.discount) || 0,
      }));
      const hasItemDiscounts = itemDiscounts.some((id: any) => id.discount > 0 || id.discountInput > 0);
      const hasOrderDiscount = (data as any).discountType || (data as any).discountInput !== undefined;

      const existingParsed = parseOrderStructuredNotes(existing.notes);

      let finalOrderNotes: string | null = cleanUserNote || null;
      if (
        (data.splitPayments && data.splitPayments.length > 0) ||
        (data.cheques && data.cheques.length > 0) ||
        hasItemVariants ||
        hasItemDiscounts ||
        hasOrderDiscount ||
        existingParsed.returns.length > 0
      ) {
        try {
          finalOrderNotes = JSON.stringify({
            ...existingParsed.rawParsed,
            userNotes: cleanUserNote,
            splitPayments: data.splitPayments || existingParsed.splitPayments || [],
            cheques: data.cheques || (data.splitPayments ? data.splitPayments.filter((s) => s.method === 'CHEQUE') : existingParsed.cheques || []),
            itemVariants: hasItemVariants ? itemVariants : existingParsed.itemVariants,
            discountType: (data as any).discountType || existingParsed.discountType,
            discountInput: (data as any).discountInput !== undefined ? (data as any).discountInput : existingParsed.discountInput,
            discountRate: (data as any).discountRate !== undefined ? (data as any).discountRate : existingParsed.discountRate,
            itemDiscounts: hasItemDiscounts ? itemDiscounts : existingParsed.itemDiscounts,
            returns: existingParsed.returns,
            originalTotalAmount: existingParsed.originalTotalAmount,
          });
        } catch {
          finalOrderNotes = cleanUserNote || null;
        }
      }

      const updatedOrder = await tx.order.update({
        where: { id: orderId },
        data: {
          source: data.source || existing.source || OrderSource.POS_RETAIL, // Accurately updates Wholesale vs Retail mode
          customerId: targetCustomerId || null,
          customerName: data.customerName || targetCustomer?.name || existing.customerName || 'Walk-in Customer',
          customerPhone: data.customerPhone || targetCustomer?.phone || existing.customerPhone || null,
          shippingAddress: resolvedShippingAddress,
          city: resolvedCity,
          subtotal: Number(data.subtotal),
          discount: Number(data.discount) || 0,
          discountType: (data as any).discountType === 'PERCENT' ? 'PERCENT' : 'AMOUNT',
          discountValue: Number((data as any).discountValue ?? (data as any).discountInput) || 0,
          totalAmount: newTotal,
          paidAmount: newPaid,
          settledDueAmount: newSettledDue,
          paymentMethod: isReturnBill
            ? (isReturnCashMode ? 'CASH' : (normalizedReturnMethod === 'RETURN_CREDIT' ? 'RETURN_CREDIT' : 'CREDIT'))
            : (newCreditDue > 0 ? 'CREDIT' : data.paymentMethod || 'CASH'),
          notes: finalOrderNotes,
          refundedCashAmount: refundedCash,
          returnCreditApplied: newReturnCreditApplied,
          returnTargetOrderId: (data as any).returnTargetOrderId !== undefined
            ? ((data as any).returnTargetOrderId ? Number((data as any).returnTargetOrderId) : null)
            : (existing as any).returnTargetOrderId ?? null,
          isReturnBill: isReturnBill,
          status: isReturnBill ? OrderStatus.PAID : (newPaid >= newTotal ? OrderStatus.PAID : OrderStatus.PROCESSING),
          items: {
            create: data.items.map((i) => {
              const isRet = Boolean((i as any).isReturn || Number(i.quantity) < 0 || Number(i.price) < 0);
              const absQty = Math.abs(Number(i.quantity));
              const absPrice = i.price !== undefined && !isNaN(Number(i.price))
                ? Math.abs(Number(i.price))
                : Math.max(0, absQty * (Number(i.unitPrice) || 0) - (Number(i.discount) || 0));
              return {
                variantId: i.variantId,
                quantity: absQty,
                unitPrice: Number(i.unitPrice) || 0,
                discount: Number(i.discount) || 0,
                discountType: (i as any).discountType === 'PERCENT' ? 'PERCENT' : 'AMOUNT',
                discountValue: Number((i as any).discountValue ?? (i as any).discountInput) || 0,
                price: isRet ? -absPrice : absPrice,
                isReturn: isRet,
                returnReason: (i as any).returnReason || 'UNSOLD',
                restockedToMain: false,
                sizeBreakdownJson: serializeSizeBreakdownJson(
                  parseSizeBreakdownJson((i as any).sizeBreakdownJson ?? (i as any).sizeBreakdown)
                ),
              };
            }),
          },
          payments: paymentCreateEntries.length > 0 ? { create: paymentCreateEntries } : undefined,
        },
        include: {
          items: {
            include: {
              variant: {
                include: {
                  product: { select: { name: true } },
                },
              },
            },
          },
          customer: true,
          user: { select: { id: true, name: true, role: true } },
        },
      });

      // Stage new returned items into dedicated Return Inventory ledger
      for (const it of updatedOrder.items) {
        if (it.isReturn) {
          await tx.returnInventoryItem.create({
            data: {
              orderId: updatedOrder.id,
              orderItemId: it.id,
              productId: it.variant.productId,
              variantId: it.variantId,
              quantity: it.quantity,
              restockedQty: 0,
              reason: it.returnReason || 'UNSOLD',
              status: 'IN_RETURN_STOCK',
              sizeBreakdownJson: it.sizeBreakdownJson || null,
            },
          });
        }
      }

      if (targetCustomerId) {
        const freshCustomer = await tx.customer.findUnique({
          where: { id: Number(targetCustomerId) },
        });
        if (freshCustomer) {
          (updatedOrder as any).customer = freshCustomer;
        }
      }

      return updatedOrder;
    });

    /**
     * ========================================================================
     * SSE REAL-TIME CROSS-DEVICE BROADCAST HOOK
     * ========================================================================
     * Executed strictly AFTER prisma.$transaction has committed successfully.
     * Event names: 'invoice_updated' and 'order_updated' (strictly match frontend listeners).
     */
    try {
      broadcastLiveEvent('invoice_updated', updatedOrder);
      broadcastLiveEvent('order_updated', updatedOrder);
    } catch (sseErr) {
      console.error('[SSE Broadcast] Failed to broadcast invoice_updated / order_updated after transaction commit:', sseErr);
    }

    return updatedOrder;
  }

  /**
   * Delete invoice with scoped authorization, automatic inventory stock roll-back, and customer credit adjustment
   * 
   * Authorization Invariant:
   * - ADMIN: Global unrestricted deletion authority across all order types and creators.
   * - REP: Scoped strictly to wholesale invoices created by the requesting sales representative (ownership validation).
   * - OTHER: 403 Forbidden.
   * 
   * Atomic Transaction Integrity:
   * 1. Validates invoice existence and ownership constraints.
   * 2. Automatically restores / rolls back inventory stock quantities for all line item variants.
   * 3. Decrements any unpaid credit balance from linked customer's outstanding balance ledger.
   * 4. Permanently cascades/deletes order items, payment records, and the parent order atomically.
   * 
   * @param orderId ID of the invoice order to delete
   * @param currentUser Optional authenticated user context containing id / userId and role
   */
  async deleteInvoiceOrder(
    orderId: number,
    currentUser?: { id?: number | string; userId?: number | string; role?: string; name?: string; email?: string }
  ) {
    const result = await prisma.$transaction(async (tx) => {
      const order = await tx.order.findUnique({
        where: { id: orderId },
        include: { items: true },
      });

      if (!order) {
        throw new HttpException(404, `Invoice #${orderId} not found`);
      }

      // Role & Ownership Validation: REPs are strictly not permitted to delete invoices
      if (currentUser) {
        const userRole = String(currentUser.role || '').toUpperCase();
        if (userRole === 'REP') {
          throw new HttpException(
            403,
            'Sales Representatives are not permitted to delete invoices'
          );
        }
        if (userRole !== 'ADMIN') {
          throw new HttpException(
            403,
            'Unauthorized: Insufficient permissions to delete invoices'
          );
        }
      }

      // 1. Rollback stock & clean up return items
      const returnInventoryItems = await tx.returnInventoryItem.findMany({
        where: { orderId },
      });

      for (const item of order.items) {
        if (!item.isReturn) {
          // Standard sold item: increment stock back into inventory (including size-wise breakdown)
          await restoreVariantStockTx(tx, item.variantId, item.quantity, item.sizeBreakdownJson);
        } else {
          // Return item: decrement stock if it had been restocked into warehouse inventory
          const linkedReturn = returnInventoryItems.find(
            (r) => r.orderItemId === item.id || (r.variantId === item.variantId && r.orderId === orderId)
          );
          const restockedQty =
            linkedReturn?.restockedQty ||
            (linkedReturn?.status === 'RESTOCKED' || (linkedReturn as any)?.restockDecision === 'RESTOCKED'
              ? item.quantity
              : 0);

          if (restockedQty > 0) {
            await decrementRestockedVariantStockTx(
              tx,
              item.variantId,
              restockedQty,
              linkedReturn?.sizeBreakdownJson || item.sizeBreakdownJson
            );
          }
        }
      }

      // Clean up linked ReturnInventoryItem records
      await tx.returnInventoryItem.deleteMany({
        where: { orderId },
      });

      // 2. Accurately synchronize customer outstanding balance from remaining active orders
      if (order.customerId) {
        const remainingCustomerOrders = await tx.order.findMany({
          where: {
            customerId: order.customerId,
            id: { not: orderId },
            status: { not: OrderStatus.CANCELLED },
          },
          select: { totalAmount: true, paidAmount: true },
        });
        // Signed arithmetic: credit returns offsetting existing receivables
        const trueRemainingDue = remainingCustomerOrders.reduce(
          (sum, o) => {
            const tot = Number(o.totalAmount) || 0;
            const pd = Number(o.paidAmount) || 0;
            return sum + (tot < 0 ? tot : Math.max(0, tot - pd));
          },
          0
        );
        await tx.customer.update({
          where: { id: order.customerId },
          data: { outstandingBalance: Math.round(trueRemainingDue * 100) / 100 },
        });
      }

      // 3. Atomically delete items, payments, and order
      await tx.orderItem.deleteMany({ where: { orderId } });
      await tx.orderPayment.deleteMany({ where: { orderId } });
      await tx.order.delete({ where: { id: orderId } });

      return {
        success: true,
        message: `Invoice #${orderId} deleted successfully and inventory stock restored`,
      };
    });

    /**
     * ========================================================================
     * SSE REAL-TIME CROSS-DEVICE BROADCAST HOOK
     * ========================================================================
     * Executed strictly AFTER prisma.$transaction has committed successfully.
     * Event names: 'invoice_deleted' and 'order_deleted' (strictly match frontend listeners).
     */
    try {
      broadcastLiveEvent('invoice_deleted', { id: Number(orderId), invoiceId: Number(orderId) });
      broadcastLiveEvent('order_deleted', { id: Number(orderId), orderId: Number(orderId) });
    } catch (sseErr) {
      console.error('[SSE Broadcast] Failed to broadcast invoice_deleted / order_deleted after transaction commit:', sseErr);
    }

    return result;
  }

  /**
   * Safely toggle or update Rep Dispatch Tracking status on an invoice.
   * Records whether the order/invoice was dispatched with a sales representative
   * and captures the operator's role (e.g. ADMIN, STAFF, CASHIER, REP).
   */
  async toggleInvoiceDispatch(
    orderId: number,
    options?: { isDispatched?: boolean },
    user?: { role?: string; userId?: number; name?: string }
  ) {
    const existing = await prisma.order.findUnique({
      where: { id: Number(orderId) },
      select: { id: true, isDispatched: true, dispatchedByRole: true, invoiceNumber: true },
    });

    if (!existing) {
      throw new Error(`Target invoice #${orderId} could not be found.`);
    }

    const nextIsDispatched = typeof options?.isDispatched === 'boolean'
      ? options.isDispatched
      : !existing.isDispatched;

    const operatorRole = user?.role ? String(user.role).toUpperCase() : 'ADMIN';
    const nextDispatchedByRole = nextIsDispatched ? operatorRole : null;

    const updatedOrder = await prisma.order.update({
      where: { id: Number(orderId) },
      data: {
        isDispatched: nextIsDispatched,
        dispatchedByRole: nextDispatchedByRole,
      },
      select: {
        id: true,
        invoiceNumber: true,
        isDispatched: true,
        dispatchedByRole: true,
        updatedAt: true,
      },
    });

    /**
     * SSE Real-time Cross-Device Broadcast Hook for dispatch tracking toggle
     */
    try {
      broadcastLiveEvent('invoice_updated', updatedOrder);
    } catch (sseErr) {
      console.error('[SSE Broadcast] Failed to broadcast invoice_updated on dispatch toggle:', sseErr);
    }

    return updatedOrder;
  }

  /**
   * Delegates PDF rendering to dedicated InvoicePdfService with fully hydrated variant & customer models
   */
  async generateInvoicePdf(orderId: number) {
    const order = await prisma.order.findUnique({
      where: { id: Number(orderId) },
      include: {
        customer: true,
        payments: {
          orderBy: { createdAt: 'asc' },
        },
        items: {
          include: {
            variant: {
              include: {
                product: true,
              },
            },
          },
        },
      },
    });

    if (!order) {
      throw new HttpException(404, `Invoice #${orderId} not found`);
    }

    // Attach resolved customer address into shippingAddress fallback for identical receipt alignment
    if (!order.customer && (order.customerPhone || order.customerName)) {
      const cleanPhone = order.customerPhone ? String(order.customerPhone).replace(/[^0-9]/g, '').slice(-9) : '';
      const rawName = order.customerName ? String(order.customerName).trim() : '';

      const matchedCustomer = await prisma.customer.findFirst({
        where: {
          OR: [
            ...(order.customerPhone ? [{ phone: order.customerPhone }] : []),
            ...(cleanPhone ? [{ phone: { contains: cleanPhone } }] : []),
            ...(rawName && rawName.toLowerCase() !== 'walk-in customer' ? [{ name: rawName }] : []),
          ],
        },
      });

      if (matchedCustomer) {
        (order as any).customer = matchedCustomer;
      }
    }

    if (order.customer?.address && !order.shippingAddress) {
      (order as any).shippingAddress = order.customer.address;
    }
    if (order.customer?.city && !order.city) {
      (order as any).city = order.customer.city;
    }

    // Hydrate item custom size and color from notes
    if (order.notes) {
      try {
        let current: any = order.notes;
        while (typeof current === 'string' && current.trim().startsWith('{')) {
          current = JSON.parse(current);
        }
        if (typeof current === 'object' && current !== null && Array.isArray(current.itemVariants)) {
          (order.items || []).forEach((it: any, idx: number) => {
            if (current.itemVariants[idx]) {
              it.size = current.itemVariants[idx].size;
              it.color = current.itemVariants[idx].color;
              it.selectedSize = current.itemVariants[idx].size;
              it.selectedColor = current.itemVariants[idx].color;
            }
          });
        }
      } catch {}
    }

    const isReturnBill = Boolean(order.isReturnBill || Number(order.totalAmount) < 0);
    const pdfCustId = order.customerId || (order as any).customer?.id;
    if (pdfCustId) {
      const freshCustomer = await prisma.customer.findUnique({
        where: { id: Number(pdfCustId) },
      });
      if (freshCustomer) {
        (order as any).customer = freshCustomer;
      }
    }
    if (isReturnBill) {
      const refConditions: any[] = [{ reference: { contains: String(order.id) } }];
      if (order.invoiceNumber) {
        refConditions.push({ reference: { contains: String(order.invoiceNumber) } });
      }
      const appliedOffsets = await prisma.orderPayment.findMany({
        where: {
          method: 'RETURN_CREDIT',
          OR: refConditions,
        },
        include: {
          order: {
            select: { invoiceNumber: true, id: true },
          },
        },
      });
      (order as any).appliedOffsets = appliedOffsets;
    }
    const trueCreditApplied = Math.abs(Number(order.totalAmount || 0)) - (Number(order.refundedCashAmount) || 0);
    (order as any).trueReturnCreditApplied = isReturnBill ? trueCreditApplied : Number(order.returnCreditApplied || 0);

    return InvoicePdfService.generate(order);
  }


  /**
   * Settle customer outstanding balance with flexible invoice allocation strategies:
   * - FULL: Marks all unpaid customer credit invoices as fully paid.
   * - PARTIAL (FIFO): Settles oldest invoices first.
   * - PARTIAL (LIFO): Settles newest invoices first.
   * - PARTIAL (CUSTOM): Allocates payment strictly across selected invoice IDs.
   */
  async settleCustomerDebt(data: {
    customerId: number;
    amount: number;
    strategy: 'FULL' | 'FIFO' | 'LIFO' | 'CUSTOM';
    selectedInvoiceIds?: number[];
    paymentMethod?: string;
    notes?: string;
    paymentDate?: string | Date;
    payments?: Array<{
      amount: number;
      method?: string;
      paymentMethod?: string;
      reference?: string;
      chequeNumber?: string;
      bankName?: string;
      chequeDate?: string | Date;
      paymentDate?: string | Date;
      notes?: string;
    }>;
  }) {
    const { customerId, amount, strategy, selectedInvoiceIds = [], paymentMethod = 'CASH', notes, paymentDate, payments } = data;

    return prisma.$transaction(async (tx) => {
      const customer = await tx.customer.findUnique({
        where: { id: customerId },
      });

      if (!customer) {
        throw new HttpException(404, `Customer #${customerId} not found`);
      }

      if (customer.outstandingBalance <= 0) {
        throw new HttpException(400, 'Customer does not have any outstanding debt');
      }

      const paymentToApply = strategy === 'FULL' 
        ? customer.outstandingBalance 
        : Math.min(amount, customer.outstandingBalance);

      if (paymentToApply <= 0) {
        throw new HttpException(400, 'Invalid settlement amount');
      }

      // Resolve custom audit payment timestamp
      const resolvedDate = paymentDate && !isNaN(new Date(paymentDate).getTime())
        ? new Date(paymentDate)
        : new Date();

      // Query unpaid/partially paid credit invoices for this customer (Excludes CANCELLED)
      const whereCondition: any = {
        customerId,
        status: { not: OrderStatus.CANCELLED },
      };

      if (strategy === 'CUSTOM' && selectedInvoiceIds.length > 0) {
        whereCondition.id = { in: selectedInvoiceIds };
      }

      const unpaidOrders = await tx.order.findMany({
        where: whereCondition,
        orderBy: { createdAt: strategy === 'LIFO' ? 'desc' : 'asc' },
      });

      // Format consolidated payment reference for Master Receipt
      const consolidatedRef = Array.isArray(payments) && payments.length > 0
        ? payments.map((p) => {
            const parts = [p.method || p.paymentMethod || 'CASH'];
            if (p.chequeNumber) parts.push(`Chq #${p.chequeNumber}`);
            if (p.bankName) parts.push(`(${p.bankName})`);
            return `${parts.join(' ')}: Rs. ${Number(p.amount).toLocaleString()}`;
          }).join(' | ')
        : (notes?.trim() || `${strategy} Settlement`);

      // Create Master Receipt record representing full lump-sum payment
      const masterReceiptNumber = `REC-${Date.now().toString(36).toUpperCase()}`;
      const customerReceipt = await tx.customerReceipt.create({
        data: {
          receiptNumber: masterReceiptNumber,
          customerId,
          totalAmount: paymentToApply,
          paymentMethod: paymentMethod || 'CASH',
          reference: consolidatedRef.slice(0, 255),
          receiptDate: resolvedDate,
          notes: notes?.trim() || undefined,
        },
      });

      let remainingCash = paymentToApply;
      const settledInvoiceDetails: { invoiceId: number; amountSettled: number }[] = [];

      if (Array.isArray(payments) && payments.length > 0) {
        // Multi-Payment Batch Queue Allocation: assign one shared chequeGroupId per physical CHEQUE
        const paymentQueue = payments.map((p) => {
          const pMethodUpper = String(p.method || p.paymentMethod || 'CASH').toUpperCase();
          return {
            ...p,
            remaining: Number(p.amount) || 0,
            chequeGroupId: pMethodUpper === 'CHEQUE' ? generateChequeGroupId() : undefined,
          };
        });
        let pQueueIdx = 0;

        for (const order of unpaidOrders) {
          if (remainingCash <= 0) break;

          let currentDebt = Math.max(0, Math.round((Number(order.totalAmount) - Number(order.paidAmount)) * 100) / 100);
          if (currentDebt <= 0) continue;

          let orderSettledTotal = 0;

          while (currentDebt > 0 && pQueueIdx < paymentQueue.length) {
            const curPay = paymentQueue[pQueueIdx];
            if (curPay.remaining <= 0) {
              pQueueIdx++;
              continue;
            }

            const alloc = Math.min(curPay.remaining, currentDebt);
            if (alloc <= 0) {
              pQueueIdx++;
              continue;
            }

            const matYmd = curPay.chequeDate ? toColomboYMD(curPay.chequeDate) : '';
            const refSummary = [
              curPay.chequeNumber ? `Chq #${curPay.chequeNumber}` : curPay.reference,
              curPay.bankName ? `Bank: ${curPay.bankName}` : '',
              matYmd && matYmd !== 'nodate' ? `Mat: ${matYmd}` : '',
            ].filter(Boolean).join(' | ') || (notes?.trim() || 'Balance Settlement');

            const payMethodUpper = String(curPay.method || curPay.paymentMethod || 'CASH').toUpperCase();
            const parsedCurChequeDate = curPay.chequeDate ? new Date(curPay.chequeDate) : undefined;
            if (payMethodUpper === 'CHEQUE' && (!parsedCurChequeDate || isNaN(parsedCurChequeDate.getTime()))) {
              throw new HttpException(400, 'Maturity Date is required for cheque payments.');
            }

            await tx.orderPayment.create({
              data: {
                orderId: order.id,
                amount: alloc,
                method: curPay.method || curPay.paymentMethod || 'CASH',
                reference: refSummary.slice(0, 255),
                chequeDate: parsedCurChequeDate && !isNaN(parsedCurChequeDate.getTime()) ? parsedCurChequeDate : undefined,
                ...(payMethodUpper === 'CHEQUE'
                  ? {
                      chequeStatus: ChequeStatus.PENDING,
                      chequeGroupId: curPay.chequeGroupId,
                    }
                  : {}),
                customerReceiptId: customerReceipt.id,
                createdAt: curPay.paymentDate && !isNaN(new Date(curPay.paymentDate).getTime())
                  ? new Date(curPay.paymentDate)
                  : resolvedDate,
              },
            });

            curPay.remaining = Math.round((curPay.remaining - alloc) * 100) / 100;
            currentDebt = Math.round((currentDebt - alloc) * 100) / 100;
            remainingCash = Math.round((remainingCash - alloc) * 100) / 100;
            orderSettledTotal = Math.round((orderSettledTotal + alloc) * 100) / 100;

            if (curPay.remaining <= 0) {
              pQueueIdx++;
            }
          }

          if (orderSettledTotal > 0) {
            const newPaid = Math.round((Number(order.paidAmount) + orderSettledTotal) * 100) / 100;
            const isNowFullyPaid = newPaid >= Number(order.totalAmount);

            await tx.order.update({
              where: { id: order.id },
              data: {
                paidAmount: newPaid,
                status: isNowFullyPaid ? OrderStatus.PAID : order.status,
                paymentMethod: isNowFullyPaid ? (paymentMethod || 'CASH') : order.paymentMethod,
                updatedAt: new Date(),
              },
            });

            settledInvoiceDetails.push({ invoiceId: order.id, amountSettled: orderSettledTotal });
          }
        }
      } else {
        // Single payment backward-compatible flow
        const singlePayMethod = String(paymentMethod || 'CASH').toUpperCase();
        const singleChequeGroupId = singlePayMethod === 'CHEQUE' ? generateChequeGroupId() : undefined;
        for (const order of unpaidOrders) {
          if (remainingCash <= 0) break;

          const currentDebt = Math.max(0, Math.round((Number(order.totalAmount) - Number(order.paidAmount)) * 100) / 100);
          if (currentDebt <= 0) continue;

          const amountForThisOrder = strategy === 'FULL' 
            ? currentDebt 
            : Math.min(remainingCash, currentDebt);

          const newPaid = Math.round((Number(order.paidAmount) + amountForThisOrder) * 100) / 100;
          const isNowFullyPaid = newPaid >= Number(order.totalAmount);

          // Update Order balance & status
          await tx.order.update({
            where: { id: order.id },
            data: {
              paidAmount: newPaid,
              status: isNowFullyPaid ? OrderStatus.PAID : order.status,
              paymentMethod: isNowFullyPaid ? (paymentMethod || 'CASH') : order.paymentMethod,
              updatedAt: new Date(),
            },
          });

          // Add explicit payment ledger transaction for this specific invoice linked to CustomerReceipt
          await tx.orderPayment.create({
            data: {
              orderId: order.id,
              amount: amountForThisOrder,
              method: paymentMethod || 'CASH',
              reference: notes?.trim() || 'Full Balance Settlement',
              ...(singleChequeGroupId
                ? {
                    chequeStatus: ChequeStatus.PENDING,
                    chequeGroupId: singleChequeGroupId,
                  }
                : {}),
              customerReceiptId: customerReceipt.id,
              createdAt: resolvedDate,
            },
          });

          remainingCash = Math.round((remainingCash - amountForThisOrder) * 100) / 100;
          settledInvoiceDetails.push({ invoiceId: order.id, amountSettled: amountForThisOrder });
        }
      }

      // Deduct settled amount atomically from Customer outstanding balance
      const newBal = Math.max(0, Math.round((customer.outstandingBalance - paymentToApply) * 100) / 100);
      const updatedCustomer = await tx.customer.update({
        where: { id: customerId },
        data: {
          outstandingBalance: newBal,
        },
      });

      // Hydrate complete receipt with customer and all settled order payments for 80mm thermal printing
      const completeReceipt = await tx.customerReceipt.findUnique({
        where: { id: customerReceipt.id },
        include: {
          customer: {
            select: {
              id: true,
              name: true,
              phone: true,
              address: true,
              city: true,
              outstandingBalance: true,
            },
          },
          payments: {
            include: {
              order: {
                select: {
                  id: true,
                  invoiceNumber: true,
                  totalAmount: true,
                  paidAmount: true,
                  status: true,
                  createdAt: true,
                },
              },
            },
          },
        },
      });

      return {
        success: true,
        settledAmount: paymentToApply,
        remainingBalance: updatedCustomer.outstandingBalance,
        settledInvoices: settledInvoiceDetails,
        receipt: completeReceipt || customerReceipt,
      };
    });
  }

  /**
   * Get unpaid credit invoices for a specific customer to populate multi-select tags
   */
  /**
   * Get pending debt invoices leveraging indexed status values for minimal query latency
   */
  async getCustomerPendingInvoices(customerId: number) {
    const orders = await prisma.order.findMany({
      where: {
        customerId: Number(customerId),
        status: { notIn: [OrderStatus.PAID, OrderStatus.CANCELLED] },
      },
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        invoiceNumber: true,
        source: true,
        totalAmount: true,
        paidAmount: true,
        paymentMethod: true,
        createdAt: true,
        payments: {
          orderBy: { createdAt: 'asc' },
          select: {
            id: true,
            amount: true,
            method: true,
            reference: true,
            createdAt: true,
          },
        },
      },
      take: 100,
    });

    return orders
      .filter((o) => (Number(o.totalAmount) - Number(o.paidAmount)) > 0.01)
      .map((o) => {
        const due = Math.max(0, Math.round((Number(o.totalAmount) - Number(o.paidAmount)) * 100) / 100);
        return {
          id: o.id,
          orderId: o.id,
          invoiceNo: o.invoiceNumber || `INV${o.id}`,
          invoiceNumber: o.invoiceNumber || `INV${o.id}`,
          source: o.source,
          totalAmount: o.totalAmount,
          total: o.totalAmount,
          paidAmount: o.paidAmount,
          paid: o.paidAmount,
          dueAmount: due,
          due,
          createdAt: o.createdAt,
          date: new Date(o.createdAt).toISOString().split('T')[0],
          payments: o.payments,
          paymentHistory: o.payments,
        };
      });
  }

  /**
   * Process in-store invoice item return & atomic stock restoration.
   *
   * Architecture, Rollback Arithmetic & Concurrency Safeguards:
   * 1. Schema Preservation Strategy:
   *    - Operates with ZERO alterations to `schema.prisma` and without database migrations.
   *    - Maintains an immutable return audit log in `Order.notes` JSON metadata.
   * 2. Strict Concurrency Guard:
   *    - Wrapped entirely inside an isolated `prisma.$transaction`.
   *    - Reads live invoice rows, validates cumulative past returns, updates stock,
   *      and commits all financial ledger balances atomically.
   * 3. Cumulative Quantity Validation:
   *    - Sums historical returns across all previous return events for this invoice:
   *      `returnableQty = orderItem.quantity - sum(pastReturns.returnQty)`.
   *    - Throws `HttpException(400)` if requested `returnQty > returnableQty` or if total returnQty is 0.
   * 4. Atomic Inventory Restoration:
   *    - For every returned item, executes `tx.productVariant.update` with `{ stock: { increment: returnQty } }`.
   * 5. Financial Ledger Reconciliation & Due Rollback Arithmetic:
   *    - Line item amount: `amount = round(returnQty * unitPrice, 2)`.
   *    - Total refund value: `totalReturnRefund = sum(item.amount)`.
   *    - New invoice net total: `newBillTotal = max(0, order.totalAmount - totalReturnRefund)`.
   *    - Previous credit due: `oldCreditDue = max(0, order.totalAmount - order.paidAmount)`.
   *    - Due offset logic:
   *      a) If the bill had unpaid credit due (`oldCreditDue > 0`), the return refund FIRST offsets
   *         that credit due: `creditDueAdjustment = min(oldCreditDue, totalReturnRefund)`.
   *         This amount is decremented from `Customer.outstandingBalance`.
   *      b) Any refund value exceeding the credit due represents cash/tender paid by customer:
   *         `cashRefundAmount = min(order.paidAmount, totalReturnRefund - creditDueAdjustment)`.
   *         `order.paidAmount` is decremented by `cashRefundAmount`, and a negative audit entry
   *         is recorded in `OrderPayment` (`amount: -cashRefundAmount`).
   * 6. Audit Trail Recording:
   *    - Generates a globally unique `returnId` (e.g., `RET-<orderId>-<timestamp>`).
   *    - Appends the return event to `Order.notes` including items breakdown, reason, and cashier identity.
   */
  async processInvoiceReturn(
    orderId: number,
    data: ProcessReturnInput,
    user?: { userId?: number; name?: string; role?: string }
  ) {
    const result = await prisma.$transaction(async (tx) => {
      // 1. Fetch order with items, variants, linked customer, and payments
      const order = await tx.order.findUnique({
        where: { id: Number(orderId) },
        include: {
          items: {
            include: {
              variant: {
                include: {
                  product: { select: { id: true, name: true } },
                },
              },
            },
          },
          customer: true,
          payments: true,
        },
      });

      if (!order) {
        throw new HttpException(404, `Invoice #${orderId} not found`);
      }

      if (order.status === OrderStatus.CANCELLED) {
        throw new HttpException(400, `Cannot process return for cancelled invoice #${orderId}`);
      }

      // 2. Parse existing structured metadata from order.notes
      const parsedNotes = parseOrderStructuredNotes(order.notes);
      const existingReturns = parsedNotes.returns || [];

      // Calculate cumulative returned quantities per variantId
      const cumulativeReturnedQty: Record<number, number> = {};
      for (const pastRet of existingReturns) {
        for (const item of pastRet.returnedItems) {
          cumulativeReturnedQty[item.variantId] = (cumulativeReturnedQty[item.variantId] || 0) + Number(item.returnQty);
        }
      }

      // 3. Validate returned items payload
      if (!Array.isArray(data.returnedItems) || data.returnedItems.length === 0) {
        throw new HttpException(400, 'At least one item must be submitted for return');
      }

      const activeReturnsToProcess: ReturnedItemRecord[] = [];
      let totalReturnRefund = 0;

      for (const retItem of data.returnedItems) {
        const variantId = Number(retItem.variantId);
        const returnQty = Number(retItem.returnQty);

        if (!returnQty || returnQty <= 0) {
          continue; // Skip items with 0 return quantity
        }

        // Locate original order item
        const originalOrderItem = order.items.find((it) => it.variantId === variantId);
        if (!originalOrderItem) {
          throw new HttpException(400, `Item variant #${variantId} was not part of invoice #${orderId}`);
        }

        const originalPurchasedQty = originalOrderItem.quantity;
        const alreadyReturned = cumulativeReturnedQty[variantId] || 0;
        const returnableQty = originalPurchasedQty - alreadyReturned;

        if (returnQty > returnableQty) {
          const prodName = originalOrderItem.variant?.product?.name || `Variant #${variantId}`;
          throw new HttpException(
            400,
            `Return quantity (${returnQty}) for "${prodName}" exceeds remaining returnable quantity (${returnableQty}). Original purchased: ${originalPurchasedQty}, already returned: ${alreadyReturned}.`
          );
        }

        // Calculate unit price, gross return, and reclaim discount for garment shop
        const unitPrice = retItem.unitPrice !== undefined && Number(retItem.unitPrice) >= 0
          ? Number(retItem.unitPrice)
          : (originalOrderItem.unitPrice || (originalOrderItem.price / originalOrderItem.quantity));
        const grossAmount = Math.round(returnQty * unitPrice * 100) / 100;

        const originalSubtotal = Number(order.subtotal || 0);
        const originalDiscount = Number(order.discount || 0);
        const isPercentOrder = order.discountType === 'PERCENT' || parsedNotes.discountType === 'PERCENT';
        let orderDiscountPercent = 0;
        if (isPercentOrder && (Number(order.discountValue) > 0 || Number(parsedNotes.discountInput) > 0)) {
          orderDiscountPercent = Number(order.discountValue || parsedNotes.discountInput || 0);
        } else if (originalSubtotal > 0 && originalDiscount > 0) {
          orderDiscountPercent = (originalDiscount / originalSubtotal) * 100;
        }

        // Proportional Return Credit Calculation (Discount Adjustment):
        // When processing an item return, dynamically calculate the proportional discount applied to that specific item
        // Formula: Net Return Credit = (Returned Qty * Unit Price) - ((Returned Qty * Unit Price) * Global Bill Discount %)
        // Example: For 25 items at Rs. 2,090 with a 5% global bill discount:
        // 52,250 - (52,250 * 0.05) = 49,637.50.
        const itemDiscShare = originalOrderItem.discount && originalOrderItem.quantity > 0
          ? Math.round((Number(originalOrderItem.discount) * (returnQty / originalOrderItem.quantity)) * 100) / 100
          : 0;
        const itemTotal = Math.max(0, Math.round((grossAmount - itemDiscShare) * 100) / 100);
        const billDiscShare = orderDiscountPercent > 0
          ? Math.round((itemTotal * (orderDiscountPercent / 100)) * 100) / 100
          : 0;
        const discountReclaimedByShop = Math.round((itemDiscShare + billDiscShare) * 100) / 100;
        const amount = Math.max(0, Math.round((itemTotal - billDiscShare) * 100) / 100);
        totalReturnRefund += amount;

        // Extract variant descriptor
        const size = (originalOrderItem as any).size || originalOrderItem.variant?.size || '';
        const color = (originalOrderItem as any).color || originalOrderItem.variant?.color || '';
        const variantName = [size, color].filter(Boolean).join('/') || undefined;

        activeReturnsToProcess.push({
          variantId,
          productId: retItem.productId || originalOrderItem.variant?.productId,
          productName: originalOrderItem.variant?.product?.name || 'Garment Item',
          variantName,
          sku: originalOrderItem.variant?.sku,
          returnQty,
          unitPrice,
          amount,
        });
      }

      if (activeReturnsToProcess.length === 0 || totalReturnRefund <= 0) {
        throw new HttpException(400, 'Return must contain at least one item with a quantity greater than zero');
      }

      totalReturnRefund = Math.round(totalReturnRefund * 100) / 100;
      const returnTimestamp = new Date();
      const returnId = `RET-${order.id}-${Date.now().toString(36).toUpperCase()}`;
      const recordedBy = data.recordedBy || user?.name || (user?.userId ? `User #${user.userId}` : 'Cashier');
      const returnReason = (data.reason || 'Customer Request').trim();

      // 4. Atomic Inventory Restoration: increment ProductVariant.stock (and sizeStockJson) and log in Return Inventory
      for (const item of activeReturnsToProcess) {
        const itemBreakdown = (item as any).sizeBreakdownJson ?? (item as any).sizeBreakdown ?? null;
        await restoreVariantStockTx(tx, item.variantId, item.returnQty, itemBreakdown);

        const originalOrderItem = order.items.find((it) => it.variantId === item.variantId);
        await tx.returnInventoryItem.create({
          data: {
            orderId: order.id,
            orderItemId: originalOrderItem?.id || null,
            productId: item.productId || originalOrderItem?.variant?.productId || null,
            variantId: item.variantId,
            quantity: item.returnQty,
            restockedQty: item.returnQty,
            reason: returnReason,
            status: 'RESTOCKED',
            sizeBreakdownJson: serializeSizeBreakdownJson(parseSizeBreakdownJson(itemBreakdown)),
            notes: `In-store return processed (${returnId})`,
          },
        });
      }

      // 5. Financial Ledger Reconciliation & Due Rollback Arithmetic
      const oldBillTotal = order.totalAmount;
      const oldPaidAmount = order.paidAmount;
      const oldCreditDue = Math.max(0, Math.round((oldBillTotal - oldPaidAmount) * 100) / 100);

      const newBillTotal = Math.max(0, Math.round((oldBillTotal - totalReturnRefund) * 100) / 100);

      let creditDueAdjustment = 0;
      let cashRefundAmount = 0;

      if (oldCreditDue > 0) {
        creditDueAdjustment = Math.min(oldCreditDue, totalReturnRefund);
        const excessRefund = totalReturnRefund - creditDueAdjustment;
        if (excessRefund > 0) {
          cashRefundAmount = Math.min(oldPaidAmount, excessRefund);
        }
      } else {
        // Bill was fully paid: entire return value is refunded to customer
        cashRefundAmount = Math.min(oldPaidAmount, totalReturnRefund);
      }

      const newPaidAmount = Math.max(0, Math.round((oldPaidAmount - cashRefundAmount) * 100) / 100);
      const newCreditDue = Math.max(0, Math.round((newBillTotal - newPaidAmount) * 100) / 100);

      // Decrement customer outstanding debt by the credit offset amount
      if (order.customerId && creditDueAdjustment > 0) {
        await tx.customer.update({
          where: { id: order.customerId },
          data: {
            outstandingBalance: { decrement: creditDueAdjustment },
          },
        });
      }

      // Record negative order payment entry if cash/paid was refunded
      if (cashRefundAmount > 0) {
        await tx.orderPayment.create({
          data: {
            orderId: order.id,
            amount: -cashRefundAmount,
            method: order.paymentMethod || 'CASH',
            reference: `Cash Refund: Item Return (${data.reason || 'Customer Return'})`,
          },
        });
      }

      // 6. Build Return Record & Update Order
      const returnRecord: ReturnRecord = {
        returnId,
        returnDate: returnTimestamp.toISOString(),
        returnedItems: activeReturnsToProcess,
        totalReturnRefund,
        reason: returnReason,
        recordedBy,
        creditDueAdjustment,
        cashRefundAmount,
      };

      const updatedReturnsList = [...existingReturns, returnRecord];
      const originalTotalAmount = parsedNotes.originalTotalAmount ?? oldBillTotal;

      const updatedNotesPayload = JSON.stringify({
        ...parsedNotes.rawParsed,
        userNotes: parsedNotes.userNotes,
        originalTotalAmount,
        returns: updatedReturnsList,
      });

      const updatedOrder = await tx.order.update({
        where: { id: order.id },
        data: {
          totalAmount: newBillTotal,
          paidAmount: newPaidAmount,
          // Transition to PAID immediately when return credit + existing payments settle the bill
          status: newCreditDue <= 0.01 ? OrderStatus.PAID : order.status,
          notes: updatedNotesPayload,
          updatedAt: returnTimestamp,
        },
        include: {
          customer: {
            select: { id: true, name: true, phone: true, outstandingBalance: true },
          },
          items: {
            include: {
              variant: {
                include: {
                  product: { select: { id: true, name: true } },
                },
              },
            },
          },
          payments: {
            orderBy: { createdAt: 'desc' },
          },
          user: { select: { id: true, name: true, role: true } },
        },
      });

      return {
        success: true,
        returnRecord,
        order: {
          ...updatedOrder,
          returns: updatedReturnsList,
          originalTotalAmount,
          newBillTotal,
          newPaidAmount,
          newCreditDue,
          creditDueAdjustment,
          cashRefundAmount,
        },
      };
    });

    /**
     * SSE Real-time Cross-Device Broadcast Hook for returns processing
     */
    try {
      broadcastLiveEvent('invoice_updated', result.order);
    } catch (sseErr) {
      console.error('[SSE Broadcast] Failed to broadcast invoice_updated on item return:', sseErr);
    }

    return result;
  }

  /**
   * ----------------------------------------------------
   * RETURN INVENTORY MANAGEMENT PIPELINE
   * ----------------------------------------------------
   */

  /**
   * Retrieve all items currently logged in the return inventory ledger
   */
  async getReturnInventory() {
    const items = await prisma.returnInventoryItem.findMany({
      orderBy: { createdAt: 'desc' },
      include: {
        order: {
          select: {
            id: true,
            invoiceNumber: true,
            customerName: true,
            customerPhone: true,
            createdAt: true,
          },
        },
        product: {
          select: {
            id: true,
            name: true,
            images: { select: { imageUrl: true }, take: 1 },
          },
        },
        variant: {
          select: {
            id: true,
            sku: true,
            size: true,
            color: true,
            stock: true,
            wholesalePrice: true,
            retailPrice: true,
          },
        },
      },
    });

    return items.map((item) => ({
      ...item,
      order: item.order
        ? {
            ...item.order,
            orderNumber: item.order.invoiceNumber || `INV-${item.order.id}`,
          }
        : null,
    }));
  }

  /**
   * Move eligible items from Return Inventory back into sellable ProductVariant.stock
   * Safely handles missing payload properties and executes in a transactional block.
   */
  async restockReturnItem(returnItemId: number, restockQty?: number) {
    return prisma.$transaction(async (tx) => {
      const returnItem = await tx.returnInventoryItem.findUnique({
        where: { id: returnItemId },
        include: { variant: true, orderItem: true },
      });

      if (!returnItem) {
        throw new HttpException(404, 'Return inventory item not found');
      }

      const availableToRestock = Math.max(0, (returnItem.quantity || 0) - (returnItem.restockedQty || 0));
      if (availableToRestock <= 0) {
        throw new HttpException(400, 'This return item has already been fully restocked to main inventory');
      }

      const qtyToApply = restockQty && restockQty > 0
        ? Math.min(availableToRestock, restockQty)
        : availableToRestock;

      // 1. Increment product variant main sellable stock (and sizeStockJson) if variant exists in DB
      if (returnItem.variantId) {
        await restoreVariantStockTx(tx, returnItem.variantId, qtyToApply, returnItem.sizeBreakdownJson);
      }

      const newRestockedQty = (returnItem.restockedQty || 0) + qtyToApply;
      const isFullyRestocked = newRestockedQty >= returnItem.quantity;

      // 2. Update return inventory ledger record with valid schema select fields
      const updated = await tx.returnInventoryItem.update({
        where: { id: returnItemId },
        data: {
          restockedQty: newRestockedQty,
          status: isFullyRestocked ? 'RESTOCKED' : 'PARTIALLY_RESTOCKED',
        },
        include: {
          product: {
            select: {
              id: true,
              name: true,
              images: { select: { imageUrl: true }, take: 1 },
            },
          },
          variant: true,
          order: {
            select: {
              id: true,
              invoiceNumber: true,
              customerName: true,
              customerPhone: true,
            },
          },
        },
      });

      // 3. If linked to an order item and fully restocked, mark restockedToMain: true
      if (returnItem.orderItemId && isFullyRestocked) {
        await tx.orderItem.update({
          where: { id: returnItem.orderItemId },
          data: { restockedToMain: true },
        });
      }

      return {
        ...updated,
        order: updated.order
          ? {
              ...updated.order,
              orderNumber: updated.order.invoiceNumber || `INV-${updated.order.id}`,
            }
          : null,
      };
    });
  }
}



export const orderService = new OrderService();