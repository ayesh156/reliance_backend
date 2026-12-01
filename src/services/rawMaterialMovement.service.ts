import { prisma } from '../lib/prisma.ts';
import { HttpException } from '../middleware/error.middleware.ts';
import { MaterialMovementType } from '@prisma/client';
import { parseDateBoundaryLK, parseTargetProducts } from './production.service.ts';
import { round2, formatQty2 } from '../utils/validators.ts';

export interface MovementHistoryFilters {
  startDate?: string;
  endDate?: string;
  movementType?: string;
}

export class RawMaterialMovementService {
  /**
   * Parses a custom date string in Asia/Colombo (+05:30) or falls back to current timestamp.
   */
  private static resolveEventDateLK(customDate?: string): Date {
    if (!customDate) return new Date();
    const ymd = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(customDate.trim());
    if (ymd) {
      const d = new Date(`${ymd[1]}-${ymd[2].padStart(2, '0')}-${ymd[3].padStart(2, '0')}T09:00:00.000+05:30`);
      if (!isNaN(d.getTime())) return d;
    }
    const parsed = new Date(customDate);
    return isNaN(parsed.getTime()) ? new Date() : parsed;
  }
  /**
   * නිෂ්පාදන කටයුතු (Production cutting) හෝ හානිවීම් (Damage write-off) සඳහා Stock එකෙන් අඩු කිරීමේ function එක
   */
  static async deductMaterial(data: {
    rawMaterialItemId: number;
    quantity: number;
    movementType: 'PRODUCTION_USE' | 'DAMAGE_WASTE';
    reference?: string;
    customDate?: string;
    userId?: number;
  }) {
    const qty = Math.max(0, Number(data.quantity) || 0);
    if (qty <= 0) {
      throw new HttpException(400, 'Deduction quantity must be greater than zero');
    }

    return prisma.$transaction(async (tx) => {
      const item = await tx.rawMaterialItem.findUnique({
        where: { id: Number(data.rawMaterialItemId) },
      });

      if (!item) {
        throw new HttpException(404, 'Raw material item not found');
      }

      if (round2(item.currentStock) < round2(qty)) {
        throw new HttpException(
          400,
          `Insufficient stock for ${item.name}: Available ${formatQty2(item.currentStock)} ${item.unit}, Requested ${formatQty2(qty)} ${item.unit}`
        );
      }

      const updatedStock = Math.max(0, round2(item.currentStock - qty));
      const eventTimestamp = this.resolveEventDateLK(data.customDate);

      // වත්මන් Stock ශේෂය update කිරීම
      const updatedItem = await tx.rawMaterialItem.update({
        where: { id: item.id },
        data: { currentStock: updatedStock }, // ⭐ Stock එකෙන් අඩු වූ අලුත් ශේෂය මෙතැනදී යාවත්කාලීන වේ
      });

      // Audit movement log එකක් ලෙස save කිරීම
      const movement = await tx.rawMaterialMovement.create({
        data: {
          rawMaterialItemId: item.id,
          movementType: data.movementType as MaterialMovementType,
          quantity: qty,
          previousStock: Math.max(0, item.currentStock),
          newStock: updatedStock,
          reference: data.reference || 'Production cutting deduction',
          recordedBy: data.userId || null,
          eventDate: eventTimestamp,
          createdAt: eventTimestamp,
        },
      });

      return { item: updatedItem, movement };
    });
  }

  /**
   * ඉතිරි වූ කොටස් (Leftover scrap pieces) නැවත Warehouse Stock එකට එකතු කිරීමේ function එක
   */
  static async returnLeftoverMaterial(data: {
    rawMaterialItemId: number;
    quantity: number;
    reference?: string;
    customDate?: string;
    userId?: number;
  }) {
    const qty = Math.max(0, Number(data.quantity) || 0);
    if (qty <= 0) {
      throw new HttpException(400, 'Return quantity must be greater than zero');
    }

    return prisma.$transaction(async (tx) => {
      const item = await tx.rawMaterialItem.findUnique({
        where: { id: Number(data.rawMaterialItemId) },
      });

      if (!item) {
        throw new HttpException(404, 'Raw material item not found');
      }

      const updatedStock = Math.max(0, round2(item.currentStock + qty));
      const eventTimestamp = this.resolveEventDateLK(data.customDate);

      // Scrap return මඟින් Stock එක වැඩි කිරීම (Increment)
      const updatedItem = await tx.rawMaterialItem.update({
        where: { id: item.id },
        data: { currentStock: updatedStock },
      });

      // Audit movement log එකක් ලෙස save කිරීම
      const movement = await tx.rawMaterialMovement.create({
        data: {
          rawMaterialItemId: item.id,
          movementType: MaterialMovementType.SCRAP_RETURN,
          quantity: qty,
          previousStock: Math.max(0, item.currentStock),
          newStock: updatedStock,
          reference: data.reference || 'Leftover scrap returned back to warehouse inventory',
          recordedBy: data.userId || null,
          eventDate: eventTimestamp,
          createdAt: eventTimestamp,
        },
      });

      return { item: updatedItem, movement };
    });
  }

  /**
   * Resolves the authoritative ProductionOrder for a movement using:
   * 1. Direct productionOrderId lookup.
   * 2. Longest-match productionNo substring search inside movement.reference
   *    (handles space-containing batch names like "Wennappuwa Cut Short" without truncation).
   * 3. Regex batch code fallback (e.g. PRD-..., 13134-13633).
   */
  private static resolveOrderForMovement<
    T extends { id: number; productionNo: string }
  >(
    mov: { productionOrderId?: number | null; reference?: string | null },
    sortedOrdersByLengthDesc: T[],
    orderById: Map<number, T>,
    orderByNo: Map<string, T>
  ): T | undefined {
    if (mov.productionOrderId) {
      const direct = orderById.get(mov.productionOrderId);
      if (direct) return direct;
    }

    const refUpper = (mov.reference || '').toUpperCase();
    if (refUpper) {
      for (const order of sortedOrdersByLengthDesc) {
        const pNo = (order.productionNo || '').trim().toUpperCase();
        if (pNo && refUpper.includes(pNo)) {
          return order;
        }
      }

      const fallbackCode = this.extractBatchCodeFromRef(mov.reference || '');
      if (fallbackCode) {
        const byCode = orderByNo.get(fallbackCode);
        if (byCode) return byCode;
      }
    }

    return undefined;
  }

  /**
   * Fetch enriched movement history for a raw material item with live GRN
   * (BuyRawMaterialItem) synthesis/merge, longest-match batch resolution,
   * chronological running balance replay, and Asia/Colombo (+05:30) filtering.
   */
  static async getMaterialMovements(
    rawMaterialItemId: number,
    filters: MovementHistoryFilters = {}
  ) {
    const itemId = Number(rawMaterialItemId);

    const item = await prisma.rawMaterialItem.findUnique({
      where: { id: itemId },
      select: { id: true, name: true, code: true, unit: true, currentStock: true },
    });

    if (!item) {
      throw new HttpException(404, 'Raw material item not found');
    }

    // Load persisted movements, ALL GRN line items for this material, and candidate ProductionOrders in parallel
    const [rawMovements, grnItems, allOrders] = await Promise.all([
      prisma.rawMaterialMovement.findMany({
        where: { rawMaterialItemId: itemId },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      }),
      prisma.buyRawMaterialItem.findMany({
        where: { rawMaterialItemId: itemId },
        include: {
          buyRawMaterial: {
            include: { shop: { select: { id: true, name: true } } },
          },
        },
        orderBy: { id: 'asc' },
      }),
      prisma.productionOrder.findMany({
        select: {
          id: true,
          productionNo: true,
          targetQuantity: true,
          cutQty: true,
          targetProducts: true,
          product: { select: { name: true } },
        },
      }),
    ]);

    // Merge live GRN (BuyRawMaterialItem) STOCK_IN rows if missing from rawMovements
    const matchedStockInIds = new Set<number>();
    const mergedMovements: Array<any> = rawMovements.map((m) => ({ ...m, isFromGrn: false }));

    for (const grnItem of grnItems) {
      const po = grnItem.buyRawMaterial;
      if (!po) continue;
      const poNumber = po.invoiceNumber?.trim() || `PO-${po.id}`;
      const shopName = po.shop?.name || 'Supplier';

      const existingMatch = rawMovements.find((m) => {
        if (m.movementType !== MaterialMovementType.STOCK_IN) return false;
        if (matchedStockInIds.has(m.id)) return false;
        if (m.buyRawMaterialId && m.buyRawMaterialId === po.id && Math.abs(Number(m.quantity) - Number(grnItem.quantity)) < 0.05) {
          return true;
        }
        if (
          po.invoiceNumber &&
          (m.reference || '').toUpperCase().includes(po.invoiceNumber.toUpperCase()) &&
          Math.abs(Number(m.quantity) - Number(grnItem.quantity)) < 0.05
        ) {
          return true;
        }
        return false;
      });

      if (existingMatch) {
        matchedStockInIds.add(existingMatch.id);
      } else {
        const syntheticEntry = {
          id: -grnItem.id,
          rawMaterialItemId: itemId,
          movementType: MaterialMovementType.STOCK_IN,
          quantity: Number(grnItem.quantity),
          previousStock: 0,
          newStock: 0,
          reference: `${poNumber} — ${shopName}`,
          recordedBy: null,
          productionOrderId: null,
          buyRawMaterialId: po.id,
          garmentName: shopName,
          piecesCut: 0,
          eventDate: po.purchaseDate,
          createdAt: po.purchaseDate,
          isFromGrn: true,
        };
        mergedMovements.push(syntheticEntry);

        // Best-effort non-blocking backfill into raw_material_movements
        prisma.rawMaterialMovement
          .create({
            data: {
              rawMaterialItemId: itemId,
              movementType: MaterialMovementType.STOCK_IN,
              quantity: Number(grnItem.quantity),
              previousStock: 0,
              newStock: 0,
              reference: `${poNumber} — ${shopName}`,
              buyRawMaterialId: po.id,
              garmentName: shopName,
              eventDate: po.purchaseDate,
              createdAt: po.purchaseDate,
            },
          })
          .catch(() => {
            // Non-blocking: live synthesized row is already included in response
          });
      }
    }

    // Replay chronological running balance across the complete merged timeline BEFORE filtering (unclamped)
    const typePriority: Record<string, number> = {
      AUDIT_ADJUST: 0,
      STOCK_IN: 1,
      SCRAP_RETURN: 2,
      PRODUCTION_USE: 3,
      DAMAGE_WASTE: 4,
    };

    mergedMovements.sort((a, b) => {
      const ta = new Date(a.eventDate || a.createdAt).getTime();
      const tb = new Date(b.eventDate || b.createdAt).getTime();
      if (ta !== tb) return ta - tb;
      const pa = typePriority[a.movementType] ?? 5;
      const pb = typePriority[b.movementType] ?? 5;
      if (pa !== pb) return pa - pb;
      return a.id - b.id;
    });

    const round2 = (n: number) => Math.round(n * 100) / 100;
    let runningBalance =
      mergedMovements.length > 0
        ? round2(Number(mergedMovements[0].previousStock) || 0)
        : round2(Number(item.currentStock) || 0);

    for (const mov of mergedMovements) {
      const prev = runningBalance;
      const qty = Math.max(0, Number(mov.quantity) || 0);
      const isDeduction =
        mov.movementType === MaterialMovementType.PRODUCTION_USE ||
        mov.movementType === MaterialMovementType.DAMAGE_WASTE;
      runningBalance = isDeduction
        ? round2(runningBalance - qty)
        : round2(runningBalance + qty);
      mov.previousStock = prev;
      mov.newStock = runningBalance;
    }

    const computedCurrentStock =
      mergedMovements.length > 0 ? runningBalance : round2(Number(item.currentStock) || 0);

    // Auto-sync RawMaterialItem.currentStock in DB whenever ledger balance diverges
    let stockSynced = false;
    if (Math.abs(round2(item.currentStock) - computedCurrentStock) >= 0.01) {
      try {
        await prisma.rawMaterialItem.update({
          where: { id: itemId },
          data: { currentStock: computedCurrentStock },
        });
        stockSynced = true;
      } catch {
        // Non-blocking: response still returns authoritative computedCurrentStock
      }
    }

    // Sort DESC for display (newest first)
    mergedMovements.sort((a, b) => {
      const ta = new Date(a.eventDate || a.createdAt).getTime();
      const tb = new Date(b.eventDate || b.createdAt).getTime();
      if (tb !== ta) return tb - ta;
      return b.id - a.id;
    });

    // Build lookup maps for longest-match batch resolution and purchase shop resolution
    const sortedOrdersByLengthDesc = [...allOrders].sort(
      (a, b) => (b.productionNo?.length || 0) - (a.productionNo?.length || 0)
    );
    const prodById = new Map(allOrders.map((p) => [p.id, p]));
    const prodByNo = new Map(allOrders.map((p) => [p.productionNo.trim().toUpperCase(), p]));

    const poById = new Map(grnItems.filter((g) => g.buyRawMaterial).map((g) => [g.buyRawMaterial.id, g.buyRawMaterial]));
    const poByNo = new Map(
      grnItems
        .filter((g) => g.buyRawMaterial?.invoiceNumber)
        .map((g) => [g.buyRawMaterial.invoiceNumber!.trim().toUpperCase(), g.buyRawMaterial])
    );

    // Enrich each movement with garment/supplier description, reference code, and piecesCut
    const enriched = mergedMovements.map((mov) => {
      const ref = mov.reference || '';
      const effectiveDate = mov.eventDate || mov.createdAt;
      const poMatch = /\b(PO-\d+)\b/i.exec(ref);

      const linkedOrder =
        mov.movementType === MaterialMovementType.PRODUCTION_USE ||
        mov.movementType === MaterialMovementType.SCRAP_RETURN
          ? this.resolveOrderForMovement(mov, sortedOrdersByLengthDesc, prodById, prodByNo)
          : undefined;

      const linkedPo =
        (mov.buyRawMaterialId ? poById.get(mov.buyRawMaterialId) : undefined) ||
        (poMatch?.[1] ? poByNo.get(poMatch[1].toUpperCase()) : undefined);

      let referenceCode = '-';
      let itemDescription = ref || '-';
      let piecesCut: number | null = null;

      if (mov.movementType === MaterialMovementType.STOCK_IN) {
        referenceCode = linkedPo?.invoiceNumber || poMatch?.[1]?.toUpperCase() || '-';
        if (linkedPo?.shop?.name) {
          itemDescription = linkedPo.shop.name;
        } else if (mov.garmentName) {
          itemDescription = mov.garmentName;
        } else if (ref.includes('—')) {
          itemDescription = ref.split('—').slice(1).join('—').trim() || ref;
        }
      } else if (
        mov.movementType === MaterialMovementType.PRODUCTION_USE ||
        mov.movementType === MaterialMovementType.SCRAP_RETURN
      ) {
        const fallbackCode = this.extractBatchCodeFromRef(ref);
        referenceCode = linkedOrder?.productionNo || fallbackCode || '-';

        // Resolve garment / style name from column, linked ProductionOrder, or reference fallback
        let resolvedGarment = mov.garmentName || '';
        if (!resolvedGarment && linkedOrder) {
          const tpList = parseTargetProducts(linkedOrder.targetProducts);
          const tpNames = Array.from(
            new Set(tpList.map((t: any) => t?.productName).filter(Boolean))
          );
          resolvedGarment =
            tpNames.length > 0 ? tpNames.join(', ') : linkedOrder.product?.name || '';
        }
        if (!resolvedGarment && ref) {
          const cutParen = /\(([^()]+?)\s*-\s*[\d.]+\s*[A-Za-z]+/i.exec(ref);
          const batchFor = /\bfor\s+(.+?)\s*\(/i.exec(ref);
          resolvedGarment = cutParen?.[1]?.trim() || batchFor?.[1]?.trim() || ref;
        }
        itemDescription = resolvedGarment || ref || '-';

        if (mov.movementType === MaterialMovementType.PRODUCTION_USE) {
          if (mov.piecesCut && mov.piecesCut > 0) {
            piecesCut = mov.piecesCut;
          } else if (linkedOrder) {
            const tpList = parseTargetProducts(linkedOrder.targetProducts);
            const tpCutSum = tpList.reduce(
              (acc: number, t: any) => acc + (Number(t?.cutQty ?? t?.plannedQty) || 0),
              0
            );
            const resolved = linkedOrder.cutQty || tpCutSum || linkedOrder.targetQuantity || 0;
            piecesCut = resolved > 0 ? resolved : null;
          }
        }
      }

      return {
        ...mov,
        eventDate: effectiveDate,
        unit: item.unit,
        referenceCode,
        itemDescription,
        piecesCut,
      };
    });

    // Apply optional Asia/Colombo (+05:30) date-range and movementType filters
    const startBound = parseDateBoundaryLK(filters.startDate, false);
    const endBound = parseDateBoundaryLK(filters.endDate, true);
    const filterType = filters.movementType && filters.movementType !== 'ALL' ? filters.movementType : null;

    const filtered = enriched.filter((m) => {
      if (filterType && m.movementType !== filterType) return false;
      const dt = new Date(m.eventDate);
      if (startBound && dt < startBound) return false;
      if (endBound && dt > endBound) return false;
      return true;
    });

    // Compute range KPI summary:
    // - totalIn: strictly STOCK_IN supplier GRN purchases
    // - openingAdjustIn: positive AUDIT_ADJUST that is Opening Stock / manual addition (NOT a rollback)
    // - cutRollbackAdjustIn: positive AUDIT_ADJUST that reverses/rolls back a production cut
    // - returnedFromCutting: totalScrapReturned + cutRollbackAdjustIn
    // - grossOut: PRODUCTION_USE + DAMAGE_WASTE + abs(negative AUDIT_ADJUST)
    // - totalOut (Net Used in Cutting): max(0, grossOut - returnedFromCutting)
    let totalIn = 0;
    let openingAdjustIn = 0;
    let cutRollbackAdjustIn = 0;
    let totalAdjustmentsOut = 0;
    let rawProdAndWasteOut = 0;
    let totalScrapReturned = 0;
    let totalPiecesCut = 0;
    const seenPieceBatchKeys = new Set<string>();
    const rollbackPattern = /rollback|deleted\s+production|return|reversal/i;

    for (const m of filtered) {
      const q = Number(m.quantity) || 0;
      if (m.movementType === MaterialMovementType.STOCK_IN) {
        totalIn += q;
      } else if (m.movementType === MaterialMovementType.AUDIT_ADJUST) {
        if (q >= 0) {
          if (rollbackPattern.test(m.reference || '')) {
            cutRollbackAdjustIn += q;
          } else {
            openingAdjustIn += q;
          }
        } else {
          totalAdjustmentsOut += Math.abs(q);
        }
      } else if (m.movementType === MaterialMovementType.SCRAP_RETURN) {
        totalScrapReturned += q;
      } else if (
        m.movementType === MaterialMovementType.PRODUCTION_USE ||
        m.movementType === MaterialMovementType.DAMAGE_WASTE
      ) {
        rawProdAndWasteOut += q;
      }

      if (m.movementType === MaterialMovementType.PRODUCTION_USE && m.piecesCut) {
        const pieceKey = m.productionOrderId
          ? `ID:${m.productionOrderId}`
          : m.referenceCode && m.referenceCode !== '-'
            ? `REF:${String(m.referenceCode).trim().toUpperCase()}`
            : `MOV:${m.id}`;
        if (!seenPieceBatchKeys.has(pieceKey)) {
          seenPieceBatchKeys.add(pieceKey);
          totalPiecesCut += Number(m.piecesCut) || 0;
        }
      }
    }

    const grossOut = round2(rawProdAndWasteOut + totalAdjustmentsOut);
    const returnedFromCutting = round2(totalScrapReturned + cutRollbackAdjustIn);
    const netOut = round2(Math.max(0, grossOut - returnedFromCutting));
    const roundedIn = round2(totalIn);
    const roundedOpeningAdjIn = round2(openingAdjustIn);
    const actualBalance = round2(computedCurrentStock);
    const availableStock = Math.max(0, actualBalance);
    const deficitQty = actualBalance < 0 ? round2(Math.abs(actualBalance)) : 0;

    return {
      movements: filtered,
      summary: {
        totalIn: roundedIn,
        totalPurchasedIn: roundedIn,
        openingAdjustIn: roundedOpeningAdjIn,
        cutRollbackAdjustIn: round2(cutRollbackAdjustIn),
        totalAdjustmentsIn: round2(openingAdjustIn + cutRollbackAdjustIn),
        totalAdjustmentsOut: round2(totalAdjustmentsOut),
        grossOut,
        returnedFromCutting,
        totalOut: netOut,
        totalScrapReturned: round2(totalScrapReturned),
        totalPiecesCut,
        netChange: round2(roundedIn + roundedOpeningAdjIn - netOut),
        actualBalance,
        availableStock,
        deficitQty,
        currentStock: actualBalance,
        unit: item.unit,
      },
      item: {
        ...item,
        currentStock: actualBalance,
      },
      stockSynced,
    };
  }

  /**
   * Fast, batched Single-Source-of-Truth balance synchronizer for multiple materials.
   * Loads movements and GRN line items in 2 queries, synthesizes any missing STOCK_INs,
   * computes the exact chronological balance identical to getMaterialMovements,
   * and persists any drifted RawMaterialItem.currentStock values back to MySQL.
   */
  static async syncMaterialBalancesBatch(
    items: Array<{ id: number; currentStock: number }>
  ): Promise<Map<number, number>> {
    const resultMap = new Map<number, number>();
    if (!items || items.length === 0) return resultMap;

    const itemIds = items.map((i) => Number(i.id));
    const [allMovements, allGrnItems] = await Promise.all([
      prisma.rawMaterialMovement.findMany({
        where: { rawMaterialItemId: { in: itemIds } },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      }),
      prisma.buyRawMaterialItem.findMany({
        where: { rawMaterialItemId: { in: itemIds } },
        include: {
          buyRawMaterial: {
            include: { shop: { select: { name: true } } },
          },
        },
        orderBy: { id: 'asc' },
      }),
    ]);

    const movsByItem = new Map<number, typeof allMovements>();
    for (const m of allMovements) {
      const list = movsByItem.get(m.rawMaterialItemId) || [];
      list.push(m);
      movsByItem.set(m.rawMaterialItemId, list);
    }

    const grnsByItem = new Map<number, typeof allGrnItems>();
    for (const g of allGrnItems) {
      const list = grnsByItem.get(g.rawMaterialItemId) || [];
      list.push(g);
      grnsByItem.set(g.rawMaterialItemId, list);
    }

    const typePriority: Record<string, number> = {
      AUDIT_ADJUST: 0,
      STOCK_IN: 1,
      SCRAP_RETURN: 2,
      PRODUCTION_USE: 3,
      DAMAGE_WASTE: 4,
    };

    const dbStockUpdates: Array<Promise<any>> = [];

    for (const item of items) {
      const rawMovs = movsByItem.get(item.id) || [];
      const grnItems = grnsByItem.get(item.id) || [];

      const matchedStockInIds = new Set<number>();
      const timeline: Array<{
        id: number;
        movementType: MaterialMovementType;
        quantity: number;
        previousStock: number;
        eventDate: Date | null;
        createdAt: Date;
      }> = rawMovs.map((m) => ({
        id: m.id,
        movementType: m.movementType,
        quantity: Number(m.quantity) || 0,
        previousStock: Number(m.previousStock) || 0,
        eventDate: m.eventDate,
        createdAt: m.createdAt,
      }));

      for (const grnItem of grnItems) {
        const po = grnItem.buyRawMaterial;
        if (!po) continue;
        const poNumber = po.invoiceNumber?.trim() || `PO-${po.id}`;
        const shopName = po.shop?.name || 'Supplier';

        const existingMatch = rawMovs.find((m) => {
          if (m.movementType !== MaterialMovementType.STOCK_IN) return false;
          if (matchedStockInIds.has(m.id)) return false;
          if (
            m.buyRawMaterialId &&
            m.buyRawMaterialId === po.id &&
            Math.abs(Number(m.quantity) - Number(grnItem.quantity)) < 0.05
          ) {
            return true;
          }
          if (
            po.invoiceNumber &&
            (m.reference || '').toUpperCase().includes(po.invoiceNumber.toUpperCase()) &&
            Math.abs(Number(m.quantity) - Number(grnItem.quantity)) < 0.05
          ) {
            return true;
          }
          return false;
        });

        if (existingMatch) {
          matchedStockInIds.add(existingMatch.id);
        } else {
          timeline.push({
            id: -grnItem.id,
            movementType: MaterialMovementType.STOCK_IN,
            quantity: Number(grnItem.quantity) || 0,
            previousStock: 0,
            eventDate: po.purchaseDate,
            createdAt: po.purchaseDate,
          });

          // Non-blocking backfill so subsequent reads find the persisted STOCK_IN row
          dbStockUpdates.push(
            prisma.rawMaterialMovement
              .create({
                data: {
                  rawMaterialItemId: item.id,
                  movementType: MaterialMovementType.STOCK_IN,
                  quantity: Number(grnItem.quantity) || 0,
                  previousStock: 0,
                  newStock: 0,
                  reference: `${poNumber} — ${shopName}`,
                  buyRawMaterialId: po.id,
                  garmentName: shopName,
                  eventDate: po.purchaseDate,
                  createdAt: po.purchaseDate,
                },
              })
              .catch(() => {})
          );
        }
      }

      if (timeline.length === 0) {
        resultMap.set(item.id, round2(item.currentStock));
        continue;
      }

      timeline.sort((a, b) => {
        const ta = new Date(a.eventDate || a.createdAt).getTime();
        const tb = new Date(b.eventDate || b.createdAt).getTime();
        if (ta !== tb) return ta - tb;
        const pa = typePriority[a.movementType] ?? 5;
        const pb = typePriority[b.movementType] ?? 5;
        if (pa !== pb) return pa - pb;
        return a.id - b.id;
      });

      let runningBalance = round2(timeline[0].previousStock);
      for (const mov of timeline) {
        const qty = Math.max(0, mov.quantity);
        const isDeduction =
          mov.movementType === MaterialMovementType.PRODUCTION_USE ||
          mov.movementType === MaterialMovementType.DAMAGE_WASTE;
        runningBalance = isDeduction
          ? round2(runningBalance - qty)
          : round2(runningBalance + qty);
      }

      resultMap.set(item.id, runningBalance);

      if (Math.abs(round2(item.currentStock) - runningBalance) >= 0.01) {
        dbStockUpdates.push(
          prisma.rawMaterialItem
            .update({
              where: { id: item.id },
              data: { currentStock: runningBalance },
            })
            .catch(() => {})
        );
      }
    }

    if (dbStockUpdates.length > 0) {
      await Promise.all(dbStockUpdates);
    }

    return resultMap;
  }

  /**
   * Formats a Date into YYYY-MM-DD in Asia/Colombo (+05:30) for reliable same-day grouping.
   */
  private static toColomboYMD(dt: Date | string): string {
    const d = new Date(dt);
    if (isNaN(d.getTime())) return '1970-01-01';
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Colombo',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(d);
  }

  /**
   * Extracts a canonical batch/production number from a movement reference string.
   */
  private static extractBatchCodeFromRef(ref: string): string | null {
    if (!ref) return null;
    const hashMatch = /#([A-Za-z0-9_-]+)/i.exec(ref);
    if (hashMatch?.[1]) return hashMatch[1].toUpperCase();
    const prdMatch = /\b(PRD-[A-Za-z0-9-]+)\b/i.exec(ref);
    if (prdMatch?.[1]) return prdMatch[1].toUpperCase();
    const rangeMatch = /\b(\d{4,}-\d{4,})\b/.exec(ref);
    if (rangeMatch?.[1]) return rangeMatch[1].toUpperCase();
    return null;
  }

  /**
   * Idempotent Ledger Reconciliation:
   * 1. Backfills missing STOCK_IN movements for ALL BuyRawMaterialItem purchases (e.g. PO-0005)
   *    and repairs missing buyRawMaterialId/eventDate on existing STOCK_IN rows.
   * 2. Deduplicates PRODUCTION_USE rows by (canonicalBatchKey, roundedQty, colomboDateYMD)
   *    and backfills any missing PRODUCTION_USE movements from ProductionMaterialUsage.
   * 3. Replays all movements chronologically (STOCK_IN before PRODUCTION_USE on ties)
   *    with non-negative stock clamping (>= 0) and updates RawMaterialItem.currentStock.
   */
  static async reconcileItemLedger(rawMaterialItemId: number) {
    const itemId = Number(rawMaterialItemId);

    return prisma.$transaction(async (tx) => {
      const item = await tx.rawMaterialItem.findUnique({
        where: { id: itemId },
      });

      if (!item) {
        throw new HttpException(404, 'Raw material item not found');
      }

      let insertedPurchasesCount = 0;
      let insertedCutsCount = 0;
      let removedDuplicatesCount = 0;

      // 1. Backfill missing STOCK_IN movements from BuyRawMaterialItem
      const purchaseItems = await tx.buyRawMaterialItem.findMany({
        where: { rawMaterialItemId: itemId },
        include: {
          buyRawMaterial: {
            include: { shop: true },
          },
        },
        orderBy: { id: 'asc' },
      });

      const existingStockIns = await tx.rawMaterialMovement.findMany({
        where: {
          rawMaterialItemId: itemId,
          movementType: MaterialMovementType.STOCK_IN,
        },
      });

      const matchedMovementIds = new Set<number>();

      for (const pItem of purchaseItems) {
        const po = pItem.buyRawMaterial;
        const poNumber = po.invoiceNumber?.trim() || `PO-${po.id}`;
        const shopName = po.shop?.name || 'Supplier';

        const match = existingStockIns.find((mov) => {
          if (matchedMovementIds.has(mov.id)) return false;
          if (mov.buyRawMaterialId && mov.buyRawMaterialId === po.id && Math.abs(mov.quantity - pItem.quantity) < 0.01) {
            return true;
          }
          if (
            !mov.buyRawMaterialId &&
            po.invoiceNumber &&
            (mov.reference || '').toUpperCase().includes(po.invoiceNumber.toUpperCase()) &&
            Math.abs(mov.quantity - pItem.quantity) < 0.01
          ) {
            return true;
          }
          return false;
        });

        if (match) {
          matchedMovementIds.add(match.id);
          // Repair missing metadata or eventDate on existing STOCK_IN row
          if (!match.buyRawMaterialId || !match.eventDate || !match.garmentName) {
            await tx.rawMaterialMovement.update({
              where: { id: match.id },
              data: {
                buyRawMaterialId: po.id,
                garmentName: match.garmentName || shopName,
                eventDate: match.eventDate || po.purchaseDate,
              },
            });
          }
        } else {
          await tx.rawMaterialMovement.create({
            data: {
              rawMaterialItemId: itemId,
              movementType: MaterialMovementType.STOCK_IN,
              quantity: pItem.quantity,
              previousStock: 0,
              newStock: 0,
              reference: `${poNumber} — ${shopName}`,
              buyRawMaterialId: po.id,
              garmentName: shopName,
              eventDate: po.purchaseDate,
              createdAt: po.purchaseDate,
            },
          });
          insertedPurchasesCount++;
        }
      }

      // 2. Authoritative PRODUCTION_USE sync directly against ProductionMaterialUsage
      const [prodMovements, scrapMovements, allCandidateOrders, usages] = await Promise.all([
        tx.rawMaterialMovement.findMany({
          where: {
            rawMaterialItemId: itemId,
            movementType: MaterialMovementType.PRODUCTION_USE,
          },
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        }),
        tx.rawMaterialMovement.findMany({
          where: {
            rawMaterialItemId: itemId,
            movementType: MaterialMovementType.SCRAP_RETURN,
          },
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        }),
        tx.productionOrder.findMany({
          select: {
            id: true,
            productionNo: true,
            status: true,
            targetQuantity: true,
            cutQty: true,
            targetProducts: true,
            productionDate: true,
            product: { select: { name: true } },
          },
        }),
        tx.productionMaterialUsage.findMany({
          where: { rawMaterialId: itemId },
          include: {
            productionOrder: {
              include: { product: { select: { name: true } } },
            },
          },
          orderBy: { id: 'asc' },
        }),
      ]);

      const sortedOrdersByLengthDesc = [...allCandidateOrders].sort(
        (a, b) => (b.productionNo?.length || 0) - (a.productionNo?.length || 0)
      );
      const orderById = new Map(allCandidateOrders.map((o) => [o.id, o]));
      const orderByNo = new Map(allCandidateOrders.map((o) => [o.productionNo.trim().toUpperCase(), o]));

      // Map each existing PRODUCTION_USE movement to its resolved ProductionOrder (if any)
      const movResolvedOrder = new Map<number, (typeof allCandidateOrders)[number] | undefined>();
      for (const mov of prodMovements) {
        movResolvedOrder.set(
          mov.id,
          this.resolveOrderForMovement(mov, sortedOrdersByLengthDesc, orderById, orderByNo)
        );
      }

      const duplicateIdsToDelete: number[] = [];
      const handledMovementIds = new Set<number>();
      const activeUsageOrderIds = new Set<number>();

      // Group active non-cancelled usages by productionOrderId so we strictly enforce
      // 1 authoritative PRODUCTION_USE row per (productionOrderId, rawMaterialItemId).
      const authoritativeOrderMap = new Map<
        number,
        {
          order: NonNullable<(typeof usages)[number]['productionOrder']>;
          totalIssuedQty: number;
          totalReturnedQty: number;
        }
      >();

      for (const usage of usages) {
        const order = usage.productionOrder;
        if (!order || order.status === 'CANCELLED') continue;

        const issued = round2(Number(usage.issuedQty || usage.netConsumedQty || 0));
        const returned = round2(Number(usage.returnedQty || 0));
        if (issued <= 0 && returned <= 0) continue;

        const existingEntry = authoritativeOrderMap.get(order.id);
        if (existingEntry) {
          existingEntry.totalIssuedQty = round2(existingEntry.totalIssuedQty + issued);
          existingEntry.totalReturnedQty = round2(existingEntry.totalReturnedQty + returned);
        } else {
          authoritativeOrderMap.set(order.id, {
            order,
            totalIssuedQty: issued,
            totalReturnedQty: returned,
          });
        }
      }

      const isGenericOperatorLabel = (label?: string | null): boolean => {
        const norm = (label || '').trim().toUpperCase();
        return !norm || norm === 'ADMIN' || norm === 'STAFF' || norm === 'CUTTING MASTER' || norm === 'SYSTEM' || norm === 'USER';
      };

      // 2a. Enforce strictly 1 authoritative PRODUCTION_USE row per active ProductionOrder
      //     and clean up duplicate INITIAL_CUT / CUTTING BatchActivityLog entries (preserving named operators like "Ravindra").
      for (const [orderId, entry] of authoritativeOrderMap.entries()) {
        const { order, totalIssuedQty, totalReturnedQty } = entry;
        const usedQty = round2(totalIssuedQty);
        if (usedQty <= 0) continue;

        activeUsageOrderIds.add(orderId);

        const tpList = parseTargetProducts(order.targetProducts);
        const tpNames = Array.from(new Set(tpList.map((t: any) => t?.productName).filter(Boolean)));
        const garmentName = tpNames.length > 0 ? tpNames.join(', ') : order.product?.name || 'Garment';
        const tpCutSum = tpList.reduce((s: number, t: any) => s + (Number(t?.cutQty ?? t?.plannedQty) || 0), 0);
        const piecesCut = order.cutQty || tpCutSum || order.targetQuantity || 0;

        const matchingRows = prodMovements.filter((m) => {
          if (handledMovementIds.has(m.id)) return false;
          const resolved = movResolvedOrder.get(m.id);
          return resolved?.id === orderId;
        });

        if (matchingRows.length > 0) {
          // Prefer existing row whose quantity already matches usedQty, otherwise keep first;
          // delete ALL other stale pre-edit rows regardless of differing quantities (e.g. -580 vs -560).
          const keeper =
            matchingRows.find((m) => Math.abs(round2(m.quantity) - usedQty) < 0.01) || matchingRows[0];
          for (const m of matchingRows) {
            handledMovementIds.add(m.id);
            if (m.id !== keeper.id) {
              duplicateIdsToDelete.push(m.id);
            }
          }

          await tx.rawMaterialMovement.update({
            where: { id: keeper.id },
            data: {
              quantity: usedQty,
              productionOrderId: orderId,
              garmentName,
              piecesCut,
              reference: `Cutting log for Batch #${order.productionNo} (${garmentName} - ${usedQty} ${item.unit})`,
              eventDate: order.productionDate,
              createdAt: order.productionDate,
            },
          });
        } else {
          await tx.rawMaterialMovement.create({
            data: {
              rawMaterialItemId: itemId,
              movementType: MaterialMovementType.PRODUCTION_USE,
              quantity: usedQty,
              previousStock: 0,
              newStock: 0,
              reference: `Cutting log for Batch #${order.productionNo} (${garmentName} - ${usedQty} ${item.unit})`,
              productionOrderId: orderId,
              garmentName,
              piecesCut,
              eventDate: order.productionDate,
              createdAt: order.productionDate,
            },
          });
          insertedCutsCount++;
        }

        // Deduplicate INITIAL_CUT / CUTTING BatchActivityLog entries for this batch,
        // keeping the entry with a named cutting operator (e.g. "Ravindra") over generic "Staff"/"ADMIN".
        const batchCutLogs = await tx.batchActivityLog.findMany({
          where: {
            productionOrderId: orderId,
            stage: 'CUTTING',
            action: { in: ['INITIAL_CUT', 'CUTTING'] },
          },
          orderBy: { id: 'asc' },
        });
        if (batchCutLogs.length > 1) {
          const keeperLog =
            batchCutLogs.find((l) => l.action === 'INITIAL_CUT' && !isGenericOperatorLabel(l.userName)) ||
            batchCutLogs.find((l) => !isGenericOperatorLabel(l.userName)) ||
            batchCutLogs.find((l) => l.action === 'INITIAL_CUT') ||
            batchCutLogs[0];

          if (keeperLog.action !== 'INITIAL_CUT') {
            await tx.batchActivityLog.update({
              where: { id: keeperLog.id },
              data: { action: 'INITIAL_CUT' },
            });
          }
          const dupCutLogIds = batchCutLogs.filter((l) => l.id !== keeperLog.id).map((l) => l.id);
          if (dupCutLogIds.length > 0) {
            await tx.batchActivityLog.deleteMany({
              where: { id: { in: dupCutLogIds } },
            });
          }
        }

        // Verify SCRAP_RETURN exists if totalReturnedQty > 0
        const returnedQty = round2(totalReturnedQty);
        if (returnedQty > 0) {
          const hasScrap = scrapMovements.some(
            (s) =>
              s.productionOrderId === orderId ||
              (s.reference || '').toUpperCase().includes(order.productionNo.trim().toUpperCase())
          );
          if (!hasScrap) {
            await tx.rawMaterialMovement.create({
              data: {
                rawMaterialItemId: itemId,
                movementType: MaterialMovementType.SCRAP_RETURN,
                quantity: returnedQty,
                previousStock: 0,
                newStock: 0,
                reference: `Scrap return for Batch #${order.productionNo} (${garmentName})`,
                productionOrderId: orderId,
                garmentName,
                eventDate: order.productionDate,
                createdAt: order.productionDate,
              },
            });
          }
        }
      }

      // 2b. Handle remaining PRODUCTION_USE movements:
      //     - If a movement resolves to ANY existing ProductionOrder (either CANCELLED, already handled in 2a,
      //       or an active order whose material was swapped to a DIFFERENT fabric so it has zero usage for itemId),
      //       delete it so cross-material stale pre-edit deductions (e.g. Order #55 switched from RM-12 to RM-3) never survive.
      const orphanSeenKeys = new Map<string, number>();
      for (const mov of prodMovements) {
        if (handledMovementIds.has(mov.id)) continue;

        const resolved = movResolvedOrder.get(mov.id);
        if (resolved) {
          duplicateIdsToDelete.push(mov.id);
          continue;
        }

        const normalizedRef = (mov.reference || '').trim().toUpperCase().replace(/\s+/g, ' ');
        const qtyKey = Math.round(Math.abs(Number(mov.quantity) || 0) * 100);
        const dateKey = this.toColomboYMD(mov.eventDate || mov.createdAt);
        const orphanKey = `${normalizedRef}|${qtyKey}|${dateKey}`;

        if (orphanSeenKeys.has(orphanKey)) {
          duplicateIdsToDelete.push(mov.id);
        } else {
          orphanSeenKeys.set(orphanKey, mov.id);
        }
      }

      if (duplicateIdsToDelete.length > 0) {
        await tx.rawMaterialMovement.deleteMany({
          where: { id: { in: duplicateIdsToDelete } },
        });
        removedDuplicatesCount = duplicateIdsToDelete.length;
      }

      // 3. Chronological replay with true unclamped running balance
      const finalStock = await this.recalculateItemLedgerChain(tx, itemId);
      const totalMovements = await tx.rawMaterialMovement.count({
        where: { rawMaterialItemId: itemId },
      });

      return {
        itemId,
        insertedPurchasesCount,
        insertedCutsCount,
        removedDuplicatesCount,
        finalStock,
        totalMovements,
      };
    });
  }

  /**
   * Records a positive Opening Stock or Pre-System Balance Adjustment (AUDIT_ADJUST)
   * and immediately replays the item's chronological ledger chain so historical
   * deficits reconcile cleanly without creating fake supplier invoices.
   */
  static async addOpeningStockAdjustment(data: {
    rawMaterialItemId: number;
    quantity: number;
    eventDate?: string;
    reason?: string;
    userId?: number;
  }) {
    const itemId = Number(data.rawMaterialItemId);
    const qty = Math.round((Number(data.quantity) || 0) * 100) / 100;
    if (qty <= 0) {
      throw new HttpException(400, 'Adjustment quantity must be greater than zero');
    }

    const eventTimestamp = this.resolveEventDateLK(data.eventDate);
    const reason =
      data.reason?.trim() || 'Opening Stock / Pre-System Balance Adjustment';

    return prisma.$transaction(async (tx) => {
      const item = await tx.rawMaterialItem.findUnique({
        where: { id: itemId },
      });

      if (!item) {
        throw new HttpException(404, 'Raw material item not found');
      }

      const movement = await tx.rawMaterialMovement.create({
        data: {
          rawMaterialItemId: itemId,
          movementType: MaterialMovementType.AUDIT_ADJUST,
          quantity: qty,
          previousStock: 0,
          newStock: 0,
          reference: reason,
          garmentName: 'Opening / Stock Adjustment',
          recordedBy: data.userId || null,
          eventDate: eventTimestamp,
          createdAt: eventTimestamp,
        },
      });

      const finalStock = await this.recalculateItemLedgerChain(tx, itemId);
      const updatedItem = await tx.rawMaterialItem.findUnique({
        where: { id: itemId },
      });

      return {
        movement,
        item: updatedItem,
        finalStock,
      };
    });
  }

  /**
   * Bulk idempotent reconciliation across ALL active RawMaterialItems.
   */
  static async reconcileAllLedgers() {
    const items = await prisma.rawMaterialItem.findMany({
      where: { isActive: true },
      select: { id: true, name: true, code: true },
      orderBy: { id: 'asc' },
    });

    let purchasesBackfilled = 0;
    let cutsBackfilled = 0;
    let duplicatesRemoved = 0;
    const itemsFixed: Array<{
      id: number;
      name: string;
      code: string | null;
      insertedPurchasesCount: number;
      insertedCutsCount: number;
      removedDuplicatesCount: number;
      finalStock: number;
    }> = [];

    for (const item of items) {
      const res = await this.reconcileItemLedger(item.id);
      purchasesBackfilled += res.insertedPurchasesCount;
      cutsBackfilled += res.insertedCutsCount;
      duplicatesRemoved += res.removedDuplicatesCount;
      if (res.insertedPurchasesCount > 0 || res.insertedCutsCount > 0 || res.removedDuplicatesCount > 0) {
        itemsFixed.push({
          id: item.id,
          name: item.name,
          code: item.code,
          insertedPurchasesCount: res.insertedPurchasesCount,
          insertedCutsCount: res.insertedCutsCount,
          removedDuplicatesCount: res.removedDuplicatesCount,
          finalStock: res.finalStock,
        });
      }
    }

    return {
      totalItemsReconciled: items.length,
      purchasesBackfilled,
      cutsBackfilled,
      duplicatesRemoved,
      itemsFixed,
    };
  }

  /**
   * Helper: Recalculate entire historical ledger chain for an item from bottom to top.
   * Sorts chronologically by eventDate (fallback createdAt), placing AUDIT_ADJUST/STOCK_IN
   * before deductions on identical timestamps, and computes the true unclamped running balance.
   */
  public static async recalculateItemLedgerChain(tx: any, rawMaterialItemId: number) {
    const itemId = Number(rawMaterialItemId);

    const allMovements = await tx.rawMaterialMovement.findMany({
      where: { rawMaterialItemId: itemId },
      orderBy: [
        { createdAt: 'asc' },
        { id: 'asc' }
      ],
    });

    if (allMovements.length === 0) {
      const currentItem = await tx.rawMaterialItem.findUnique({ where: { id: itemId } });
      return Math.round((Number(currentItem?.currentStock) || 0) * 100) / 100;
    }

    const typePriority: Record<string, number> = {
      AUDIT_ADJUST: 0,
      STOCK_IN: 1,
      SCRAP_RETURN: 2,
      PRODUCTION_USE: 3,
      DAMAGE_WASTE: 4,
    };

    // Sort strictly by authoritative eventDate (fallback createdAt), then type priority, then id
    allMovements.sort((a: any, b: any) => {
      const ta = new Date(a.eventDate || a.createdAt).getTime();
      const tb = new Date(b.eventDate || b.createdAt).getTime();
      if (ta !== tb) return ta - tb;
      const pa = typePriority[a.movementType] ?? 5;
      const pb = typePriority[b.movementType] ?? 5;
      if (pa !== pb) return pa - pb;
      return a.id - b.id;
    });

    const round2 = (n: number) => Math.round(n * 100) / 100;

    // True unclamped opening balance before the first movement
    let runningBalance = round2(Number(allMovements[0].previousStock) || 0);

    for (const mov of allMovements) {
      const prev = runningBalance;
      const qty = Math.max(0, Number(mov.quantity) || 0);
      const isDeduction =
        mov.movementType === 'PRODUCTION_USE' || mov.movementType === 'DAMAGE_WASTE';

      if (isDeduction) {
        runningBalance = round2(runningBalance - qty);
      } else {
        runningBalance = round2(runningBalance + qty);
      }

      await tx.rawMaterialMovement.update({
        where: { id: mov.id },
        data: {
          previousStock: prev,
          newStock: runningBalance,
        },
      });
    }

    await tx.rawMaterialItem.update({
      where: { id: itemId },
      data: { currentStock: runningBalance },
    });

    return runningBalance;
  }

  /**
   * Delete movement and rollback warehouse stock with full chronological recalculation
   */
  static async deleteMovement(movementId: number) {
    return prisma.$transaction(async (tx) => {
      const movement = await tx.rawMaterialMovement.findUnique({
        where: { id: Number(movementId) },
      });

      if (!movement) {
        throw new HttpException(404, 'Movement record not found');
      }

      const itemId = movement.rawMaterialItemId;

      await tx.rawMaterialMovement.delete({
        where: { id: movement.id },
      });

      const finalStock = await this.recalculateItemLedgerChain(tx, itemId);

      const updatedItem = await tx.rawMaterialItem.findUnique({
        where: { id: itemId },
      });

      return { success: true, updatedItem, finalStock };
    });
  }

  /**
   * Update existing movement details, date, or quantity with full chronological recalculation
   */
  static async updateMovement(
    movementId: number,
    data: {
      quantity?: number;
      reference?: string;
      customDate?: string;
    }
  ) {
    return prisma.$transaction(async (tx) => {
      const movement = await tx.rawMaterialMovement.findUnique({
        where: { id: Number(movementId) },
      });

      if (!movement) {
        throw new HttpException(404, 'Movement record not found');
      }

      const newQty =
        data.quantity !== undefined ? Math.max(0, Number(data.quantity)) : movement.quantity;

      if (newQty <= 0) {
        throw new HttpException(400, 'Quantity must be greater than zero');
      }

      const resolvedDate = data.customDate ? this.resolveEventDateLK(data.customDate) : undefined;
      await tx.rawMaterialMovement.update({
        where: { id: movement.id },
        data: {
          quantity: newQty,
          reference: data.reference !== undefined ? data.reference.trim() : movement.reference,
          ...(resolvedDate ? { eventDate: resolvedDate, createdAt: resolvedDate } : {}),
        },
      });

      const finalStock = await this.recalculateItemLedgerChain(tx, movement.rawMaterialItemId);

      return { success: true, currentStock: finalStock };
    });
  }

  
}


