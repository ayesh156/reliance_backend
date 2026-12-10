import { prisma } from '../lib/prisma.ts';
import { HttpException } from '../middleware/error.middleware.ts';
import { PurchasePaymentStatus, MaterialMovementType } from '@prisma/client';
import { round2 } from '../utils/validators.ts';

export interface CreatePurchaseItemDTO {
  rawMaterialItemId: number;
  quantity: number;
  pricePerUnit: number;
  batchNumber?: string | null;
}

export interface PurchasePaymentInput {
  id?: string | number;
  method: string; // CASH, CHEQUE, BANK_TRANSFER
  amount: number | string;
  paymentDate?: string | Date;
  reference?: string;
  chequeNumber?: string;
  bankName?: string;
}

export interface CreateBuyRawMaterialDTO {
  invoiceNumber?: string | null;
  rawMaterialShopId: number;
  paidAmount?: number;
  paymentMethod?: string;
  purchaseDate?: string | Date;
  notes?: string | null;
  payments?: PurchasePaymentInput[];
  cheques?: Array<{
    chequeNumber?: string;
    bankName?: string;
    chequeDate?: string | Date;
    amount: number | string;
  }>;
  items: CreatePurchaseItemDTO[];
}

export class BuyRawMaterialService {
  /**
   * Anchors a purchase date to Asia/Colombo (+05:30) business hours so date-range
   * filters on audit logs always match the actual PO calendar date.
   */
  private anchorPurchaseDateLK(raw?: string | Date | null): Date {
    if (!raw) return new Date();
    if (typeof raw === 'string') {
      const ymdMatch = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(raw.trim());
      if (ymdMatch) {
        const yr = ymdMatch[1];
        const mo = ymdMatch[2].padStart(2, '0');
        const dy = ymdMatch[3].padStart(2, '0');
        const d = new Date(`${yr}-${mo}-${dy}T09:00:00.000+05:30`);
        return isNaN(d.getTime()) ? new Date() : d;
      }
    }
    const parsed = new Date(raw);
    return isNaN(parsed.getTime()) ? new Date() : parsed;
  }

  /**
   * Fetch all purchases with shop, item counts, and payment ledger history
   */
  async getAll(search?: string, shopId?: number) {
    const where: any = {};

    // ⭐ අදාළ supplier shop එකට අදාළ purchases පමණක් filter කිරීම සහ Credit Balance එක Reconcile කිරීම
    if (shopId && !isNaN(shopId)) {
      const sId = Number(shopId);
      where.rawMaterialShopId = sId;

      const shopPurchases = await prisma.buyRawMaterial.findMany({
        where: { rawMaterialShopId: sId },
        select: { totalAmount: true, paidAmount: true },
      });
      const actualOutstanding = shopPurchases.reduce((sum, p) => {
        const due = (Number(p.totalAmount) || 0) - (Number(p.paidAmount) || 0);
        return sum + Math.max(0, due);
      }, 0);

      await prisma.rawMaterialShop.update({
        where: { id: sId },
        data: { creditBalance: actualOutstanding },
      });
    }

    if (search && search.trim()) {
      const q = search.trim();
      where.OR = [
        { invoiceNumber: { contains: q } },
        { shop: { name: { contains: q } } },
      ];
    }

    const purchases = await prisma.buyRawMaterial.findMany({
      where,
      include: {
        shop: {
          select: {
            id: true,
            name: true,
            phone: true,
            contactPerson: true,
          },
        },
        items: {
          include: {
            rawMaterialItem: {
              select: {
                id: true,
                name: true,
                code: true,
                unit: true,
              },
            },
          },
        },
      },
      orderBy: { purchaseDate: 'desc' },
    });

    // ⭐ Parse payment audit history from structured notes ledger
    return purchases.map((purchase) => {
      let paymentHistory: any[] = [];
      try {
        if (purchase.notes && purchase.notes.startsWith('{') && purchase.notes.includes('"payments"')) {
          const parsed = JSON.parse(purchase.notes);
          if (Array.isArray(parsed.payments)) {
            paymentHistory = parsed.payments;
          }
        }
      } catch {
        paymentHistory = [];
      }

      // If initial payment exists but no installments recorded yet, show the creation payment
      if (paymentHistory.length === 0 && purchase.paidAmount > 0) {
        paymentHistory.push({
          id: purchase.id * 1000,
          amount: purchase.paidAmount,
          method: purchase.paymentMethod || 'CASH',
          reference: 'Initial Down Payment',
          createdAt: purchase.purchaseDate || purchase.createdAt,
        });
      }

      return {
        ...purchase,
        paymentHistory,
      };
    });
  }

  /**
   * Fetch single purchase order breakdown by ID with fully hydrated payments & cheques
   */
  async getById(id: number) {
    if (isNaN(id)) throw new HttpException(400, 'Invalid purchase ID');

    const purchase = await prisma.buyRawMaterial.findUnique({
      where: { id },
      include: {
        shop: true,
        items: {
          include: {
            rawMaterialItem: true,
          },
        },
        payments: {
          orderBy: { paymentDate: 'asc' },
        },
      },
    });

    if (!purchase) throw new HttpException(404, 'Purchase record not found');

    let paymentHistory: any[] = [];
    let parsedCheques: any[] = [];
    let displayUserNotes = '';

    if (purchase.notes) {
      try {
        if (purchase.notes.startsWith('{')) {
          const parsed = JSON.parse(purchase.notes);
          if (Array.isArray(parsed.payments)) {
            paymentHistory = parsed.payments;
          }
          if (Array.isArray(parsed.cheques)) {
            parsedCheques = parsed.cheques;
          }
          if (typeof parsed.userNotes === 'string') {
            displayUserNotes = parsed.userNotes;
          }
        } else {
          displayUserNotes = purchase.notes;
        }
      } catch {
        displayUserNotes = purchase.notes;
      }
    }

    // If DB has payments relation items and paymentHistory from notes is empty, map from DB
    if (paymentHistory.length === 0 && Array.isArray(purchase.payments) && purchase.payments.length > 0) {
      paymentHistory = purchase.payments.map((p) => ({
        id: p.id,
        amount: p.amount,
        method: p.paymentMethod,
        reference: p.reference || '',
        paymentDate: p.paymentDate ? p.paymentDate.toISOString() : p.createdAt.toISOString(),
        createdAt: p.paymentDate ? p.paymentDate.toISOString() : p.createdAt.toISOString(),
      }));
    }

    // If still empty but paidAmount > 0, generate initial down payment record
    if (paymentHistory.length === 0 && purchase.paidAmount > 0) {
      paymentHistory.push({
        id: purchase.id * 1000,
        amount: purchase.paidAmount,
        method: purchase.paymentMethod || 'CASH',
        reference: 'Initial Down Payment',
        paymentDate: (purchase.purchaseDate || purchase.createdAt).toISOString(),
        createdAt: (purchase.purchaseDate || purchase.createdAt).toISOString(),
      });
    }

    return {
      ...purchase,
      userNotes: displayUserNotes,
      payments: paymentHistory,
      paymentHistory,
      cheques: parsedCheques.length > 0 ? parsedCheques : undefined,
    };
  }

  /**
   * Atomic Purchase Recording:
   * 1. Creates BuyRawMaterial record and line items
   * 2. Increments RawMaterialItem stock
   * 3. Calculates and updates Weighted Average Cost (unitCostAverage)
   * 4. Updates RawMaterialShop credit balance if paidAmount < totalAmount
   */
  /**
   * Inspect database and generate next sequential purchase order invoice number (e.g. PO-0001)
   */
  async getNextInvoiceNumber(): Promise<string> {
    const lastPurchase = await prisma.buyRawMaterial.findFirst({
      where: {
        invoiceNumber: {
          startsWith: 'PO-',
        },
      },
      orderBy: { id: 'desc' },
      select: { invoiceNumber: true, id: true },
    });

    if (!lastPurchase || !lastPurchase.invoiceNumber) {
      const count = await prisma.buyRawMaterial.count();
      return `PO-${String(count + 1).padStart(4, '0')}`;
    }

    const match = lastPurchase.invoiceNumber.match(/PO-(\d+)/i);
    const lastNumber = match ? parseInt(match[1], 10) : lastPurchase.id;
    const nextNumber = isNaN(lastNumber) ? lastPurchase.id + 1 : lastNumber + 1;

    return `PO-${String(nextNumber).padStart(4, '0')}`;
  }

  async create(data: CreateBuyRawMaterialDTO) {
    if (!data.rawMaterialShopId) {
      throw new HttpException(400, 'Supplier shop selection is required');
    }

    let finalInvoiceNo = data.invoiceNumber?.trim() ? data.invoiceNumber.trim().toUpperCase() : null;

    // Auto-generate sequential invoice number if left blank
    if (!finalInvoiceNo) {
      finalInvoiceNo = await this.getNextInvoiceNumber();
    } else {
      // Meaningful duplicate check: verify if the same invoice number already exists for this shop
      const existing = await prisma.buyRawMaterial.findFirst({
        where: {
          rawMaterialShopId: data.rawMaterialShopId,
          invoiceNumber: finalInvoiceNo,
        },
      });

      if (existing) {
        throw new HttpException(
          409,
          `Invoice number "${finalInvoiceNo}" has already been registered for this supplier shop.`
        );
      }
    }

    if (!data.items || !Array.isArray(data.items) || data.items.length === 0) {
      throw new HttpException(400, 'At least one raw material item is required');
    }

    // Verify shop exists
    const shop = await prisma.rawMaterialShop.findUnique({
      where: { id: data.rawMaterialShopId },
    });
    if (!shop) {
      throw new HttpException(404, 'Selected supplier shop does not exist');
    }

    // Calculate row totals and total bill amount
    let totalAmount = 0;
    const validatedItems = data.items.map((item) => {
      const qty = Number(item.quantity);
      const unitPrice = Number(item.pricePerUnit);

      if (isNaN(qty) || qty <= 0) {
        throw new HttpException(400, 'Item quantity must be greater than zero');
      }
      if (isNaN(unitPrice) || unitPrice < 0) {
        throw new HttpException(400, 'Unit price cannot be negative');
      }

      const rowTotal = qty * unitPrice;
      totalAmount += rowTotal;

      return {
        rawMaterialItemId: Number(item.rawMaterialItemId),
        quantity: qty,
        pricePerUnit: unitPrice,
        rowTotal,
        batchNumber: item.batchNumber?.trim() || null,
      };
    });

    let paidAmount = Math.max(0, Number(data.paidAmount) || 0);
    let initialPaymentsList: any[] = [];

    // Support both multi-payment rows and multi-cheques
    if (data.payments && Array.isArray(data.payments) && data.payments.length > 0) {
      const validPayments = data.payments.filter((p) => Number(p.amount) > 0);
      if (validPayments.length > 0) {
        paidAmount = validPayments.reduce((sum, p) => sum + Number(p.amount), 0);
        initialPaymentsList = validPayments.map((p, idx) => {
          let ref = p.reference || '';
          if (p.method === 'CHEQUE') {
            ref = `Cheque #${p.chequeNumber || ''}${p.bankName ? ` (${p.bankName})` : ''}`.trim() || ref || 'Cheque Payment';
          }
          return {
            id: p.id || Date.now() + idx,
            amount: Number(p.amount),
            method: p.method || 'CASH',
            reference: ref,
            chequeNumber: p.chequeNumber,
            bankName: p.bankName,
            paymentDate: p.paymentDate ? new Date(p.paymentDate).toISOString() : new Date().toISOString(),
            createdAt: p.paymentDate ? new Date(p.paymentDate).toISOString() : new Date().toISOString(),
          };
        });
      }
    } else if (data.cheques && Array.isArray(data.cheques) && data.cheques.length > 0) {
      const validCheques = data.cheques.filter((c) => Number(c.amount) > 0);
      if (validCheques.length > 0) {
        paidAmount = validCheques.reduce((sum, c) => sum + Number(c.amount), 0);
        initialPaymentsList = validCheques.map((c, idx) => {
          const parsedChqDate = c.chequeDate ? new Date(c.chequeDate) : null;
          if (!parsedChqDate || isNaN(parsedChqDate.getTime())) {
            throw new HttpException(400, 'Maturity Date is required for cheque payments.');
          }
          return {
            id: Date.now() + idx,
            amount: Number(c.amount),
            method: 'CHEQUE',
            reference: `Cheque #${c.chequeNumber || ''}${c.bankName ? ` (${c.bankName})` : ''}`.trim() || 'Cheque Payment',
            chequeNumber: c.chequeNumber,
            bankName: c.bankName,
            paymentDate: parsedChqDate.toISOString(),
            createdAt: parsedChqDate.toISOString(),
          };
        });
      }
    }

    const dueAmount = totalAmount - paidAmount;

    // Determine Payment Status enum
    let paymentStatus: PurchasePaymentStatus = PurchasePaymentStatus.PAID;
    if (paidAmount === 0 && totalAmount > 0) {
      paymentStatus = PurchasePaymentStatus.DUE;
    } else if (paidAmount < totalAmount) {
      paymentStatus = PurchasePaymentStatus.PARTIAL;
    }

    // Prepare Notes JSON
    let finalNotesPayload: string | null = data.notes?.trim() || null;
    if (initialPaymentsList.length > 0 || (data.cheques && data.cheques.length > 0)) {
      finalNotesPayload = JSON.stringify({
        userNotes: data.notes?.trim() || '',
        cheques: data.cheques || initialPaymentsList.filter((p) => p.method === 'CHEQUE'),
        payments: initialPaymentsList,
      });
    }

    const anchoredPurchaseDate = this.anchorPurchaseDateLK(data.purchaseDate);

    // Atomic Execution
    return await prisma.$transaction(async (tx) => {
      // 1. Create Purchase Entry
      const purchase = await tx.buyRawMaterial.create({
        data: {
          invoiceNumber: finalInvoiceNo,
          rawMaterialShopId: data.rawMaterialShopId,
          totalAmount,
          paidAmount,
          paymentMethod: data.paymentMethod || 'CASH',
          paymentStatus,
          purchaseDate: anchoredPurchaseDate,
          notes: finalNotesPayload,
          items: {
            create: validatedItems,
          },
        },
        include: {
          items: true,
          shop: true,
        },
      });

      // 2. Persist individual SupplierPayment records
      if (initialPaymentsList.length > 0) {
        for (const p of initialPaymentsList) {
          await tx.supplierPayment.create({
            data: {
              rawMaterialShopId: data.rawMaterialShopId,
              buyRawMaterialId: purchase.id,
              amount: Number(p.amount),
              paymentMethod: p.method || 'CASH',
              reference: p.reference || null,
              paymentDate: p.paymentDate ? new Date(p.paymentDate) : new Date(),
            },
          });
        }
      }

      // 3. Process Stock & Weighted Average Cost for each material
      for (const item of validatedItems) {
        const currentItem = await tx.rawMaterialItem.findUnique({
          where: { id: item.rawMaterialItemId },
        });

        if (!currentItem) {
          throw new HttpException(404, `Raw material item #${item.rawMaterialItemId} not found`);
        }

        const oldStock = round2(currentItem.currentStock);
        const oldAvgCost = round2(currentItem.unitCostAverage);
        const newStock = round2(oldStock + item.quantity);

        // Weighted Average Cost Calculation
        // New Avg = ((Old Stock * Old Avg) + (Incoming Qty * Incoming Unit Price)) / Total New Stock
        const newAvgCost =
          newStock > 0
            ? (oldStock * oldAvgCost + item.quantity * item.pricePerUnit) / newStock
            : item.pricePerUnit;

        await tx.rawMaterialItem.update({
          where: { id: item.rawMaterialItemId },
          data: {
            currentStock: newStock,
            unitCostAverage: Math.round(newAvgCost * 100) / 100, // Round to 2 decimals
          },
        });

        // Record STOCK_IN audit movement anchored to purchaseDate (+05:30)
        await tx.rawMaterialMovement.create({
          data: {
            rawMaterialItemId: item.rawMaterialItemId,
            movementType: MaterialMovementType.STOCK_IN,
            quantity: item.quantity,
            previousStock: oldStock,
            newStock,
            reference: `${finalInvoiceNo} — ${shop.name}`,
            buyRawMaterialId: purchase.id,
            garmentName: shop.name,
            eventDate: anchoredPurchaseDate,
            createdAt: anchoredPurchaseDate,
          },
        });
      }

      // 4. Update Shop Credit Balance if there is an unpaid balance
      if (dueAmount > 0) {
        await tx.rawMaterialShop.update({
          where: { id: data.rawMaterialShopId },
          data: {
            creditBalance: {
              increment: dueAmount,
            },
          },
        });
      }

      return purchase;
    });
  }

  /**
   * Update Existing Purchase Order:
   * Safely rolls back old stock quantities and shop debt, then applies new items and amounts.
   */
  async update(id: number, data: CreateBuyRawMaterialDTO) {
    if (isNaN(id)) throw new HttpException(400, 'Invalid purchase ID');

    const existingPurchase = await prisma.buyRawMaterial.findUnique({
      where: { id },
      include: { items: true },
    });

    if (!existingPurchase) {
      throw new HttpException(404, 'Purchase record not found');
    }

    if (!data.items || !Array.isArray(data.items) || data.items.length === 0) {
      throw new HttpException(400, 'At least one raw material item is required');
    }

    let totalAmount = 0;
    const validatedItems = data.items.map((item) => {
      const qty = Number(item.quantity);
      const unitPrice = Number(item.pricePerUnit);

      if (isNaN(qty) || qty <= 0) {
        throw new HttpException(400, 'Item quantity must be greater than zero');
      }
      if (isNaN(unitPrice) || unitPrice < 0) {
        throw new HttpException(400, 'Unit price cannot be negative');
      }

      const rowTotal = qty * unitPrice;
      totalAmount += rowTotal;

      return {
        rawMaterialItemId: Number(item.rawMaterialItemId),
        quantity: qty,
        pricePerUnit: unitPrice,
        rowTotal,
        batchNumber: item.batchNumber?.trim() || null,
      };
    });

    let paidAmount = data.paidAmount !== undefined ? Math.max(0, Number(data.paidAmount)) : existingPurchase.paidAmount;
    let updatedPaymentsList: any[] = [];

    if (data.payments && Array.isArray(data.payments) && data.payments.length > 0) {
      const validPayments = data.payments.filter((p) => Number(p.amount) > 0);
      if (validPayments.length > 0) {
        paidAmount = validPayments.reduce((sum, p) => sum + Number(p.amount), 0);
        updatedPaymentsList = validPayments.map((p, idx) => {
          let ref = p.reference || '';
          if (p.method === 'CHEQUE') {
            ref = `Cheque #${p.chequeNumber || ''}${p.bankName ? ` (${p.bankName})` : ''}`.trim() || ref || 'Cheque Payment';
          }
          return {
            id: p.id || Date.now() + idx,
            amount: Number(p.amount),
            method: p.method || 'CASH',
            reference: ref,
            chequeNumber: p.chequeNumber,
            bankName: p.bankName,
            paymentDate: p.paymentDate ? new Date(p.paymentDate).toISOString() : new Date().toISOString(),
            createdAt: p.paymentDate ? new Date(p.paymentDate).toISOString() : new Date().toISOString(),
          };
        });
      }
    } else if (data.cheques && Array.isArray(data.cheques) && data.cheques.length > 0) {
      const validCheques = data.cheques.filter((c) => Number(c.amount) > 0);
      if (validCheques.length > 0) {
        paidAmount = validCheques.reduce((sum, c) => sum + Number(c.amount), 0);
        updatedPaymentsList = validCheques.map((c, idx) => {
          const parsedChqDate = c.chequeDate ? new Date(c.chequeDate) : null;
          if (!parsedChqDate || isNaN(parsedChqDate.getTime())) {
            throw new HttpException(400, 'Maturity Date is required for cheque payments.');
          }
          return {
            id: Date.now() + idx,
            amount: Number(c.amount),
            method: 'CHEQUE',
            reference: `Cheque #${c.chequeNumber || ''}${c.bankName ? ` (${c.bankName})` : ''}`.trim() || 'Cheque Payment',
            chequeNumber: c.chequeNumber,
            bankName: c.bankName,
            paymentDate: parsedChqDate.toISOString(),
            createdAt: parsedChqDate.toISOString(),
          };
        });
      }
    }

    const dueAmount = totalAmount - paidAmount;
    const oldDueAmount = existingPurchase.totalAmount - existingPurchase.paidAmount;

    let paymentStatus: PurchasePaymentStatus = PurchasePaymentStatus.PAID;
    if (paidAmount === 0 && totalAmount > 0) {
      paymentStatus = PurchasePaymentStatus.DUE;
    } else if (paidAmount < totalAmount) {
      paymentStatus = PurchasePaymentStatus.PARTIAL;
    }

    let finalNotesPayload = data.notes !== undefined ? data.notes?.trim() || null : existingPurchase.notes;
    if (updatedPaymentsList.length > 0 || (data.cheques && data.cheques.length > 0)) {
      finalNotesPayload = JSON.stringify({
        userNotes: data.notes !== undefined ? data.notes?.trim() || '' : '',
        cheques: data.cheques || updatedPaymentsList.filter((p) => p.method === 'CHEQUE'),
        payments: updatedPaymentsList,
      });
    }

    const targetShopId = data.rawMaterialShopId ? Number(data.rawMaterialShopId) : existingPurchase.rawMaterialShopId;
    const anchoredPurchaseDate = data.purchaseDate
      ? this.anchorPurchaseDateLK(data.purchaseDate)
      : existingPurchase.purchaseDate;
    const finalInvoiceNo = data.invoiceNumber?.trim()
      ? data.invoiceNumber.trim().toUpperCase()
      : existingPurchase.invoiceNumber;

    return await prisma.$transaction(async (tx) => {
      const targetShop = await tx.rawMaterialShop.findUnique({
        where: { id: targetShopId },
        select: { name: true },
      });
      const shopName = targetShop?.name || 'Supplier';

      // Remove prior STOCK_IN movements for this purchase before re-applying updated items
      await tx.rawMaterialMovement.deleteMany({
        where: {
          movementType: MaterialMovementType.STOCK_IN,
          OR: [
            { buyRawMaterialId: id },
            ...(existingPurchase.invoiceNumber
              ? [{ buyRawMaterialId: null, reference: { startsWith: `${existingPurchase.invoiceNumber} —` } }]
              : []),
          ],
        },
      });

      // 1. පැරණි stock ප්‍රමාණයන් නැවත rollback කිරීම
      for (const oldItem of existingPurchase.items) {
        const mat = await tx.rawMaterialItem.findUnique({ where: { id: oldItem.rawMaterialItemId } });
        if (mat) {
          const revertedStock = Math.max(0, mat.currentStock - oldItem.quantity);
          await tx.rawMaterialItem.update({
            where: { id: oldItem.rawMaterialItemId },
            data: { currentStock: revertedStock },
          });
        }
      }

      // 2. Shop credit balance වෙනස යාවත්කාලීන කිරීම
      const debtDiff = dueAmount - oldDueAmount;
      if (debtDiff !== 0) {
        await tx.rawMaterialShop.update({
          where: { id: targetShopId },
          data: {
            creditBalance: {
              increment: debtDiff,
            },
          },
        });
      }

      // 3. Sync SupplierPayment records
      await tx.supplierPayment.deleteMany({ where: { buyRawMaterialId: id } });
      if (updatedPaymentsList.length > 0) {
        for (const p of updatedPaymentsList) {
          await tx.supplierPayment.create({
            data: {
              rawMaterialShopId: targetShopId,
              buyRawMaterialId: id,
              amount: Number(p.amount),
              paymentMethod: p.method || 'CASH',
              reference: p.reference || null,
              paymentDate: p.paymentDate ? new Date(p.paymentDate) : new Date(),
            },
          });
        }
      }

      // 4. නව අයිතම සඳහා stock ප්‍රමාණය වැඩි කිරීම සහ weighted average cost ගණනය කිරීම
      for (const item of validatedItems) {
        const currentItem = await tx.rawMaterialItem.findUnique({
          where: { id: item.rawMaterialItemId },
        });

        if (!currentItem) {
          throw new HttpException(404, `Raw material item #${item.rawMaterialItemId} not found`);
        }

        const oldStock = round2(currentItem.currentStock);
        const oldAvgCost = round2(currentItem.unitCostAverage);
        const newStock = round2(oldStock + item.quantity);

        const newAvgCost =
          newStock > 0
            ? (oldStock * oldAvgCost + item.quantity * item.pricePerUnit) / newStock
            : item.pricePerUnit;

        await tx.rawMaterialItem.update({
          where: { id: item.rawMaterialItemId },
          data: {
            currentStock: newStock,
            unitCostAverage: Math.round(newAvgCost * 100) / 100,
          },
        });

        // Record updated STOCK_IN audit movement anchored to purchaseDate (+05:30)
        await tx.rawMaterialMovement.create({
          data: {
            rawMaterialItemId: item.rawMaterialItemId,
            movementType: MaterialMovementType.STOCK_IN,
            quantity: item.quantity,
            previousStock: oldStock,
            newStock,
            reference: `${finalInvoiceNo || `PO-${id}`} — ${shopName}`,
            buyRawMaterialId: id,
            garmentName: shopName,
            eventDate: anchoredPurchaseDate,
            createdAt: anchoredPurchaseDate,
          },
        });
      }

      // 5. Purchase එක සහ එහි items (Prisma nested relation update)
      const updatedPurchase = await tx.buyRawMaterial.update({
        where: { id },
        data: {
          invoiceNumber: finalInvoiceNo,
          rawMaterialShopId: targetShopId,
          totalAmount,
          paidAmount,
          paymentMethod: data.paymentMethod || existingPurchase.paymentMethod,
          paymentStatus,
          purchaseDate: anchoredPurchaseDate,
          notes: finalNotesPayload,
          items: {
            deleteMany: {}, // ⭐ සියලුම පැරණි line items ස්වයංක්‍රීයව ඉවත් කරයි
            create: validatedItems, // ⭐ නව line items එකතු කරයි
          },
        },
        include: {
          items: true,
          shop: true,
        },
      });

      return updatedPurchase;
    });
  }
  /**
   * Delete / Cancel Purchase Record
   * Safely reverses stock quantities, recalculates stock, and offsets shop debt balance.
   */
  async delete(id: number) {
    if (isNaN(id)) throw new HttpException(400, 'Invalid purchase ID');

    const purchase = await prisma.buyRawMaterial.findUnique({
      where: { id },
      include: { items: true },
    });

    if (!purchase) {
      throw new HttpException(404, 'Purchase record not found');
    }

    const dueAmount = purchase.totalAmount - purchase.paidAmount;

    return await prisma.$transaction(async (tx) => {
      // 0. Remove linked STOCK_IN movement records
      await tx.rawMaterialMovement.deleteMany({
        where: {
          movementType: MaterialMovementType.STOCK_IN,
          OR: [
            { buyRawMaterialId: id },
            ...(purchase.invoiceNumber
              ? [{ buyRawMaterialId: null, reference: { startsWith: `${purchase.invoiceNumber} —` } }]
              : []),
          ],
        },
      });

      // 1. Rollback stock quantities with safety check to prevent negative stocks
      for (const item of purchase.items) {
        const currentItem = await tx.rawMaterialItem.findUnique({
          where: { id: item.rawMaterialItemId },
        });

        if (currentItem) {
          const decremented = Math.max(0, currentItem.currentStock - item.quantity);
          await tx.rawMaterialItem.update({
            where: { id: item.rawMaterialItemId },
            data: { currentStock: decremented },
          });
        }
      }

      // 2. Revert shop debt balance if there was an outstanding balance
      if (dueAmount > 0) {
        await tx.rawMaterialShop.update({
          where: { id: purchase.rawMaterialShopId },
          data: {
            creditBalance: {
              decrement: dueAmount,
            },
          },
        });
      }

      // 3. Delete purchase record (cascade deletes purchase items)
      return await tx.buyRawMaterial.delete({
        where: { id },
      });
    });
  }

  /**
   * Record partial or full payment installment for a specific purchase order
   */
  async settlePurchasePayment(data: {
    purchaseId: number;
    amount: number;
    paymentMethod: string;
    paymentDate?: string | Date;
    reference?: string;
  }) {
    const purchase = await prisma.buyRawMaterial.findUnique({
      where: { id: Number(data.purchaseId) },
    });

    if (!purchase) {
      throw new HttpException(404, 'Purchase order not found');
    }

    const payNum = Number(data.amount);
    if (isNaN(payNum) || payNum <= 0) {
      throw new HttpException(400, 'Payment amount must be greater than zero');
    }

    const currentDue = purchase.totalAmount - purchase.paidAmount;
    if (payNum > currentDue) {
      throw new HttpException(400, `Amount exceeds remaining purchase balance of Rs. ${currentDue.toLocaleString()}`);
    }

    return await prisma.$transaction(async (tx) => {
      const newPaid = purchase.paidAmount + payNum;
      let newStatus: PurchasePaymentStatus = PurchasePaymentStatus.PARTIAL;
      if (newPaid >= purchase.totalAmount) {
        newStatus = PurchasePaymentStatus.PAID;
      }

      const transactionDate = data.paymentDate ? new Date(data.paymentDate) : new Date();

      // ⭐ පවතින Payment History Ledger එක කියවා නව ගෙවීම් වාර්තාව append කිරීම
      let paymentsList: any[] = [];
      let originalNotesText = '';

      try {
        if (purchase.notes && purchase.notes.startsWith('{') && purchase.notes.includes('"payments"')) {
          const parsed = JSON.parse(purchase.notes);
          paymentsList = Array.isArray(parsed.payments) ? parsed.payments : [];
          originalNotesText = parsed.userNotes || '';
        } else {
          originalNotesText = purchase.notes || '';
          if (purchase.paidAmount > 0) {
            paymentsList.push({
              id: purchase.id * 1000,
              amount: purchase.paidAmount,
              method: purchase.paymentMethod || 'CASH',
              reference: 'Initial Payment',
              createdAt: purchase.purchaseDate ? new Date(purchase.purchaseDate).toISOString() : new Date().toISOString(),
            });
          }
        }
      } catch {
        originalNotesText = purchase.notes || '';
      }

      // අලුත්ම ගෙවීම් වාරිකය ලැයිස්තුවේ මුලට එක් කිරීම (Prepend)
      paymentsList.unshift({
        id: Date.now(),
        amount: payNum,
        method: data.paymentMethod || 'CASH',
        reference: data.reference?.trim() || 'Part Payment',
        createdAt: transactionDate.toISOString(),
      });

      const updatedNotesPayload = JSON.stringify({
        userNotes: originalNotesText,
        payments: paymentsList,
      });

      // 1. Purchase එක සහ එහි structured payment audit notes යාවත්කාලීන කිරීම
      const updatedPurchase = await tx.buyRawMaterial.update({
        where: { id: purchase.id },
        data: {
          paidAmount: newPaid,
          paymentStatus: newStatus,
          notes: updatedNotesPayload,
          updatedAt: transactionDate,
        },
      });

      // ⭐ 2. Supplier Shop එකේ සත්‍ය හිඟ ණය ශේෂය Purchase Invoices මඟින් නැවත ගණනය කර සමපාත කිරීම
      const remainingPurchases = await tx.buyRawMaterial.findMany({
        where: { rawMaterialShopId: purchase.rawMaterialShopId },
        select: { totalAmount: true, paidAmount: true },
      });
      const realDue = remainingPurchases.reduce((sum, p) => {
        const d = (Number(p.totalAmount) || 0) - (Number(p.paidAmount) || 0);
        return sum + Math.max(0, d);
      }, 0);

      await tx.rawMaterialShop.update({
        where: { id: purchase.rawMaterialShopId },
        data: { creditBalance: realDue },
      });

      return updatedPurchase;
    });
  }

  /**
   * Fetch supplier cheques due within 2 days (today, tomorrow, in 2 days)
   * in Asia/Colombo (+05:30) local calendar date boundaries.
   * Deduplicates entries across BuyRawMaterial (notes ledger) and SupplierPayment records.
   */
  async getUpcomingCheques() {
    // 1. Get today's YYYY-MM-DD in Asia/Colombo (+05:30)
    const todayYMD = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Colombo',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(new Date());

    const parseToColomboYMD = (dateVal: string | Date | undefined | null): string | null => {
      if (!dateVal) return null;
      try {
        const d = new Date(dateVal);
        if (isNaN(d.getTime())) return null;
        return new Intl.DateTimeFormat('en-CA', {
          timeZone: 'Asia/Colombo',
          year: 'numeric',
          month: '2-digit',
          day: '2-digit',
        }).format(d);
      } catch {
        return null;
      }
    };

    const calcDaysDiff = (targetYMD: string, baseTodayYMD: string): number => {
      const [ty, tm, td] = targetYMD.split('-').map(Number);
      const [by, bm, bd] = baseTodayYMD.split('-').map(Number);
      const targetUtc = Date.UTC(ty, tm - 1, td);
      const baseUtc = Date.UTC(by, bm - 1, bd);
      return Math.round((targetUtc - baseUtc) / (1000 * 60 * 60 * 24));
    };

    const upcomingList: Array<{
      id: string | number;
      supplierName: string;
      poInvoiceNumber: string;
      chequeNumber: string;
      bankName: string;
      amount: number;
      maturityDate: string;
      daysUntilDue: number;
    }> = [];

    const seenDeduplicationKeys = new Set<string>();

    // 2. Scan BuyRawMaterial records
    const purchases = await prisma.buyRawMaterial.findMany({
      include: {
        shop: {
          select: { id: true, name: true, phone: true },
        },
      },
      orderBy: { createdAt: 'desc' },
      take: 500,
    });

    for (const p of purchases) {
      if (!p.notes) continue;
      try {
        if (!p.notes.startsWith('{')) continue;
        const parsed = JSON.parse(p.notes);

        // Check cheques array
        if (Array.isArray(parsed.cheques)) {
          for (const chq of parsed.cheques) {
            const rawStatus = String(chq.status || chq.chequeStatus || 'PENDING').toUpperCase();
            if (rawStatus === 'CLEARED' || rawStatus === 'BOUNCED') continue;

            const matYMD = parseToColomboYMD(chq.chequeDate || chq.paymentDate || p.purchaseDate || p.createdAt);
            if (!matYMD) continue;

            const daysDiff = calcDaysDiff(matYMD, todayYMD);
            if (daysDiff >= 0 && daysDiff <= 2) {
              const chqNum = String(chq.chequeNumber || chq.reference || '-').trim();
              const amt = Number(chq.amount) || 0;
              const dedupKey = `${p.invoiceNumber || p.id}_${chqNum}_${amt}_${matYMD}`;

              if (!seenDeduplicationKeys.has(dedupKey)) {
                seenDeduplicationKeys.add(dedupKey);
                upcomingList.push({
                  id: `p-${p.id}-${chqNum}-${amt}`,
                  supplierName: p.shop?.name || 'Raw Material Supplier',
                  poInvoiceNumber: p.invoiceNumber || `PO-${p.id}`,
                  chequeNumber: chqNum,
                  bankName: chq.bankName || chq.bank || 'Bank Cheque',
                  amount: amt,
                  maturityDate: matYMD,
                  daysUntilDue: daysDiff,
                });
              }
            }
          }
        }

        // Check payments array where method === 'CHEQUE'
        if (Array.isArray(parsed.payments)) {
          for (const pay of parsed.payments) {
            const method = String(pay.method || pay.paymentMethod || '').toUpperCase();
            if (method !== 'CHEQUE') continue;

            const rawStatus = String(pay.status || pay.chequeStatus || 'PENDING').toUpperCase();
            if (rawStatus === 'CLEARED' || rawStatus === 'BOUNCED') continue;

            const matYMD = parseToColomboYMD(pay.chequeDate || pay.paymentDate || pay.createdAt || p.purchaseDate || p.createdAt);
            if (!matYMD) continue;

            const daysDiff = calcDaysDiff(matYMD, todayYMD);
            if (daysDiff >= 0 && daysDiff <= 2) {
              const chqNum = String(pay.chequeNumber || pay.reference || '-').trim();
              const amt = Number(pay.amount) || 0;
              const dedupKey = `${p.invoiceNumber || p.id}_${chqNum}_${amt}_${matYMD}`;

              if (!seenDeduplicationKeys.has(dedupKey)) {
                seenDeduplicationKeys.add(dedupKey);
                upcomingList.push({
                  id: `p-pay-${pay.id || p.id}-${chqNum}-${amt}`,
                  supplierName: p.shop?.name || 'Raw Material Supplier',
                  poInvoiceNumber: p.invoiceNumber || `PO-${p.id}`,
                  chequeNumber: chqNum,
                  bankName: pay.bankName || pay.bank || 'Bank Cheque',
                  amount: amt,
                  maturityDate: matYMD,
                  daysUntilDue: daysDiff,
                });
              }
            }
          }
        }
      } catch {
        // Skip malformed notes
      }
    }

    // 3. Scan SupplierPayment table (include NULL chequeStatus for legacy records)
    const supplierPayments = await prisma.supplierPayment.findMany({
      where: {
        paymentMethod: 'CHEQUE',
        OR: [
          { chequeStatus: null },
          { chequeStatus: { notIn: ['CLEARED', 'BOUNCED'] } },
        ],
      },
      include: {
        shop: {
          select: { id: true, name: true, phone: true },
        },
        buyRawMaterial: {
          select: { id: true, invoiceNumber: true },
        },
      },
      orderBy: { paymentDate: 'desc' },
      take: 500,
    });

    for (const sp of supplierPayments) {
      const matYMD = parseToColomboYMD(sp.chequeDate || sp.paymentDate || sp.createdAt);
      if (!matYMD) continue;

      const daysDiff = calcDaysDiff(matYMD, todayYMD);
      if (daysDiff >= 0 && daysDiff <= 2) {
        const chqNum = String(sp.reference || '-').trim();
        const amt = Number(sp.amount) || 0;
        const poInv = sp.buyRawMaterial?.invoiceNumber || (sp.buyRawMaterialId ? `PO-${sp.buyRawMaterialId}` : 'Supplier Payment');
        const dedupKey = `${poInv}_${chqNum}_${amt}_${matYMD}`;

        if (!seenDeduplicationKeys.has(dedupKey)) {
          seenDeduplicationKeys.add(dedupKey);
          upcomingList.push({
            id: `sp-${sp.id}`,
            supplierName: sp.shop?.name || 'Raw Material Supplier',
            poInvoiceNumber: poInv,
            chequeNumber: chqNum,
            bankName: 'Bank Cheque',
            amount: amt,
            maturityDate: matYMD,
            daysUntilDue: daysDiff,
          });
        }
      }
    }

    // 4. Sort by earliest maturity date first
    upcomingList.sort((a, b) => a.maturityDate.localeCompare(b.maturityDate) || a.daysUntilDue - b.daysUntilDue);

    return upcomingList;
  }
}

export default new BuyRawMaterialService();