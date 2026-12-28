import { prisma } from '../lib/prisma.ts';
import { HttpException } from '../middleware/error.middleware.ts';
import { OrderStatus, PurchasePaymentStatus, ChequeStatus } from '@prisma/client';
import { computeReconciledOrderAmounts } from '../utils/orderLedger.ts';
import {
  generateChequeGroupId,
  computePhysicalChequeGroupKey,
  consolidatePhysicalCheques,
  extractDescriptionTags,
  filterConsolidatedCheques,
  toColomboYMD,
} from '../utils/chequeConsolidator.ts';

export interface EditPaymentDTO {
  amount?: number;
  paymentDate?: string | Date;
  reference?: string;
  method?: string;
  notes?: string; // Optional audit note / reason
  purchaseId?: number;
  type?: 'customer' | 'supplier';
  chequeDate?: string | Date;
  chequeStatus?: ChequeStatus | string;
  chequeDescription?: string;
  targetOrderId?: number;
}

export class PaymentService {
  private static lastGlobalReconcileAt = 0;
  private static reconcileInFlight: Promise<{ reconciledCount: number; reconciledIds: number[] }> | null = null;
  private static readonly RECONCILE_THROTTLE_MS = 30_000;

  /**
   * Enforces permanent immutability on returned (BOUNCED) cheques across the target
   * payment and all sibling rows in its physical cheque group.
   */
  private static async assertChequeNotBouncedTx(
    tx: any,
    orderPayment: any,
    explicitPaymentIds?: number[]
  ): Promise<void> {
    if (String(orderPayment?.method || '').toUpperCase() !== 'CHEQUE') {
      return;
    }
    if (String(orderPayment?.chequeStatus || '').toUpperCase() === 'BOUNCED') {
      throw new HttpException(
        400,
        'Returned (bounced) cheques are permanently locked and cannot be edited or modified.'
      );
    }
    const siblings = await this.resolveSiblingChequePayments(tx, orderPayment, explicitPaymentIds);
    if (siblings.some((s: any) => String(s?.chequeStatus || '').toUpperCase() === 'BOUNCED')) {
      throw new HttpException(
        400,
        'Returned (bounced) cheques are permanently locked and cannot be edited or modified.'
      );
    }
  }

  /**
   * Void / Delete Payment with automated ledger and debt balance rollback
   */
  static async deletePayment(
    paymentId: number,
    options?: { type?: 'customer' | 'supplier'; purchaseId?: number }
  ) {
    if (!paymentId || isNaN(paymentId)) {
      throw new HttpException(400, 'A valid Payment ID is required.');
    }

    return await prisma.$transaction(async (tx) => {
      // 1. Check if explicitly marked as supplier payment or purchaseId provided
      if (options?.type === 'supplier' || options?.purchaseId) {
        return await this.deleteSupplierPaymentTx(tx, paymentId, options?.purchaseId);
      }

      // 2. Try Customer OrderPayment first
      const orderPayment = await tx.orderPayment.findUnique({
        where: { id: paymentId },
        include: {
          order: {
            include: { customer: true },
          },
        },
      });

      if (orderPayment) {
        await this.assertChequeNotBouncedTx(tx, orderPayment);

        const voidedAmount = Number(orderPayment.amount) || 0;
        const currentPaid = Number(orderPayment.order.paidAmount) || 0;
        const newPaidAmount = Math.max(0, Math.round((currentPaid - voidedAmount) * 100) / 100);
        const orderTotal = Number(orderPayment.order.totalAmount) || 0;
        const isFullyPaid = newPaidAmount >= orderTotal;

        // Revert Order paidAmount and status
        await tx.order.update({
          where: { id: orderPayment.orderId },
          data: {
            paidAmount: newPaidAmount,
            status: isFullyPaid ? OrderStatus.PAID : OrderStatus.PROCESSING,
            updatedAt: new Date(),
          },
        });

        // Revert Customer outstanding credit balance
        if (orderPayment.order.customerId) {
          await tx.customer.update({
            where: { id: orderPayment.order.customerId },
            data: {
              outstandingBalance: {
                increment: voidedAmount,
              },
            },
          });
        }

        // Delete payment ledger record
        await tx.orderPayment.delete({
          where: { id: paymentId },
        });

        return {
          success: true,
          type: 'customer',
          message: `Customer payment of Rs. ${voidedAmount.toFixed(2)} voided and balance reversed.`,
          voidedAmount,
          newPaidAmount,
          customerId: orderPayment.order.customerId,
          orderId: orderPayment.orderId,
        };
      }

      // 3. If not in OrderPayment, check if it's a supplier purchase payment
      return await this.deleteSupplierPaymentTx(tx, paymentId, options?.purchaseId);
    });
  }

  /**
   * Helper to void a Supplier Purchase payment within transaction
   */
  private static async deleteSupplierPaymentTx(tx: any, paymentId: number, purchaseId?: number) {
    let targetPurchase: any = null;

    if (purchaseId) {
      targetPurchase = await tx.buyRawMaterial.findUnique({
        where: { id: Number(purchaseId) },
      });
    } else {
      // Search across purchases that might contain this payment ID in notes JSON
      const purchasesWithNotes = await tx.buyRawMaterial.findMany({
        where: {
          notes: { contains: String(paymentId) },
        },
        take: 5,
      });

      if (purchasesWithNotes.length > 0) {
        targetPurchase = purchasesWithNotes[0];
      }
    }

    if (targetPurchase) {
      let paymentsList: any[] = [];
      let originalNotesText = '';

      try {
        if (targetPurchase.notes && targetPurchase.notes.startsWith('{') && targetPurchase.notes.includes('"payments"')) {
          const parsed = JSON.parse(targetPurchase.notes);
          paymentsList = Array.isArray(parsed.payments) ? parsed.payments : [];
          originalNotesText = parsed.userNotes || '';
        }
      } catch {
        paymentsList = [];
      }

      const paymentIdx = paymentsList.findIndex((p: any) => Number(p.id) === Number(paymentId));
      if (paymentIdx !== -1) {
        const targetPayment = paymentsList[paymentIdx];
        const voidedAmount = Number(targetPayment.amount) || 0;
        const currentPaid = Number(targetPurchase.paidAmount) || 0;
        const newPaid = Math.max(0, Math.round((currentPaid - voidedAmount) * 100) / 100);
        const total = Number(targetPurchase.totalAmount) || 0;

        let newStatus: PurchasePaymentStatus = PurchasePaymentStatus.DUE;
        if (newPaid >= total) {
          newStatus = PurchasePaymentStatus.PAID;
        } else if (newPaid > 0) {
          newStatus = PurchasePaymentStatus.PARTIAL;
        }

        // Remove payment item from JSON ledger
        paymentsList.splice(paymentIdx, 1);

        const updatedNotesPayload = JSON.stringify({
          userNotes: originalNotesText,
          payments: paymentsList,
        });

        // 1. Update purchase order
        await tx.buyRawMaterial.update({
          where: { id: targetPurchase.id },
          data: {
            paidAmount: newPaid,
            paymentStatus: newStatus,
            notes: updatedNotesPayload,
            updatedAt: new Date(),
          },
        });

        // 2. Increment supplier shop credit balance (debt increases by voided amount)
        await tx.rawMaterialShop.update({
          where: { id: targetPurchase.rawMaterialShopId },
          data: {
            creditBalance: {
              increment: voidedAmount,
            },
          },
        });

        // 3. Clean up any linked SupplierPayment table row if present
        try {
          await tx.supplierPayment.deleteMany({
            where: {
              buyRawMaterialId: targetPurchase.id,
              amount: voidedAmount,
            },
          });
        } catch {
          // ignore if none exists
        }

        return {
          success: true,
          type: 'supplier',
          message: `Supplier payment of Rs. ${voidedAmount.toFixed(2)} voided and debt balance restored.`,
          voidedAmount,
          newPaid,
          purchaseId: targetPurchase.id,
          shopId: targetPurchase.rawMaterialShopId,
        };
      }
    }

    // Check if directly in supplierPayment table
    const supplierPayment = await tx.supplierPayment.findUnique({
      where: { id: paymentId },
    });

    if (supplierPayment) {
      const voidedAmount = Number(supplierPayment.amount) || 0;

      if (supplierPayment.buyRawMaterialId) {
        const p = await tx.buyRawMaterial.findUnique({ where: { id: supplierPayment.buyRawMaterialId } });
        if (p) {
          const newPaid = Math.max(0, p.paidAmount - voidedAmount);
          const newStatus = newPaid >= p.totalAmount ? PurchasePaymentStatus.PAID : (newPaid > 0 ? PurchasePaymentStatus.PARTIAL : PurchasePaymentStatus.DUE);
          await tx.buyRawMaterial.update({
            where: { id: p.id },
            data: { paidAmount: newPaid, paymentStatus: newStatus },
          });
        }
      }

      await tx.rawMaterialShop.update({
        where: { id: supplierPayment.rawMaterialShopId },
        data: { creditBalance: { increment: voidedAmount } },
      });

      await tx.supplierPayment.delete({
        where: { id: paymentId },
      });

      return {
        success: true,
        type: 'supplier',
        message: `Supplier payment of Rs. ${voidedAmount.toFixed(2)} voided.`,
        voidedAmount,
      };
    }

    throw new HttpException(404, 'Payment record not found.');
  }

  /**
   * Edit Payment details (Amount, Date, Reference, Method, Cheque Info) with optional audit note & delta calculation
   */
  static async editPayment(paymentId: number, data: EditPaymentDTO) {
    if (!paymentId || isNaN(paymentId)) {
      throw new HttpException(400, 'A valid Payment ID is required.');
    }

    const auditNote = data.notes?.trim() || 'Payment details adjusted';

    return await prisma.$transaction(async (tx) => {
      // 1. Check Supplier Purchase Payment
      if (data.type === 'supplier' || data.purchaseId) {
        const supAmount = data.amount !== undefined ? Math.round(Number(data.amount) * 100) / 100 : undefined;
        if (supAmount !== undefined && (isNaN(supAmount) || supAmount <= 0)) {
          throw new HttpException(400, 'Payment amount must be greater than Rs. 0.00.');
        }
        return await this.editSupplierPaymentTx(tx, paymentId, supAmount || 0, data, auditNote);
      }

      // 2. Try Customer OrderPayment
      const orderPayment = await tx.orderPayment.findUnique({
        where: { id: paymentId },
        include: {
          order: {
            include: { customer: true },
          },
        },
      });

      if (orderPayment) {
        await this.assertChequeNotBouncedTx(tx, orderPayment);

        const sourceOrderId = orderPayment.orderId;
        const requestedTargetOrderId =
          data.targetOrderId !== undefined && data.targetOrderId !== null
            ? Number(data.targetOrderId)
            : undefined;
        const isReassigning =
          requestedTargetOrderId !== undefined &&
          !isNaN(requestedTargetOrderId) &&
          requestedTargetOrderId > 0 &&
          requestedTargetOrderId !== sourceOrderId;

        const oldAmount = Number(orderPayment.amount) || 0;
        const newAmount = data.amount !== undefined ? Math.round(Number(data.amount) * 100) / 100 : oldAmount;
        if (isNaN(newAmount) || newAmount <= 0) {
          throw new HttpException(400, 'Payment amount must be greater than Rs. 0.00.');
        }

        const delta = Math.round((newAmount - oldAmount) * 100) / 100;
        const currentPaid = Number(orderPayment.order.paidAmount) || 0;
        const orderTotal = Number(orderPayment.order.totalAmount) || 0;
        const newPaidAmount = isReassigning
          ? Math.max(0, Math.round((currentPaid - oldAmount) * 100) / 100)
          : Math.round((currentPaid + delta) * 100) / 100;

        let targetOrderForReassign: any = null;
        let targetOrderNewPaid = 0;

        if (isReassigning && requestedTargetOrderId) {
          if (String(orderPayment.chequeStatus || '').toUpperCase() === 'BOUNCED') {
            throw new HttpException(400, 'Cannot reassign a bounced cheque payment.');
          }
          targetOrderForReassign = await tx.order.findUnique({
            where: { id: requestedTargetOrderId },
          });
          if (!targetOrderForReassign) {
            throw new HttpException(404, `Target invoice #${requestedTargetOrderId} not found.`);
          }
          if (targetOrderForReassign.customerId !== orderPayment.order.customerId) {
            throw new HttpException(
              400,
              `Selected invoice #${targetOrderForReassign.invoiceNumber || targetOrderForReassign.id} does not belong to this customer.`
            );
          }
          if (targetOrderForReassign.status === OrderStatus.CANCELLED) {
            throw new HttpException(
              400,
              `Selected invoice #${targetOrderForReassign.invoiceNumber || targetOrderForReassign.id} is cancelled.`
            );
          }
          if (targetOrderForReassign.isReturnBill || Number(targetOrderForReassign.totalAmount) < 0) {
            throw new HttpException(400, 'Cannot reassign payment onto a Return Bill.');
          }

          const targetDue = Math.max(
            0,
            Math.round((Number(targetOrderForReassign.totalAmount) - Number(targetOrderForReassign.paidAmount)) * 100) / 100
          );
          if (newAmount > targetDue + 0.01) {
            throw new HttpException(
              400,
              `Selected invoice #${targetOrderForReassign.invoiceNumber || targetOrderForReassign.id} only has Rs. ${targetDue.toFixed(2)} remaining due.`
            );
          }
          targetOrderNewPaid = Math.round((Number(targetOrderForReassign.paidAmount) + newAmount) * 100) / 100;
        } else {
          if (newPaidAmount < 0) {
            throw new HttpException(400, 'Edited amount results in negative paid total for this invoice.');
          }

          if (newPaidAmount > orderTotal) {
            throw new HttpException(
              400,
              `Total paid amount (Rs. ${newPaidAmount.toFixed(2)}) cannot exceed the invoice total of Rs. ${orderTotal.toFixed(2)}.`
            );
          }
        }

        const isFullyPaid = newPaidAmount >= orderTotal - 0.01;
        const resolvedDate = data.paymentDate && !isNaN(new Date(data.paymentDate).getTime())
          ? new Date(data.paymentDate)
          : orderPayment.createdAt;

        // 1. Update Order paidAmount and status on source (and target when reassigning)
        if (isReassigning && targetOrderForReassign) {
          await tx.order.update({
            where: { id: sourceOrderId },
            data: {
              paidAmount: newPaidAmount,
              status: newPaidAmount >= orderTotal - 0.01 ? OrderStatus.PAID : OrderStatus.PROCESSING,
              updatedAt: new Date(),
            },
          });
          const isTargetFullyPaid = targetOrderNewPaid >= Number(targetOrderForReassign.totalAmount) - 0.01;
          await tx.order.update({
            where: { id: targetOrderForReassign.id },
            data: {
              paidAmount: targetOrderNewPaid,
              status: isTargetFullyPaid ? OrderStatus.PAID : OrderStatus.PROCESSING,
              updatedAt: new Date(),
            },
          });
        } else if (delta !== 0) {
          await tx.order.update({
            where: { id: sourceOrderId },
            data: {
              paidAmount: newPaidAmount,
              status: isFullyPaid ? OrderStatus.PAID : OrderStatus.PROCESSING,
              updatedAt: new Date(),
            },
          });
        }

        // 2. Adjust Customer outstanding credit balance with net difference (delta)
        if (orderPayment.order.customerId && delta !== 0) {
          await tx.customer.update({
            where: { id: orderPayment.order.customerId },
            data: {
              outstandingBalance: {
                decrement: delta, // If amount increased (delta > 0), debt decreases. If decreased (delta < 0), debt increases.
              },
            },
          });
        }

        // 3. Resolve cheque date and status (strictly require Maturity Date for CHEQUE payments)
        const targetMethod = String(data.method || orderPayment.method || '').toUpperCase();
        let resolvedChequeDate: Date | null | undefined = undefined;
        if (data.chequeDate !== undefined) {
          if (data.chequeDate && !isNaN(new Date(data.chequeDate).getTime())) {
            resolvedChequeDate = new Date(data.chequeDate);
          } else {
            resolvedChequeDate = null;
          }
        }
        if (targetMethod === 'CHEQUE') {
          const effectiveChequeDate =
            resolvedChequeDate !== undefined ? resolvedChequeDate : orderPayment.chequeDate;
          if (!effectiveChequeDate || isNaN(new Date(effectiveChequeDate).getTime())) {
            throw new HttpException(400, 'Maturity Date is required for cheque payments.');
          }
        }

        let resolvedChequeStatus: any = undefined;
        if (data.chequeStatus) {
          const rawStatus = String(data.chequeStatus).toUpperCase();
          if (rawStatus === 'REALIZED' || rawStatus === 'CLEARED') {
            resolvedChequeStatus = 'CLEARED';
          } else if (rawStatus === 'BOUNCED') {
            resolvedChequeStatus = 'BOUNCED';
          } else {
            resolvedChequeStatus = 'PENDING';
          }
        }

        // 4. Update OrderPayment record (including target order reassignment when requested)
        let formattedRef = data.reference !== undefined
          ? (data.reference.trim() ? `${data.reference.trim()}` : null)
          : orderPayment.reference;

        if (isReassigning && targetOrderForReassign && data.reference === undefined) {
          const sourceLabel = orderPayment.order.invoiceNumber || `INV${sourceOrderId}`;
          const baseRef = (formattedRef || 'Return credit applied').replace(/\s*\(Reassigned from [^)]+\)/gi, '').trim();
          formattedRef = `${baseRef} (Reassigned from #${sourceLabel})`;
        }

        const updatedPayment = await tx.orderPayment.update({
          where: { id: paymentId },
          data: {
            ...(isReassigning && targetOrderForReassign ? { orderId: targetOrderForReassign.id } : {}),
            amount: newAmount,
            method: data.method || orderPayment.method,
            reference: formattedRef,
            createdAt: resolvedDate,
            ...(resolvedChequeDate !== undefined ? { chequeDate: resolvedChequeDate } : {}),
            ...(resolvedChequeStatus !== undefined ? { chequeStatus: resolvedChequeStatus } : {}),
            ...(data.chequeDescription !== undefined
              ? { chequeDescription: data.chequeDescription?.trim() || null }
              : {}),
          },
        });

        // If reassigning a RETURN_CREDIT payment, sync returnTargetOrderId on the originating Return Bill for audit consistency
        if (
          isReassigning &&
          targetOrderForReassign &&
          String(orderPayment.method || '').toUpperCase() === 'RETURN_CREDIT' &&
          orderPayment.order.customerId
        ) {
          const refMatch = String(orderPayment.reference || '').match(/Invoice\s*#([A-Za-z0-9-]+)/i);
          if (refMatch && refMatch[1]) {
            const token = refMatch[1];
            const numericToken = Number(token.replace(/^INV/i, ''));
            const returnBill = await tx.order.findFirst({
              where: {
                customerId: orderPayment.order.customerId,
                isReturnBill: true,
                OR: [
                  { invoiceNumber: token },
                  ...(!isNaN(numericToken) && numericToken > 0 ? [{ id: numericToken }] : []),
                ],
              },
            });
            if (returnBill) {
              await tx.order.update({
                where: { id: returnBill.id },
                data: { returnTargetOrderId: targetOrderForReassign.id },
              });
            }
          }
        }

        // 4b. If this is a CHEQUE payment, propagate shared metadata (chequeDate, createdAt/paymentDate,
        //     chequeStatus, reference, chequeDescription) across all sibling rows in the same physical cheque group
        //     so multi-invoice allocations stay 100% synchronized.
        const touchedOrderIds = new Set<number>([sourceOrderId]);
        if (isReassigning && targetOrderForReassign) {
          touchedOrderIds.add(targetOrderForReassign.id);
        }
        if (targetMethod === 'CHEQUE') {
          const siblings = await this.resolveSiblingChequePayments(tx, orderPayment);
          const siblingIdsToSync = siblings.filter((s: any) => s.id !== paymentId).map((s: any) => s.id);
          if (siblingIdsToSync.length > 0) {
            await tx.orderPayment.updateMany({
              where: { id: { in: siblingIdsToSync } },
              data: {
                method: data.method || orderPayment.method,
                reference: formattedRef,
                createdAt: resolvedDate,
                ...(resolvedChequeDate !== undefined ? { chequeDate: resolvedChequeDate } : {}),
                ...(resolvedChequeStatus !== undefined ? { chequeStatus: resolvedChequeStatus } : {}),
                ...(data.chequeDescription !== undefined
                  ? { chequeDescription: data.chequeDescription?.trim() || null }
                  : {}),
              },
            });
            for (const s of siblings) {
              if (s.orderId) touchedOrderIds.add(s.orderId);
            }
          }
        }

        // 5. Re-sync Order.paidAmount & Order.status from all valid non-BOUNCED OrderPayment rows
        //    across every affected order so status transitions (e.g. CLEARED <-> PENDING or BOUNCED)
        //    and legacy sync drift heal atomically.
        let finalPaidAmount = newPaidAmount;
        let customerBalanceDelta = 0;
        for (const oid of touchedOrderIds) {
          const freshOrder = await tx.order.findUnique({
            where: { id: oid },
            include: { payments: true },
          });
          if (!freshOrder) continue;
          const prevOrderPaid = Number(freshOrder.paidAmount) || 0;
          const reconciled = computeReconciledOrderAmounts({
            totalAmount: freshOrder.totalAmount,
            paidAmount:
              oid === sourceOrderId
                ? Math.max(0, newPaidAmount)
                : isReassigning && targetOrderForReassign && oid === targetOrderForReassign.id
                  ? Math.max(0, targetOrderNewPaid)
                  : prevOrderPaid,
            subtotal: freshOrder.subtotal,
            discount: freshOrder.discount,
            isReturnBill: freshOrder.isReturnBill,
            notes: freshOrder.notes,
            payments: freshOrder.payments,
          });
          if (oid === (isReassigning && targetOrderForReassign ? targetOrderForReassign.id : sourceOrderId)) {
            finalPaidAmount = reconciled.effectivePaid;
          }
          const targetStatus =
            reconciled.effectiveDue <= 0.01 ? OrderStatus.PAID : OrderStatus.PROCESSING;

          if (
            Math.abs(reconciled.effectiveTotal - Number(freshOrder.totalAmount)) > 0.01 ||
            Math.abs(reconciled.effectivePaid - prevOrderPaid) > 0.01 ||
            freshOrder.status !== targetStatus
          ) {
            // Track any additional paid-amount change beyond the primary delta already applied
            const baselinePaid =
              oid === sourceOrderId
                ? newPaidAmount
                : isReassigning && targetOrderForReassign && oid === targetOrderForReassign.id
                  ? targetOrderNewPaid
                  : prevOrderPaid;
            if (oid !== sourceOrderId || resolvedChequeStatus !== undefined) {
              const extraDelta = Math.round((reconciled.effectivePaid - baselinePaid) * 100) / 100;
              customerBalanceDelta = Math.round((customerBalanceDelta + extraDelta) * 100) / 100;
            }
            await tx.order.update({
              where: { id: freshOrder.id },
              data: {
                totalAmount: reconciled.effectiveTotal,
                paidAmount: reconciled.effectivePaid,
                status: targetStatus,
                updatedAt: new Date(),
              },
            });
          }
        }

        if (orderPayment.order.customerId && customerBalanceDelta !== 0) {
          await tx.customer.update({
            where: { id: orderPayment.order.customerId },
            data: {
              outstandingBalance: {
                decrement: customerBalanceDelta,
              },
            },
          });
        }

        return {
          success: true,
          type: 'customer',
          message: isReassigning && targetOrderForReassign
            ? `Payment reassigned from #${orderPayment.order.invoiceNumber || `INV${sourceOrderId}`} to #${targetOrderForReassign.invoiceNumber || `INV${targetOrderForReassign.id}`}.`
            : `Payment updated successfully.`,
          updatedPayment,
          delta,
          newPaidAmount: finalPaidAmount,
          customerId: orderPayment.order.customerId,
          orderId: isReassigning && targetOrderForReassign ? targetOrderForReassign.id : sourceOrderId,
          sourceOrderId,
          targetOrderId: isReassigning && targetOrderForReassign ? targetOrderForReassign.id : undefined,
        };
      }

      // 3. If not in OrderPayment, check Supplier Purchase Payment
      const supAmount = data.amount !== undefined ? Math.round(Number(data.amount) * 100) / 100 : 0;
      return await this.editSupplierPaymentTx(tx, paymentId, supAmount, data, auditNote);
    });
  }

  /**
   * Helper to edit a Supplier Purchase payment within transaction
   */
  private static async editSupplierPaymentTx(
    tx: any,
    paymentId: number,
    newAmount: number,
    data: EditPaymentDTO,
    auditNote: string
  ) {
    let targetPurchase: any = null;

    if (data.purchaseId) {
      targetPurchase = await tx.buyRawMaterial.findUnique({
        where: { id: Number(data.purchaseId) },
      });
    } else {
      const purchasesWithNotes = await tx.buyRawMaterial.findMany({
        where: { notes: { contains: String(paymentId) } },
        take: 5,
      });
      if (purchasesWithNotes.length > 0) {
        targetPurchase = purchasesWithNotes[0];
      }
    }

    if (targetPurchase) {
      let paymentsList: any[] = [];
      let originalNotesText = '';

      try {
        if (targetPurchase.notes && targetPurchase.notes.startsWith('{') && targetPurchase.notes.includes('"payments"')) {
          const parsed = JSON.parse(targetPurchase.notes);
          paymentsList = Array.isArray(parsed.payments) ? parsed.payments : [];
          originalNotesText = parsed.userNotes || '';
        }
      } catch {
        paymentsList = [];
      }

      const paymentIdx = paymentsList.findIndex((p: any) => Number(p.id) === Number(paymentId));
      if (paymentIdx !== -1) {
        const oldPayment = paymentsList[paymentIdx];
        const oldAmount = Number(oldPayment.amount) || 0;
        const delta = Math.round((newAmount - oldAmount) * 100) / 100;
        const currentPaid = Number(targetPurchase.paidAmount) || 0;
        const total = Number(targetPurchase.totalAmount) || 0;
        const newPaid = Math.round((currentPaid + delta) * 100) / 100;

        if (newPaid < 0) {
          throw new HttpException(400, 'Edited amount results in negative paid total for this purchase.');
        }

        if (newPaid > total) {
          throw new HttpException(
            400,
            `Total paid amount (Rs. ${newPaid.toFixed(2)}) cannot exceed the purchase bill total of Rs. ${total.toFixed(2)}.`
          );
        }

        let newStatus: PurchasePaymentStatus = PurchasePaymentStatus.DUE;
        if (newPaid >= total) {
          newStatus = PurchasePaymentStatus.PAID;
        } else if (newPaid > 0) {
          newStatus = PurchasePaymentStatus.PARTIAL;
        }

        const resolvedDate = data.paymentDate && !isNaN(new Date(data.paymentDate).getTime())
          ? new Date(data.paymentDate).toISOString()
          : oldPayment.createdAt;

        // Update payment item in JSON ledger
        paymentsList[paymentIdx] = {
          ...oldPayment,
          amount: newAmount,
          method: data.method || oldPayment.method,
          reference: data.reference !== undefined ? `${data.reference} [Edit: ${auditNote}]` : `${oldPayment.reference || ''} [Edit: ${auditNote}]`,
          createdAt: resolvedDate,
          editNote: auditNote,
        };

        const updatedNotesPayload = JSON.stringify({
          userNotes: originalNotesText,
          payments: paymentsList,
        });

        // 1. Update purchase order
        await tx.buyRawMaterial.update({
          where: { id: targetPurchase.id },
          data: {
            paidAmount: newPaid,
            paymentStatus: newStatus,
            notes: updatedNotesPayload,
            updatedAt: new Date(),
          },
        });

        // 2. Adjust supplier shop credit balance with net difference (delta)
        if (delta !== 0) {
          await tx.rawMaterialShop.update({
            where: { id: targetPurchase.rawMaterialShopId },
            data: {
              creditBalance: {
                decrement: delta,
              },
            },
          });
        }

        return {
          success: true,
          type: 'supplier',
          message: `Supplier payment updated to Rs. ${newAmount.toFixed(2)} successfully.`,
          delta,
          newPaid,
          purchaseId: targetPurchase.id,
          shopId: targetPurchase.rawMaterialShopId,
        };
      }
    }

    throw new HttpException(404, 'Payment record not found.');
  }

  /**
   * Cancel and optionally replace a customer cheque tied to an order.
   * Marks the target cheque as BOUNCED, adjusts order paid/due balances,
   * updates customer debt balance, and optionally issues a replacement cheque atomically.
   */
  static async cancelAndReplaceCustomerCheque(
    paymentId: number,
    data: {
      orderId?: number;
      action?: 'CANCEL' | 'REPLACE';
      replacement?: {
        chequeNumber: string;
        bankName?: string;
        chequeDate: string | Date;
        amount: number;
      };
      reason?: string;
    }
  ) {
    if ((!paymentId || isNaN(paymentId)) && (!data.orderId || isNaN(data.orderId))) {
      throw new HttpException(400, 'A valid Payment ID or Order ID is required.');
    }

    return await prisma.$transaction(async (tx) => {
      let orderPayment: any = null;
      if (paymentId && !isNaN(paymentId)) {
        orderPayment = await tx.orderPayment.findUnique({
          where: { id: paymentId },
          include: {
            order: {
              include: { customer: true },
            },
          },
        });
      }

      // If not found by paymentId but orderId is provided, look up order
      let order: any = null;
      if (orderPayment) {
        order = orderPayment.order;
      } else if (data.orderId && !isNaN(data.orderId)) {
        order = await tx.order.findUnique({
          where: { id: Number(data.orderId) },
          include: { customer: true, payments: true },
        });
        if (!order) {
          throw new HttpException(404, `Invoice Order #${data.orderId} not found.`);
        }
      } else {
        throw new HttpException(404, `Payment record #${paymentId} not found.`);
      }

      const cancelledAmount = orderPayment ? (Number(orderPayment.amount) || 0) : (data.replacement ? Number(data.replacement.amount) : Number(order.paidAmount));
      const cancelReason = (data.reason || 'Bounced / Cancelled').trim();

      // Mark original cheque as BOUNCED if orderPayment exists
      let updatedOriginal: any = null;
      if (orderPayment) {
        updatedOriginal = await tx.orderPayment.update({
          where: { id: paymentId },
          data: {
            chequeStatus: ChequeStatus.BOUNCED,
            chequeDescription: cancelReason,
            reference: `${orderPayment.reference || 'Cheque'} [CANCELLED: ${cancelReason}]`,
          },
        });
      }

      let replacementPayment: any = null;
      let replacementAmount = 0;

      if (data.action === 'REPLACE' || (data.replacement && Number(data.replacement.amount) > 0)) {
        if (!data.replacement?.chequeNumber) {
          throw new HttpException(400, 'Replacement cheque number is required.');
        }
        replacementAmount = Math.max(0, Math.round(Number(data.replacement.amount) * 100) / 100);
        const repChqNo = data.replacement.chequeNumber.trim();
        const repBank = (data.replacement.bankName || '').trim();
        if (!data.replacement.chequeDate) {
          throw new HttpException(400, 'Maturity Date is required for cheque payments.');
        }
        const repDate = new Date(data.replacement.chequeDate);
        if (isNaN(repDate.getTime())) {
          throw new HttpException(400, 'Maturity Date is required for cheque payments.');
        }

        replacementPayment = await tx.orderPayment.create({
          data: {
            orderId: order.id,
            amount: replacementAmount,
            method: 'CHEQUE',
            reference: `Cheque #${repChqNo}${repBank ? ` (${repBank})` : ''}${paymentId ? ` [Replacement for #${paymentId}]` : ''}`,
            chequeDate: repDate,
            chequeStatus: ChequeStatus.PENDING,
            chequeGroupId: generateChequeGroupId(),
            createdAt: new Date(),
          },
        });
      }

      // Calculate net delta on invoice paidAmount: delta = replacementAmount - cancelledAmount
      const delta = Math.round((replacementAmount - cancelledAmount) * 100) / 100;
      const currentOrderPaid = Number(order.paidAmount) || 0;
      const newOrderPaid = Math.max(0, Math.round((currentOrderPaid + delta) * 100) / 100);
      const orderTotal = Number(order.totalAmount) || 0;
      const isFullyPaid = newOrderPaid >= orderTotal;

      const updatedOrder = await tx.order.update({
        where: { id: order.id },
        data: {
          paidAmount: newOrderPaid,
          status: isFullyPaid ? OrderStatus.PAID : OrderStatus.PROCESSING,
          updatedAt: new Date(),
        },
        include: {
          customer: true,
          payments: { orderBy: { createdAt: 'asc' } },
        },
      });

      // Adjust customer outstanding balance: if delta < 0 (paid dropped), customer debt increases!
      if (order.customerId && delta !== 0) {
        await tx.customer.update({
          where: { id: order.customerId },
          data: {
            outstandingBalance: {
              decrement: delta,
            },
          },
        });
      }

      return {
        success: true,
        message: replacementPayment
          ? `Cheque cancelled and replacement cheque #${data.replacement?.chequeNumber} issued successfully.`
          : `Cheque marked cancelled. Invoice balance and customer credit ledger adjusted.`,
        cancelledPayment: updatedOriginal,
        replacementPayment,
        orderId: order.id,
        newPaidAmount: newOrderPaid,
        balanceDue: Math.max(0, Math.round((orderTotal - newOrderPaid) * 100) / 100),
        updatedOrder,
      };
    });
  }

  /**
   * Automated reconciliation routine for post-dated cheques (PDCs).
   *
   * Automatically clears PENDING cheques 2 full calendar days after their Maturity Date
   * (`chequeDate <= todayColombo - 2 days` in `Asia/Colombo` UTC+5:30), giving banks a
   * 2-day clearing grace window for bounce/return handling.
   *
   * Transitions all eligible sibling rows in each physical cheque group atomically inside
   * `prisma.$transaction`, synchronizes structured order notes (`notes.cheques` &
   * `notes.splitPayments`), updates `Order.paidAmount` / `Order.status`, and reconciles
   * `Customer.outstandingBalance`.
   *
   * @param options Optional filter by customerId/orderId or `force: true` to bypass the 30s throttle.
   * @returns Object detailing count and IDs of reconciled cheques.
   */
  static async reconcileMaturedCheques(options?: {
    customerId?: number;
    orderId?: number;
    force?: boolean;
  }): Promise<{
    reconciledCount: number;
    reconciledIds: number[];
  }> {
    const isScoped = Boolean(options?.customerId || options?.orderId);
    if (!isScoped && !options?.force) {
      if (this.reconcileInFlight) {
        return await this.reconcileInFlight;
      }
      if (Date.now() - this.lastGlobalReconcileAt < this.RECONCILE_THROTTLE_MS) {
        return { reconciledCount: 0, reconciledIds: [] };
      }
    }

    const executeReconcile = async (): Promise<{
      reconciledCount: number;
      reconciledIds: number[];
    }> => {
      try {
        // Compute Sri Lanka (Asia/Colombo, UTC+5:30) local today minus 2 calendar days
        // so cheques maturing today or yesterday remain PENDING for the 2-day clearing window.
        const todayColomboYmd = toColomboYMD(new Date());
        const [y, m, d] = todayColomboYmd.split('-').map(Number);
        const cutoffUtc = new Date(Date.UTC(y, m - 1, d - 2));
        const cutoffYmd = cutoffUtc.toISOString().slice(0, 10);
        const cutoffEndOfDay = new Date(`${cutoffYmd}T23:59:59.999+05:30`);

        const whereClause: any = {
          method: 'CHEQUE',
          AND: [
            {
              OR: [
                { chequeStatus: ChequeStatus.PENDING },
                { chequeStatus: null },
              ],
            },
            {
              OR: [
                { chequeDate: { lte: cutoffEndOfDay } },
                { chequeDate: null, createdAt: { lte: cutoffEndOfDay } },
              ],
            },
          ],
          order: {
            status: { not: OrderStatus.CANCELLED },
            ...(options?.customerId ? { customerId: Number(options.customerId) } : {}),
            ...(options?.orderId ? { id: Number(options.orderId) } : {}),
          },
        };

        const maturedPayments = await prisma.orderPayment.findMany({
          where: whereClause,
          include: {
            order: {
              include: {
                customer: true,
              },
            },
          },
        });

        if (maturedPayments.length === 0) {
          if (!isScoped) this.lastGlobalReconcileAt = Date.now();
          return { reconciledCount: 0, reconciledIds: [] };
        }

        // Group matured payments by physical cheque key so each group reconciles atomically
        // and one malformed legacy row never aborts reconciliation for other cheques.
        const groupedPayments = new Map<string, any[]>();
        for (const mp of maturedPayments) {
          const gKey = computePhysicalChequeGroupKey(mp);
          const list = groupedPayments.get(gKey);
          if (list) {
            list.push(mp);
          } else {
            groupedPayments.set(gKey, [mp]);
          }
        }

        const reconciledIds: number[] = [];
        const processedPaymentIds = new Set<number>();

        for (const [groupKey, seedRows] of groupedPayments.entries()) {
          const unvisited = seedRows.filter((r) => !processedPaymentIds.has(r.id));
          if (unvisited.length === 0) continue;

          try {
            await prisma.$transaction(async (tx) => {
              // Resolve all sibling rows in this physical cheque group
              const groupMap = new Map<number, any>();
              for (const mp of unvisited) {
                const siblings = await this.resolveSiblingChequePayments(tx, mp);
                for (const sib of siblings) {
                  const sibStatus = String(sib.chequeStatus || 'PENDING').toUpperCase();
                  if (
                    (!sib.chequeStatus || sibStatus === 'PENDING') &&
                    !processedPaymentIds.has(sib.id) &&
                    !groupMap.has(sib.id)
                  ) {
                    groupMap.set(sib.id, sib);
                  }
                }
              }

              const targetsToClear = Array.from(groupMap.values());
              if (targetsToClear.length === 0) return;

              for (const cp of targetsToClear) {
                processedPaymentIds.add(cp.id);

                // 1. Transition cheque status to CLEARED and backfill null chequeDate from createdAt
                await tx.orderPayment.update({
                  where: { id: cp.id },
                  data: {
                    chequeStatus: ChequeStatus.CLEARED,
                    ...(cp.chequeDate === null ? { chequeDate: cp.createdAt } : {}),
                  },
                });
                reconciledIds.push(cp.id);

                // 2. Synchronize structured order notes JSON if it contains cheque metadata
                if (cp.order && cp.order.notes) {
                  let current: any = cp.order.notes;
                  let userNotes = '';
                  let splitPayments: any[] = [];
                  let cheques: any[] = [];
                  let rawParsed: any = {};
                  let parsedSuccessfully = false;

                  try {
                    while (typeof current === 'string' && current.trim().startsWith('{')) {
                      current = JSON.parse(current);
                    }
                    if (typeof current === 'object' && current !== null) {
                      rawParsed = current;
                      userNotes = current.userNotes || '';
                      if (Array.isArray(current.splitPayments)) splitPayments = current.splitPayments;
                      if (Array.isArray(current.cheques)) cheques = current.cheques;
                      parsedSuccessfully = true;
                    }
                  } catch {}

                  if (parsedSuccessfully) {
                    let notesModified = false;

                    let targetChqNo = '';
                    if (cp.reference) {
                      const match = /Cheque\s*#?([^\s(]+)/i.exec(cp.reference);
                      if (match) targetChqNo = match[1];
                    }

                    if (cheques.length > 0) {
                      cheques = cheques.map((c: any) => {
                        const matchNumber = Boolean(targetChqNo && c.chequeNumber && (c.chequeNumber === targetChqNo || targetChqNo.includes(c.chequeNumber)));
                        const matchAmount = Math.abs((Number(c.amount) || 0) - (Number(cp.amount) || 0)) < 0.01;
                        if ((matchNumber || matchAmount) && c.status !== 'CLEARED' && c.status !== 'BOUNCED') {
                          notesModified = true;
                          return { ...c, status: 'CLEARED' };
                        }
                        return c;
                      });
                    }

                    if (splitPayments.length > 0) {
                      splitPayments = splitPayments.map((s: any) => {
                        const matchAmount = Math.abs((Number(s.amount) || 0) - (Number(cp.amount) || 0)) < 0.01;
                        if (String(s.method).toUpperCase() === 'CHEQUE' && matchAmount && s.status !== 'CLEARED' && s.status !== 'BOUNCED') {
                          notesModified = true;
                          return { ...s, status: 'CLEARED' };
                        }
                        return s;
                      });
                    }

                    if (notesModified) {
                      const updatedNotes = JSON.stringify({
                        ...rawParsed,
                        userNotes,
                        cheques,
                        splitPayments,
                      });
                      await tx.order.update({
                        where: { id: cp.orderId },
                        data: { notes: updatedNotes },
                      });
                    }
                  }
                }
              }

              // 3. Synchronize Order.totalAmount, Order.paidAmount, Order.status, and Customer.outstandingBalance
              const touchedOrderIds = Array.from(new Set(targetsToClear.map((cp) => cp.orderId)));
              for (const oid of touchedOrderIds) {
                const ord = await tx.order.findUnique({
                  where: { id: oid },
                  include: {
                    payments: true,
                    customer: { select: { id: true, outstandingBalance: true } },
                  },
                });
                if (!ord) continue;

                const reconciled = computeReconciledOrderAmounts({
                  totalAmount: ord.totalAmount,
                  paidAmount: ord.paidAmount,
                  subtotal: ord.subtotal,
                  discount: ord.discount,
                  isReturnBill: ord.isReturnBill,
                  notes: ord.notes,
                  payments: ord.payments,
                });

                const targetStatus =
                  reconciled.effectiveDue <= 0.01 ? OrderStatus.PAID : ord.status;

                if (reconciled.needsOrderSync || ord.status !== targetStatus) {
                  await tx.order.update({
                    where: { id: ord.id },
                    data: {
                      totalAmount: reconciled.effectiveTotal,
                      paidAmount: reconciled.effectivePaid,
                      status: targetStatus,
                      updatedAt: new Date(),
                    },
                  });

                  if (ord.customerId && reconciled.healedDueDelta > 0.01) {
                    const currentBal = Number(ord.customer?.outstandingBalance) || 0;
                    const nextBal = Math.max(0, Math.round((currentBal - reconciled.healedDueDelta) * 100) / 100);
                    await tx.customer.update({
                      where: { id: ord.customerId },
                      data: { outstandingBalance: nextBal },
                    });
                  }
                }
              }
            });
          } catch (groupErr) {
            console.error(`[reconcileMaturedCheques] Group ${groupKey} failed:`, groupErr);
          }
        }

        if (!isScoped) this.lastGlobalReconcileAt = Date.now();
        return {
          reconciledCount: reconciledIds.length,
          reconciledIds,
        };
      } catch (err) {
        console.error('[reconcileMaturedCheques] Failed:', err);
        throw err;
      }
    };

    if (!isScoped) {
      this.reconcileInFlight = executeReconcile().finally(() => {
        this.reconcileInFlight = null;
      });
      return await this.reconcileInFlight;
    }

    return await executeReconcile();
  }

  /**
   * Parses an OrderPayment cheque reference string into clean cheque number & bank name,
   * stripping any duplicate prefixes (e.g. "Chq #Chq #549213") or bracketed audit tags.
   */
  private static parseChequeReference(reference?: string | null): {
    chequeNumber: string;
    bankName: string;
  } {
    const raw = (reference || '').trim();
    if (!raw) return { chequeNumber: '-', bankName: '-' };

    // Remove bracketed tags like [CANCELLED: ...] or [Replacement for #...]
    const withoutTags = raw.replace(/\[[^\]]*\]/g, '').trim();

    // Extract bank name in parentheses: e.g., "(BOC)" or "(Commercial Bank)"
    const bankMatch = /\(([^)]+)\)/.exec(withoutTags);
    const bankName = bankMatch ? bankMatch[1].trim() : '-';

    // Strip bank parentheses and repeated "Cheque #" / "Chq #" prefixes
    let chqPart = withoutTags.replace(/\([^)]*\)/g, '').trim();
    chqPart = chqPart.replace(/^(?:(?:cheque|chq)\s*#?\s*)+/i, '').trim();

    return {
      chequeNumber: chqPart || '-',
      bankName,
    };
  }

  /**
   * Parses a YYYY-MM-DD string into local day start/end boundaries.
   */
  private static parseLocalDayBoundary(dateStr: string, endOfDay: boolean): Date | null {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr.trim());
    if (m) {
      const y = Number(m[1]);
      const mo = Number(m[2]) - 1;
      const d = Number(m[3]);
      return endOfDay ? new Date(y, mo, d, 23, 59, 59, 999) : new Date(y, mo, d, 0, 0, 0, 0);
    }
    const parsed = new Date(dateStr);
    if (isNaN(parsed.getTime())) return null;
    return endOfDay
      ? new Date(parsed.getFullYear(), parsed.getMonth(), parsed.getDate(), 23, 59, 59, 999)
      : new Date(parsed.getFullYear(), parsed.getMonth(), parsed.getDate(), 0, 0, 0, 0);
  }

  /**
   * Fetches all consolidated physical customer cheques (merging multi-invoice FIFO
   * allocations into one physical cheque row) with search, description/party tag,
   * status, date-field, and customer filtering plus executive summary KPIs.
   */
  static async getCustomerCheques(filters?: {
    search?: string;
    description?: string;
    status?: string;
    dateField?: 'chequeDate' | 'createdAt' | 'maturity' | 'received';
    startDate?: string;
    endDate?: string;
    customerId?: number;
  }) {
    // Auto-clear matured cheques (2+ days past maturity in Asia/Colombo) before querying
    try {
      await this.reconcileMaturedCheques(
        filters?.customerId ? { customerId: Number(filters.customerId) } : undefined
      );
    } catch (err) {
      console.error('[PaymentService.getCustomerCheques] Warning: reconcileMaturedCheques failed:', err);
    }

    const rawDateField = String(filters?.dateField || 'chequeDate').toLowerCase();
    const dateField: 'chequeDate' | 'createdAt' =
      rawDateField === 'createdat' || rawDateField === 'received' ? 'createdAt' : 'chequeDate';
    const startBoundary = filters?.startDate ? this.parseLocalDayBoundary(filters.startDate, false) : null;
    const endBoundary = filters?.endDate ? this.parseLocalDayBoundary(filters.endDate, true) : null;

    const whereClause: any = {
      method: 'CHEQUE',
      order: {
        status: { not: OrderStatus.CANCELLED },
        ...(filters?.customerId ? { customerId: Number(filters.customerId) } : {}),
      },
    };

    if (startBoundary || endBoundary) {
      const range: any = {};
      if (startBoundary) range.gte = startBoundary;
      if (endBoundary) range.lte = endBoundary;
      whereClause[dateField] = range;
    }

    const payments = await prisma.orderPayment.findMany({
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
            customerId: true,
            customerName: true,
            customerPhone: true,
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
          },
        },
        customerReceipt: {
          select: {
            id: true,
            receiptNumber: true,
          },
        },
      },
      orderBy:
        dateField === 'createdAt'
          ? [{ createdAt: 'desc' }, { id: 'desc' }]
          : [{ chequeDate: 'asc' }, { createdAt: 'desc' }],
    });

    // Consolidate multi-invoice allocation rows into one physical cheque per group
    const consolidatedAll = consolidatePhysicalCheques(payments);

    // Extract deduplicated party/description tags across the date/customer scope
    const { descriptionTags, emptyDescriptionCount, emptyDescriptionAmount } =
      extractDescriptionTags(consolidatedAll);

    // Apply description/party tag & search filters
    const filteredAll = filterConsolidatedCheques(consolidatedAll, {
      description: filters?.description,
      search: filters?.search,
    });

    // Compute executive summary across consolidated & filtered physical cheques
    const summary = {
      totalCount: filteredAll.length,
      totalAmount: 0,
      pendingCount: 0,
      pendingAmount: 0,
      clearedCount: 0,
      clearedAmount: 0,
      bouncedCount: 0,
      bouncedAmount: 0,
      overdueCount: 0,
      overdueAmount: 0,
      dueWithin7DaysCount: 0,
      dueWithin7DaysAmount: 0,
    };

    for (const item of filteredAll) {
      summary.totalAmount += item.amount;
      if (item.chequeStatus === 'PENDING') {
        summary.pendingCount += 1;
        summary.pendingAmount += item.amount;
      } else if (item.chequeStatus === 'CLEARED') {
        summary.clearedCount += 1;
        summary.clearedAmount += item.amount;
      } else if (item.chequeStatus === 'BOUNCED') {
        summary.bouncedCount += 1;
        summary.bouncedAmount += item.amount;
      }
      if (item.isOverdue) {
        summary.overdueCount += 1;
        summary.overdueAmount += item.amount;
      }
      if (item.isDueWithin7Days) {
        summary.dueWithin7DaysCount += 1;
        summary.dueWithin7DaysAmount += item.amount;
      }
    }

    summary.totalAmount = Math.round(summary.totalAmount * 100) / 100;
    summary.pendingAmount = Math.round(summary.pendingAmount * 100) / 100;
    summary.clearedAmount = Math.round(summary.clearedAmount * 100) / 100;
    summary.bouncedAmount = Math.round(summary.bouncedAmount * 100) / 100;
    summary.overdueAmount = Math.round(summary.overdueAmount * 100) / 100;
    summary.dueWithin7DaysAmount = Math.round(summary.dueWithin7DaysAmount * 100) / 100;

    // Apply status tab filter and enforce strict sorting by active dateField:
    // - 'chequeDate' (Maturity Date): earliest maturity first (ASC), nulls last, id ASC
    // - 'createdAt' (Received Date): most recently received first (DESC), id DESC
    const statusFilter = (filters?.status || 'ALL').toUpperCase();
    const cheques = filteredAll
      .filter((item) => {
        if (statusFilter === 'ALL') return true;
        if (statusFilter === 'OVERDUE') return item.isOverdue;
        return item.chequeStatus === statusFilter;
      })
      .sort((a, b) => {
        if (dateField === 'createdAt') {
          const rA = a.receivedDate ? new Date(a.receivedDate).getTime() : 0;
          const rB = b.receivedDate ? new Date(b.receivedDate).getTime() : 0;
          const safeRA = isNaN(rA) ? 0 : rA;
          const safeRB = isNaN(rB) ? 0 : rB;
          if (safeRA !== safeRB) return safeRB - safeRA;
          return (Number(b.id) || 0) - (Number(a.id) || 0);
        }
        const tA = a.maturityDate ? new Date(a.maturityDate).getTime() : Infinity;
        const tB = b.maturityDate ? new Date(b.maturityDate).getTime() : Infinity;
        const safeA = isNaN(tA) ? Infinity : tA;
        const safeB = isNaN(tB) ? Infinity : tB;
        if (safeA !== safeB) return safeA - safeB;
        return (Number(a.id) || 0) - (Number(b.id) || 0);
      });

    return {
      summary,
      cheques,
      descriptionTags,
      emptyDescriptionCount,
      emptyDescriptionAmount,
    };
  }

  /**
   * Resolves all sibling `OrderPayment` rows belonging to the same physical cheque group
   * (via `chequeGroupId`, explicit `paymentIds`, or legacy `(customer, chequeNumber, chequeDate)` key)
   * so Clear, Return, and Note updates apply atomically across all split allocations.
   */
  private static async resolveSiblingChequePayments(
    tx: any,
    primary: any,
    explicitPaymentIds?: number[]
  ): Promise<any[]> {
    const includeRel = {
      order: {
        include: { customer: true },
      },
    };

    if (primary.chequeGroupId && String(primary.chequeGroupId).trim()) {
      const siblings = await tx.orderPayment.findMany({
        where: {
          method: 'CHEQUE',
          chequeGroupId: String(primary.chequeGroupId).trim(),
        },
        include: includeRel,
        orderBy: { id: 'asc' },
      });
      if (siblings.length > 0) return siblings;
    }

    const validExplicitIds = Array.isArray(explicitPaymentIds)
      ? Array.from(new Set(explicitPaymentIds.map((id) => Number(id)).filter((id) => !isNaN(id) && id > 0)))
      : [];

    if (validExplicitIds.length > 1) {
      const siblings = await tx.orderPayment.findMany({
        where: {
          id: { in: validExplicitIds },
          method: 'CHEQUE',
        },
        include: includeRel,
        orderBy: { id: 'asc' },
      });
      if (siblings.length > 0) return siblings;
    }

    const targetKey = computePhysicalChequeGroupKey(primary);
    if (targetKey.startsWith('single:')) {
      return [primary];
    }

    const candidates = await tx.orderPayment.findMany({
      where: {
        method: 'CHEQUE',
        order: {
          status: { not: OrderStatus.CANCELLED },
          ...(primary.order?.customerId ? { customerId: primary.order.customerId } : {}),
        },
      },
      include: includeRel,
      orderBy: { id: 'asc' },
    });

    const matched = candidates.filter((c: any) => computePhysicalChequeGroupKey(c) === targetKey);
    return matched.length > 0 ? matched : [primary];
  }

  /**
   * Atomically updates a physical customer cheque's status (PENDING | CLEARED | BOUNCED)
   * and description across ALL sibling `OrderPayment` allocation rows in its group.
   * Reconciles every linked invoice's `paidAmount` and `Customer.outstandingBalance` atomically.
   */
  static async updateChequeStatus(
    paymentId: number,
    data: { chequeStatus: 'PENDING' | 'CLEARED' | 'BOUNCED' | string; chequeDescription?: string; paymentIds?: number[] }
  ) {
    if (!paymentId || isNaN(paymentId)) {
      throw new HttpException(400, 'A valid Cheque Payment ID is required.');
    }

    const rawStatus = String(data.chequeStatus || '').toUpperCase();
    if (!['PENDING', 'CLEARED', 'BOUNCED'].includes(rawStatus)) {
      throw new HttpException(400, 'Invalid cheque status. Must be PENDING, CLEARED, or BOUNCED.');
    }
    const targetStatus = rawStatus as ChequeStatus;

    return await prisma.$transaction(async (tx) => {
      const existing = await tx.orderPayment.findUnique({
        where: { id: paymentId },
        include: {
          order: {
            include: { customer: true },
          },
        },
      });

      if (!existing) {
        throw new HttpException(404, `Cheque payment #${paymentId} not found.`);
      }
      if (existing.method !== 'CHEQUE') {
        throw new HttpException(400, `Payment #${paymentId} is not a cheque record.`);
      }

      const siblings = await this.resolveSiblingChequePayments(tx, existing, data.paymentIds);
      if (
        String(existing.chequeStatus || '').toUpperCase() === 'BOUNCED' ||
        siblings.some((s: any) => String(s?.chequeStatus || '').toUpperCase() === 'BOUNCED')
      ) {
        throw new HttpException(
          400,
          'Returned (bounced) cheques are permanently locked and cannot be edited or modified.'
        );
      }
      const cleanedDesc =
        data.chequeDescription !== undefined
          ? data.chequeDescription.trim() || null
          : existing.chequeDescription;

      let totalBouncedDelta = 0;
      let updatedCustomerDue: number | null = existing.order?.customer
        ? Number(existing.order.customer.outstandingBalance) || 0
        : null;
      let primaryUpdatedCheque: any = null;
      let primaryNewOrderPaid = Number(existing.order?.paidAmount) || 0;

      for (const sibling of siblings) {
        const previousStatus = (sibling.chequeStatus || ChequeStatus.PENDING) as ChequeStatus;
        const chequeAmt = Math.round((Number(sibling.amount) || 0) * 100) / 100;
        const order = sibling.order;
        let newOrderPaid = Number(order.paidAmount) || 0;

        // Case A: Transitioning INTO BOUNCED from PENDING or CLEARED
        if (targetStatus === ChequeStatus.BOUNCED && previousStatus !== ChequeStatus.BOUNCED) {
          newOrderPaid = Math.max(0, Math.round((newOrderPaid - chequeAmt) * 100) / 100);
          const orderTotal = Number(order.totalAmount) || 0;

          await tx.order.update({
            where: { id: order.id },
            data: {
              paidAmount: newOrderPaid,
              status: newOrderPaid >= orderTotal ? OrderStatus.PAID : OrderStatus.PROCESSING,
              updatedAt: new Date(),
            },
          });

          if (order.customerId) {
            const updatedCustomer = await tx.customer.update({
              where: { id: order.customerId },
              data: {
                outstandingBalance: {
                  increment: chequeAmt,
                },
              },
              select: { outstandingBalance: true },
            });
            updatedCustomerDue = Math.round((Number(updatedCustomer.outstandingBalance) || 0) * 100) / 100;
          }
          totalBouncedDelta = Math.round((totalBouncedDelta + chequeAmt) * 100) / 100;
        }
        // Case B: Already BOUNCED -> staying BOUNCED (Idempotency guard: update description only)
        else if (targetStatus === ChequeStatus.BOUNCED && previousStatus === ChequeStatus.BOUNCED) {
          // No order.paidAmount or customer.outstandingBalance mutation
        }
        // Case C: Restoring FROM BOUNCED back to PENDING or CLEARED
        else if (previousStatus === ChequeStatus.BOUNCED && targetStatus !== ChequeStatus.BOUNCED) {
          const orderTotal = Number(order.totalAmount) || 0;
          const restoredPaid = Math.min(orderTotal, Math.round((newOrderPaid + chequeAmt) * 100) / 100);
          const appliedDelta = Math.max(0, Math.round((restoredPaid - newOrderPaid) * 100) / 100);
          newOrderPaid = restoredPaid;

          await tx.order.update({
            where: { id: order.id },
            data: {
              paidAmount: newOrderPaid,
              status: newOrderPaid >= orderTotal ? OrderStatus.PAID : OrderStatus.PROCESSING,
              updatedAt: new Date(),
            },
          });

          if (order.customerId && appliedDelta > 0) {
            const freshCust = await tx.customer.findUnique({
              where: { id: order.customerId },
              select: { outstandingBalance: true },
            });
            const currentDue = Number(freshCust?.outstandingBalance) || 0;
            const nextDue = Math.max(0, Math.round((currentDue - appliedDelta) * 100) / 100);
            const updatedCustomer = await tx.customer.update({
              where: { id: order.customerId },
              data: {
                outstandingBalance: nextDue,
              },
              select: { outstandingBalance: true },
            });
            updatedCustomerDue = Math.round((Number(updatedCustomer.outstandingBalance) || 0) * 100) / 100;
          }
        }
        // Case D: PENDING <-> CLEARED (no paidAmount or due adjustment needed)

        const updatedCheque = await tx.orderPayment.update({
          where: { id: sibling.id },
          data: {
            chequeStatus: targetStatus,
            chequeDescription: cleanedDesc,
          },
        });

        if (sibling.id === paymentId || !primaryUpdatedCheque) {
          primaryUpdatedCheque = updatedCheque;
          primaryNewOrderPaid = newOrderPaid;
        }
      }

      return {
        success: true,
        message:
          targetStatus === ChequeStatus.BOUNCED && totalBouncedDelta > 0
            ? `Cheque returned (BOUNCED). Rs. ${totalBouncedDelta.toFixed(2)} added back to customer due balance.`
            : `Cheque status updated to ${targetStatus} across ${siblings.length} allocation${siblings.length > 1 ? 's' : ''}.`,
        cheque: primaryUpdatedCheque,
        updatedCount: siblings.length,
        orderId: existing.orderId,
        newPaidAmount: primaryNewOrderPaid,
        customerId: existing.order?.customerId ?? null,
        customerOutstandingBalance: updatedCustomerDue,
      };
    });
  }

  /**
   * Atomically updates `chequeDescription` (@db.Text) across ALL sibling `OrderPayment`
   * allocation rows belonging to the same physical cheque group.
   */
  static async updateChequeDescription(paymentId: number, chequeDescription: string, paymentIds?: number[]) {
    if (!paymentId || isNaN(paymentId)) {
      throw new HttpException(400, 'A valid Cheque Payment ID is required.');
    }

    return await prisma.$transaction(async (tx) => {
      const existing = await tx.orderPayment.findUnique({
        where: { id: paymentId },
        include: {
          order: {
            include: { customer: true },
          },
        },
      });

      if (!existing) {
        throw new HttpException(404, `Cheque payment #${paymentId} not found.`);
      }
      if (existing.method !== 'CHEQUE') {
        throw new HttpException(400, `Payment #${paymentId} is not a cheque record.`);
      }

      const siblings = await this.resolveSiblingChequePayments(tx, existing, paymentIds);
      if (
        String(existing.chequeStatus || '').toUpperCase() === 'BOUNCED' ||
        siblings.some((s: any) => String(s?.chequeStatus || '').toUpperCase() === 'BOUNCED')
      ) {
        throw new HttpException(
          400,
          'Returned (bounced) cheques are permanently locked and cannot be edited or modified.'
        );
      }
      const siblingIds = siblings.map((s) => Number(s.id));
      const nextDesc = chequeDescription?.trim() || null;

      await tx.orderPayment.updateMany({
        where: { id: { in: siblingIds } },
        data: { chequeDescription: nextDesc },
      });

      const updated = await tx.orderPayment.findUnique({
        where: { id: paymentId },
      });

      return {
        success: true,
        message: `Cheque description updated across ${siblingIds.length} allocation${siblingIds.length > 1 ? 's' : ''}.`,
        updatedCount: siblingIds.length,
        cheque: updated,
      };
    });
  }
}


