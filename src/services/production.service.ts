import { prisma } from '../lib/prisma.ts';
import { HttpException } from '../middleware/error.middleware.ts';
import { MaterialMovementType } from '@prisma/client';
import { round2, formatQty2 } from '../utils/validators.ts';
import { broadcastLiveEvent } from '../gateways/sse.gateway.ts';
import {
  parseSizeStockJson,
  serializeSizeStockJson,
  parseSizeBreakdownJson,
  sumSizeStocks,
  sumSizeBreakdown,
  mergeIncomingSizeStock,
  sortSizeLabels,
  computeRemainingSizeBreakdown,
  distributeProportionalSizes,
  formatSizeBreakdownCompact,
  type SizeBreakdownMap,
} from '../utils/sizeMatrix.ts';

/**
 * Atomically increments ProductVariant stock (and per-size `sizeStockJson` when a per-size
 * breakdown is supplied) inside a Prisma transaction.
 * NEVER auto-distributes existing unsized bulk stock into fake per-size numbers:
 * `unsizedStock = variant.stock - sumSizeStocks(sizeStockJson)` remains intact.
 */
async function incrementVariantStockFromProductionTx(
  tx: any,
  variantId: number,
  qty: number,
  sizeBreakdownRaw?: SizeBreakdownMap | string | null
) {
  const variant = await tx.productVariant.findUnique({
    where: { id: variantId },
    select: {
      id: true,
      size: true,
      sizeStep: true,
      stock: true,
      sizeStockJson: true,
    },
  });
  if (!variant) return;

  const sizeEntries = parseSizeStockJson(variant.sizeStockJson);
  const breakdownMap = parseSizeBreakdownJson(sizeBreakdownRaw);
  const hasBreakdown = Object.keys(breakdownMap).length > 0;
  const existingTotalStock = Math.max(0, Number(variant.stock || 0));
  const incomingQty = Math.max(0, Math.floor(Number(qty) || 0));

  if (hasBreakdown) {
    // Merge ONLY incoming per-size quantities; never fabricate sizes from existing unsized stock
    const updated = mergeIncomingSizeStock(
      sizeEntries,
      breakdownMap,
      variant.size,
      variant.sizeStep ?? 2
    );
    await tx.productVariant.update({
      where: { id: variantId },
      data: {
        stock: existingTotalStock + incomingQty,
        sizeStockJson: serializeSizeStockJson(updated),
      },
    });
    return;
  }

  // Legacy total-only sync: increment total stock cleanly without disturbing sizeStockJson
  await tx.productVariant.update({
    where: { id: variantId },
    data: { stock: { increment: incomingQty } },
  });
}

/**
 * Atomically decrements ProductVariant stock (and per-size `sizeStockJson` when configured)
 * during production cancellation/rollback, clamping per-size stock at 0 and preserving unsizedStock.
 */
async function decrementVariantStockFromProductionTx(
  tx: any,
  variantId: number,
  qty: number,
  sizeBreakdownRaw?: SizeBreakdownMap | string | null
) {
  const variant = await tx.productVariant.findUnique({
    where: { id: variantId },
    select: { id: true, stock: true, sizeStockJson: true },
  });
  if (!variant) return;

  const existingTotalStock = Math.max(0, Number(variant.stock || 0));
  const revertQty = Math.max(0, Math.floor(Number(qty) || 0));
  const sizeEntries = parseSizeStockJson(variant.sizeStockJson);

  if (sizeEntries.length > 0) {
    const breakdownMap = parseSizeBreakdownJson(sizeBreakdownRaw);
    const next = sizeEntries.map((e) => ({ ...e }));
    const keys = Object.keys(breakdownMap).filter((k) => (breakdownMap[k] || 0) > 0);
    if (keys.length > 0) {
      for (const sz of keys) {
        const entry = next.find((e) => e.size === sz);
        if (entry) entry.stock = Math.max(0, entry.stock - (breakdownMap[sz] || 0));
      }
    } else {
      // Unsized revert: only touch size entries if revertQty exceeds unsizedStock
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
    data: { stock: Math.max(0, existingTotalStock - revertQty) },
  });
}

export interface TargetProductMapping {
  productId: number;
  variantId?: number | null;
  productName?: string;
  sku?: string;
  barcode?: string;
  plannedQty: number;
  cutQty?: number;
  sewnQty?: number;
  lineSentQty?: number;
  sentToLineQty?: number;
  completedQty?: number;
  sentToWashQty?: number;
  washedQty?: number;
  isSynced?: boolean;
  sizeBreakdown?: SizeBreakdownMap | null;
  syncedSizeBreakdown?: SizeBreakdownMap | null;
}

/**
 * Merges newly synced per-size quantities into an existing `syncedSizeBreakdown` map.
 */
function mergeSyncedSizeBreakdown(
  existing?: SizeBreakdownMap | null,
  added?: SizeBreakdownMap | null
): SizeBreakdownMap {
  const base = parseSizeBreakdownJson(existing);
  const inc = parseSizeBreakdownJson(added);
  const out: SizeBreakdownMap = { ...base };
  for (const [sz, qty] of Object.entries(inc)) {
    out[sz] = (out[sz] || 0) + qty;
  }
  return out;
}

/**
 * Subtracts reverted per-size quantities from `syncedSizeBreakdown` (clamped >= 0).
 */
function subtractSyncedSizeBreakdown(
  existing?: SizeBreakdownMap | null,
  removed?: SizeBreakdownMap | null
): SizeBreakdownMap {
  const base = parseSizeBreakdownJson(existing);
  const dec = parseSizeBreakdownJson(removed);
  const out: SizeBreakdownMap = {};
  for (const [sz, qty] of Object.entries(base)) {
    const next = Math.max(0, qty - (dec[sz] || 0));
    if (next > 0) out[sz] = next;
  }
  return out;
}

/**
 * Appends a human-readable & machine-parseable `[Sizes: 28:40, 30:60]` tag to audit log notes.
 */
function appendSizeBreakdownTagToNotes(notes: string, breakdown?: SizeBreakdownMap | null): string {
  const formatted = formatSizeBreakdownCompact(breakdown);
  if (!formatted) return notes;
  return `${notes} [Sizes: ${formatted}]`;
}

/**
 * Extracts a `SizeBreakdownMap` from `[Sizes: 28:40, 30:60]` inside `BatchActivityLog.notes`.
 */
function extractSizeBreakdownFromNotes(notes?: string | null): SizeBreakdownMap {
  if (!notes || typeof notes !== 'string') return {};
  const match = notes.match(/\[Sizes:\s*([^\]]+)\]/i);
  if (!match) return {};
  const out: SizeBreakdownMap = {};
  const parts = match[1].split(',');
  for (const part of parts) {
    const colonIdx = part.lastIndexOf(':');
    if (colonIdx <= 0) continue;
    const sz = part.slice(0, colonIdx).trim();
    const qty = Math.floor(Number(part.slice(colonIdx + 1).trim()) || 0);
    if (sz && qty > 0) {
      out[sz] = (out[sz] || 0) + qty;
    }
  }
  return out;
}

/**
 * Resolves the effective per-size breakdown for a stock sync operation.
 * Validates explicit breakdowns against `qty`; falls back to remaining unsynced cut sizes
 * (exact or proportionally distributed via largest-remainder rounding).
 */
function resolveSyncSizeBreakdown(
  explicitBreakdownRaw: SizeBreakdownMap | string | null | undefined,
  tp: TargetProductMapping | undefined,
  qty: number
): SizeBreakdownMap {
  const explicit = parseSizeBreakdownJson(explicitBreakdownRaw);
  if (Object.keys(explicit).length > 0) {
    const sum = sumSizeBreakdown(explicit);
    if (sum !== qty) {
      throw new HttpException(
        400,
        `Size breakdown total (${sum} Pcs) does not match synced quantity (${qty} Pcs)`
      );
    }
    return explicit;
  }

  const cutBd = parseSizeBreakdownJson(tp?.sizeBreakdown);
  if (Object.keys(cutBd).length === 0) return {};

  const remaining = computeRemainingSizeBreakdown(cutBd, tp?.syncedSizeBreakdown);
  const remSum = sumSizeBreakdown(remaining);
  if (remSum === 0) return {};
  if (remSum === qty) return remaining;
  return distributeProportionalSizes(remaining, qty);
}

/**
 * Non-blocking SSE broadcast helper for production & product inventory updates.
 */
function emitProductionAndStockEvents(order: any, stockChanged = false): void {
  try {
    broadcastLiveEvent('production_updated', {
      id: order?.id,
      productionNo: order?.productionNo,
      status: order?.status,
    });
    if (stockChanged && order) {
      broadcastLiveEvent('product_updated', {
        productId: order.productId,
        variantId: order.variantId,
      });
    }
  } catch (err) {
    console.error('[SSE Broadcast] Production event error:', err);
  }
}

export function serializeTargetProducts(data: any): string | null {
  if (!data) return null;
  if (typeof data === 'string') return data;
  try {
    return JSON.stringify(data);
  } catch {
    return null;
  }
}

export function parseTargetProducts(data: any): any[] {
  if (!data) return [];
  if (Array.isArray(data)) return data;
  if (typeof data === 'string') {
    try {
      const parsed = JSON.parse(data);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return [];
}

/**
 * Safely parses input date strings in Sri Lanka timezone (+05:30) to avoid timezone boundary shifts.
 * Normalizes start boundary to 00:00:00.000 and end boundary to 23:59:59.999.
 */
export function parseDateBoundaryLK(raw?: string | null, isEnd: boolean = false): Date | null {
  if (!raw || typeof raw !== 'string' || !raw.trim()) return null;
  const str = raw.trim();

  // 1. Check for pure calendar date YYYY-MM-DD in Sri Lanka (+05:30)
  const ymdMatch = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(str);
  if (ymdMatch) {
    const yr = ymdMatch[1];
    const mo = ymdMatch[2].padStart(2, '0');
    const dy = ymdMatch[3].padStart(2, '0');
    const time = isEnd ? '23:59:59.999' : '00:00:00.000';
    const d = new Date(`${yr}-${mo}-${dy}T${time}+05:30`);
    return isNaN(d.getTime()) ? null : d;
  }

  // 2. Parse general ISO or timestamp strings
  const parsed = new Date(str);
  if (isNaN(parsed.getTime())) return null;

  if (isEnd) {
    parsed.setHours(23, 59, 59, 999);
  } else {
    parsed.setHours(0, 0, 0, 0);
  }
  return parsed;
}

/**
 * Ensures production orders always include explicit fabric quantity (allocatedYards, fabricYards)
 * and roll count (rolls, rollCount), and nested raw material usage lines with all alias properties.
 * If materialUsages is empty, extracts data from cutLogs or activityLogs audit trail notes
 * (e.g., "Cut 625 YARDS of Twill - Normal (8 Rolls)") as a defensive fallback.
 */
export function enrichProductionOrderWithMaterialDetails(order: any): any {
  if (!order) return order;

  let totalYards = Number(order.yaraAllocated || 0);
  let totalRolls = 0;
  let rawUsages = Array.isArray(order.materialUsages) ? [...order.materialUsages] : [];

  // Tally from existing usages
  rawUsages.forEach((u: any) => {
    const r = Number(u.piecesCount ?? u.pieces ?? u.rolls ?? u.rollCount ?? 0);
    if (r > 0) totalRolls += r;
    if (!totalYards && (u.issuedQty || u.cuttingQty)) {
      totalYards += Number(u.issuedQty ?? u.cuttingQty ?? 0);
    }
  });

  // If rolls is 0 or yards is 0, inspect activityLogs audit trail notes as fallback
  let parsedYardsFromLog = 0;
  let parsedRollsFromLog = 0;
  let parsedMaterialNameFromLog = '';

  if (Array.isArray(order.activityLogs)) {
    for (const log of order.activityLogs) {
      if (log.notes) {
        const rollMatch = log.notes.match(/(\d+(?:\.\d+)?)\s*Rolls?/i);
        if (rollMatch && !totalRolls && !parsedRollsFromLog) {
          parsedRollsFromLog = parseFloat(rollMatch[1]);
        }
        const yardMatch = log.notes.match(/Cut\s+([\d.]+)\s*(?:YARDS|Meters|units|yds)?\s+of\s+([^(]+)/i);
        if (yardMatch) {
          if (!totalYards && !parsedYardsFromLog) parsedYardsFromLog = parseFloat(yardMatch[1]);
          if (!parsedMaterialNameFromLog) parsedMaterialNameFromLog = yardMatch[2].trim();
        }
      }
    }
  }

  if (!totalRolls && parsedRollsFromLog > 0) {
    totalRolls = parsedRollsFromLog;
  }
  if (!totalYards && parsedYardsFromLog > 0) {
    totalYards = parsedYardsFromLog;
  }
  if (!totalYards && Array.isArray(order.cutLogs)) {
    order.cutLogs.forEach((cl: any) => {
      totalYards += Number(cl.quantityCut || 0);
    });
  }

  // Synthesize fallback usage line if rawUsages is empty
  if (rawUsages.length === 0 && (totalYards > 0 || totalRolls > 0 || (order.cutLogs && order.cutLogs.length > 0))) {
    const firstCutLog = Array.isArray(order.cutLogs) && order.cutLogs.length > 0 ? order.cutLogs[0] : null;
    const rawMaterialId = firstCutLog?.rawMaterialId || firstCutLog?.rawMaterial?.id || 0;
    const resolvedRawMaterial = firstCutLog?.rawMaterial || (parsedMaterialNameFromLog ? { id: rawMaterialId, name: parsedMaterialNameFromLog, unit: 'YARDS' } : null);

    rawUsages = [{
      id: 0,
      productionOrderId: order.id,
      rawMaterialId,
      rawMaterial: resolvedRawMaterial,
      issuedQty: totalYards,
      returnedQty: 0,
      returnedScrap: 0,
      netConsumedQty: totalYards,
      unitCost: 0,
      piecesCount: totalRolls > 0 ? totalRolls : 1,
      targetProducts: order.targetProducts || null,
    }];
  }

  // Standardize each usage row and hydrate unit price / line cost with legacy fallback
  const enrichedUsages = rawUsages.map((u: any) => {
    const pCount = Number(u.piecesCount ?? u.pieces ?? u.rolls ?? u.rollCount ?? (totalRolls > 0 ? totalRolls : 1));
    const issued = Number(u.issuedQty ?? u.cuttingQty ?? u.qty ?? u.quantity ?? (totalYards > 0 ? totalYards : 0));
    const effectiveUnitPrice =
      Number(u.unitPrice) > 0
        ? Number(u.unitPrice)
        : Number(u.unitCost) > 0
          ? Number(u.unitCost)
          : Number(u.rawMaterial?.unitCostAverage ?? u.rawMaterial?.unitPrice ?? u.rawMaterial?.costPrice ?? 0);
    const lineTotalCost = Number((effectiveUnitPrice * issued).toFixed(2));
    return {
      ...u,
      piecesCount: pCount,
      pieces: pCount,
      rolls: pCount,
      rollCount: pCount,
      issuedQty: issued,
      qty: issued,
      quantity: issued,
      allocatedYards: issued,
      fabricYards: issued,
      unitPrice: effectiveUnitPrice,
      unitCost: effectiveUnitPrice,
      lineTotalCost,
    };
  });

  const totalMaterialCost = Number(
    enrichedUsages.reduce((sum: number, u: any) => sum + Number(u.lineTotalCost || 0), 0).toFixed(2)
  );

  // Resolve total cut pieces across targetProducts (or fallback to order.cutQty / targetQuantity)
  let totalPieces = Number(order.cutQty || 0);
  if (totalPieces <= 0) {
    let parsedTp = order.targetProducts;
    if (typeof parsedTp === 'string') {
      try {
        parsedTp = JSON.parse(parsedTp);
      } catch {
        parsedTp = null;
      }
    }
    if (Array.isArray(parsedTp) && parsedTp.length > 0) {
      totalPieces = parsedTp.reduce(
        (sum: number, tp: any) =>
          sum + (Number(tp?.cutQty ?? tp?.plannedQty ?? tp?.targetQuantity ?? tp?.quantity) || 0),
        0
      );
    }
    if (totalPieces <= 0) {
      totalPieces = Number(order.targetQuantity || order.completedQty || 0);
    }
  }
  const costPerPiece = totalPieces > 0 ? Number((totalMaterialCost / totalPieces).toFixed(2)) : 0;

  const finalRolls = totalRolls > 0 ? totalRolls : (enrichedUsages.length > 0 ? enrichedUsages[0].piecesCount : 1);

  // Compute exact Sewing Line intake timestamp (lineIntakeAt)
  let lineIntakeAt: string | Date | null = null;
  if (Array.isArray(order.activityLogs) && order.activityLogs.length > 0) {
    const intakeLog = order.activityLogs.find((l: any) => {
      const act = String(l?.action || '').toUpperCase();
      const stg = String(l?.stage || '').toUpperCase();
      return act === 'SEND_TO_LINE' || act === 'LINE_INTAKE' || (stg === 'LINE' && act === 'SEND_TO_LINE');
    });
    if (intakeLog?.timestamp) {
      lineIntakeAt = intakeLog.timestamp;
    } else {
      const earliestLineLog = order.activityLogs.find((l: any) => String(l?.stage || '').toUpperCase() === 'LINE');
      if (earliestLineLog?.timestamp) {
        lineIntakeAt = earliestLineLog.timestamp;
      }
    }
  }
  if (!lineIntakeAt) {
    lineIntakeAt = order.productionDate || order.createdAt || null;
  }

  return {
    ...order,
    lineIntakeAt: lineIntakeAt ? (typeof lineIntakeAt === 'string' ? lineIntakeAt : lineIntakeAt.toISOString()) : null,
    allocatedYards: totalYards,
    fabricYards: totalYards,
    quantityUsed: totalYards,
    rolls: finalRolls,
    rollCount: finalRolls,
    rollsUsed: finalRolls,
    totalMaterialCost,
    costPerPiece,
    materialUsages: enrichedUsages,
    materials: enrichedUsages,
  };
}

export interface ProductionMaterialInput {
  id?: number;
  rawMaterialId?: number;
  materialId?: number;
  issuedQty?: number;
  cuttingQty?: number;
  piecesCount?: number;
  pieces?: number;
  returnedQty?: number;
  unitCost?: number;
  unitPrice?: number;
  returnReason?: string;
  targetProducts?: TargetProductMapping[];
}

export interface CreateProductionPayload {
  productionNo?: string;
  idempotencyKey?: string;
  operatorName?: string;
  loggedByRole?: string;
  productId?: number;
  variantId?: number | null;
  targetQuantity?: number;
  completedQty?: number;
  status?: string;
  reason?: string;
  notes?: string;
  productionDate?: string | Date;
  cutDate?: string | Date;
  cuttingDate?: string | Date;
  materials?: ProductionMaterialInput[];
  targetProducts?: TargetProductMapping[];
}

export interface CreateFinishBatchPayload {
  productionNo?: string;
  productId: number;
  variantId?: number | null;
  targetQuantity?: number;
  completedQty: number;
  finishDate?: string | Date;
  notes?: string;
  reason?: string;
  loggedByRole?: string;
  syncToStock?: boolean;
}

export interface AddMaterialCutLogPayload {
  rawMaterialId: number;
  quantityCut: number;
  cutDate?: string | Date;
  loggedByRole?: string;
  deductInventory?: boolean;
}

export interface AddGarmentFinishLogPayload {
  quantityFinished: number;
  finishDate?: string | Date;
  loggedByRole?: string;
  incrementInventory?: boolean;
}

export interface ReturnMaterialsPayload {
  returns: Array<{
    usageId: number;
    returnedQty: number; // additional return or absolute returned quantity
    isAdditional?: boolean;
    returnReason?: string;
  }>;
}

export interface CreateCutBatchPayload {
  productionNo?: string;
  idempotencyKey?: string;
  operatorName?: string;
  productId?: number;
  variantId?: number | null;
  targetQuantity?: number;
  completedQty?: number;
  status?: string;
  productionDate?: string | Date;
  cutDate?: string | Date;
  cuttingDate?: string | Date;
  notes?: string;
  reason?: string;
  loggedByRole?: string;
  materials?: ProductionMaterialInput[];
  targetProducts?: TargetProductMapping[];
}

export class ProductionService {
  /**
   * Returns true if the supplied operator/role label is a generic system/role fallback
   * rather than a specific named cutting operator (e.g. "Ravindra").
   */
  private isGenericOperatorLabel(label?: string | null): boolean {
    const normalized = (label || '').trim().toUpperCase();
    return (
      !normalized ||
      normalized === 'ADMIN' ||
      normalized === 'STAFF' ||
      normalized === 'CUTTING MASTER' ||
      normalized === 'SYSTEM' ||
      normalized === 'USER'
    );
  }
  /**
   * Public helper to get next available sequential batch code
   */
  async getNextBatchNumber(): Promise<string> {
    return this.generateProductionNo();
  }

  /**
   * Helper to generate a unique Production Order Number (e.g. PRD-261005001)
   */
  private async generateProductionNo(): Promise<string> {
    const today = new Date();
    const yy = String(today.getFullYear()).slice(-2);
    const mm = String(today.getMonth() + 1).padStart(2, '0');
    const dd = String(today.getDate()).padStart(2, '0');
    const prefix = `PRD-${yy}${mm}${dd}`;

    const latest = await prisma.productionOrder.findFirst({
      where: {
        productionNo: { startsWith: prefix },
      },
      orderBy: { id: 'desc' },
      select: { productionNo: true },
    });

    if (latest && latest.productionNo) {
      const lastSeq = parseInt(latest.productionNo.slice(-3), 10);
      if (!isNaN(lastSeq)) {
        const nextSeq = String(lastSeq + 1).padStart(3, '0');
        return `${prefix}${nextSeq}`;
      }
    }

    return `${prefix}001`;
  }

  /**
   * Stage 1: Create Material Cut Batch (POST /api/production/cut-batch)
   * Starts a new production batch (status: "CUTTING", completedQty: 0, isStockSynced: false).
   * Enforces idempotencyKey and duplicate productionNo guards before any stock deduction.
   */
  async createMaterialCutBatch(payload: CreateCutBatchPayload, userId?: number, userRole?: string, userName?: string) {
    const idempotencyKey = payload.idempotencyKey?.trim() || undefined;
    if (idempotencyKey) {
      // Non-blocking indexed lookup (avoids unique constraint warnings during prisma db push)
      const existingByKey = await prisma.productionOrder.findFirst({
        where: { idempotencyKey },
        select: { id: true },
      });
      if (existingByKey) {
        const existingFull = await this.getByIdWithLogs(existingByKey.id);
        return { ...(existingFull as any), __idempotentReplay: true };
      }
    }

    const requestedProductionNo = payload.productionNo?.trim();
    if (requestedProductionNo) {
      const existingByNo = await prisma.productionOrder.findUnique({
        where: { productionNo: requestedProductionNo },
        select: { id: true, productionNo: true },
      });
      if (existingByNo) {
        throw new HttpException(
          409,
          `Production batch #${existingByNo.productionNo} already exists. Duplicate submission blocked.`
        );
      }
    }

    const materialsList = Array.isArray(payload.materials) ? payload.materials : [];

    // Decoupled payload: Extract target products directly from payload.targetProducts first
    const rawTargetProducts: TargetProductMapping[] = [];
    const targetProductsInput = Array.isArray(payload.targetProducts) && payload.targetProducts.length > 0
      ? payload.targetProducts
      : (Array.isArray((payload as any).products) && (payload as any).products.length > 0
        ? (payload as any).products
        : (Array.isArray((payload as any).items) && (payload as any).items.length > 0 ? (payload as any).items : []));

    if (targetProductsInput.length > 0) {
      targetProductsInput.forEach((tp: any) => {
        const prodId = Number(tp.productId || tp.id);
        const pQty = tp.plannedQty !== undefined && tp.plannedQty !== null && !isNaN(Number(tp.plannedQty))
          ? Math.max(0, Number(tp.plannedQty))
          : 0;
        if (prodId > 0) {
          const parsedBd = parseSizeBreakdownJson(tp.sizeBreakdown);
          const hasBd = Object.keys(parsedBd).length > 0;
          const syncedBd = parseSizeBreakdownJson(tp.syncedSizeBreakdown);
          const rawCut = tp.cutQty !== undefined && tp.cutQty !== '' ? Math.max(0, Number(tp.cutQty) || 0) : pQty;
          const finalQty = hasBd ? sumSizeBreakdown(parsedBd) : rawCut;
          rawTargetProducts.push({
            productId: prodId,
            variantId: tp.variantId ? Number(tp.variantId) : null,
            productName: tp.productName,
            sku: tp.sku,
            barcode: tp.barcode,
            plannedQty: finalQty,
            cutQty: finalQty,
            ...(hasBd ? { sizeBreakdown: parsedBd, syncedSizeBreakdown: syncedBd } : {}),
          });
        }
      });
    }

    // Backward compatibility: If empty, extract mapped products across material rows
    if (rawTargetProducts.length === 0 && Array.isArray(payload.materials)) {
      payload.materials.forEach((m) => {
        if (Array.isArray(m.targetProducts)) {
          m.targetProducts.forEach((tp: any) => {
            const prodId = Number(tp.productId || tp.id);
            const pQty = tp.plannedQty !== undefined && tp.plannedQty !== null && !isNaN(Number(tp.plannedQty))
              ? Math.max(0, Number(tp.plannedQty))
              : 0;
            if (prodId > 0) {
              rawTargetProducts.push({
                productId: prodId,
                variantId: tp.variantId ? Number(tp.variantId) : null,
                productName: tp.productName,
                sku: tp.sku,
                barcode: tp.barcode,
                plannedQty: pQty,
              });
            }
          });
        }
      });
    }

    // Enrich target products from DB if names or SKUs are missing
    const targetProductIds = Array.from(new Set(rawTargetProducts.map((p) => p.productId)));
    const enrichedProducts = targetProductIds.length > 0
      ? await prisma.product.findMany({
          where: { id: { in: targetProductIds } },
          include: { variants: true },
        })
      : [];
    const prodMap = new Map(enrichedProducts.map((p) => [p.id, p]));

    const allMappedProducts: TargetProductMapping[] = rawTargetProducts.map((tp) => {
      const prod = prodMap.get(tp.productId);
      const matchedVariant = tp.variantId
        ? prod?.variants.find((v) => v.id === tp.variantId)
        : prod?.variants?.[0];
      const hasBd = tp.sizeBreakdown && Object.keys(tp.sizeBreakdown).length > 0;
      const cutQty = hasBd
        ? sumSizeBreakdown(tp.sizeBreakdown)
        : Number((tp as any).cutQty !== undefined && (tp as any).cutQty !== '' ? (tp as any).cutQty : (tp.plannedQty || 0));
      return {
        productId: tp.productId,
        variantId: matchedVariant?.id || tp.variantId || null,
        productName: prod?.name || tp.productName || `Product #${tp.productId}`,
        sku: matchedVariant?.sku || tp.sku || '',
        barcode: matchedVariant?.barcode || tp.barcode || '',
        plannedQty: cutQty || tp.plannedQty,
        cutQty,
        sewnQty: Number((tp as any).sewnQty || 0),
        ...(hasBd ? { sizeBreakdown: tp.sizeBreakdown, syncedSizeBreakdown: tp.syncedSizeBreakdown || {} } : {}),
      };
    });

    // Primary product ID: either explicitly supplied or from first mapped target product
    let productId = payload.productId ? Number(payload.productId) : (allMappedProducts.length > 0 ? Number(allMappedProducts[0].productId) : null);
    if (!productId || isNaN(productId)) {
      const fallbackProd = await prisma.product.findFirst({ select: { id: true } });
      if (!fallbackProd) {
        throw new HttpException(400, 'Please create at least one product before starting a production batch');
      }
      productId = fallbackProd.id;
    }

    // Compute targetQuantity: sum of planned output across mapped products or explicit targetQuantity
    const mappedTotalQty = allMappedProducts.reduce((sum, p) => sum + (Number(p.plannedQty) || 0), 0);
    const targetQuantity = payload.targetQuantity !== undefined && Number(payload.targetQuantity) >= 0
      ? Number(payload.targetQuantity)
      : mappedTotalQty;

    // Verify product
    const product = await prisma.product.findUnique({
      where: { id: productId },
      include: { variants: true },
    });

    if (!product) {
      throw new HttpException(404, 'Product not found');
    }

    // Resolve variant
    let targetVariantId: number | null = payload.variantId ? Number(payload.variantId) : null;
    if (targetVariantId) {
      const found = product.variants.find((v) => v.id === targetVariantId);
      if (!found) {
        targetVariantId = null;
      }
    } else if (product.variants.length > 0) {
      targetVariantId = product.variants[0].id;
    }

    // Sanitize materials (supports empty materials array for Finishing-First retroactive workflows)
    const sanitizedMaterials = materialsList.map((m) => {
      const rmId = Number(m.rawMaterialId || m.materialId);
      const issued = Number(m.issuedQty !== undefined ? m.issuedQty : m.cuttingQty);
      const pieces = m.piecesCount !== undefined && m.piecesCount !== null
        ? Math.max(1, Number(m.piecesCount) || 1)
        : (m.pieces !== undefined && m.pieces !== null ? Math.max(1, Number(m.pieces) || 1) : 1);

      if (!rmId || isNaN(rmId)) {
        throw new HttpException(400, 'Invalid raw material ID in material list');
      }
      if (isNaN(issued) || issued <= 0) {
        throw new HttpException(400, 'Issued cut quantity must be greater than zero');
      }

      return {
        rawMaterialId: rmId,
        issuedQty: issued,
        piecesCount: pieces,
        unitCost:
          m.unitPrice !== undefined && m.unitPrice !== null
            ? Number(m.unitPrice)
            : m.unitCost !== undefined && m.unitCost !== null
              ? Number(m.unitCost)
              : undefined,
        targetProducts: Array.isArray(m.targetProducts) ? m.targetProducts : [],
      };
    });

    const cutDate = payload.cuttingDate ? new Date(payload.cuttingDate) : (payload.cutDate ? new Date(payload.cutDate) : (payload.productionDate ? new Date(payload.productionDate) : new Date()));
    const productionNo = payload.productionNo?.trim() || (await this.generateProductionNo());
    const loggedByRole = payload.loggedByRole?.trim() || userRole || 'Cutting Master';

    return prisma.$transaction(async (tx) => {
      const rawMaterialIds = sanitizedMaterials.map((m) => m.rawMaterialId);
      const rawMaterials = rawMaterialIds.length > 0
        ? await tx.rawMaterialItem.findMany({
            where: { id: { in: rawMaterialIds } },
          })
        : [];

      const rmMap = new Map(rawMaterials.map((r) => [r.id, r]));

      // Strict stock validation
      for (const mat of sanitizedMaterials) {
        const item = rmMap.get(mat.rawMaterialId);
        if (!item || !item.isActive) {
          throw new HttpException(404, `Raw material (ID: ${mat.rawMaterialId}) not found or inactive`);
        }

        if (round2(item.currentStock) < round2(mat.issuedQty)) {
          throw new HttpException(
            400,
            `Insufficient stock for "${item.name}". Available: ${formatQty2(item.currentStock)} ${item.unit}, Required cut quantity: ${formatQty2(mat.issuedQty)} ${item.unit}`
          );
        }
      }

      const resolvedGarmentName = allMappedProducts.length > 0
        ? Array.from(new Set(allMappedProducts.map((p) => p.productName).filter(Boolean))).join(', ') || product.name
        : product.name;
      const totalCutQty = allMappedProducts.reduce((sum, p) => sum + (Number(p.cutQty) || 0), 0);
      const resolvedPiecesCut = totalCutQty > 0 ? totalCutQty : targetQuantity;

      const pendingCutMovements: Array<{
        rawMaterialItemId: number;
        quantity: number;
        previousStock: number;
        newStock: number;
        reference: string;
      }> = [];

      // Deduct raw material stock and queue movement (persisted after productionOrder.id is created)
      for (const mat of sanitizedMaterials) {
        const item = rmMap.get(mat.rawMaterialId)!;
        const previousStock = Math.max(0, round2(item.currentStock));
        const newStock = Math.max(0, round2(previousStock - mat.issuedQty));

        await tx.rawMaterialItem.update({
          where: { id: item.id },
          data: { currentStock: newStock },
        });
        item.currentStock = newStock;

        pendingCutMovements.push({
          rawMaterialItemId: item.id,
          quantity: mat.issuedQty,
          previousStock,
          newStock,
          reference: `Cutting log for Batch #${productionNo} (${resolvedGarmentName} - ${mat.issuedQty} ${item.unit}, ${mat.piecesCount} Rolls/Pcs)`,
        });

        if (mat.unitCost === undefined || isNaN(mat.unitCost) || mat.unitCost <= 0) {
          mat.unitCost = Number(item.unitCostAverage || 0);
        }
      }

      // Completed quantity & status determination
      const completedQty = Math.max(0, Number(payload.completedQty) || 0);
      const isTargetMet = targetQuantity > 0 && completedQty >= targetQuantity;
      const initialStatus = payload.status || (
        completedQty > 0
          ? (isTargetMet ? 'FINISHED_PENDING_STOCK' : 'IN_PROGRESS')
          : 'CUTTING'
      );
      const isDirectWash = initialStatus === 'WASHING';
      const initialSentToWashQty = isDirectWash ? (completedQty || targetQuantity) : 0;

      // Update mapped products if sending directly to wash
      if (isDirectWash && allMappedProducts.length > 0) {
        allMappedProducts.forEach((tp) => {
          tp.sentToWashQty = tp.plannedQty;
          tp.washedQty = 0;
        });
      }

      // Create ProductionOrder with optional finished log
      const productionOrder = await tx.productionOrder.create({
        data: {
          productionNo,
          idempotencyKey: idempotencyKey || null,
          productId,
          variantId: targetVariantId,
          targetQuantity,
          cutQty: totalCutQty > 0 ? totalCutQty : targetQuantity,
          sewnQty: 0,
          completedQty,
          status: initialStatus,
          sentToWashQty: initialSentToWashQty,
          isStockSynced: false,
          yaraAllocated: sanitizedMaterials.reduce((sum, m) => sum + (Number(m.issuedQty) || 0), 0),
          yaraPerPiece:
            (totalCutQty > 0 ? totalCutQty : targetQuantity) > 0
              ? Math.round(
                  (sanitizedMaterials.reduce((sum, m) => sum + (Number(m.issuedQty) || 0), 0) /
                    (totalCutQty > 0 ? totalCutQty : targetQuantity)) *
                    100
                ) / 100
              : 0,
          reason: payload.reason?.trim() || (isDirectWash ? 'Finishing-First: Sent to Wash' : (completedQty > 0 ? 'Finishing-First Run' : 'Multi-Product Batch')),
          notes: payload.notes?.trim() || null,
          productionDate: cutDate,
          targetProducts: serializeTargetProducts(allMappedProducts.length > 0 ? allMappedProducts : (targetProductsInput.length > 0 ? targetProductsInput : null)),
          materialUsages: {
            create: sanitizedMaterials.map((m) => ({
              rawMaterialId: m.rawMaterialId,
              piecesCount: m.piecesCount,
              issuedQty: m.issuedQty,
              returnedQty: 0,
              netConsumedQty: m.issuedQty,
              unitCost: m.unitCost || 0,
              targetProducts: serializeTargetProducts(m.targetProducts.length > 0 ? m.targetProducts : null),
            })),
          },
          cutLogs: {
            create: sanitizedMaterials.map((m) => ({
              rawMaterialId: m.rawMaterialId,
              quantityCut: m.issuedQty,
              cutDate: cutDate,
              loggedByRole: loggedByRole,
            })),
          },
          finishLogs: completedQty > 0 ? {
            create: [{
              quantityFinished: completedQty,
              finishDate: cutDate,
              loggedByRole: loggedByRole,
              isSyncedToStock: false,
            }],
          } : undefined,
        },
        include: {
          product: {
            select: { id: true, name: true, slug: true, images: true },
          },
          variant: true,
          materialUsages: {
            include: {
              rawMaterial: {
                select: { id: true, name: true, code: true, unit: true, currentStock: true, unitCostAverage: true },
              },
            },
          },
          cutLogs: {
            include: {
              rawMaterial: { select: { id: true, name: true, code: true, unit: true } },
            },
          },
          finishLogs: true,
        },
      });

      // Record queued PRODUCTION_USE movements linked to the newly created productionOrder.id
      for (const mov of pendingCutMovements) {
        await tx.rawMaterialMovement.create({
          data: {
            rawMaterialItemId: mov.rawMaterialItemId,
            movementType: MaterialMovementType.PRODUCTION_USE,
            quantity: mov.quantity,
            previousStock: mov.previousStock,
            newStock: mov.newStock,
            reference: mov.reference,
            recordedBy: userId || null,
            productionOrderId: productionOrder.id,
            garmentName: resolvedGarmentName,
            piecesCut: resolvedPiecesCut,
            eventDate: cutDate,
            createdAt: cutDate,
          },
        });
      }

      // Immediately record the initial stage activity log with unified summary
      let resolvedUserName = userName;
      if (!resolvedUserName && userId) {
        const creator = await tx.user.findUnique({ where: { id: userId }, select: { name: true } });
        if (creator?.name) resolvedUserName = creator.name;
      }
      if (!resolvedUserName) resolvedUserName = loggedByRole || 'Cutting Master';

      const initialPiecesQty = allMappedProducts.reduce((sum, p) => sum + (Number(p.plannedQty) || 0), 0) || targetQuantity;

      // Build summary of materials cut and target products planned
      const isFinishingFirst = sanitizedMaterials.length === 0 && completedQty > 0;
      const matSummary = sanitizedMaterials.length > 0
        ? sanitizedMaterials
            .map((m) => {
              const item = rmMap.get(m.rawMaterialId);
              const unitLabel = item?.unit || 'units';
              const priceTag = m.unitCost && m.unitCost > 0
                ? ` @ Rs. ${Number(m.unitCost).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}/${unitLabel}`
                : '';
              return `${m.issuedQty} ${unitLabel} of ${item?.name || 'Material'}${priceTag} (${m.piecesCount} Roll${m.piecesCount > 1 ? 's' : ''})`;
            })
            .join(', ')
        : '0 raw materials (Finishing-First run; fabrics can be cut and allocated later)';

      const prodSummary = allMappedProducts.length > 0
        ? allMappedProducts.map((p) => p.productName).join(', ')
        : product.name;

      const notesSummary = isDirectWash
        ? `Direct Wash: Handed over ${initialSentToWashQty} garment(s) (${prodSummary}) directly to wash plant.${payload.notes?.trim() ? ` — Notes: ${payload.notes.trim()}` : ''}`
        : (isFinishingFirst
            ? `Recorded ${completedQty} finished garments (${prodSummary}) via Finishing-First workflow.${payload.notes?.trim() ? ` — Notes: ${payload.notes.trim()}` : ''}`
            : `Cut ${matSummary} for target products: ${prodSummary}${payload.notes?.trim() ? ` — Notes: ${payload.notes.trim()}` : ''}`);

      await tx.batchActivityLog.create({
        data: {
          productionOrderId: productionOrder.id,
          stage: isDirectWash ? 'WASHING' : (isFinishingFirst ? 'FINISHING' : 'CUTTING'),
          action: isDirectWash ? 'SEND_TO_WASH' : (isFinishingFirst ? 'INITIAL_FINISH' : 'INITIAL_CUT'),
          notes: notesSummary,
          timestamp: cutDate,
          userId: userId || null,
          userName: resolvedUserName,
          quantity: initialPiecesQty,
        },
      });

      return this.getByIdWithLogs(productionOrder.id, tx);
    });
  }

  /**
   * Finishing-First Stage: Create a brand-new production batch directly from finished garments
   * (POST /api/production/finish-batch)
   *
   * Enables a flexible, bi-directional production lifecycle where operators record finished pieces upfront
   * without requiring raw material cuts at initiation. Raw materials can be allocated and cut later at any time.
   *
   * @param payload - Batch setup details (productId, optional variantId, targetQuantity, completedQty, finishDate, notes, syncToStock)
   * @param userId - ID of the creating operator
   * @param userRole - Role of the creating operator
   * @returns Created ProductionOrder with initial GarmentFinishLog
   */
  async createFinishingBatch(payload: CreateFinishBatchPayload, userId?: number, userRole?: string) {
    const productId = Number(payload.productId);
    if (!productId || isNaN(productId)) {
      throw new HttpException(400, 'Valid product ID is required');
    }

    const completedQty = Math.max(1, Number(payload.completedQty) || 0);
    const targetQuantity = Math.max(completedQty, Number(payload.targetQuantity) || completedQty);

    // Verify product exists
    const product = await prisma.product.findUnique({
      where: { id: productId },
      include: { variants: true },
    });

    if (!product) {
      throw new HttpException(404, 'Product not found');
    }

    // Resolve variant
    let targetVariantId: number | null = payload.variantId ? Number(payload.variantId) : null;
    if (targetVariantId) {
      const found = product.variants.find((v) => v.id === targetVariantId);
      if (!found) {
        throw new HttpException(400, 'Selected variant does not belong to this product');
      }
    } else if (product.variants.length > 0) {
      targetVariantId = product.variants[0].id;
    }

    const finishDate = payload.finishDate ? new Date(payload.finishDate) : new Date();
    const productionNo = payload.productionNo?.trim() || (await this.generateProductionNo());
    const loggedByRole = payload.loggedByRole?.trim() || userRole || 'Finishing Supervisor';
    const syncToStock = Boolean(payload.syncToStock);

    const isTargetMet = targetQuantity > 0 && completedQty >= targetQuantity;
    let initialStatus: string;
    if (syncToStock) {
      initialStatus = isTargetMet ? 'COMPLETED' : 'IN_PROGRESS';
    } else {
      initialStatus = isTargetMet ? 'FINISHED_PENDING_STOCK' : 'IN_PROGRESS';
    }

    return prisma.$transaction(async (tx) => {
      // If immediate stock sync was chosen, increment product variant stock
      if (syncToStock) {
        if (targetVariantId) {
          await tx.productVariant.update({
            where: { id: targetVariantId },
            data: { stock: { increment: completedQty } },
          });
        } else {
          const firstVariant = await tx.productVariant.findFirst({
            where: { productId },
          });
          if (firstVariant) {
            await tx.productVariant.update({
              where: { id: firstVariant.id },
              data: { stock: { increment: completedQty } },
            });
          }
        }
      }

      // Create the production order with initial finished output and 0 raw material usages
      const order = await tx.productionOrder.create({
        data: {
          productionNo,
          productId,
          variantId: targetVariantId,
          targetQuantity,
          completedQty,
          status: initialStatus,
          isStockSynced: syncToStock,
          stockSyncedAt: syncToStock ? finishDate : null,
          stockSyncedByRole: syncToStock ? loggedByRole : null,
          reason: payload.reason?.trim() || 'Regular Bulk',
          notes: payload.notes?.trim() || null,
          productionDate: finishDate,
          finishLogs: {
            create: [
              {
                quantityFinished: completedQty,
                finishDate,
                loggedByRole,
                isSyncedToStock: syncToStock,
                syncedAt: syncToStock ? finishDate : null,
              },
            ],
          },
        },
      });

      return this.getByIdWithLogs(order.id, tx);
    });
  }

  /**
   * Atomically create a garment production record:
   * Supports both material-first and finishing-first bi-directional workflows.
   * If materials are provided:
   * 1. Validates material stock availability.
   * 2. Decrements raw material stock by net consumed (issued - returned).
   * 3. Creates raw material movement ledger entries.
   * 4. Increments target product / variant stock.
   * 5. Saves the ProductionOrder & ProductionMaterialUsage lines.
   */
  async createProduction(payload: CreateProductionPayload, userId?: number, userRole?: string, userName?: string) {
    const idempotencyKey = payload.idempotencyKey?.trim() || undefined;
    if (idempotencyKey) {
      // Non-blocking indexed lookup (avoids unique constraint warnings during prisma db push)
      const existingByKey = await prisma.productionOrder.findFirst({
        where: { idempotencyKey },
        select: { id: true },
      });
      if (existingByKey) {
        const existingFull = await this.getByIdWithLogs(existingByKey.id);
        return { ...(existingFull as any), __idempotentReplay: true };
      }
    }

    const requestedProductionNo = payload.productionNo?.trim();
    if (requestedProductionNo) {
      const existingByNo = await prisma.productionOrder.findUnique({
        where: { productionNo: requestedProductionNo },
        select: { id: true, productionNo: true },
      });
      if (existingByNo) {
        throw new HttpException(
          409,
          `Production batch #${existingByNo.productionNo} already exists. Duplicate submission blocked.`
        );
      }
    }

    const productId = Number(payload.productId);
    if (!productId || isNaN(productId)) {
      throw new HttpException(400, 'Valid product ID is required');
    }

    const completedQty = Math.max(0, Number(payload.completedQty) || 0);
    const targetQuantity = Math.max(completedQty, Number(payload.targetQuantity) || completedQty);

    const materialsList = Array.isArray(payload.materials) ? payload.materials : [];

    // Verify product
    const product = await prisma.product.findUnique({
      where: { id: productId },
      include: { variants: true },
    });

    if (!product) {
      throw new HttpException(404, 'Product not found');
    }

    // Resolve variant
    let targetVariantId: number | null = payload.variantId ? Number(payload.variantId) : null;
    if (targetVariantId) {
      const found = product.variants.find((v) => v.id === targetVariantId);
      if (!found) {
        throw new HttpException(400, 'Selected variant does not belong to this product');
      }
    } else if (product.variants.length > 0) {
      targetVariantId = product.variants[0].id;
    }

    // Validate raw materials if provided
    const sanitizedMaterials = materialsList.map((m) => {
      const rmId = Number(m.rawMaterialId || m.materialId);
      const issued = Math.max(0, Number(m.issuedQty !== undefined ? m.issuedQty : m.cuttingQty) || 0);
      const pieces = m.piecesCount !== undefined && m.piecesCount !== null
        ? Math.max(1, Number(m.piecesCount) || 1)
        : (m.pieces !== undefined && m.pieces !== null ? Math.max(1, Number(m.pieces) || 1) : 1);
      const returned = Math.max(0, Number(m.returnedQty) || 0);
      const net = Math.max(0, issued - returned);

      if (!rmId || isNaN(rmId)) {
        throw new HttpException(400, 'Invalid raw material ID in material list');
      }
      if (issued <= 0) {
        throw new HttpException(400, 'Issued quantity must be greater than zero');
      }
      if (returned > issued) {
        throw new HttpException(400, 'Returned quantity cannot exceed issued quantity');
      }

      return {
        rawMaterialId: rmId,
        issuedQty: issued,
        piecesCount: pieces,
        returnedQty: returned,
        netConsumedQty: net,
        unitCost:
          m.unitPrice !== undefined && m.unitPrice !== null
            ? Number(m.unitPrice)
            : m.unitCost !== undefined && m.unitCost !== null
              ? Number(m.unitCost)
              : undefined,
        returnReason: m.returnReason?.trim() || null,
        targetProducts: Array.isArray(m.targetProducts) ? m.targetProducts : [],
      };
    });

    const productionNo = payload.productionNo?.trim() || (await this.generateProductionNo());

    return prisma.$transaction(async (tx) => {
      // 1. Fetch and lock raw material items to verify stock
      const rawMaterialIds = sanitizedMaterials.map((m) => m.rawMaterialId);
      const rawMaterials = await tx.rawMaterialItem.findMany({
        where: { id: { in: rawMaterialIds } },
      });

      const rmMap = new Map(rawMaterials.map((r) => [r.id, r]));

      for (const mat of sanitizedMaterials) {
        const item = rmMap.get(mat.rawMaterialId);
        if (!item || !item.isActive) {
          throw new HttpException(404, `Raw material (ID: ${mat.rawMaterialId}) not found or inactive`);
        }

        if (round2(item.currentStock) < round2(mat.netConsumedQty)) {
          throw new HttpException(
            400,
            `Insufficient stock for "${item.name}". Available: ${formatQty2(item.currentStock)} ${item.unit}, Net consumed required: ${formatQty2(mat.netConsumedQty)} ${item.unit}`
          );
        }
      }

      const prodDate = payload.productionDate ? new Date(payload.productionDate) : new Date();
      const pendingProdMovements: Array<{
        rawMaterialItemId: number;
        quantity: number;
        previousStock: number;
        newStock: number;
        reference: string;
      }> = [];

      // 2. Decrement raw materials & queue movements
      for (const mat of sanitizedMaterials) {
        const item = rmMap.get(mat.rawMaterialId)!;
        const previousStock = Math.max(0, round2(item.currentStock));
        const newStock = Math.max(0, round2(previousStock - mat.netConsumedQty));

        await tx.rawMaterialItem.update({
          where: { id: item.id },
          data: { currentStock: newStock },
        });
        item.currentStock = newStock;

        // Movement audit record (persisted after productionOrder.id is created)
        if (mat.netConsumedQty > 0) {
          pendingProdMovements.push({
            rawMaterialItemId: item.id,
            quantity: mat.netConsumedQty,
            previousStock,
            newStock,
            reference: `Production batch #${productionNo} for ${product.name} (Issued: ${mat.issuedQty}, Returned: ${mat.returnedQty})`,
          });
        }

        // Set unitCost from item if not supplied
        if (mat.unitCost === undefined || isNaN(mat.unitCost) || mat.unitCost <= 0) {
          mat.unitCost = Number(item.unitCostAverage || 0);
        }
      }

      // 3. Increment finished garment stock
      if (targetVariantId && completedQty > 0) {
        await tx.productVariant.update({
          where: { id: targetVariantId },
          data: {
            stock: { increment: completedQty },
          },
        });
      }

      // 4. Create Production Order with nested Usages
      const productionOrder = await tx.productionOrder.create({
        data: {
          productionNo,
          idempotencyKey: idempotencyKey || null,
          productId,
          variantId: targetVariantId,
          targetQuantity,
          completedQty,
          status: payload.status || 'CUTTING',
          reason: payload.reason?.trim() || 'Regular Bulk',
          notes: payload.notes?.trim() || null,
          productionDate: prodDate,
          targetProducts: serializeTargetProducts(
            (Array.isArray(payload.targetProducts) && payload.targetProducts.length > 0)
              ? payload.targetProducts
              : ((Array.isArray((payload as any).products) && (payload as any).products.length > 0)
                ? (payload as any).products
                : ((Array.isArray((payload as any).items) && (payload as any).items.length > 0) ? (payload as any).items : null))
          ),
          materialUsages: {
            create: sanitizedMaterials.map((m) => ({
              rawMaterialId: m.rawMaterialId,
              piecesCount: m.piecesCount,
              issuedQty: m.issuedQty,
              returnedQty: m.returnedQty,
              netConsumedQty: m.netConsumedQty,
              unitCost: m.unitCost || 0,
              returnReason: m.returnReason,
              targetProducts: serializeTargetProducts(m.targetProducts.length > 0 ? m.targetProducts : null),
            })),
          },
        },
        include: {
          product: {
            select: { id: true, name: true, slug: true },
          },
          variant: {
            select: { id: true, size: true, color: true, sku: true, stock: true },
          },
          materialUsages: {
            include: {
              rawMaterial: {
                select: { id: true, name: true, code: true, unit: true, currentStock: true, unitCostAverage: true },
              },
            },
          },
        },
      });

      // Record queued PRODUCTION_USE movements linked to the newly created productionOrder.id
      for (const mov of pendingProdMovements) {
        await tx.rawMaterialMovement.create({
          data: {
            rawMaterialItemId: mov.rawMaterialItemId,
            movementType: MaterialMovementType.PRODUCTION_USE,
            quantity: mov.quantity,
            previousStock: mov.previousStock,
            newStock: mov.newStock,
            reference: mov.reference,
            recordedBy: userId || null,
            productionOrderId: productionOrder.id,
            garmentName: product.name,
            piecesCut: targetQuantity,
            eventDate: prodDate,
            createdAt: prodDate,
          },
        });
      }

      // Immediately record the initial Cutting stage activity log
      let resolvedUserName = userName;
      if (!resolvedUserName && userId) {
        const creator = await tx.user.findUnique({ where: { id: userId }, select: { name: true } });
        if (creator?.name) resolvedUserName = creator.name;
      }
      if (!resolvedUserName) resolvedUserName = userRole || 'Cutting Master';

      const initialPiecesQty = (Array.isArray(payload.targetProducts) && payload.targetProducts.length > 0)
        ? payload.targetProducts.reduce((sum: number, p: any) => sum + (Number(p.plannedQty) || 0), 0)
        : targetQuantity;

      await tx.batchActivityLog.create({
        data: {
          productionOrderId: productionOrder.id,
          stage: 'CUTTING',
          action: 'INITIAL_CUT',
          notes: payload.notes?.trim() || 'Initial raw fabric cutting batch initiated',
          timestamp: prodDate,
          userId: userId || null,
          userName: resolvedUserName,
          quantity: initialPiecesQty,
        },
      });

      if (sanitizedMaterials.length > 0) {
        await tx.materialCutLog.createMany({
          data: sanitizedMaterials.map((m) => ({
            productionOrderId: productionOrder.id,
            rawMaterialId: m.rawMaterialId,
            quantityCut: m.issuedQty,
            cutDate: prodDate,
            loggedByRole: resolvedUserName,
          })),
        });
      }

      return this.getByIdWithLogs(productionOrder.id, tx);
    });
  }

  /**
   * Atomically update an existing production order:
   * 1. Rolls back previous stock adjustments (restores old raw materials, deducts old product stock).
   * 2. Validates new stock availability.
   * 3. Applies new stock adjustments and logs movements.
   * 4. Updates ProductionOrder & material usages.
   */
  async updateProduction(id: number, payload: CreateProductionPayload, userId?: number, userRole?: string, userName?: string) {
    const orderId = Number(id);
    if (!orderId || isNaN(orderId)) {
      throw new HttpException(400, 'Valid production order ID is required');
    }

    const materialsList = Array.isArray(payload.materials) ? payload.materials : [];

    // Decoupled payload: Extract target products directly from payload.targetProducts first
    const rawTargetProducts: TargetProductMapping[] = [];
    const updateTargetProductsInput = Array.isArray(payload.targetProducts) && payload.targetProducts.length > 0
      ? payload.targetProducts
      : (Array.isArray((payload as any).products) && (payload as any).products.length > 0
        ? (payload as any).products
        : (Array.isArray((payload as any).items) && (payload as any).items.length > 0 ? (payload as any).items : []));

    if (updateTargetProductsInput.length > 0) {
      updateTargetProductsInput.forEach((tp: any) => {
        const prodId = Number(tp.productId || tp.id);
        const pQty = tp.plannedQty !== undefined && tp.plannedQty !== null && !isNaN(Number(tp.plannedQty))
          ? Math.max(0, Number(tp.plannedQty))
          : 0;
        if (prodId > 0) {
          const parsedBd = parseSizeBreakdownJson(tp.sizeBreakdown);
          const hasBd = Object.keys(parsedBd).length > 0;
          const syncedBd = parseSizeBreakdownJson(tp.syncedSizeBreakdown);
          const rawCut = tp.cutQty !== undefined && tp.cutQty !== '' ? Math.max(0, Number(tp.cutQty) || 0) : pQty;
          const finalQty = hasBd ? sumSizeBreakdown(parsedBd) : rawCut;
          rawTargetProducts.push({
            productId: prodId,
            variantId: tp.variantId ? Number(tp.variantId) : null,
            productName: tp.productName,
            sku: tp.sku,
            barcode: tp.barcode,
            plannedQty: finalQty,
            cutQty: finalQty,
            ...(hasBd ? { sizeBreakdown: parsedBd, syncedSizeBreakdown: syncedBd } : {}),
          });
        }
      });
    }

    // Backward compatibility: If empty, extract mapped products across material rows
    if (rawTargetProducts.length === 0) {
      materialsList.forEach((m) => {
        if (Array.isArray(m.targetProducts)) {
          m.targetProducts.forEach((tp: any) => {
            const prodId = Number(tp.productId || tp.id);
            const pQty = tp.plannedQty !== undefined && tp.plannedQty !== null && !isNaN(Number(tp.plannedQty))
              ? Math.max(0, Number(tp.plannedQty))
              : 0;
            if (prodId > 0) {
              rawTargetProducts.push({
                productId: prodId,
                variantId: tp.variantId ? Number(tp.variantId) : null,
                productName: tp.productName,
                sku: tp.sku,
                barcode: tp.barcode,
                plannedQty: pQty,
              });
            }
          });
        }
      });
    }

    // Enrich target products from DB
    const targetProductIds = Array.from(new Set(rawTargetProducts.map((p) => p.productId)));
    const enrichedProducts = targetProductIds.length > 0
      ? await prisma.product.findMany({
          where: { id: { in: targetProductIds } },
          include: { variants: true },
        })
      : [];
    const prodMap = new Map(enrichedProducts.map((p) => [p.id, p]));

    const allMappedProducts: TargetProductMapping[] = rawTargetProducts.map((tp) => {
      const prod = prodMap.get(tp.productId);
      const matchedVariant = tp.variantId
        ? prod?.variants.find((v) => v.id === tp.variantId)
        : prod?.variants?.[0];
      const hasBd = tp.sizeBreakdown && Object.keys(tp.sizeBreakdown).length > 0;
      const cutQty = hasBd
        ? sumSizeBreakdown(tp.sizeBreakdown)
        : Number((tp as any).cutQty !== undefined && (tp as any).cutQty !== '' ? (tp as any).cutQty : (tp.plannedQty || 0));
      return {
        productId: tp.productId,
        variantId: matchedVariant?.id || tp.variantId || null,
        productName: prod?.name || tp.productName || `Product #${tp.productId}`,
        sku: matchedVariant?.sku || tp.sku || '',
        barcode: matchedVariant?.barcode || tp.barcode || '',
        plannedQty: cutQty || tp.plannedQty,
        cutQty,
        sewnQty: Number((tp as any).sewnQty || 0),
        ...(hasBd ? { sizeBreakdown: tp.sizeBreakdown, syncedSizeBreakdown: tp.syncedSizeBreakdown || {} } : {}),
      };
    });

    const completedQty = Math.max(0, Number(payload.completedQty) || 0);
    // Non-negative piece tolerance (>= 0) so Cutting No, dates, materials, or notes can be edited even if piece count is 0
    const mappedTotalQty = allMappedProducts.reduce((sum, p) => sum + (Number(p.plannedQty) || 0), 0);
    const targetQuantity = payload.targetQuantity !== undefined && Number(payload.targetQuantity) >= 0
      ? Number(payload.targetQuantity)
      : (mappedTotalQty > 0 ? mappedTotalQty : (completedQty > 0 ? completedQty : 0));

    // Filter valid material rows and sanitize
    const sanitizedMaterials = materialsList
      .filter((m) => m && (m.rawMaterialId || m.materialId))
      .map((m) => {
        const rmId = Number(m.rawMaterialId || m.materialId);
        const issued = Math.max(0, Number(m.issuedQty !== undefined ? m.issuedQty : m.cuttingQty) || 0);
        const pieces = m.piecesCount !== undefined && m.piecesCount !== null
          ? Math.max(1, Number(m.piecesCount) || 1)
          : (m.pieces !== undefined && m.pieces !== null ? Math.max(1, Number(m.pieces) || 1) : 1);
        const returned = Math.max(0, Number(m.returnedQty) || 0);
        const net = Math.max(0, issued - returned);

        if (!rmId || isNaN(rmId)) {
          throw new HttpException(400, 'Invalid raw material ID in material list');
        }
        if (issued <= 0) {
          throw new HttpException(400, 'Issued quantity must be greater than zero');
        }
        if (returned > issued) {
          throw new HttpException(400, 'Returned quantity cannot exceed issued quantity');
        }

        return {
          rawMaterialId: rmId,
          issuedQty: issued,
          piecesCount: pieces,
          returnedQty: returned,
          netConsumedQty: net,
          unitCost:
            m.unitPrice !== undefined && m.unitPrice !== null
              ? Number(m.unitPrice)
              : m.unitCost !== undefined && m.unitCost !== null
                ? Number(m.unitCost)
                : undefined,
          returnReason: m.returnReason?.trim() || null,
          targetProducts: Array.isArray(m.targetProducts) ? m.targetProducts : [],
        };
      });

    return prisma.$transaction(async (tx) => {
      const existingOrder = await tx.productionOrder.findUnique({
        where: { id: orderId },
        include: { materialUsages: true },
      });

      if (!existingOrder) {
        throw new HttpException(404, 'Production order not found');
      }

      // Normalize & validate optional Cutting No (productionNo) rename
      const nextProductionNo =
        typeof payload.productionNo === 'string'
          ? payload.productionNo.trim()
          : existingOrder.productionNo;

      if (nextProductionNo.length === 0) {
        throw new HttpException(400, 'Cutting No cannot be empty.');
      }

      if (nextProductionNo !== existingOrder.productionNo) {
        const duplicateOrder = await tx.productionOrder.findFirst({
          where: {
            productionNo: nextProductionNo,
            id: { not: orderId },
          },
          select: { id: true },
        });
        if (duplicateOrder) {
          throw new HttpException(
            409,
            `Cutting No "${nextProductionNo}" is already in use by another batch.`
          );
        }
      }

      // Resolve product ID: explicit, or from mapped products, or existing
      const resolvedProductId = payload.productId && Number(payload.productId) > 0
        ? Number(payload.productId)
        : (allMappedProducts.length > 0 ? allMappedProducts[0].productId : existingOrder.productId);

      const product = await tx.product.findUnique({
        where: { id: resolvedProductId },
        include: { variants: true },
      });

      if (!product) {
        throw new HttpException(404, 'Product not found');
      }

      // Resolve variant
      let targetVariantId: number | null = payload.variantId !== undefined ? (payload.variantId ? Number(payload.variantId) : null) : existingOrder.variantId;
      if (targetVariantId) {
        const found = product.variants.find((v) => v.id === targetVariantId);
        if (!found) {
          targetVariantId = null;
        }
      } else if (product.variants.length > 0 && !targetVariantId) {
        targetVariantId = product.variants[0].id;
      }

      // 1. Rollback old finished goods stock on old variant ONLY if stock was already synced to inventory
      if (existingOrder.isStockSynced && existingOrder.variantId && existingOrder.completedQty > 0) {
        await tx.productVariant.update({
          where: { id: existingOrder.variantId },
          data: { stock: { decrement: existingOrder.completedQty } },
        });
      }

      // 2. Increment new finished goods stock on target variant ONLY if stock was already synced to inventory
      if (existingOrder.isStockSynced && targetVariantId && completedQty > 0) {
        await tx.productVariant.update({
          where: { id: targetVariantId },
          data: { stock: { increment: completedQty } },
        });
      }

      // 3. Remove ALL prior PRODUCTION_USE movements for this batch (case-insensitive productionNo match
      //    even when '#' is omitted in legacy references) and cleanly roll back old stock using round2.
      const orderNoUpper = existingOrder.productionNo.trim().toUpperCase();
      const candidateProdMovs = await tx.rawMaterialMovement.findMany({
        where: {
          movementType: MaterialMovementType.PRODUCTION_USE,
          OR: [
            { productionOrderId: orderId },
            { productionOrderId: null },
          ],
        },
        select: { id: true, productionOrderId: true, reference: true },
      });
      const prodMovIdsToDelete = candidateProdMovs
        .filter((m) => m.productionOrderId === orderId || (m.reference || '').toUpperCase().includes(orderNoUpper))
        .map((m) => m.id);
      if (prodMovIdsToDelete.length > 0) {
        await tx.rawMaterialMovement.deleteMany({
          where: { id: { in: prodMovIdsToDelete } },
        });
      }

      for (const oldUsage of existingOrder.materialUsages) {
        const rollbackQty = round2(oldUsage.netConsumedQty);
        if (rollbackQty > 0) {
          await tx.rawMaterialItem.update({
            where: { id: oldUsage.rawMaterialId },
            data: { currentStock: { increment: rollbackQty } },
          });
        }
      }

      // 4. Validate and apply new raw material stock deductions
      const rawMaterialIds = sanitizedMaterials.map((m) => m.rawMaterialId);
      const rawMaterials = await tx.rawMaterialItem.findMany({
        where: { id: { in: rawMaterialIds } },
      });
      const rmMap = new Map(rawMaterials.map((r) => [r.id, r]));

      const prodDate = payload.cuttingDate
        ? new Date(payload.cuttingDate)
        : (payload.cutDate
          ? new Date(payload.cutDate)
          : (payload.productionDate ? new Date(payload.productionDate) : existingOrder.productionDate));

      for (const mat of sanitizedMaterials) {
        const item = rmMap.get(mat.rawMaterialId);
        if (!item || !item.isActive) {
          throw new HttpException(404, `Raw material (ID: ${mat.rawMaterialId}) not found or inactive`);
        }

        if (round2(item.currentStock) < round2(mat.netConsumedQty)) {
          throw new HttpException(
            400,
            `Insufficient stock for "${item.name}". Available: ${formatQty2(item.currentStock)} ${item.unit}, Net required: ${formatQty2(mat.netConsumedQty)} ${item.unit}`
          );
        }

        const prevStock = Math.max(0, round2(item.currentStock));
        const newStock = Math.max(0, round2(prevStock - mat.netConsumedQty));
        await tx.rawMaterialItem.update({
          where: { id: item.id },
          data: { currentStock: newStock },
        });

        // Update in-memory stock for subsequent rows with same material
        item.currentStock = newStock;

        if (mat.netConsumedQty > 0) {
          await tx.rawMaterialMovement.create({
            data: {
              rawMaterialItemId: item.id,
              movementType: MaterialMovementType.PRODUCTION_USE,
              quantity: mat.netConsumedQty,
              previousStock: prevStock,
              newStock: newStock,
              reference: `Updated Production batch #${nextProductionNo} for ${product.name} (Issued: ${mat.issuedQty}, Returned: ${mat.returnedQty}, ${mat.piecesCount} Rolls/Pcs)`,
              recordedBy: userId || null,
              productionOrderId: orderId,
              garmentName: product.name,
              piecesCut: targetQuantity,
              eventDate: prodDate,
              createdAt: prodDate,
            },
          });
        }

        if (mat.unitCost === undefined || isNaN(mat.unitCost) || mat.unitCost <= 0) {
          mat.unitCost = Number(item.unitCostAverage || 0);
        }
      }

      // 5. Delete old material usage lines & insert updated lines
      await tx.productionMaterialUsage.deleteMany({
        where: { productionOrderId: orderId },
      });

      // Synchronize material cut logs to match the updated materials and cut date
      await tx.materialCutLog.deleteMany({
        where: { productionOrderId: orderId },
      });

      if (sanitizedMaterials.length > 0) {
        await tx.materialCutLog.createMany({
          data: sanitizedMaterials.map((m) => ({
            productionOrderId: orderId,
            rawMaterialId: m.rawMaterialId,
            quantityCut: m.issuedQty,
            cutDate: prodDate,
            loggedByRole: userRole || 'Cutting Master',
          })),
        });
      }

      // Preserve existing dispatch metrics on targetProducts
      let existingTargetProducts: any[] = [];
      if (existingOrder.targetProducts) {
        try {
          existingTargetProducts = typeof existingOrder.targetProducts === 'string'
            ? JSON.parse(existingOrder.targetProducts)
            : (existingOrder.targetProducts as any);
        } catch {
          existingTargetProducts = [];
        }
      }
      if (Array.isArray(existingTargetProducts)) {
        for (const tp of allMappedProducts) {
          const old = existingTargetProducts.find(
            (o) => Number(o.productId || o.id) === Number(tp.productId) && (!tp.variantId || !o.variantId || Number(o.variantId) === Number(tp.variantId))
          );
          if (old) {
            tp.cutQty = tp.cutQty || old.cutQty || 0;
            tp.sewnQty = tp.sewnQty || old.sewnQty || 0;
            tp.sentToLineQty = old.sentToLineQty ?? old.lineSentQty ?? 0;
            tp.lineSentQty = tp.sentToLineQty;
            tp.sentToWashQty = old.sentToWashQty ?? 0;
            tp.washedQty = old.washedQty ?? 0;
          }
        }
      }

      const totalCutQty = allMappedProducts.reduce((sum, p) => sum + (Number(p.cutQty) || 0), 0);

      // 6. Update production order (including optional Cutting No rename)
      const updatedOrder = await tx.productionOrder.update({
        where: { id: orderId },
        data: {
          productionNo: nextProductionNo,
          productId: resolvedProductId,
          variantId: targetVariantId,
          targetQuantity,
          cutQty: totalCutQty > 0 ? totalCutQty : targetQuantity,
          yaraAllocated: sanitizedMaterials.reduce((sum, m) => sum + (Number(m.issuedQty) || 0), 0),
          yaraPerPiece:
            (totalCutQty > 0 ? totalCutQty : targetQuantity) > 0
              ? Math.round(
                  (sanitizedMaterials.reduce((sum, m) => sum + (Number(m.issuedQty) || 0), 0) /
                    (totalCutQty > 0 ? totalCutQty : targetQuantity)) *
                    100
                ) / 100
              : 0,
          completedQty: payload.completedQty !== undefined ? Math.max(0, Number(payload.completedQty)) : existingOrder.completedQty,
          status: payload.status || existingOrder.status || 'CUTTING',
          reason: payload.reason?.trim() || existingOrder.reason || 'Multi-Product Batch',
          notes: payload.notes !== undefined ? payload.notes?.trim() || null : existingOrder.notes,
          productionDate: prodDate,
          targetProducts: serializeTargetProducts(
            allMappedProducts.length > 0 ? allMappedProducts : (payload.targetProducts || existingOrder.targetProducts)
          ),
          materialUsages: {
            create: sanitizedMaterials.map((m) => ({
              rawMaterialId: m.rawMaterialId,
              piecesCount: m.piecesCount,
              issuedQty: m.issuedQty,
              returnedQty: m.returnedQty,
              netConsumedQty: m.netConsumedQty,
              unitCost: m.unitCost || 0,
              returnReason: m.returnReason,
              targetProducts: serializeTargetProducts(m.targetProducts.length > 0 ? m.targetProducts : null),
            })),
          },
        },
        include: {
          product: { select: { id: true, name: true, slug: true } },
          variant: { select: { id: true, size: true, color: true, sku: true, stock: true } },
          materialUsages: {
            include: {
              rawMaterial: { select: { id: true, name: true, code: true, unit: true, currentStock: true } },
            },
          },
        },
      });

      // Synchronize timeline activity log in place: update primary INITIAL_CUT row,
      // preserve named cutting operator (e.g. "Ravindra") unless explicitly overridden,
      // and delete any duplicate INITIAL_CUT / CUTTING rows so Warehouse Fabric -> Cutting Floor never duplicates.
      const existingInitialCutLogs = await tx.batchActivityLog.findMany({
        where: {
          productionOrderId: orderId,
          stage: 'CUTTING',
          action: { in: ['INITIAL_CUT', 'CUTTING'] },
        },
        orderBy: { id: 'asc' },
      });

      const primaryCutLog =
        existingInitialCutLogs.find(
          (l) => l.action === 'INITIAL_CUT' && !this.isGenericOperatorLabel(l.userName)
        ) ||
        existingInitialCutLogs.find((l) => !this.isGenericOperatorLabel(l.userName)) ||
        existingInitialCutLogs.find((l) => l.action === 'INITIAL_CUT') ||
        existingInitialCutLogs[0];

      const explicitOperator = (payload.operatorName || payload.loggedByRole || '').trim();
      const preservedUserName =
        explicitOperator && !this.isGenericOperatorLabel(explicitOperator)
          ? explicitOperator
          : primaryCutLog && !this.isGenericOperatorLabel(primaryCutLog.userName)
            ? primaryCutLog.userName!
            : primaryCutLog?.userName || userName || userRole || 'Cutting Master';

      const matSummary = sanitizedMaterials
        .map((m) => {
          const item = rmMap.get(m.rawMaterialId);
          const unitLabel = item?.unit || 'units';
          const priceTag = m.unitCost && m.unitCost > 0
            ? ` @ Rs. ${Number(m.unitCost).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}/${unitLabel}`
            : '';
          return `${m.issuedQty} ${unitLabel} of ${item?.name || 'Material'}${priceTag} (${m.piecesCount} Roll${m.piecesCount > 1 ? 's' : ''})`;
        })
        .join(', ');

      const prodSummary = allMappedProducts.length > 0
        ? allMappedProducts.map((p) => p.productName).join(', ')
        : product.name;

      const notesSummary = `Cut ${matSummary} for target products: ${prodSummary}${payload.notes?.trim() ? ` — Notes: ${payload.notes.trim()}` : ''}`;

      if (primaryCutLog) {
        await tx.batchActivityLog.update({
          where: { id: primaryCutLog.id },
          data: {
            action: 'INITIAL_CUT',
            timestamp: prodDate,
            quantity: targetQuantity,
            notes: notesSummary,
            userName: preservedUserName,
          },
        });

        const duplicateLogIds = existingInitialCutLogs
          .filter((l) => l.id !== primaryCutLog.id)
          .map((l) => l.id);
        if (duplicateLogIds.length > 0) {
          await tx.batchActivityLog.deleteMany({
            where: { id: { in: duplicateLogIds } },
          });
        }
      } else {
        await tx.batchActivityLog.create({
          data: {
            productionOrderId: orderId,
            stage: 'CUTTING',
            action: 'INITIAL_CUT',
            notes: notesSummary,
            timestamp: prodDate,
            userId: userId || null,
            userName: preservedUserName,
            quantity: targetQuantity,
          },
        });
      }

      // 7. If Cutting No changed, synchronize denormalized batch references in remaining
      //    raw_material_movements (e.g. SCRAP_RETURN / AUDIT_ADJUST) and material_logs.
      if (nextProductionNo !== existingOrder.productionNo) {
        const remainingLinkedMovements = await tx.rawMaterialMovement.findMany({
          where: {
            productionOrderId: orderId,
            movementType: { not: MaterialMovementType.PRODUCTION_USE },
          },
          select: { id: true, reference: true },
        });
        for (const mov of remainingLinkedMovements) {
          if (mov.reference && mov.reference.includes(existingOrder.productionNo)) {
            await tx.rawMaterialMovement.update({
              where: { id: mov.id },
              data: {
                reference: mov.reference.split(existingOrder.productionNo).join(nextProductionNo),
              },
            });
          }
        }

        await tx.materialLog.updateMany({
          where: { productionOrderId: orderId },
          data: { batchNumber: nextProductionNo },
        });
      }

      return this.getByIdWithLogs(updatedOrder.id, tx);
    });
  }

  /**
   * Leftover Material Scrap Return (PUT /api/production/:id/return-materials):
   * Validate that returned scrap does not exceed netConsumedQty. Restore to RawMaterialItem.currentStock,
   * log in RawMaterialMovement (SCRAP_RETURN), and return timestamped events so the History Timeline
   * displays scrap returns as distinct chronological events.
   */
  async returnLeftoverMaterials(productionOrderId: number, payload: ReturnMaterialsPayload, userId?: number, userRole?: string) {
    const orderId = Number(productionOrderId);
    if (!orderId || isNaN(orderId)) {
      throw new HttpException(400, 'Valid production order ID is required');
    }

    if (!payload.returns || !Array.isArray(payload.returns) || payload.returns.length === 0) {
      throw new HttpException(400, 'At least one material return specification is required');
    }

    return prisma.$transaction(async (tx) => {
      const order = await tx.productionOrder.findUnique({
        where: { id: orderId },
        include: {
          product: true,
          materialUsages: {
            include: { rawMaterial: true },
          },
          cutLogs: true,
        },
      });

      if (!order) {
        throw new HttpException(404, 'Production order not found');
      }

      for (const ret of payload.returns) {
        const usage = order.materialUsages.find((u) => u.id === Number(ret.usageId));
        if (!usage) {
          throw new HttpException(404, `Material usage record #${ret.usageId} not found in this order`);
        }

        const rawReturnVal = Math.max(0, Number(ret.returnedQty) || 0);

        // Strict calculation: Material that has already been cut cannot be returned as uncut scrap!
        const totalCutQty = (order.cutLogs || [])
          .filter((c) => c.rawMaterialId === usage.rawMaterialId)
          .reduce((sum, c) => sum + Number(c.quantityCut || 0), 0);

        const previouslyReturnedQty = usage.returnedQty;
        // Max Returnable = max(0, issuedQty - totalCutQty - previouslyReturnedQty)
        const maxReturnable = Math.max(0, usage.issuedQty - totalCutQty - previouslyReturnedQty);

        let diffToRestore: number;
        let newReturnedQty: number;

        if (ret.isAdditional) {
          diffToRestore = rawReturnVal;
          newReturnedQty = previouslyReturnedQty + rawReturnVal;
        } else {
          diffToRestore = rawReturnVal - previouslyReturnedQty;
          newReturnedQty = rawReturnVal;
        }

        if (diffToRestore > maxReturnable) {
          throw new HttpException(
            400,
            `Returned scrap quantity (${diffToRestore} ${usage.rawMaterial.unit}) exceeds maximum available leftover (${maxReturnable} ${usage.rawMaterial.unit}) for "${usage.rawMaterial.name}". (Issued: ${usage.issuedQty}, Cut Used: ${totalCutQty}, Previously Returned: ${previouslyReturnedQty})`
          );
        }

        if (diffToRestore <= 0) continue;

        const newNetConsumed = Math.max(0, usage.issuedQty - newReturnedQty);

        // Update Usage
        await tx.productionMaterialUsage.update({
          where: { id: usage.id },
          data: {
            returnedQty: newReturnedQty,
            netConsumedQty: newNetConsumed,
            returnReason: ret.returnReason?.trim() || usage.returnReason,
          },
        });

        // Restore raw material stock
        const currentItem = await tx.rawMaterialItem.findUnique({
          where: { id: usage.rawMaterialId },
        });

        if (currentItem) {
          const updatedStock = currentItem.currentStock + diffToRestore;
          await tx.rawMaterialItem.update({
            where: { id: currentItem.id },
            data: { currentStock: updatedStock },
          });

          // Log movement
          await tx.rawMaterialMovement.create({
            data: {
              rawMaterialItemId: currentItem.id,
              movementType: MaterialMovementType.SCRAP_RETURN,
              quantity: Math.abs(diffToRestore),
              previousStock: currentItem.currentStock,
              newStock: updatedStock,
              reference: `Leftover scrap returned for Production #${order.productionNo}${
                ret.returnReason ? ` (${ret.returnReason})` : ''
              } - Role: ${userRole || 'Warehouse'}`,
              recordedBy: userId || null,
            },
          });

          // Record RETURNED activity log in batch timeline
          await tx.batchActivityLog.create({
            data: {
              productionOrderId: orderId,
              stage: 'SCRAP_RETURN',
              action: 'RETURNED',
              notes: ret.returnReason?.trim() || `Returned ${diffToRestore} ${usage.rawMaterial.unit} of ${usage.rawMaterial.name} to warehouse inventory`,
              timestamp: new Date(),
              userId: userId || null,
              userName: userRole || 'Warehouse',
              quantity: diffToRestore,
            },
          });
        }
      }

      // Return refreshed order with nested logs and scrap movements
      return this.getByIdWithLogs(orderId, tx);
    });
  }

  /**
   * Return Scrap / Material Release Workflow:
   * (POST /api/production/batches/:id/return-scrap or /api/production/:id/return-scrap)
   * Receives returned scrap quantities for materials allocated to the batch,
   * updates the batch's material usage (incrementing returnedScrap & returnedQty, decrementing netConsumedQty),
   * and atomically increments RawMaterialItem.currentStock in the warehouse.
   */
  async returnScrap(
    productionOrderId: number,
    payload: {
      returns?: Array<{
        usageId?: number;
        materialId?: number;
        rawMaterialId?: number;
        scrapQty?: number;
        returnedQty?: number;
        returnedScrap?: number;
        returnReason?: string;
      }>;
      items?: Array<{
        usageId?: number;
        materialId?: number;
        rawMaterialId?: number;
        scrapQty?: number;
        returnedQty?: number;
        returnedScrap?: number;
        returnReason?: string;
      }>;
    } | Array<any>,
    userId?: number,
    userRole?: string
  ) {
    const orderId = Number(productionOrderId);
    if (!orderId || isNaN(orderId)) {
      throw new HttpException(400, 'Valid production order ID is required');
    }

    const rawList = Array.isArray(payload)
      ? payload
      : (Array.isArray(payload.returns) ? payload.returns : (Array.isArray(payload.items) ? payload.items : []));

    if (rawList.length === 0) {
      throw new HttpException(400, 'At least one material scrap return specification is required');
    }

    return prisma.$transaction(async (tx) => {
      const order = await tx.productionOrder.findUnique({
        where: { id: orderId },
        include: {
          product: true,
          materialUsages: {
            include: { rawMaterial: true },
          },
          cutLogs: true,
        },
      });

      if (!order) {
        throw new HttpException(404, 'Production order not found');
      }

      for (const ret of rawList) {
        let usage = order.materialUsages.find(
          (u) => ret.usageId && u.id === Number(ret.usageId)
        );

        if (!usage && (ret.rawMaterialId || ret.materialId)) {
          const targetMatId = Number(ret.rawMaterialId || ret.materialId);
          usage = order.materialUsages.find((u) => u.rawMaterialId === targetMatId);
        }

        if (!usage) {
          throw new HttpException(
            404,
            `Material usage record #${ret.usageId || ret.materialId} not found in this order`
          );
        }

        const scrapVal = Math.max(
          0,
          Number(ret.scrapQty ?? ret.returnedScrap ?? ret.returnedQty ?? 0)
        );

        if (scrapVal <= 0) continue;

        // Calculate max returnable = max(0, issuedQty - totalCutQty - previouslyReturnedQty)
        const totalCutQty = (order.cutLogs || [])
          .filter((c) => c.rawMaterialId === usage.rawMaterialId)
          .reduce((sum, c) => sum + Number(c.quantityCut || 0), 0);

        const previouslyReturned = Number(usage.returnedQty || 0);
        const maxReturnable = Math.max(0, usage.issuedQty - totalCutQty - previouslyReturned);

        if (scrapVal > maxReturnable) {
          throw new HttpException(
            400,
            `Returned scrap quantity (${scrapVal} ${usage.rawMaterial.unit}) exceeds available leftover (${maxReturnable} ${usage.rawMaterial.unit}) for "${usage.rawMaterial.name}".`
          );
        }

        const newReturnedScrap = ((usage as any).returnedScrap || 0) + scrapVal;
        const newReturnedQty = previouslyReturned + scrapVal;
        const newNetConsumed = Math.max(0, usage.issuedQty - newReturnedQty);

        // Update usage with returnedScrap & returnedQty
        await tx.productionMaterialUsage.update({
          where: { id: usage.id },
          data: {
            returnedScrap: newReturnedScrap,
            returnedQty: newReturnedQty,
            netConsumedQty: newNetConsumed,
            returnReason: ret.returnReason?.trim() || usage.returnReason || 'Scrap returned to warehouse',
          },
        });

        // Atomically increment raw material currentStock
        const currentItem = await tx.rawMaterialItem.findUnique({
          where: { id: usage.rawMaterialId },
        });

        if (currentItem) {
          const updatedStock = currentItem.currentStock + scrapVal;
          await tx.rawMaterialItem.update({
            where: { id: currentItem.id },
            data: { currentStock: updatedStock },
          });

          // Log movement
          await tx.rawMaterialMovement.create({
            data: {
              rawMaterialItemId: currentItem.id,
              movementType: MaterialMovementType.SCRAP_RETURN,
              quantity: scrapVal,
              previousStock: currentItem.currentStock,
              newStock: updatedStock,
              reference: `Scrap returned from Production #${order.productionNo}${ret.returnReason ? ` - ${ret.returnReason}` : ''}`,
              recordedBy: userId || null,
            },
          });
        }

        // Record activity log
        await tx.batchActivityLog.create({
          data: {
            productionOrderId: orderId,
            stage: 'SCRAP_RETURN',
            action: 'RETURNED_SCRAP',
            notes: ret.returnReason?.trim() || `Returned ${scrapVal} ${usage.rawMaterial.unit} scrap of ${usage.rawMaterial.name} to warehouse inventory`,
            timestamp: new Date(),
            userId: userId || null,
            userName: userRole || 'Warehouse',
            quantity: scrapVal,
          },
        });
      }

      return this.getByIdWithLogs(orderId, tx);
    });
  }

  /**
   * Fetch all production orders with query filtering
   */
  async getProductionOrders(filters: {
    search?: string;
    productId?: number;
    startDate?: string;
    endDate?: string;
    today?: boolean;
    month?: boolean | string;
    status?: string;
    activityType?: string;
    stage?: string;
    page?: number;
    limit?: number;
  }) {
    const andConditions: any[] = [];

    if (filters.productId) {
      andConditions.push({ productId: Number(filters.productId) });
    }

    if (filters.status && filters.status !== 'ALL') {
      if (typeof filters.status === 'string' && filters.status.includes(',')) {
        andConditions.push({ status: { in: filters.status.split(',').map((s) => s.trim()) } });
      } else {
        andConditions.push({ status: filters.status });
      }
    }

    if (filters.search && filters.search.trim()) {
      const q = filters.search.trim();
      andConditions.push({
        OR: [
          { productionNo: { contains: q } },
          { reason: { contains: q } },
          { notes: { contains: q } },
          { product: { name: { contains: q } } },
          { variant: { sku: { contains: q } } },
        ],
      });
    }

    // Date range processing with Asia/Colombo (+05:30) day boundary safety
    const now = new Date();
    let dateFilterClause: { gte?: Date; lte?: Date } | null = null;
    if (filters.today) {
      const todayYmd = now.toISOString().split('T')[0];
      const startOfDay = parseDateBoundaryLK(todayYmd, false)!;
      const endOfDay = parseDateBoundaryLK(todayYmd, true)!;
      dateFilterClause = { gte: startOfDay, lte: endOfDay };
    } else if (filters.month) {
      let year = now.getFullYear();
      let month = now.getMonth();
      if (typeof filters.month === 'string' && filters.month.includes('-')) {
        const parts = filters.month.split('-');
        year = parseInt(parts[0], 10);
        month = parseInt(parts[1], 10) - 1;
      }
      const startStr = `${year}-${String(month + 1).padStart(2, '0')}-01T00:00:00.000+05:30`;
      const lastDay = new Date(year, month + 1, 0).getDate();
      const endStr = `${year}-${String(month + 1).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}T23:59:59.999+05:30`;
      dateFilterClause = { gte: new Date(startStr), lte: new Date(endStr) };
    } else if (filters.startDate || filters.endDate) {
      dateFilterClause = {};
      if (filters.startDate) {
        const s = parseDateBoundaryLK(filters.startDate, false);
        if (s) dateFilterClause.gte = s;
      }
      if (filters.endDate) {
        const end = parseDateBoundaryLK(filters.endDate, true);
        if (end) dateFilterClause.lte = end;
      }
    }

    const isLineStage = filters.stage === 'line' || filters.activityType !== undefined;
    if (filters.stage === 'line') {
      // Ensure all batches that have ever entered the Sewing Line floor are discoverable (LINE, WASHING, FINISHING, COMPLETED)
      andConditions.push({
        OR: [
          { lineSentQty: { gt: 0 } },
          { status: 'LINE' },
          {
            activityLogs: {
              some: {
                OR: [
                  { stage: 'LINE' },
                  { action: { in: ['SEND_TO_LINE', 'LINE_INTAKE', 'LOG_SEWN', 'SEWN', 'SEND_TO_WASH'] } },
                  { stage: 'WASHING', action: 'SEND_TO_WASH' },
                ],
              },
            },
          },
        ],
      });
    } else if (filters.stage === 'washing' || filters.stage === 'wash') {
      // Ensure all batches that have ever entered the Wash Plant are discoverable (WASHING, FINISHING, COMPLETED)
      andConditions.push({
        OR: [
          { sentToWashQty: { gt: 0 } },
          { washedQty: { gt: 0 } },
          { status: 'WASHING' },
          {
            activityLogs: {
              some: {
                OR: [
                  { stage: 'WASHING' },
                  { action: { in: ['SEND_TO_WASH', 'WASH_DISPATCH', 'WASH', 'LOG_WASH', 'WASH_COMPLETED', 'WASH_FINISH'] } },
                ],
              },
            },
          },
        ],
      });
    }

    // Connect activityType directly to BatchActivityLog event timestamps without overwriting search where.OR
    if (filters.activityType && filters.activityType !== 'all') {
      const act = filters.activityType.toLowerCase();
      const logCondition: any = {};
      if (dateFilterClause) {
        logCondition.timestamp = dateFilterClause;
      }

      if (act === 'sewn') {
        andConditions.push({
          activityLogs: {
            some: {
              ...logCondition,
              OR: [
                { action: { in: ['SEWN', 'LOG_SEWN'] } },
                { stage: 'LINE', action: { contains: 'SEWN' } },
              ],
            },
          },
        });
      } else if (act === 'wash') {
        andConditions.push({
          activityLogs: {
            some: {
              ...logCondition,
              OR: [
                { action: 'SEND_TO_WASH' },
                { stage: 'WASHING', action: { in: ['SEND_TO_WASH', 'WASH_DISPATCH'] } },
              ],
            },
          },
        });
      } else if (act === 'wash_ready') {
        // Batches that have sewn pieces ready to be forwarded to Wash Plant (sewnQty > sentToWashQty)
        andConditions.push({
          sewnQty: { gt: 0 },
          ...(dateFilterClause
            ? {
                activityLogs: {
                  some: {
                    timestamp: dateFilterClause,
                    OR: [
                      { stage: 'LINE' },
                      { action: { in: ['SEND_TO_LINE', 'LINE_INTAKE', 'LOG_SEWN', 'SEWN', 'SEND_TO_WASH'] } },
                    ],
                  },
                },
              }
            : {}),
        });
      } else if (act === 'remaining' || act === 'pending') {
        // Batches with pending sewing work (lineSentQty > 0)
        andConditions.push({
          lineSentQty: { gt: 0 },
          ...(dateFilterClause
            ? {
                activityLogs: {
                  some: {
                    timestamp: dateFilterClause,
                    OR: [
                      { stage: 'LINE' },
                      { action: { in: ['SEND_TO_LINE', 'LINE_INTAKE', 'LOG_SEWN', 'SEWN', 'SEND_TO_WASH'] } },
                    ],
                  },
                },
              }
            : {}),
        });
      } else if (act === 'intake') {
        andConditions.push({
          OR: [
            {
              activityLogs: {
                some: {
                  ...logCondition,
                  OR: [
                    { action: { in: ['SEND_TO_LINE', 'LINE_INTAKE'] } },
                    { stage: 'LINE', action: 'SEND_TO_LINE' },
                  ],
                },
              },
            },
            ...(dateFilterClause
              ? [
                  {
                    productionDate: dateFilterClause,
                    lineSentQty: { gt: 0 },
                    activityLogs: {
                      none: {
                        action: { in: ['SEND_TO_LINE', 'LINE_INTAKE'] },
                      },
                    },
                  },
                ]
              : []),
          ],
        });
      }
    } else if (dateFilterClause) {
      if (isLineStage) {
        // On Sewing Line Floor with 'all' activities: match if ANY line activity log occurred within range,
        // or (for legacy batches with zero SEND_TO_LINE logs) if productionDate in range
        andConditions.push({
          OR: [
            {
              activityLogs: {
                some: {
                  timestamp: dateFilterClause,
                  OR: [
                    { stage: 'LINE' },
                    { action: { in: ['SEND_TO_LINE', 'LINE_INTAKE', 'LOG_SEWN', 'SEWN', 'SEND_TO_WASH'] } },
                    { stage: 'WASHING', action: 'SEND_TO_WASH' },
                  ],
                },
              },
            },
            {
              productionDate: dateFilterClause,
              activityLogs: {
                none: {
                  action: { in: ['SEND_TO_LINE', 'LINE_INTAKE'] },
                },
              },
            },
          ],
        });
      } else {
        // Default date filtering applies to productionDate
        andConditions.push({ productionDate: dateFilterClause });
      }
    }

    const where: any = andConditions.length > 0 ? { AND: andConditions } : {};

    const page = Math.max(1, Number(filters.page) || 1);
    const limit = Math.max(1, Math.min(500, Number(filters.limit) || 50));
    const skip = (page - 1) * limit;

    const [total, items] = await Promise.all([
      prisma.productionOrder.count({ where }),
      prisma.productionOrder.findMany({
        where,
        skip,
        take: limit,
        orderBy: { createdAt: 'desc' },
        include: {
          product: {
            select: { id: true, name: true, slug: true, images: { take: 1 } },
          },
          variant: {
            select: { id: true, size: true, color: true, sku: true, stock: true },
          },
          materialUsages: {
            include: {
              rawMaterial: {
                select: { id: true, name: true, code: true, unit: true, currentStock: true, unitCostAverage: true },
              },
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
            orderBy: { timestamp: 'asc' },
          },
        },
      }),
    ]);

    // Attach scrap movements to items for timeline history
    const batchNos = items.map((o) => o.productionNo);
    const scrapMovements = batchNos.length > 0
      ? await prisma.rawMaterialMovement.findMany({
          where: {
            movementType: MaterialMovementType.SCRAP_RETURN,
            OR: batchNos.map((no) => ({ reference: { contains: no } })),
          },
          include: {
            rawMaterialItem: { select: { id: true, name: true, code: true, unit: true } },
          },
          orderBy: { createdAt: 'desc' },
        })
      : [];

    const itemsWithScrap = items.map((order) => {
      const matchingScrap = scrapMovements.filter((m) => m.reference && m.reference.includes(order.productionNo));
      const fallbackScrap = (order.materialUsages || [])
        .filter((u) => u.returnedQty > 0)
        .map((u) => ({
          id: u.id,
          quantity: u.returnedQty,
          createdAt: u.updatedAt || order.productionDate,
          reference: u.returnReason ? `Leftover scrap returned (${u.returnReason})` : 'Leftover scrap returned to warehouse',
          rawMaterialItem: u.rawMaterial,
          role: 'Warehouse / Cutting',
        }));
      const scrapReturns = matchingScrap.length > 0 ? matchingScrap : fallbackScrap;

      return {
        ...order,
        targetProducts: parseTargetProducts(order.targetProducts),
        materialUsages: order.materialUsages?.map((u) => ({
          ...u,
          targetProducts: parseTargetProducts(u.targetProducts),
        })),
        scrapReturns,
      };
    });

    return {
      items: itemsWithScrap.map(enrichProductionOrderWithMaterialDetails),
      meta: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  /**
   * Fetch aggregate summary metrics & filtered records
   */
  async getProductionSummary(filters: {
    startDate?: string;
    endDate?: string;
    today?: boolean;
    month?: boolean | string;
    productId?: number;
  }) {
    const now = new Date();
    const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0);
    const endOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 23, 59, 59, 999);

    const startOfWeek = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
    startOfWeek.setHours(0, 0, 0, 0);

    const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1, 0, 0, 0, 0);
    const endOfMonth = new Date(now.getFullYear(), now.getMonth() + 1, 0, 23, 59, 59, 999);

    // Filter criteria for filtered breakdown
    const filteredWhere: any = {};
    if (filters.productId) {
      filteredWhere.productId = Number(filters.productId);
    }
    if (filters.today) {
      filteredWhere.productionDate = { gte: startOfToday, lte: endOfToday };
    } else if (filters.month) {
      filteredWhere.productionDate = { gte: startOfMonth, lte: endOfMonth };
    } else if (filters.startDate || filters.endDate) {
      filteredWhere.productionDate = {};
      if (filters.startDate) {
        const s = parseDateBoundaryLK(filters.startDate, false);
        if (s) filteredWhere.productionDate.gte = s;
      }
      if (filters.endDate) {
        const end = parseDateBoundaryLK(filters.endDate, true);
        if (end) filteredWhere.productionDate.lte = end;
      }
    }

    // Run parallel aggregates
    const [
      todayAggregates,
      monthAggregates,
      cutTodayAgg,
      cutWeekAgg,
      finishTodayAgg,
      finishWeekAgg,
      filteredOrders,
      allUsagesInFilter,
    ] = await Promise.all([
      // Today Output
      prisma.productionOrder.aggregate({
        where: { productionDate: { gte: startOfToday, lte: endOfToday } },
        _sum: { completedQty: true },
        _count: { id: true },
      }),
      // Month Output
      prisma.productionOrder.aggregate({
        where: { productionDate: { gte: startOfMonth, lte: endOfMonth } },
        _sum: { completedQty: true },
        _count: { id: true },
      }),
      // Material Cutting Aggregates
      prisma.materialCutLog.aggregate({
        where: { cutDate: { gte: startOfToday, lte: endOfToday } },
        _sum: { quantityCut: true },
      }),
      prisma.materialCutLog.aggregate({
        where: { cutDate: { gte: startOfWeek, lte: endOfToday } },
        _sum: { quantityCut: true },
      }),
      // Garment Finishing Aggregates
      prisma.garmentFinishLog.aggregate({
        where: { finishDate: { gte: startOfToday, lte: endOfToday } },
        _sum: { quantityFinished: true },
      }),
      prisma.garmentFinishLog.aggregate({
        where: { finishDate: { gte: startOfWeek, lte: endOfToday } },
        _sum: { quantityFinished: true },
      }),
      // Filtered records
      prisma.productionOrder.findMany({
        where: filteredWhere,
        orderBy: { createdAt: 'desc' },
        include: {
          product: {
            select: {
              id: true,
              name: true,
              slug: true,
              images: { select: { id: true, imageUrl: true, order: true, variantId: true } },
            },
          },
          variant: {
            select: { id: true, size: true, color: true, sku: true, stock: true },
          },
          materialUsages: {
            include: {
              rawMaterial: {
                select: { id: true, name: true, code: true, unit: true, unitCostAverage: true },
              },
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
            orderBy: { timestamp: 'asc' },
          },
        },
      }),
      // Filtered material usages
      prisma.productionMaterialUsage.findMany({
        where: {
          productionOrder: filteredWhere,
        },
        include: {
          rawMaterial: { select: { id: true, name: true, unit: true } },
        },
      }),
    ]);

    // Material consumption totals grouped by unit & material
    let totalYardageConsumed = 0;
    const materialBreakdown: Record<number, { name: string; unit: string; totalIssued: number; totalReturned: number; netConsumed: number; totalCost: number }> = {};

    allUsagesInFilter.forEach((u) => {
      totalYardageConsumed += u.netConsumedQty;
      if (!materialBreakdown[u.rawMaterialId]) {
        materialBreakdown[u.rawMaterialId] = {
          name: u.rawMaterial.name,
          unit: u.rawMaterial.unit,
          totalIssued: 0,
          totalReturned: 0,
          netConsumed: 0,
          totalCost: 0,
        };
      }
      materialBreakdown[u.rawMaterialId].totalIssued += u.issuedQty;
      materialBreakdown[u.rawMaterialId].totalReturned += u.returnedQty;
      materialBreakdown[u.rawMaterialId].netConsumed += u.netConsumedQty;
      materialBreakdown[u.rawMaterialId].totalCost += u.netConsumedQty * u.unitCost;
    });

    const totalFilterBatches = filteredOrders.length;
    const totalFilterGarments = filteredOrders.reduce((acc, o) => acc + (o.completedQty || 0), 0);

    // Compute WIP (Work In Progress): Units planned/cut but not yet finished
    let currentWip = 0;
    let activeWipBatches = 0;
    let totalMaterialsCut = 0;
    let totalScrapReturned = 0;
    let pendingStockSync = 0;
    let syncedToInventory = 0;

    filteredOrders.forEach((o) => {
      if (o.status !== 'CANCELLED') {
        if (o.isStockSynced) {
          syncedToInventory += o.completedQty || 0;
        } else if (o.completedQty > 0) {
          pendingStockSync += o.completedQty || 0;
        }

        if (o.status !== 'COMPLETED') {
          const remaining = Math.max(0, o.targetQuantity - (o.completedQty || 0));
          if (remaining > 0) {
            currentWip += remaining;
            activeWipBatches++;
          }
        }
      }

      if (o.cutLogs && o.cutLogs.length > 0) {
        totalMaterialsCut += o.cutLogs.reduce((acc, c) => acc + c.quantityCut, 0);
      } else if (o.materialUsages && o.materialUsages.length > 0) {
        totalMaterialsCut += o.materialUsages.reduce((acc, u) => acc + u.issuedQty, 0);
      }

      if (o.materialUsages && o.materialUsages.length > 0) {
        totalScrapReturned += o.materialUsages.reduce((acc, u) => acc + u.returnedQty, 0);
      }
    });

    // Attach scrap movements to filtered orders
    const batchNos = filteredOrders.map((o) => o.productionNo);
    const scrapMovements = batchNos.length > 0
      ? await prisma.rawMaterialMovement.findMany({
          where: {
            movementType: MaterialMovementType.SCRAP_RETURN,
            OR: batchNos.map((no) => ({ reference: { contains: no } })),
          },
          include: {
            rawMaterialItem: { select: { id: true, name: true, code: true, unit: true } },
          },
          orderBy: { createdAt: 'desc' },
        })
      : [];

    const filteredOrdersWithScrap = filteredOrders.map((order) => {
      const matchingScrap = scrapMovements.filter((m) => m.reference && m.reference.includes(order.productionNo));
      const fallbackScrap = (order.materialUsages || [])
        .filter((u) => u.returnedQty > 0)
        .map((u) => ({
          id: u.id,
          quantity: u.returnedQty,
          createdAt: u.updatedAt || order.productionDate,
          reference: u.returnReason ? `Leftover scrap returned (${u.returnReason})` : 'Leftover scrap returned to warehouse',
          rawMaterialItem: u.rawMaterial,
          role: 'Warehouse / Cutting',
        }));
      const scrapReturns = matchingScrap.length > 0 ? matchingScrap : fallbackScrap;

      return {
        ...order,
        targetProducts: parseTargetProducts(order.targetProducts),
        materialUsages: order.materialUsages?.map((u) => ({
          ...u,
          targetProducts: parseTargetProducts(u.targetProducts),
        })),
        scrapReturns,
      };
    });

    // Compute Date-wise cutting vs finishing output map for analytics
    const dateMap: Record<string, { date: string; cutQty: number; finishedQty: number; batchesCount: number }> = {};
    filteredOrders.forEach((o) => {
      const pDate = new Date(o.productionDate).toISOString().split('T')[0];
      if (!dateMap[pDate]) {
        dateMap[pDate] = { date: pDate, cutQty: 0, finishedQty: 0, batchesCount: 0 };
      }
      dateMap[pDate].batchesCount++;

      // Sum cutting logs
      if (o.cutLogs && o.cutLogs.length > 0) {
        o.cutLogs.forEach((cl) => {
          const cDate = new Date(cl.cutDate).toISOString().split('T')[0];
          if (!dateMap[cDate]) {
            dateMap[cDate] = { date: cDate, cutQty: 0, finishedQty: 0, batchesCount: 0 };
          }
          dateMap[cDate].cutQty += cl.quantityCut;
        });
      }

      // Sum finishing logs
      if (o.finishLogs && o.finishLogs.length > 0) {
        o.finishLogs.forEach((fl) => {
          const fDate = new Date(fl.finishDate).toISOString().split('T')[0];
          if (!dateMap[fDate]) {
            dateMap[fDate] = { date: fDate, cutQty: 0, finishedQty: 0, batchesCount: 0 };
          }
          dateMap[fDate].finishedQty += fl.quantityFinished;
        });
      } else {
        // Fallback for batches before log separation
        dateMap[pDate].finishedQty += o.completedQty;
      }
    });

    const dailyOutputTrends = Object.values(dateMap).sort((a, b) => b.date.localeCompare(a.date));

    return {
      metrics: {
        todayOutput: todayAggregates._sum.completedQty || 0,
        todayBatches: todayAggregates._count.id || 0,
        monthOutput: monthAggregates._sum.completedQty || 0,
        monthBatches: monthAggregates._count.id || 0,
        filteredBatches: totalFilterBatches,
        filteredGarments: totalFilterGarments,
        totalYardageConsumed: Number(totalYardageConsumed.toFixed(2)),
        // Multi-stage pipeline metrics
        totalMaterialsCut,
        totalScrapReturned,
        pendingStockSync,
        syncedToInventory,
        // Decoupled Cutting & Finishing WIP Metrics
        totalCutToday: cutTodayAgg._sum.quantityCut || 0,
        totalCutWeek: cutWeekAgg._sum.quantityCut || 0,
        totalFinishedToday: finishTodayAgg._sum.quantityFinished || todayAggregates._sum.completedQty || 0,
        totalFinishedWeek: finishWeekAgg._sum.quantityFinished || 0,
        currentWip,
        activeWipBatches,
      },
      materialBreakdown: Object.values(materialBreakdown),
      dailyOutputTrends,
      records: filteredOrdersWithScrap.map(enrichProductionOrderWithMaterialDetails),
    };
  }

  /**
   * Helper to fetch full production order with nested history logs (cutLogs & finishLogs sorted desc)
   * and distinct scrap return movements.
   */
  async getByIdWithLogs(id: number, tx: any = prisma) {
    const order = await tx.productionOrder.findUnique({
      where: { id },
      include: {
        product: {
          select: {
            id: true,
            name: true,
            slug: true,
            variants: true,
            images: { select: { id: true, imageUrl: true, order: true, variantId: true } },
          },
        },
        variant: true,
        materialUsages: {
          include: {
            rawMaterial: true,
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
            orderBy: { timestamp: 'asc' },
          },
      },
    });

    if (!order) {
      throw new HttpException(404, 'Production order not found');
    }

    // Fetch chronological scrap return movements for this batch
    const scrapMovements = await tx.rawMaterialMovement.findMany({
      where: {
        movementType: MaterialMovementType.SCRAP_RETURN,
        reference: { contains: order.productionNo },
      },
      include: {
        rawMaterialItem: {
          select: { id: true, name: true, code: true, unit: true },
        },
      },
      orderBy: { createdAt: 'desc' },
    });

    let scrapReturns = scrapMovements;
    if (scrapReturns.length === 0) {
      scrapReturns = (order.materialUsages || [])
        .filter((u: any) => u.returnedQty > 0)
        .map((u: any) => ({
          id: u.id,
          quantity: u.returnedQty,
          createdAt: u.updatedAt || order.productionDate,
          reference: u.returnReason ? `Leftover scrap returned (${u.returnReason})` : 'Leftover scrap returned to warehouse',
          rawMaterialItem: u.rawMaterial,
          role: 'Warehouse / Cutting',
        }));
    }

    const orderWithScrap = {
      ...order,
      targetProducts: parseTargetProducts(order.targetProducts),
      materialUsages: order.materialUsages?.map((u: any) => ({
        ...u,
        targetProducts: parseTargetProducts(u.targetProducts),
      })),
      scrapReturns,
    };

    return enrichProductionOrderWithMaterialDetails(orderWithScrap);
  }

  /**
   * Get single production order by ID including nested history logs
   */
  async getById(id: number) {
    return this.getByIdWithLogs(id);
  }

  /**
   * Asynchronously log a material cutting event for an existing production batch.
   * Supports flexible bi-directional manufacturing lifecycle and backdated cutting entries:
   * 1. If material is already allocated to the batch with uncut fabric remaining, consumes from it without double-deducting.
   * 2. If material is NOT yet allocated to the batch (e.g., Finishing-First batch), or if deductInventory is true,
   *    or if cut quantity exceeds existing uncut allocation:
   *    Validates warehouse stock, deducts from RawMaterialItem stock, creates a RawMaterialMovement ledger entry,
   *    and creates or increments ProductionMaterialUsage.
   * 3. Records MaterialCutLog with custom timestamp and operator role.
   */
  async addMaterialCutLog(
    id: number,
    payload: AddMaterialCutLogPayload,
    userId?: number,
    userRole?: string
  ) {
    const orderId = Number(id);
    if (!orderId || isNaN(orderId)) {
      throw new HttpException(400, 'Valid production order ID is required');
    }

    const rawMaterialId = Number(payload.rawMaterialId);
    if (!rawMaterialId || isNaN(rawMaterialId)) {
      throw new HttpException(400, 'Valid raw material ID is required');
    }

    const quantityCut = Number(payload.quantityCut);
    if (!quantityCut || isNaN(quantityCut) || quantityCut <= 0) {
      throw new HttpException(400, 'Quantity cut must be greater than zero');
    }

    const cutDate = payload.cutDate ? new Date(payload.cutDate) : new Date();
    const loggedByRole = payload.loggedByRole?.trim() || userRole || 'Cutting Master';

    return prisma.$transaction(async (tx) => {
      const order = await tx.productionOrder.findUnique({
        where: { id: orderId },
        include: {
          materialUsages: {
            include: { rawMaterial: true },
          },
          cutLogs: true,
        },
      });

      if (!order) {
        throw new HttpException(404, 'Production order not found');
      }

      let usage = order.materialUsages.find((u) => u.rawMaterialId === rawMaterialId);

      // Total already cut for this material in this batch
      const totalAlreadyCutQty = (order.cutLogs || [])
        .filter((c) => c.rawMaterialId === rawMaterialId)
        .reduce((sum, c) => sum + Number(c.quantityCut || 0), 0);

      const remainingUncut = usage
        ? Math.max(0, usage.issuedQty - totalAlreadyCutQty - usage.returnedQty)
        : 0;

      // Determine if warehouse stock deduction is required:
      // - If deductInventory is explicitly true
      // - If usage does not exist yet (finishing-first batch or new material)
      // - If deductInventory is not false and cut quantity exceeds remaining batch allocation
      const needsWarehouseDeduction =
        payload.deductInventory === true ||
        !usage ||
        (payload.deductInventory !== false && quantityCut > remainingUncut);

      if (!needsWarehouseDeduction && payload.deductInventory === false) {
        if (!usage) {
          throw new HttpException(
            400,
            `Raw material #${rawMaterialId} is not allocated to Batch #${order.productionNo}. Check "Deduct warehouse inventory" to allocate from warehouse stock.`
          );
        }
        if (quantityCut > remainingUncut) {
          throw new HttpException(
            400,
            `Cannot cut ${quantityCut} ${usage.rawMaterial.unit}. Remaining uncut allocation in batch is only ${remainingUncut} ${usage.rawMaterial.unit}. Check "Deduct warehouse inventory" to allocate additional fabric from warehouse.`
          );
        }
      }

      if (needsWarehouseDeduction) {
        const rawItem = await tx.rawMaterialItem.findUnique({
          where: { id: rawMaterialId },
        });

        if (!rawItem || !rawItem.isActive) {
          throw new HttpException(404, `Raw material #${rawMaterialId} not found or inactive`);
        }

        // Calculate quantity to deduct from warehouse
        const qtyToDeductFromWarehouse = usage && payload.deductInventory !== true
          ? quantityCut - remainingUncut
          : quantityCut;

        if (qtyToDeductFromWarehouse > 0) {
          if (round2(rawItem.currentStock) < round2(qtyToDeductFromWarehouse)) {
            throw new HttpException(
              400,
              `Insufficient warehouse stock for "${rawItem.name}". Available: ${formatQty2(rawItem.currentStock)} ${rawItem.unit}, Required: ${formatQty2(qtyToDeductFromWarehouse)} ${rawItem.unit}`
            );
          }

          const previousStock = Math.max(0, round2(rawItem.currentStock));
          const newStock = Math.max(0, round2(previousStock - qtyToDeductFromWarehouse));
          await tx.rawMaterialItem.update({
            where: { id: rawItem.id },
            data: { currentStock: newStock },
          });

          await tx.rawMaterialMovement.create({
            data: {
              rawMaterialItemId: rawItem.id,
              movementType: MaterialMovementType.PRODUCTION_USE,
              quantity: qtyToDeductFromWarehouse,
              previousStock,
              newStock,
              reference: `Material cut allocation for Batch #${order.productionNo} (${qtyToDeductFromWarehouse} ${rawItem.unit})`,
              recordedBy: userId || null,
              productionOrderId: orderId,
              piecesCut: order.cutQty || order.targetQuantity || 0,
              eventDate: cutDate,
              createdAt: cutDate,
            },
          });

          if (usage) {
            await tx.productionMaterialUsage.update({
              where: { id: usage.id },
              data: {
                issuedQty: { increment: qtyToDeductFromWarehouse },
                netConsumedQty: { increment: qtyToDeductFromWarehouse },
              },
            });
          } else {
            usage = await tx.productionMaterialUsage.create({
              data: {
                productionOrderId: orderId,
                rawMaterialId,
                issuedQty: qtyToDeductFromWarehouse,
                returnedQty: 0,
                netConsumedQty: qtyToDeductFromWarehouse,
                unitCost: rawItem.unitCostAverage || 0,
              },
              include: {
                rawMaterial: true,
              },
            });
          }
        }
      }

      // Record the MaterialCutLog
      await tx.materialCutLog.create({
        data: {
          productionOrderId: orderId,
          rawMaterialId,
          quantityCut,
          cutDate,
          loggedByRole,
        },
      });

      // Advance status from PENDING to CUTTING if needed
      if (order.status === 'PENDING') {
        await tx.productionOrder.update({
          where: { id: orderId },
          data: { status: 'CUTTING' },
        });
      }

      return this.getByIdWithLogs(orderId, tx);
    });
  }

  /**
   * Update an existing MaterialCutLog entry (e.g. adjust Date, Time, and Quantity Cut).
   * Atomically recalculates inventory adjustments:
   * - If cut quantity increased, deducts difference from RawMaterialItem stock & increments usage.
   * - If cut quantity decreased, refunds difference back to RawMaterialItem stock & decrements usage.
   * - Records MaterialMovement and BatchActivityLog (action: 'EDIT_CUT').
   */
  async updateMaterialCutLog(
    orderId: number,
    cutLogId: number,
    payload: {
      quantityCut?: number;
      cutDate?: string | Date;
      loggedByRole?: string;
    },
    userId?: number,
    userRole?: string
  ) {
    const pOrderId = Number(orderId);
    const pCutLogId = Number(cutLogId);
    if (!pOrderId || isNaN(pOrderId) || !pCutLogId || isNaN(pCutLogId)) {
      throw new HttpException(400, 'Valid production order ID and cut log ID are required');
    }

    return prisma.$transaction(async (tx) => {
      const existingCutLog = await tx.materialCutLog.findUnique({
        where: { id: pCutLogId },
        include: { rawMaterial: true },
      });

      if (!existingCutLog || existingCutLog.productionOrderId !== pOrderId) {
        throw new HttpException(404, 'Material cut log not found for this production batch');
      }

      const order = await tx.productionOrder.findUnique({
        where: { id: pOrderId },
        include: {
          materialUsages: { include: { rawMaterial: true } },
          cutLogs: true,
        },
      });

      if (!order) {
        throw new HttpException(404, 'Production batch not found');
      }

      if (order.status === 'CANCELLED') {
        throw new HttpException(400, 'Cannot edit cut log on a cancelled production batch');
      }

      const oldQty = Number(existingCutLog.quantityCut);
      const newQty = payload.quantityCut !== undefined ? Number(payload.quantityCut) : oldQty;
      if (isNaN(newQty) || newQty <= 0) {
        throw new HttpException(400, 'Quantity cut must be greater than zero');
      }

      const rawItem = await tx.rawMaterialItem.findUnique({
        where: { id: existingCutLog.rawMaterialId },
      });

      if (!rawItem) {
        throw new HttpException(404, 'Associated raw material not found');
      }

      const diff = Number((newQty - oldQty).toFixed(2));
      const usage = order.materialUsages.find((u) => u.rawMaterialId === existingCutLog.rawMaterialId);

      const targetCutDate = payload.cutDate ? new Date(payload.cutDate) : existingCutLog.cutDate;
      const targetRole = payload.loggedByRole?.trim() || userRole || existingCutLog.loggedByRole || 'Cutting Master';

      if (diff > 0) {
        // Cut quantity increased by diff -> deduct additional fabric from stock
        if (round2(rawItem.currentStock) < round2(diff)) {
          throw new HttpException(
            400,
            `Insufficient raw material stock for "${rawItem.name}". Available: ${formatQty2(rawItem.currentStock)} ${rawItem.unit}, Additional needed: ${formatQty2(diff)} ${rawItem.unit}`
          );
        }

        const newStock = Math.max(0, round2(rawItem.currentStock - diff));
        await tx.rawMaterialItem.update({
          where: { id: rawItem.id },
          data: { currentStock: newStock },
        });

        await tx.rawMaterialMovement.create({
          data: {
            rawMaterialItemId: rawItem.id,
            movementType: MaterialMovementType.PRODUCTION_USE,
            quantity: diff,
            previousStock: rawItem.currentStock,
            newStock,
            reference: `Cut adjustment (+${diff} ${rawItem.unit}) for Batch #${order.productionNo}`,
            recordedBy: userId || null,
            createdAt: targetCutDate,
          },
        });

        if (usage) {
          await tx.productionMaterialUsage.update({
            where: { id: usage.id },
            data: {
              issuedQty: { increment: diff },
              netConsumedQty: { increment: diff },
            },
          });
        }
      } else if (diff < 0) {
        // Cut quantity decreased by Math.abs(diff) -> refund fabric back to warehouse stock
        const refundQty = Math.abs(diff);
        const newStock = rawItem.currentStock + refundQty;

        await tx.rawMaterialItem.update({
          where: { id: rawItem.id },
          data: { currentStock: newStock },
        });

        await tx.rawMaterialMovement.create({
          data: {
            rawMaterialItemId: rawItem.id,
            movementType: MaterialMovementType.SCRAP_RETURN,
            quantity: refundQty,
            previousStock: rawItem.currentStock,
            newStock,
            reference: `Cut adjustment rollback (-${refundQty} ${rawItem.unit}) for Batch #${order.productionNo}`,
            recordedBy: userId || null,
            createdAt: targetCutDate,
          },
        });

        if (usage) {
          const newIssued = Math.max(0, usage.issuedQty - refundQty);
          const newNet = Math.max(0, usage.netConsumedQty - refundQty);
          await tx.productionMaterialUsage.update({
            where: { id: usage.id },
            data: {
              issuedQty: newIssued,
              netConsumedQty: newNet,
            },
          });
        }
      }

      // Update the cut log
      await tx.materialCutLog.update({
        where: { id: pCutLogId },
        data: {
          quantityCut: newQty,
          cutDate: targetCutDate,
          loggedByRole: targetRole,
        },
      });

      // Record activity log
      await tx.batchActivityLog.create({
        data: {
          productionOrderId: pOrderId,
          stage: 'CUTTING',
          action: 'EDIT_CUT',
          notes: `Updated cutting log #${pCutLogId}: ${oldQty} -> ${newQty} ${rawItem.unit} on ${targetCutDate.toLocaleDateString()}`,
          timestamp: new Date(),
          userId: userId || null,
          userName: targetRole,
          quantity: newQty,
        },
      });

      return this.getByIdWithLogs(pOrderId, tx);
    });
  }

  /**
   * Stage 2: Log Finished Garments (POST /api/production/:id/finish-logs)
   * Records finished garment counts with date/time and role into GarmentFinishLog and increments ProductionOrder.completedQty.
   * Crucial Change: Do NOT automatically increment ProductVariant.stock here unless explicitly synced,
   * keeping isSyncedToStock: false until user triggers dedicated "Sync/Add to Product Stock".
   * Updates batch status to "FINISHED_PENDING_STOCK" (or "IN_PROGRESS" if partial).
   */
  async addGarmentFinishLog(
    id: number,
    payload: AddGarmentFinishLogPayload,
    userId?: number,
    userRole?: string
  ) {
    const orderId = Number(id);
    if (!orderId || isNaN(orderId)) {
      throw new HttpException(400, 'Valid production order ID is required');
    }

    const quantityFinished = Math.floor(Number(payload.quantityFinished));
    if (!quantityFinished || isNaN(quantityFinished) || quantityFinished <= 0) {
      throw new HttpException(400, 'Finished quantity must be greater than zero');
    }

    const finishDate = payload.finishDate ? new Date(payload.finishDate) : new Date();
    const loggedByRole = payload.loggedByRole?.trim() || userRole || 'Finishing Supervisor';
    // Automatically increment inventory unless explicitly set to false
    const shouldIncrementInventory = payload.incrementInventory !== false;

    return prisma.$transaction(async (tx) => {
      const order = await tx.productionOrder.findUnique({
        where: { id: orderId },
        include: { variant: true, finishLogs: true },
      });

      if (!order) {
        throw new HttpException(404, 'Production order not found');
      }

      // 1. Calculate total already finished garments for the batch
      const logsFinishedSum = (order.finishLogs || []).reduce(
        (sum, log) => sum + Number(log.quantityFinished || 0),
        0
      );
      const currentCompletedQty = Math.max(order.completedQty, logsFinishedSum);
      const targetQty = Number(order.targetQuantity || 0);

      // 2. Enforce strict over-production validation against targetQuantity
      if (targetQty > 0 && currentCompletedQty + quantityFinished > targetQty) {
        const remainingAllowed = Math.max(0, targetQty - currentCompletedQty);
        throw new HttpException(
          400,
          `Cannot finish more garments than the target quantity (${targetQty}). Remaining allowed: ${remainingAllowed}`
        );
      }

      // 3. Create the GarmentFinishLog with isSyncedToStock
      await tx.garmentFinishLog.create({
        data: {
          productionOrderId: orderId,
          quantityFinished,
          finishDate,
          loggedByRole,
          isSyncedToStock: shouldIncrementInventory,
          syncedAt: shouldIncrementInventory ? new Date() : null,
        },
      });

      // 4. Increment completedQty on ProductionOrder
      const newCompletedQty = currentCompletedQty + quantityFinished;
      const isTargetMet = targetQty > 0 && newCompletedQty >= targetQty;

      let newStatus: string;
      let newStockSynced = order.isStockSynced;
      let newStockSyncedAt = order.stockSyncedAt;
      let newStockSyncedByRole = order.stockSyncedByRole;

      if (shouldIncrementInventory) {
        // Direct increment to ProductVariant stock
        if (order.variantId) {
          await tx.productVariant.update({
            where: { id: order.variantId },
            data: { stock: { increment: quantityFinished } },
          });
        } else {
          const firstVariant = await tx.productVariant.findFirst({
            where: { productId: order.productId },
          });
          if (firstVariant) {
            await tx.productVariant.update({
              where: { id: firstVariant.id },
              data: { stock: { increment: quantityFinished } },
            });
          }
        }
        newStockSynced = true;
        newStockSyncedAt = new Date();
        newStockSyncedByRole = loggedByRole;
        newStatus = isTargetMet ? 'COMPLETED' : 'IN_PROGRESS';
      } else {
        // Multi-stage pipeline: Keep in AWAITING STOCK SYNC state
        newStockSynced = false;
        newStatus = isTargetMet ? 'FINISHED_PENDING_STOCK' : 'IN_PROGRESS';
      }

      await tx.productionOrder.update({
        where: { id: orderId },
        data: {
          completedQty: newCompletedQty,
          status: newStatus,
          isStockSynced: newStockSynced,
          stockSyncedAt: newStockSyncedAt,
          stockSyncedByRole: newStockSyncedByRole,
        },
      });

      return this.getByIdWithLogs(orderId, tx);
    });
  }

  /**
   * Stage 3: Confirm & Sync Finished Garments to Product Inventory (POST /api/production/:id/sync-stock)
   * Dedicated endpoint triggered after user confirmation.
   * Finds unsynced finished quantities for the batch, increments ProductVariant.stock (or product stock),
   * marks isStockSynced = true and isSyncedToStock = true with current timestamp and user role,
   * and updates batch status to "COMPLETED".
   */
  async syncStockToInventory(
    id: number,
    userId?: number,
    userRole?: string,
    payload?: { sizeBreakdown?: SizeBreakdownMap | null }
  ) {
    const orderId = Number(id);
    if (!orderId || isNaN(orderId)) {
      throw new HttpException(400, 'Valid production order ID is required');
    }

    const result = await prisma.$transaction(async (tx) => {
      const order = await tx.productionOrder.findUnique({
        where: { id: orderId },
        include: {
          variant: true,
          finishLogs: true,
        },
      });

      if (!order) {
        throw new HttpException(404, 'Production order not found');
      }

      if (order.isStockSynced) {
        throw new HttpException(400, `Production batch #${order.productionNo} stock has already been synced to active inventory`);
      }

      // Calculate unsynced finished garments
      const unsyncedLogs = order.finishLogs.filter((f) => !f.isSyncedToStock);
      let unsyncedQty = unsyncedLogs.reduce((acc, log) => acc + log.quantityFinished, 0);

      // Fallback for batches logged before separate log table or legacy entries
      if (unsyncedQty <= 0 && order.completedQty > 0) {
        unsyncedQty = order.completedQty;
      }

      if (unsyncedQty <= 0) {
        throw new HttpException(400, 'No finished garments available to sync to stock for this batch');
      }

      // 1. Increment variant stock accurately (including per-size sizeStockJson when present)
      const parsedTpList: TargetProductMapping[] = parseTargetProducts(order.targetProducts);
      const firstTp = parsedTpList.find((tp) => tp?.sizeBreakdown) || parsedTpList[0];
      const effectiveBreakdown = resolveSyncSizeBreakdown(payload?.sizeBreakdown, firstTp, unsyncedQty);
      if (order.variantId) {
        await incrementVariantStockFromProductionTx(tx, order.variantId, unsyncedQty, effectiveBreakdown);
      } else {
        const firstVariant = await tx.productVariant.findFirst({
          where: { productId: order.productId },
        });
        if (firstVariant) {
          await incrementVariantStockFromProductionTx(tx, firstVariant.id, unsyncedQty, effectiveBreakdown);
        }
      }

      if (firstTp && Object.keys(effectiveBreakdown).length > 0) {
        firstTp.syncedSizeBreakdown = mergeSyncedSizeBreakdown(firstTp.syncedSizeBreakdown, effectiveBreakdown);
      }

      const syncTimestamp = new Date();
      const syncedRole = userRole || 'Inventory Admin';

      // 2. Update all GarmentFinishLog rows associated with the batch
      await tx.garmentFinishLog.updateMany({
        where: {
          productionOrderId: orderId,
        },
        data: {
          isSyncedToStock: true,
          syncedAt: syncTimestamp,
        },
      });

      // Legacy fallback: if there were no finish log records created earlier, create one
      if (order.finishLogs.length === 0 && unsyncedQty > 0) {
        await tx.garmentFinishLog.create({
          data: {
            productionOrderId: orderId,
            quantityFinished: unsyncedQty,
            isSyncedToStock: true,
            syncedAt: syncTimestamp,
            loggedByRole: syncedRole,
            finishDate: syncTimestamp,
          },
        });
      }

      const finalCompletedQty = Math.max(order.completedQty, unsyncedQty);

      // 3. Mark order as synced and COMPLETED
      await tx.productionOrder.update({
        where: { id: orderId },
        data: {
          completedQty: finalCompletedQty,
          isStockSynced: true,
          stockSyncedAt: syncTimestamp,
          stockSyncedByRole: syncedRole,
          status: 'COMPLETED',
          ...(parsedTpList.length > 0 ? { targetProducts: serializeTargetProducts(parsedTpList) } : {}),
        },
      });

      await tx.batchActivityLog.create({
        data: {
          productionOrderId: orderId,
          stage: 'COMPLETED',
          action: 'STOCK_SYNC',
          quantity: unsyncedQty,
          notes: appendSizeBreakdownTagToNotes(
            `Synced ${unsyncedQty} finished garments to sellable inventory`,
            effectiveBreakdown
          ),
          userId: userId || null,
          userName: syncedRole,
          timestamp: syncTimestamp,
        },
      });

      return this.getByIdWithLogs(orderId, tx);
    });
    emitProductionAndStockEvents(result, true);
    return result;
  }

  /**
   * Finalize Finished Products (POST /api/production/:id/finalize)
   * Allows the user to input the actual final finished pieces (which may differ from initially planned quantity)
   * before pushing them to sellable Product / ProductVariant stock, marking status COMPLETED and recording
   * a 'FINALIZED' activity log in the timeline.
   */
  async finalizeBatch(
    id: number,
    payload: {
      finalQuantity?: number;
      notes?: string;
      sizeBreakdown?: SizeBreakdownMap | null;
      items?: Array<{
        productId: number;
        variantId?: number | null;
        quantity: number;
        sizeBreakdown?: SizeBreakdownMap | null;
      }>;
    },
    userId?: number,
    userRole?: string
  ) {
    const orderId = Number(id);
    if (!orderId || isNaN(orderId)) {
      throw new HttpException(400, 'Valid production order ID is required');
    }

    const result = await prisma.$transaction(async (tx) => {
      const order = await tx.productionOrder.findUnique({
        where: { id: orderId },
        include: {
          product: true,
          variant: true,
          finishLogs: true,
        },
      });

      if (!order) {
        throw new HttpException(404, 'Production batch not found');
      }

      if (order.status === 'CANCELLED') {
        throw new HttpException(400, 'Cannot finalize a cancelled production batch');
      }

      // Parse target products
      let currentTargetProducts: TargetProductMapping[] = [];
      if (order.targetProducts) {
        try {
          currentTargetProducts = typeof order.targetProducts === 'string'
            ? JSON.parse(order.targetProducts)
            : (order.targetProducts as any);
        } catch {
          currentTargetProducts = [];
        }
      }
      if (!Array.isArray(currentTargetProducts)) currentTargetProducts = [];

      let totalFinishedQty = 0;
      let aggregateSyncedBreakdown: SizeBreakdownMap = {};
      const isMultiProduct = Array.isArray(payload.items) && payload.items.length > 0;

      if (isMultiProduct) {
        for (const item of payload.items!) {
          const qty = Math.floor(Number(item.quantity));
          if (isNaN(qty) || qty <= 0) continue;
          totalFinishedQty += qty;

          const pId = Number(item.productId);
          let targetVariantId = item.variantId ? Number(item.variantId) : null;
          if (!targetVariantId) {
            const firstVariant = await tx.productVariant.findFirst({
              where: { productId: pId },
            });
            if (firstVariant) targetVariantId = firstVariant.id;
          }

          const existingIndex = currentTargetProducts.findIndex(
            (tp) => Number(tp.productId) === pId &&
              (!targetVariantId || !tp.variantId || Number(tp.variantId) === targetVariantId)
          );
          const matchedTp = existingIndex >= 0 ? currentTargetProducts[existingIndex] : undefined;
          const itemBreakdown = resolveSyncSizeBreakdown(item.sizeBreakdown, matchedTp, qty);

          if (targetVariantId) {
            await incrementVariantStockFromProductionTx(tx, targetVariantId, qty, itemBreakdown);
          }
          aggregateSyncedBreakdown = mergeSyncedSizeBreakdown(aggregateSyncedBreakdown, itemBreakdown);

          if (existingIndex >= 0) {
            currentTargetProducts[existingIndex].completedQty =
              (Number(currentTargetProducts[existingIndex].completedQty) || 0) + qty;
            (currentTargetProducts[existingIndex] as any).isSynced = true;
            if (Object.keys(itemBreakdown).length > 0) {
              currentTargetProducts[existingIndex].syncedSizeBreakdown = mergeSyncedSizeBreakdown(
                currentTargetProducts[existingIndex].syncedSizeBreakdown,
                itemBreakdown
              );
            }
          } else {
            currentTargetProducts.push({
              productId: pId,
              variantId: targetVariantId,
              plannedQty: qty,
              completedQty: qty,
              sentToWashQty: 0,
              washedQty: 0,
              ...(Object.keys(itemBreakdown).length > 0 ? { syncedSizeBreakdown: itemBreakdown } : {}),
            });
          }
        }
      } else {
        // Fallback for single product finalization
        const actualQty = payload.finalQuantity !== undefined && Number(payload.finalQuantity) > 0
          ? Math.floor(Number(payload.finalQuantity))
          : (order.completedQty > 0 ? order.completedQty : (order.targetQuantity > 0 ? order.targetQuantity : 1));

        totalFinishedQty = actualQty;
        let qtyToPush = actualQty;
        if (order.isStockSynced) {
          qtyToPush = Math.max(0, actualQty - order.completedQty);
        }

        if (qtyToPush > 0) {
          let targetVariantId = order.variantId;
          if (!targetVariantId) {
            const firstVariant = await tx.productVariant.findFirst({
              where: { productId: order.productId },
            });
            if (firstVariant) targetVariantId = firstVariant.id;
          }

          const firstTp = currentTargetProducts[0];
          const itemBreakdown = resolveSyncSizeBreakdown(payload.sizeBreakdown, firstTp, qtyToPush);
          aggregateSyncedBreakdown = mergeSyncedSizeBreakdown(aggregateSyncedBreakdown, itemBreakdown);

          if (targetVariantId) {
            await incrementVariantStockFromProductionTx(tx, targetVariantId, qtyToPush, itemBreakdown);
          }

          if (firstTp && Object.keys(itemBreakdown).length > 0) {
            firstTp.syncedSizeBreakdown = mergeSyncedSizeBreakdown(firstTp.syncedSizeBreakdown, itemBreakdown);
          }
        }

        if (currentTargetProducts.length > 0) {
          currentTargetProducts[0].completedQty = totalFinishedQty;
        }
      }

      if (totalFinishedQty <= 0) {
        throw new HttpException(400, 'Final completed pieces count must be greater than zero');
      }

      const syncTimestamp = new Date();
      const syncedRole = userRole || 'Inventory Admin';

      // Update existing finish logs to synced
      await tx.garmentFinishLog.updateMany({
        where: { productionOrderId: orderId },
        data: {
          isSyncedToStock: true,
          syncedAt: syncTimestamp,
        },
      });

      // Create new finish log for this finalization
      await tx.garmentFinishLog.create({
        data: {
          productionOrderId: orderId,
          quantityFinished: totalFinishedQty,
          isSyncedToStock: true,
          syncedAt: syncTimestamp,
          loggedByRole: syncedRole,
          finishDate: syncTimestamp,
        },
      });

      const finalNotes = payload.notes?.trim()
        ? (order.notes ? `${order.notes} | Finalized to Stock: ${payload.notes.trim()}` : `Finalized to Stock: ${payload.notes.trim()}`)
        : order.notes;

      // Update production order: only mark COMPLETED if total cut target is fully synced
      const totalCutTarget = Math.max(
        Number(order.cutQty || 0),
        Number(order.targetQuantity || 0),
        currentTargetProducts.reduce((s, tp) => s + Math.max(Number(tp.cutQty || 0), Number(tp.plannedQty || 0)), 0)
      );
      const isBatchFullyFinalized = totalCutTarget <= 0 || totalFinishedQty >= totalCutTarget;
      const finalizedStatus = isBatchFullyFinalized
        ? 'COMPLETED'
        : ((order.sentToWashQty || 0) > (order.washedQty || 0) ? 'WASHING' : (order.lineSentQty || 0) > 0 ? 'LINE' : 'CUTTING');

      await tx.productionOrder.update({
        where: { id: orderId },
        data: {
          completedQty: totalFinishedQty,
          isStockSynced: isBatchFullyFinalized,
          stockSyncedAt: syncTimestamp,
          stockSyncedByRole: syncedRole,
          status: finalizedStatus,
          notes: finalNotes,
          targetProducts: serializeTargetProducts(currentTargetProducts.length > 0 ? currentTargetProducts : order.targetProducts),
        },
      });

      // Record FINALIZED activity log in batch timeline
      const baseLogNotes = payload.notes?.trim() || `Finalized ${totalFinishedQty} finished products pushed directly to active sellable stock`;
      await tx.batchActivityLog.create({
        data: {
          productionOrderId: orderId,
          stage: 'COMPLETED',
          action: 'FINALIZED',
          notes: appendSizeBreakdownTagToNotes(baseLogNotes, aggregateSyncedBreakdown),
          timestamp: syncTimestamp,
          userId: userId || null,
          userName: syncedRole,
          quantity: totalFinishedQty,
        },
      });

      return this.getByIdWithLogs(orderId, tx);
    });
    emitProductionAndStockEvents(result, true);
    return result;
  }

  /**
   * Append Fabric & Target Products to an existing Production Batch without creating redundant status logs.
   * Validates raw material stock availability, deducts inventory, appends/increments usages and target products,
   * maintaining a single unified status (e.g. CUTTING).
   */
  async appendFabricToBatch(
    id: number,
    payload: {
      materials: ProductionMaterialInput[];
      targetProducts?: TargetProductMapping[];
      notes?: string;
    },
    userId?: number,
    userRole?: string
  ) {
    const orderId = Number(id);
    if (!orderId || isNaN(orderId)) {
      throw new HttpException(400, 'Valid production order ID is required');
    }

    if (!payload.materials || !Array.isArray(payload.materials) || payload.materials.length === 0) {
      throw new HttpException(400, 'At least one fabric / raw material line is required to append');
    }

    return prisma.$transaction(async (tx) => {
      const order = await tx.productionOrder.findUnique({
        where: { id: orderId },
        include: {
          materialUsages: { include: { rawMaterial: true } },
          product: true,
        },
      });

      if (!order) {
        throw new HttpException(404, 'Production batch not found');
      }

      if (order.status === 'CANCELLED') {
        throw new HttpException(400, 'Cannot append fabric to a cancelled production batch');
      }

      // Sanitize materials
      const sanitizedMaterials = payload.materials.map((m) => {
        const rmId = Number(m.rawMaterialId || m.materialId);
        const issued = Number(m.issuedQty !== undefined ? m.issuedQty : m.cuttingQty);
        const pieces = m.piecesCount !== undefined && m.piecesCount !== null
          ? Math.max(1, Number(m.piecesCount) || 1)
          : (m.pieces !== undefined && m.pieces !== null ? Math.max(1, Number(m.pieces) || 1) : 1);

        if (!rmId || isNaN(rmId)) {
          throw new HttpException(400, 'Invalid raw material ID in material list');
        }
        if (isNaN(issued) || issued <= 0) {
          throw new HttpException(400, 'Issued cut quantity must be greater than zero');
        }

        return {
          rawMaterialId: rmId,
          issuedQty: issued,
          piecesCount: pieces,
          unitCost:
            m.unitPrice !== undefined && m.unitPrice !== null
              ? Number(m.unitPrice)
              : m.unitCost !== undefined && m.unitCost !== null
                ? Number(m.unitCost)
                : undefined,
        };
      });

      // Stock validation
      const rawMaterialIds = sanitizedMaterials.map((m) => m.rawMaterialId);
      const rawMaterials = await tx.rawMaterialItem.findMany({
        where: { id: { in: rawMaterialIds } },
      });
      const rmMap = new Map(rawMaterials.map((r) => [r.id, r]));

      for (const mat of sanitizedMaterials) {
        const item = rmMap.get(mat.rawMaterialId);
        if (!item || !item.isActive) {
          throw new HttpException(404, `Raw material #${mat.rawMaterialId} not found or inactive`);
        }
        if (round2(item.currentStock) < round2(mat.issuedQty)) {
          throw new HttpException(
            400,
            `Insufficient stock for "${item.name}". Available: ${formatQty2(item.currentStock)} ${item.unit}, Required: ${formatQty2(mat.issuedQty)} ${item.unit}`
          );
        }
      }

      // Deduct warehouse stock and record movement
      for (const mat of sanitizedMaterials) {
        const item = rmMap.get(mat.rawMaterialId)!;
        const previousStock = Math.max(0, round2(item.currentStock));
        const newStock = Math.max(0, round2(previousStock - mat.issuedQty));
        await tx.rawMaterialItem.update({
          where: { id: item.id },
          data: { currentStock: newStock },
        });
        item.currentStock = newStock;

        const now = new Date();
        await tx.rawMaterialMovement.create({
          data: {
            rawMaterialItemId: item.id,
            movementType: MaterialMovementType.PRODUCTION_USE,
            quantity: mat.issuedQty,
            previousStock,
            newStock,
            reference: `Appended fabric to Batch #${order.productionNo} (${mat.issuedQty} ${item.unit})`,
            recordedBy: userId || null,
            productionOrderId: orderId,
            piecesCut: order.cutQty || order.targetQuantity || 0,
            eventDate: now,
            createdAt: now,
          },
        });

        // Upsert production material usage
        const existingUsage = order.materialUsages.find((u) => u.rawMaterialId === mat.rawMaterialId);
        if (existingUsage) {
          await tx.productionMaterialUsage.update({
            where: { id: existingUsage.id },
            data: {
              issuedQty: { increment: mat.issuedQty },
              netConsumedQty: { increment: mat.issuedQty },
              piecesCount: { increment: mat.piecesCount },
            },
          });
        } else {
          await tx.productionMaterialUsage.create({
            data: {
              productionOrderId: orderId,
              rawMaterialId: mat.rawMaterialId,
              issuedQty: mat.issuedQty,
              returnedQty: 0,
              netConsumedQty: mat.issuedQty,
              piecesCount: mat.piecesCount,
              unitCost: mat.unitCost !== undefined ? mat.unitCost : item.unitCostAverage,
            },
          });
        }
      }

      // Merge target products if provided
      let currentTargetProducts: TargetProductMapping[] = [];
      if (order.targetProducts) {
        try {
          currentTargetProducts = typeof order.targetProducts === 'string'
            ? JSON.parse(order.targetProducts)
            : (order.targetProducts as any);
        } catch {
          currentTargetProducts = [];
        }
      }
      if (!Array.isArray(currentTargetProducts)) currentTargetProducts = [];

      let additionalPlannedQty = 0;
      if (Array.isArray(payload.targetProducts) && payload.targetProducts.length > 0) {
        payload.targetProducts.forEach((newTp) => {
          const prodId = Number(newTp.productId || (newTp as any).id);
          const pQty = Number(newTp.plannedQty) || 0;
          if (prodId > 0 && pQty > 0) {
            additionalPlannedQty += pQty;
            const existingIdx = currentTargetProducts.findIndex(
              (p) => p.productId === prodId && (newTp.variantId ? p.variantId === Number(newTp.variantId) : true)
            );
            if (existingIdx >= 0) {
              currentTargetProducts[existingIdx].plannedQty =
                Number(currentTargetProducts[existingIdx].plannedQty || 0) + pQty;
            } else {
              currentTargetProducts.push({
                productId: prodId,
                variantId: newTp.variantId ? Number(newTp.variantId) : null,
                productName: newTp.productName || `Product #${prodId}`,
                sku: newTp.sku || '',
                barcode: newTp.barcode || '',
                plannedQty: pQty,
              });
            }
          }
        });
      }

      const updatedTargetQty = order.targetQuantity + additionalPlannedQty;
      const updatedNotes = payload.notes?.trim()
        ? (order.notes ? `${order.notes} | ${payload.notes.trim()}` : payload.notes.trim())
        : order.notes;

      await tx.productionOrder.update({
        where: { id: orderId },
        data: {
          targetQuantity: updatedTargetQty > 0 ? updatedTargetQty : order.targetQuantity,
          targetProducts: serializeTargetProducts(currentTargetProducts.length > 0 ? currentTargetProducts : order.targetProducts),
          notes: updatedNotes,
        },
      });

      return this.getByIdWithLogs(orderId, tx);
    });
  }

  /**
   * Factory Workflow: Send batch to decoupled "LINE" (Sewing Line) stage.
   * Records cut pieces dispatched to the sewing floor and transitions batch status to 'LINE'.
   */
  async sendToLine(
    id: number,
    payload: {
      lineQuantity?: number;
      quantity?: number;
      notes?: string;
      date?: string | Date;
      items?: Array<{
        productId: number;
        variantId?: number | null;
        qty?: number;
        sentQty?: number;
      }>;
    },
    userId?: number,
    userRole?: string
  ) {
    const orderId = Number(id);
    if (!orderId || isNaN(orderId)) {
      throw new HttpException(400, 'Valid production order ID is required');
    }

    return prisma.$transaction(async (tx) => {
      const order = await tx.productionOrder.findUnique({
        where: { id: orderId },
        include: { product: true, variant: true, materialUsages: true },
      });

      if (!order) {
        throw new HttpException(404, 'Production batch not found');
      }

      if (order.status === 'CANCELLED') {
        throw new HttpException(400, 'Cannot send a cancelled batch to sewing line');
      }

      // Parse target products from order
      let currentTargetProducts: TargetProductMapping[] = [];
      if (order.targetProducts) {
        try {
          currentTargetProducts = typeof order.targetProducts === 'string'
            ? JSON.parse(order.targetProducts)
            : (order.targetProducts as any);
        } catch {
          currentTargetProducts = [];
        }
      }
      if (!Array.isArray(currentTargetProducts)) currentTargetProducts = [];

      // If order.targetProducts was empty, restore target products mapped across material usages
      if (currentTargetProducts.length === 0 && Array.isArray(order.materialUsages)) {
        order.materialUsages.forEach((u: any) => {
          let uProds = u.targetProducts;
          if (typeof uProds === 'string') {
            try {
              uProds = JSON.parse(uProds);
            } catch {
              uProds = null;
            }
          }
          if (Array.isArray(uProds)) {
            uProds.forEach((tp: any) => {
              if (tp && (tp.productId || tp.id)) {
                const pId = Number(tp.productId || tp.id);
                const vId = tp.variantId ? Number(tp.variantId) : null;
                const existing = currentTargetProducts.find(
                  (cur) => Number(cur.productId) === pId && (!vId || !cur.variantId || Number(cur.variantId) === vId)
                );
                if (!existing) {
                  currentTargetProducts.push({
                    productId: pId,
                    variantId: vId,
                    productName: tp.productName,
                    sku: tp.sku,
                    barcode: tp.barcode,
                    plannedQty: 0,
                    sentToLineQty: 0,
                    lineSentQty: 0,
                    sentToWashQty: 0,
                    washedQty: 0,
                  });
                }
              }
            });
          }
        });
      }

      // If still empty and order has product, fallback to primary order product
      if (currentTargetProducts.length === 0 && order.productId) {
        currentTargetProducts.push({
          productId: order.productId,
          variantId: order.variantId || null,
          productName: order.product?.name,
          sku: order.variant?.sku || undefined,
          barcode: order.variant?.barcode || undefined,
          plannedQty: 0,
          sentToLineQty: 0,
          lineSentQty: 0,
          sentToWashQty: 0,
          washedQty: 0,
        });
      }

      // Standardize each target product so its numbers are explicitly initialized
      for (const tp of currentTargetProducts) {
        tp.sentToLineQty = Number(tp.sentToLineQty ?? tp.lineSentQty ?? 0);
        tp.lineSentQty = tp.sentToLineQty;
        tp.sentToWashQty = Number(tp.sentToWashQty ?? 0);
        tp.washedQty = Number(tp.washedQty ?? 0);
      }

      let totalSentQty = 0;

      // When items array is supplied: ONLY increment the specific product matched by productId and variantId
      if (Array.isArray(payload.items) && payload.items.length > 0) {
        for (const item of payload.items) {
          const sQty = Math.floor(Number((item as any).qty ?? item.sentQty));
          if (isNaN(sQty) || sQty <= 0) continue;
          totalSentQty += sQty;

          const pId = Number(item.productId);
          const vId = item.variantId ? Number(item.variantId) : null;

          const existingIndex = currentTargetProducts.findIndex((tp) => {
            const tpPId = Number(tp.productId);
            const tpVId = tp.variantId ? Number(tp.variantId) : null;
            if (tpPId !== pId) return false;
            if (vId !== null && tpVId !== null) {
              return vId === tpVId;
            }
            return true;
          });

          if (existingIndex >= 0) {
            const currentSent = Number(currentTargetProducts[existingIndex].sentToLineQty || 0);
            const newSent = currentSent + sQty;
            currentTargetProducts[existingIndex].sentToLineQty = newSent;
            currentTargetProducts[existingIndex].lineSentQty = newSent;
          } else {
            currentTargetProducts.push({
              productId: pId,
              variantId: vId,
              plannedQty: 0,
              sentToLineQty: sQty,
              lineSentQty: sQty,
              sentToWashQty: 0,
              washedQty: 0,
            });
          }
        }
      }

      // If items was not provided or produced 0, fallback to lineQuantity or quantity
      if (totalSentQty === 0) {
        const inputQty = Math.floor(Number(payload.lineQuantity || payload.quantity));
        if (isNaN(inputQty) || inputQty <= 0) {
          throw new HttpException(400, 'Sewing line dispatch quantity must be greater than zero');
        }
        totalSentQty = inputQty;

        if (currentTargetProducts.length > 0) {
          const currentSent = Number(currentTargetProducts[0].sentToLineQty || 0);
          const newSent = currentSent + totalSentQty;
          currentTargetProducts[0].sentToLineQty = newSent;
          currentTargetProducts[0].lineSentQty = newSent;
        } else if (order.productId) {
          currentTargetProducts.push({
            productId: order.productId,
            variantId: order.variantId || null,
            plannedQty: 0,
            sentToLineQty: totalSentQty,
            lineSentQty: totalSentQty,
            sentToWashQty: 0,
            washedQty: 0,
          });
        }
      }

      // Ensure all target products have synchronized per-product sentToLineQty and lineSentQty
      for (const tp of currentTargetProducts) {
        tp.sentToLineQty = Number(tp.sentToLineQty ?? tp.lineSentQty ?? 0);
        tp.lineSentQty = tp.sentToLineQty;
      }

      const updatedLineSentQty = ((order as any).lineSentQty || 0) + totalSentQty;
      const lineNotes = payload.notes?.trim()
        ? (order.notes ? `${order.notes} | Sent to Line: ${payload.notes.trim()}` : `Sent to Line: ${payload.notes.trim()}`)
        : order.notes;

      // Collect dispatched item breakdown
      const dispatchedDetails: string[] = [];
      if (Array.isArray(payload.items) && payload.items.length > 0) {
        for (const item of payload.items) {
          const sQty = Math.floor(Number((item as any).qty ?? item.sentQty));
          if (sQty > 0) {
            const foundTp = currentTargetProducts.find(
              (tp) => Number(tp.productId) === Number(item.productId) && (!item.variantId || !tp.variantId || Number(tp.variantId) === Number(item.variantId))
            );
            const pName = foundTp?.productName || `Product #${item.productId}`;
            dispatchedDetails.push(`${sQty} Pcs of ${pName}`);
          }
        }
      }
      const breakdown = dispatchedDetails.length > 0
        ? dispatchedDetails.join(', ')
        : `${totalSentQty} Pcs of ${order.product?.name || 'Garments'}`;

      const lineLogNotes = payload.notes?.trim()
        ? `Dispatched to Sewing Line: ${breakdown} — Notes: ${payload.notes.trim()}`
        : `Dispatched to Sewing Line: ${breakdown}`;

      // Log activity in audit log
      await tx.batchActivityLog.create({
        data: {
          productionOrderId: order.id,
          stage: 'LINE',
          action: 'SEND_TO_LINE',
          quantity: totalSentQty,
          notes: lineLogNotes,
          userId: userId || null,
          userName: userRole || 'Operator',
          timestamp: payload.date ? new Date(payload.date) : new Date(),
        },
      });

      const updated = await tx.productionOrder.update({
        where: { id: orderId },
        data: {
          status: 'LINE',
          lineSentQty: updatedLineSentQty,
          targetProducts: serializeTargetProducts(currentTargetProducts),
          notes: lineNotes,
        } as any,
      });

      return this.getByIdWithLogs(updated.id, tx);
    });
  }

  /**
   * Direct Line-First Workflow: Create a new Production Batch directly starting in status 'LINE'
   * without requiring upfront raw material allocations.
   * Records initial timeline history as SEND_TO_LINE.
   */
  async createLineBatch(
    payload: {
      productionNo?: string;
      productionDate?: string | Date;
      notes?: string;
      items: Array<{
        productId: number;
        variantId?: number | null;
        sentQty: number;
      }>;
    },
    userId?: number,
    userRole?: string,
    userName?: string
  ) {
    const items = Array.isArray(payload.items) ? payload.items : [];
    const validItems = items.filter((it) => Number(it.productId) > 0 && Number(it.sentQty) > 0);
    if (validItems.length === 0) {
      throw new HttpException(400, 'Please add at least one target product with a line dispatch quantity greater than 0');
    }

    const productIds = Array.from(new Set(validItems.map((it) => Number(it.productId))));
    const products = await prisma.product.findMany({
      where: { id: { in: productIds } },
      include: { variants: true },
    });
    const prodMap = new Map(products.map((p) => [p.id, p]));

    const targetProducts: TargetProductMapping[] = validItems.map((it) => {
      const prod = prodMap.get(Number(it.productId));
      const matchedVariant = it.variantId
        ? prod?.variants.find((v) => v.id === Number(it.variantId))
        : prod?.variants?.[0];
      const qty = Math.floor(Number(it.sentQty));
      return {
        productId: Number(it.productId),
        variantId: matchedVariant?.id || (it.variantId ? Number(it.variantId) : null),
        productName: prod?.name || `Product #${it.productId}`,
        sku: matchedVariant?.sku || '',
        barcode: matchedVariant?.barcode || '',
        plannedQty: 0,
        sentToLineQty: qty,
        lineSentQty: qty,
        sentToWashQty: 0,
        washedQty: 0,
      };
    });

    const totalLineQty = targetProducts.reduce((sum, tp) => sum + (tp.sentToLineQty || 0), 0);
    const productionNo = payload.productionNo?.trim() || (await this.generateProductionNo());
    const prodDate = payload.productionDate ? new Date(payload.productionDate) : new Date();

    const primaryProductId = targetProducts[0].productId;
    const primaryVariantId = targetProducts[0].variantId;

    return prisma.$transaction(async (tx) => {
      const order = await tx.productionOrder.create({
        data: {
          productionNo,
          productId: primaryProductId,
          variantId: primaryVariantId,
          targetQuantity: 0,
          completedQty: 0,
          lineSentQty: totalLineQty,
          sentToWashQty: 0,
          washedQty: 0,
          status: 'LINE',
          isStockSynced: false,
          reason: 'Line-First Direct Dispatch',
          notes: payload.notes?.trim() || null,
          productionDate: prodDate,
          targetProducts: serializeTargetProducts(targetProducts),
        },
        include: {
          product: { select: { id: true, name: true, slug: true, images: true } },
          variant: true,
          materialUsages: true,
          cutLogs: true,
          finishLogs: true,
        },
      });

      let resolvedUserName = userName;
      if (!resolvedUserName && userId) {
        const creator = await tx.user.findUnique({ where: { id: userId }, select: { name: true } });
        if (creator?.name) resolvedUserName = creator.name;
      }
      if (!resolvedUserName) resolvedUserName = userRole || 'Sewing Supervisor';

      const breakdown = targetProducts
        .map((tp) => `${tp.sentToLineQty} Pcs of ${tp.productName}`)
        .join(', ');

      const notesSummary = payload.notes?.trim()
        ? `Dispatched directly to Sewing Line: ${breakdown} — Notes: ${payload.notes.trim()}`
        : `Dispatched directly to Sewing Line: ${breakdown}`;

      await tx.batchActivityLog.create({
        data: {
          productionOrderId: order.id,
          stage: 'LINE',
          action: 'SEND_TO_LINE',
          notes: notesSummary,
          timestamp: prodDate,
          userId: userId || null,
          userName: resolvedUserName,
          quantity: totalLineQty,
        },
      });

      return this.getByIdWithLogs(order.id, tx);
    });
  }

  /**
   * End-of-Day Workflow: Send batch to decoupled "WASHING" stage.
   * Records the actual number of sewn garments produced per product and transitions batch status to 'WASHING'.
   */
  async sendToWash(
    id: number,
    payload: {
      sewnQuantity?: number;
      notes?: string;
      date?: string | Date;
      items?: Array<{
        productId: number;
        variantId?: number | null;
        sentQty: number;
      }>;
    },
    userId?: number,
    userRole?: string
  ) {
    const orderId = Number(id);
    if (!orderId || isNaN(orderId)) {
      throw new HttpException(400, 'Valid production order ID is required');
    }

    return prisma.$transaction(async (tx) => {
      const order = await tx.productionOrder.findUnique({
        where: { id: orderId },
        include: { product: true, variant: true },
      });

      if (!order) {
        throw new HttpException(404, 'Production batch not found');
      }

      if (order.status === 'CANCELLED') {
        throw new HttpException(400, 'Cannot send a cancelled batch to wash');
      }

      if (order.status === 'COMPLETED') {
        throw new HttpException(400, 'Batch is already marked as completed and fully processed');
      }

      // Parse target products
      let currentTargetProducts: TargetProductMapping[] = [];
      if (order.targetProducts) {
        try {
          currentTargetProducts = typeof order.targetProducts === 'string'
            ? JSON.parse(order.targetProducts)
            : (order.targetProducts as any);
        } catch {
          currentTargetProducts = [];
        }
      }
      if (!Array.isArray(currentTargetProducts)) currentTargetProducts = [];

      let totalSentQty = 0;

      if (Array.isArray(payload.items) && payload.items.length > 0) {
        for (const item of payload.items) {
          const sQty = Math.floor(Number(item.sentQty));
          if (isNaN(sQty) || sQty <= 0) continue;
          totalSentQty += sQty;

          const pId = Number(item.productId);
          const vId = item.variantId ? Number(item.variantId) : null;

          const existingIndex = currentTargetProducts.findIndex(
            (tp) => Number(tp.productId) === pId && (vId === null || !tp.variantId || Number(tp.variantId) === vId)
          );

          if (existingIndex >= 0) {
            currentTargetProducts[existingIndex].sentToWashQty =
              (Number(currentTargetProducts[existingIndex].sentToWashQty) || 0) + sQty;
          } else {
            currentTargetProducts.push({
              productId: pId,
              variantId: vId,
              plannedQty: sQty,
              sentToWashQty: sQty,
              washedQty: 0,
            });
          }
        }
      }

      // If items was not provided or produced 0, fallback to sewnQuantity
      if (totalSentQty === 0) {
        const sewnQty = Math.floor(Number(payload.sewnQuantity));
        if (isNaN(sewnQty) || sewnQty <= 0) {
          throw new HttpException(400, 'Actual number of sewn garments produced must be greater than zero');
        }
        totalSentQty = sewnQty;

        if (currentTargetProducts.length > 0) {
          currentTargetProducts[0].sentToWashQty =
            (Number(currentTargetProducts[0].sentToWashQty) || 0) + totalSentQty;
        } else if (order.productId) {
          currentTargetProducts.push({
            productId: order.productId,
            variantId: order.variantId || null,
            plannedQty: order.targetQuantity || totalSentQty,
            sentToWashQty: totalSentQty,
            washedQty: 0,
          });
        }
      }

      const updatedSentToWash = (order.sentToWashQty || 0) + totalSentQty;
      const washNotes = payload.notes?.trim()
        ? (order.notes ? `${order.notes} | Sent to wash: ${payload.notes.trim()}` : `Sent to wash: ${payload.notes.trim()}`)
        : order.notes;

      // Collect item breakdown for activity log
      const washDetails: string[] = [];
      if (Array.isArray(payload.items) && payload.items.length > 0) {
        for (const item of payload.items) {
          const sQty = Math.floor(Number(item.sentQty));
          if (sQty > 0) {
            const foundTp = currentTargetProducts.find(
              (tp) => Number(tp.productId) === Number(item.productId) && (!item.variantId || !tp.variantId || Number(tp.variantId) === Number(item.variantId))
            );
            const pName = foundTp?.productName || `Product #${item.productId}`;
            washDetails.push(`${sQty} Pcs of ${pName}`);
          }
        }
      }
      const breakdown = washDetails.length > 0
        ? washDetails.join(', ')
        : `${totalSentQty} Pcs of ${order.product?.name || 'Garments'}`;

      const washLogNotes = payload.notes?.trim()
        ? `Sent to Washing: ${breakdown} — Notes: ${payload.notes.trim()}`
        : `Sent to Washing: ${breakdown}`;

      // Log activity
      await tx.batchActivityLog.create({
        data: {
          productionOrderId: order.id,
          stage: 'WASHING',
          action: 'SEND_TO_WASH',
          quantity: totalSentQty,
          notes: washLogNotes,
          userId: userId || null,
          userName: userRole || 'Operator',
          timestamp: payload.date ? new Date(payload.date) : new Date(),
        },
      });

      const updated = await tx.productionOrder.update({
        where: { id: orderId },
        data: {
          status: 'WASHING',
          sentToWashQty: updatedSentToWash,
          completedQty: Math.max(order.completedQty || 0, updatedSentToWash),
          targetProducts: serializeTargetProducts(currentTargetProducts),
          notes: washNotes,
        },
      });

      return this.getByIdWithLogs(updated.id, tx);
    });
  }

  /**
   * Stage 4: Log Washed Items & Partial Sellable Stock Sync.
   * Immediately increments active sellable Product inventory (stock) by the entered washed amount.
   * Partial Sync Logic:
   * - If washed quantity is less than total sent to wash, updates stock for that amount but keeps status 'WASHING'.
   * - Once remaining balance reaches 0 (total washed >= sent to wash), transitions status to 'COMPLETED'.
   */
  async logWashedItems(
    id: number,
    payload: {
      washedQuantity?: number;
      washDate?: string | Date;
      notes?: string;
      variantId?: number;
      sizeBreakdown?: SizeBreakdownMap | null;
      items?: Array<{
        productId: number;
        variantId?: number | null;
        washedQty: number;
        sizeBreakdown?: SizeBreakdownMap | null;
      }>;
    },
    userId?: number,
    userRole?: string
  ) {
    const orderId = Number(id);
    if (!orderId || isNaN(orderId)) {
      throw new HttpException(400, 'Valid production order ID is required');
    }

    const result = await prisma.$transaction(async (tx) => {
      const order = await tx.productionOrder.findUnique({
        where: { id: orderId },
        include: { product: true, variant: true },
      });

      if (!order) {
        throw new HttpException(404, 'Production batch not found');
      }

      if (order.status !== 'WASHING') {
        throw new HttpException(400, `Batch #${order.productionNo} is currently in '${order.status}' status, not 'WASHING'.`);
      }

      // Parse target products
      let currentTargetProducts: TargetProductMapping[] = [];
      if (order.targetProducts) {
        try {
          currentTargetProducts = typeof order.targetProducts === 'string'
            ? JSON.parse(order.targetProducts)
            : (order.targetProducts as any);
        } catch {
          currentTargetProducts = [];
        }
      }
      if (!Array.isArray(currentTargetProducts)) currentTargetProducts = [];

      // Determine items to log
      let itemsToProcess: Array<{
        productId: number;
        variantId?: number | null;
        washedQty: number;
        sizeBreakdown?: SizeBreakdownMap | null;
      }> = [];

      if (Array.isArray(payload.items) && payload.items.length > 0) {
        itemsToProcess = payload.items
          .map((it) => ({
            productId: Number(it.productId),
            variantId: it.variantId ? Number(it.variantId) : null,
            washedQty: Math.floor(Number(it.washedQty)),
            sizeBreakdown: it.sizeBreakdown || null,
          }))
          .filter((it) => it.washedQty > 0);
      } else {
        const washQty = Math.floor(Number(payload.washedQuantity));
        if (washQty > 0) {
          itemsToProcess = [{
            productId: order.productId,
            variantId: payload.variantId ? Number(payload.variantId) : order.variantId,
            washedQty: washQty,
            sizeBreakdown: payload.sizeBreakdown || null,
          }];
        }
      }

      if (itemsToProcess.length === 0) {
        throw new HttpException(400, 'Washed quantity must be greater than zero');
      }

      let totalWashedThisReq = 0;
      let aggregateSyncedBreakdown: SizeBreakdownMap = {};

      for (const item of itemsToProcess) {
        totalWashedThisReq += item.washedQty;

        // 1. Immediately increment active sellable Product inventory (stock + sizeStockJson)
        let targetVariantId = item.variantId;
        if (!targetVariantId) {
          const firstVariant = await tx.productVariant.findFirst({
            where: { productId: item.productId },
          });
          if (firstVariant) targetVariantId = firstVariant.id;
        }

        const existingIndex = currentTargetProducts.findIndex(
          (tp) => Number(tp.productId) === item.productId &&
            (!item.variantId || !tp.variantId || Number(tp.variantId) === item.variantId)
        );
        const matchedTp = existingIndex >= 0 ? currentTargetProducts[existingIndex] : undefined;
        const itemBreakdown = resolveSyncSizeBreakdown(item.sizeBreakdown, matchedTp, item.washedQty);

        if (targetVariantId) {
          await incrementVariantStockFromProductionTx(tx, targetVariantId, item.washedQty, itemBreakdown);
        }
        aggregateSyncedBreakdown = mergeSyncedSizeBreakdown(aggregateSyncedBreakdown, itemBreakdown);

        // 2. Update targetProducts mapping washedQty & syncedSizeBreakdown (preserving cut sizeBreakdown)
        if (existingIndex >= 0) {
          currentTargetProducts[existingIndex].washedQty =
            (Number(currentTargetProducts[existingIndex].washedQty) || 0) + item.washedQty;
          if (Object.keys(itemBreakdown).length > 0) {
            currentTargetProducts[existingIndex].syncedSizeBreakdown = mergeSyncedSizeBreakdown(
              currentTargetProducts[existingIndex].syncedSizeBreakdown,
              itemBreakdown
            );
          }
        } else {
          currentTargetProducts.push({
            productId: item.productId,
            variantId: item.variantId || null,
            plannedQty: item.washedQty,
            sentToWashQty: item.washedQty,
            washedQty: item.washedQty,
            ...(Object.keys(itemBreakdown).length > 0 ? { syncedSizeBreakdown: itemBreakdown } : {}),
          });
        }
      }

      const totalSent = order.sentToWashQty > 0
        ? order.sentToWashQty
        : (order.targetQuantity > 0 ? order.targetQuantity : order.completedQty);

      const currentWashed = order.washedQty || 0;
      const newWashedTotal = currentWashed + totalWashedThisReq;

      // Determine if fully completed:
      // Must have zero remaining at Cutting, zero remaining on Sewing Line, and zero remaining at Wash
      const totalCutTargetQty = Math.max(
        Number(order.cutQty || 0),
        Number(order.targetQuantity || 0),
        currentTargetProducts.reduce(
          (s, tp) => s + Math.max(Number(tp.cutQty || 0), Number(tp.plannedQty || 0)),
          0
        )
      );
      const totalLineIntake = Number((order as any).lineSentQty || 0);
      const remainingAtCutting = totalCutTargetQty > 0 ? Math.max(0, totalCutTargetQty - totalLineIntake) : 0;
      const remainingAtLine = Math.max(0, totalLineIntake - totalSent);
      const remainingAtWash = Math.max(0, totalSent - newWashedTotal);

      const allIntakeSentToWash =
        remainingAtCutting === 0 &&
        remainingAtLine === 0 &&
        (currentTargetProducts.length === 0 ||
          currentTargetProducts.every((tp) => {
            const cutTarget = Math.max(Number(tp.cutQty || 0), Number(tp.plannedQty || 0));
            const lQty = Number(tp.sentToLineQty ?? tp.lineSentQty ?? 0);
            const wSent = Number(tp.sentToWashQty) || 0;
            return (cutTarget <= 0 || lQty >= cutTarget) && (lQty <= 0 || wSent >= lQty);
          }));

      let isFullyCompleted =
        allIntakeSentToWash &&
        remainingAtWash === 0 &&
        (totalCutTargetQty <= 0 || newWashedTotal >= totalCutTargetQty);

      if (!isFullyCompleted && currentTargetProducts.length > 0 && allIntakeSentToWash) {
        const allDone = currentTargetProducts.every((tp) => {
          const cutTarget = Math.max(Number(tp.cutQty || 0), Number(tp.plannedQty || 0));
          const lineQty = Number(tp.sentToLineQty ?? tp.lineSentQty ?? 0);
          const washQty = Number(tp.sentToWashQty) || 0;
          const targetForTp = Math.max(cutTarget, lineQty, washQty);
          return targetForTp <= 0 || (Number(tp.washedQty) || 0) >= targetForTp;
        });
        if (allDone) isFullyCompleted = true;
      }

      const syncDate = payload.washDate ? new Date(payload.washDate) : new Date();
      const newStatus = isFullyCompleted
        ? 'COMPLETED'
        : remainingAtWash > 0
        ? 'WASHING'
        : remainingAtLine > 0
        ? 'LINE'
        : 'CUTTING';

      // Collect item breakdown for activity log
      const washedDetails: string[] = [];
      for (const item of itemsToProcess) {
        const foundTp = currentTargetProducts.find(
          (tp) => Number(tp.productId) === Number(item.productId) && (!item.variantId || !tp.variantId || Number(tp.variantId) === Number(item.variantId))
        );
        const pName = foundTp?.productName || `Product #${item.productId}`;
        washedDetails.push(`+${item.washedQty} Pcs of ${pName}`);
      }
      const breakdown = washedDetails.length > 0
        ? washedDetails.join(', ')
        : `+${totalWashedThisReq} Pcs of ${order.product?.name || 'Garments'}`;
      const actionName = isFullyCompleted ? 'WASH_COMPLETED' : 'STOCK_SYNC';
      const baseWashNotes = payload.notes?.trim()
        ? `Washed & Synced to Sellable Stock: ${breakdown} (Status: ${newStatus}) — Notes: ${payload.notes.trim()}`
        : `Washed & Synced to Sellable Stock: ${breakdown} (Status: ${newStatus})`;
      const washSyncNotes = appendSizeBreakdownTagToNotes(baseWashNotes, aggregateSyncedBreakdown);

      // Log BatchActivityLog
      await tx.batchActivityLog.create({
        data: {
          productionOrderId: order.id,
          stage: 'WASHING',
          action: actionName,
          quantity: totalWashedThisReq,
          notes: washSyncNotes,
          userId: userId || null,
          userName: userRole || 'Wash Supervisor',
          timestamp: syncDate,
        },
      });

      const updated = await tx.productionOrder.update({
        where: { id: orderId },
        data: {
          washedQty: newWashedTotal,
          completedQty: newWashedTotal,
          status: newStatus,
          targetProducts: serializeTargetProducts(currentTargetProducts),
          isStockSynced: isFullyCompleted,
          stockSyncedAt: isFullyCompleted ? syncDate : order.stockSyncedAt,
          stockSyncedByRole: userRole || 'Wash Supervisor',
        },
      });

      return this.getByIdWithLogs(updated.id, tx);
    });
    emitProductionAndStockEvents(result, true);
    return result;
  }

  /**
   * Fetch all production batches currently in 'WASHING' status
   */
  async getWashBatches(filters: { search?: string; page?: number; limit?: number }) {
    return this.getProductionOrders({
      ...filters,
      status: 'WASHING',
    });
  }

  /**
   * Atomic Cancellation of a Production Order at Any Stage:
   * 1. Reverses consumed raw materials back into warehouse RawMaterialItem stock.
   * 2. Decrements finished goods from ProductVariant stock ONLY IF already synced to inventory.
   * 3. Sets batch status to "CANCELLED", updates finish log sync status, and appends cancellation reason.
   * 4. Retains order history in the ledger for complete accounting audit trail.
   */
  async cancelProductionOrder(id: number, userId?: number, userRole?: string, reason?: string) {
    const orderId = Number(id);
    if (!orderId || isNaN(orderId)) {
      throw new HttpException(400, 'Valid production order ID is required');
    }

    return prisma.$transaction(async (tx) => {
      const order = await tx.productionOrder.findUnique({
        where: { id: orderId },
        include: {
          product: true,
          materialUsages: true,
          finishLogs: true,
        },
      });

      if (!order) {
        throw new HttpException(404, 'Production order not found');
      }

      if (order.status === 'CANCELLED') {
        throw new HttpException(400, `Production batch #${order.productionNo} is already cancelled.`);
      }

      const cancellationDate = new Date();

      // 1. Rollback raw materials stock
      for (const usage of order.materialUsages) {
        if (usage.netConsumedQty > 0) {
          const item = await tx.rawMaterialItem.findUnique({ where: { id: usage.rawMaterialId } });
          if (item) {
            const restoredStock = item.currentStock + usage.netConsumedQty;
            await tx.rawMaterialItem.update({
              where: { id: item.id },
              data: { currentStock: restoredStock },
            });

            await tx.rawMaterialMovement.create({
              data: {
                rawMaterialItemId: item.id,
                movementType: MaterialMovementType.AUDIT_ADJUST,
                quantity: usage.netConsumedQty,
                previousStock: item.currentStock,
                newStock: restoredStock,
                reference: `Cancellation rollback for Production #${order.productionNo}${reason ? ` (${reason})` : ''}`,
                recordedBy: userId || null,
                createdAt: cancellationDate,
              },
            });
          }
        }
      }

      // 2. Decrement completed garments from variant stock ONLY IF already synced
      if (order.isStockSynced && order.completedQty > 0) {
        let targetVariantId = order.variantId;
        if (!targetVariantId) {
          const firstVariant = await tx.productVariant.findFirst({
            where: { productId: order.productId },
          });
          if (firstVariant) targetVariantId = firstVariant.id;
        }

        if (targetVariantId) {
          const variant = await tx.productVariant.findUnique({ where: { id: targetVariantId } });
          if (variant) {
            const updatedStock = Math.max(0, variant.stock - order.completedQty);
            await tx.productVariant.update({
              where: { id: variant.id },
              data: { stock: updatedStock },
            });
          }
        }
      }

      // 3. Mark finishLogs synced to false
      await tx.garmentFinishLog.updateMany({
        where: { productionOrderId: orderId },
        data: { isSyncedToStock: false },
      });

      // 4. Update status to CANCELLED and append cancellation note
      const cancellationNote = `Cancelled on ${cancellationDate.toISOString().slice(0, 10)}${reason ? `: ${reason}` : ''}${userRole ? ` by ${userRole}` : ''}`;
      const newNotes = order.notes ? `${order.notes} | ${cancellationNote}` : cancellationNote;

      const updated = await tx.productionOrder.update({
        where: { id: orderId },
        data: {
          status: 'CANCELLED',
          isStockSynced: false,
          notes: newNotes,
        },
      });

      // Record cancellation activity log in batch timeline
      await tx.batchActivityLog.create({
        data: {
          productionOrderId: orderId,
          stage: 'CANCELLED',
          action: 'BATCH_CANCELLED',
          notes: cancellationNote,
          timestamp: cancellationDate,
          userId: userId || null,
          userName: userRole || 'Admin',
          quantity: 0,
        },
      });

      return this.getByIdWithLogs(updated.id, tx);
    });
  }

  /**
   * Atomic Deletion / Rollback of a Production Order:
   * 1. Reverses material deductions (restores RawMaterial stock).
   * 2. Decrements finished goods stock from ProductVariant ONLY IF already synced to stock.
   * 3. Removes ProductionOrder & usages.
   */
  async deleteProductionOrder(id: number, userId?: number) {
    const orderId = Number(id);
    if (!orderId || isNaN(orderId)) {
      throw new HttpException(400, 'Valid production order ID is required');
    }

    return prisma.$transaction(async (tx) => {
      const order = await tx.productionOrder.findUnique({
        where: { id: orderId },
        include: {
          materialUsages: true,
        },
      });

      if (!order) {
        throw new HttpException(404, 'Production order not found');
      }

      // 1. Rollback raw materials stock
      for (const usage of order.materialUsages) {
        if (usage.netConsumedQty > 0) {
          const item = await tx.rawMaterialItem.findUnique({ where: { id: usage.rawMaterialId } });
          if (item) {
            const restoredStock = item.currentStock + usage.netConsumedQty;
            await tx.rawMaterialItem.update({
              where: { id: item.id },
              data: { currentStock: restoredStock },
            });

            await tx.rawMaterialMovement.create({
              data: {
                rawMaterialItemId: item.id,
                movementType: MaterialMovementType.AUDIT_ADJUST,
                quantity: usage.netConsumedQty,
                previousStock: item.currentStock,
                newStock: restoredStock,
                reference: `Rollback deleted Production #${order.productionNo}`,
                recordedBy: userId || null,
              },
            });
          }
        }
      }

      // 2. Decrement completed garments from variant stock ONLY IF already synced
      if (order.completedQty > 0 && order.isStockSynced) {
        let targetVariantId = order.variantId;
        if (!targetVariantId) {
          const firstVariant = await tx.productVariant.findFirst({
            where: { productId: order.productId },
          });
          if (firstVariant) targetVariantId = firstVariant.id;
        }

        if (targetVariantId) {
          const variant = await tx.productVariant.findUnique({ where: { id: targetVariantId } });
          if (variant) {
            const updatedStock = Math.max(0, variant.stock - order.completedQty);
            await tx.productVariant.update({
              where: { id: variant.id },
              data: { stock: updatedStock },
            });
          }
        }
      }

      // 3. Delete production order (materialUsages will cascade)
      await tx.productionOrder.delete({
        where: { id: orderId },
      });

      return { success: true, message: `Production batch #${order.productionNo} deleted and inventory rolled back.` };
    });
  }

  /**
   * Sewing Line Workflow: Log Daily Sewn Pieces.
   * Records daily pieces sewn on the line per product into targetProducts and order.sewnQty,
   * and creates a dedicated BatchActivityLog entry.
   */
  async logDailySewn(
    id: number,
    payload: {
      sewnQuantity?: number;
      date?: string | Date;
      notes?: string;
      items?: Array<{
        productId: number;
        variantId?: number | null;
        sewnQty: number;
      }>;
    },
    userId?: number,
    userRole?: string
  ) {
    const orderId = Number(id);
    if (!orderId || isNaN(orderId)) {
      throw new HttpException(400, 'Valid production order ID is required');
    }

    return prisma.$transaction(async (tx) => {
      const order = await tx.productionOrder.findUnique({
        where: { id: orderId },
        include: { product: true, variant: true },
      });

      if (!order) {
        throw new HttpException(404, 'Production order not found');
      }

      if (order.status === 'CANCELLED') {
        throw new HttpException(400, 'Cannot log sewn pieces on a cancelled order');
      }

      // Parse target products
      let currentTargetProducts: TargetProductMapping[] = [];
      if (order.targetProducts) {
        try {
          currentTargetProducts = typeof order.targetProducts === 'string'
            ? JSON.parse(order.targetProducts)
            : (order.targetProducts as any);
        } catch {
          currentTargetProducts = [];
        }
      }
      if (!Array.isArray(currentTargetProducts)) currentTargetProducts = [];

      let totalSewnLogged = 0;

      if (Array.isArray(payload.items) && payload.items.length > 0) {
        for (const item of payload.items) {
          const qty = Math.floor(Number(item.sewnQty));
          if (isNaN(qty) || qty <= 0) continue;
          totalSewnLogged += qty;

          const pId = Number(item.productId);
          const vId = item.variantId ? Number(item.variantId) : null;

          const existingIndex = currentTargetProducts.findIndex(
            (tp) => Number(tp.productId) === pId && (vId === null || !tp.variantId || Number(tp.variantId) === vId)
          );

          if (existingIndex >= 0) {
            currentTargetProducts[existingIndex].sewnQty =
              (Number(currentTargetProducts[existingIndex].sewnQty) || 0) + qty;
          } else {
            currentTargetProducts.push({
              productId: pId,
              variantId: vId,
              plannedQty: qty,
              cutQty: qty,
              sewnQty: qty,
              sentToLineQty: qty,
              lineSentQty: qty,
              sentToWashQty: 0,
              washedQty: 0,
            });
          }
        }
      }

      if (totalSewnLogged === 0) {
        const directSewn = Math.floor(Number(payload.sewnQuantity));
        if (isNaN(directSewn) || directSewn <= 0) {
          throw new HttpException(400, 'Sewn quantity must be greater than zero');
        }
        totalSewnLogged = directSewn;

        if (currentTargetProducts.length > 0) {
          currentTargetProducts[0].sewnQty =
            (Number(currentTargetProducts[0].sewnQty) || 0) + totalSewnLogged;
        } else if (order.productId) {
          currentTargetProducts.push({
            productId: order.productId,
            variantId: order.variantId || null,
            plannedQty: order.targetQuantity || totalSewnLogged,
            cutQty: order.cutQty || totalSewnLogged,
            sewnQty: totalSewnLogged,
            sentToLineQty: (order as any).lineSentQty || totalSewnLogged,
            lineSentQty: (order as any).lineSentQty || totalSewnLogged,
            sentToWashQty: 0,
            washedQty: 0,
          });
        }
      }

      const updatedSewnQty = (order.sewnQty || 0) + totalSewnLogged;
      const logDate = payload.date ? new Date(payload.date) : new Date();

      // Collect breakdown for activity log
      const sewnDetails: string[] = [];
      if (Array.isArray(payload.items) && payload.items.length > 0) {
        for (const item of payload.items) {
          const qty = Math.floor(Number(item.sewnQty));
          if (qty > 0) {
            const foundTp = currentTargetProducts.find(
              (tp) => Number(tp.productId) === Number(item.productId) && (!item.variantId || !tp.variantId || Number(tp.variantId) === Number(item.variantId))
            );
            const pName = foundTp?.productName || `Product #${item.productId}`;
            sewnDetails.push(`+${qty} Pcs of ${pName}`);
          }
        }
      }
      const breakdown = sewnDetails.length > 0
        ? sewnDetails.join(', ')
        : `+${totalSewnLogged} Pcs of ${order.product?.name || 'Garments'}`;

      const sewnLogNotes = payload.notes?.trim()
        ? `Logged Daily Sewn: ${breakdown} — Notes: ${payload.notes.trim()}`
        : `Logged Daily Sewn: ${breakdown}`;

      await tx.batchActivityLog.create({
        data: {
          productionOrderId: order.id,
          stage: 'LINE',
          action: 'LOG_SEWN',
          quantity: totalSewnLogged,
          notes: sewnLogNotes,
          userId: userId || null,
          userName: userRole || 'Line Supervisor',
          timestamp: logDate,
        },
      });

      const updated = await tx.productionOrder.update({
        where: { id: orderId },
        data: {
          sewnQty: updatedSewnQty,
          targetProducts: serializeTargetProducts(currentTargetProducts),
        },
      });

      return this.getByIdWithLogs(updated.id, tx);
    });
  }

  /**
   * Sewing Line Stage Rollback / Delete:
   * Resets Line stage progress AND downstream Wash stage progress.
   * Reverts any finished product stock increments added from this order if synced.
   * Resets lineSentQty, sewnQty, sentToWashQty, washedQty to 0, returning pieces back to Cutting stage.
   */
  async rollbackLineStage(id: number, userId?: number, userRole?: string) {
    const orderId = Number(id);
    if (!orderId || isNaN(orderId)) {
      throw new HttpException(400, 'Valid production order ID is required');
    }

    return prisma.$transaction(async (tx) => {
      const order = await tx.productionOrder.findUnique({
        where: { id: orderId },
        include: { product: true, variant: true },
      });

      if (!order) {
        throw new HttpException(404, 'Production order not found');
      }

      // 1. Revert product stock increments if washed goods were synced to inventory
      if (order.washedQty > 0 || (order.isStockSynced && order.completedQty > 0)) {
        let currentTargetProducts: any[] = [];
        if (order.targetProducts) {
          try {
            currentTargetProducts = typeof order.targetProducts === 'string'
              ? JSON.parse(order.targetProducts)
              : (order.targetProducts as any);
          } catch {
            currentTargetProducts = [];
          }
        }

        let totalReverted = 0;
        if (Array.isArray(currentTargetProducts) && currentTargetProducts.length > 0) {
          for (const tp of currentTargetProducts) {
            const wQty = Number(tp.washedQty || 0);
            if (wQty > 0) {
              totalReverted += wQty;
              const vId = tp.variantId || order.variantId;
              if (vId) {
                await decrementVariantStockFromProductionTx(tx, Number(vId), wQty, tp.sizeBreakdown);
              }
            }
          }
        }

        if (totalReverted === 0) {
          const qtyToRevert = order.washedQty > 0 ? order.washedQty : order.completedQty;
          if (qtyToRevert > 0) {
            const vId = order.variantId;
            if (vId) {
              const variant = await tx.productVariant.findUnique({ where: { id: vId } });
              if (variant) {
                await tx.productVariant.update({
                  where: { id: variant.id },
                  data: { stock: Math.max(0, variant.stock - qtyToRevert) },
                });
              }
            }
          }
        }
      }

      // 2. Parse and reset targetProducts
      let currentTargetProducts: any[] = [];
      if (order.targetProducts) {
        try {
          currentTargetProducts = typeof order.targetProducts === 'string'
            ? JSON.parse(order.targetProducts)
            : (order.targetProducts as any);
        } catch {
          currentTargetProducts = [];
        }
      }
      if (Array.isArray(currentTargetProducts)) {
        currentTargetProducts.forEach((tp) => {
          tp.sentToLineQty = 0;
          tp.lineSentQty = 0;
          tp.sewnQty = 0;
          tp.sentToWashQty = 0;
          tp.washedQty = 0;
        });
      }

      // 3. Permanently remove all LINE and WASHING activity log entries for clean history timeline
      await tx.batchActivityLog.deleteMany({
        where: {
          productionOrderId: order.id,
          stage: { in: ['LINE', 'WASHING'] },
        },
      });

      // 4. Update order to CUTTING
      const updated = await tx.productionOrder.update({
        where: { id: orderId },
        data: {
          status: 'CUTTING',
          lineSentQty: 0,
          sewnQty: 0,
          sentToWashQty: 0,
          washedQty: 0,
          completedQty: 0,
          isStockSynced: false,
          stockSyncedAt: null,
          targetProducts: serializeTargetProducts(currentTargetProducts),
        },
      });

      return this.getByIdWithLogs(updated.id, tx);
    });
  }

  /**
   * Wash Stage Rollback / Delete:
   * Resets Wash stage quantities and reverses finished product stock increments added from this wash batch.
   * Resets sentToWashQty on the Line stage so those pieces return cleanly to the Sewing Line remaining balance.
   */
  async rollbackWashStage(id: number, userId?: number, userRole?: string) {
    const orderId = Number(id);
    if (!orderId || isNaN(orderId)) {
      throw new HttpException(400, 'Valid production order ID is required');
    }

    return prisma.$transaction(async (tx) => {
      const order = await tx.productionOrder.findUnique({
        where: { id: orderId },
        include: { product: true, variant: true },
      });

      if (!order) {
        throw new HttpException(404, 'Production order not found');
      }

      // 1. Revert product stock increments for any washed garments
      let currentTargetProducts: any[] = [];
      if (order.targetProducts) {
        try {
          currentTargetProducts = typeof order.targetProducts === 'string'
            ? JSON.parse(order.targetProducts)
            : (order.targetProducts as any);
        } catch {
          currentTargetProducts = [];
        }
      }

      let totalReverted = 0;
      if (Array.isArray(currentTargetProducts) && currentTargetProducts.length > 0) {
        for (const tp of currentTargetProducts) {
          const wQty = Number(tp.washedQty || 0);
          if (wQty > 0) {
            totalReverted += wQty;
            const vId = tp.variantId || order.variantId;
            if (vId) {
              await decrementVariantStockFromProductionTx(tx, Number(vId), wQty, tp.sizeBreakdown);
            }
          }
        }
      }

      if (totalReverted === 0 && order.washedQty > 0) {
        const vId = order.variantId;
        if (vId) {
          const variant = await tx.productVariant.findUnique({ where: { id: vId } });
          if (variant) {
            await tx.productVariant.update({
              where: { id: variant.id },
              data: { stock: Math.max(0, variant.stock - order.washedQty) },
            });
          }
        }
      }

      // 2. Reset wash metrics in targetProducts
      if (Array.isArray(currentTargetProducts)) {
        currentTargetProducts.forEach((tp) => {
          tp.sentToWashQty = 0;
          tp.washedQty = 0;
        });
      }

      // 3. Permanently remove all WASHING activity log entries for clean history timeline
      await tx.batchActivityLog.deleteMany({
        where: {
          productionOrderId: order.id,
          stage: 'WASHING',
        },
      });

      // 4. Update order to LINE status and restore sentToWashQty to 0
      const updated = await tx.productionOrder.update({
        where: { id: orderId },
        data: {
          status: 'LINE',
          sentToWashQty: 0,
          washedQty: 0,
          completedQty: order.sewnQty || 0,
          isStockSynced: false,
          stockSyncedAt: null,
          targetProducts: serializeTargetProducts(currentTargetProducts),
        },
      });

      return this.getByIdWithLogs(updated.id, tx);
    });
  }

  /**
   * Revert a specific stage activity log step and return to the previous state.
   * Rolls back quantities, restores previous stage status, and permanently deletes
   * the activity log entry from the history timeline.
   */
  async revertActivityLog(productionOrderId: number, logId: number, userId?: number, userRole?: string) {
    const orderId = Number(productionOrderId);
    const targetLogId = Number(logId);
    if (!orderId || isNaN(orderId) || !targetLogId || isNaN(targetLogId)) {
      throw new HttpException(400, 'Valid production order ID and log ID are required');
    }

    const result = await prisma.$transaction(async (tx) => {
      const log = await tx.batchActivityLog.findUnique({
        where: { id: targetLogId },
      });

      if (!log || log.productionOrderId !== orderId) {
        throw new HttpException(404, 'Activity log entry not found for this production batch');
      }

      const order = await tx.productionOrder.findUnique({
        where: { id: orderId },
        include: { product: true, variant: true },
      });

      if (!order) {
        throw new HttpException(404, 'Production batch not found');
      }

      let currentTargetProducts: TargetProductMapping[] = [];
      if (order.targetProducts) {
        try {
          currentTargetProducts = typeof order.targetProducts === 'string'
            ? JSON.parse(order.targetProducts)
            : (order.targetProducts as any);
        } catch {
          currentTargetProducts = [];
        }
      }
      if (!Array.isArray(currentTargetProducts)) currentTargetProducts = [];

      const act = (log.action || '').toUpperCase();
      const stg = (log.stage || '').toUpperCase();
      const qty = Number(log.quantity) || 0;
      const isStockRevert =
        act.includes('STOCK') || act.includes('WASHED') || act.includes('WASH_COMPLETED') || act.includes('FINALIZED');

      // 1. Revert Stock Sync / Wash Output / Finalized Stock
      if (isStockRevert) {
        const revertedBreakdown = extractSizeBreakdownFromNotes(log.notes);
        const hasRevertedBd = Object.keys(revertedBreakdown).length > 0;

        if (qty > 0) {
          if (order.variantId) {
            await decrementVariantStockFromProductionTx(
              tx,
              order.variantId,
              qty,
              hasRevertedBd ? revertedBreakdown : null
            );
          } else if (currentTargetProducts.length > 0) {
            let remainingRevert = qty;
            for (const tp of currentTargetProducts) {
              const vId = tp.variantId || order.variantId;
              const wQty = Number(tp.washedQty || tp.completedQty || 0);
              if (vId && wQty > 0 && remainingRevert > 0) {
                const revertThis = Math.min(remainingRevert, wQty);
                await decrementVariantStockFromProductionTx(
                  tx,
                  Number(vId),
                  revertThis,
                  hasRevertedBd ? revertedBreakdown : null
                );
                remainingRevert -= revertThis;
              }
            }
          }
        }

        const newWashedQty = Math.max(0, (order.washedQty || 0) - qty);
        const newCompletedQty = Math.max(0, (order.completedQty || 0) - qty);
        currentTargetProducts.forEach((tp) => {
          tp.washedQty = Math.max(0, (Number(tp.washedQty) || 0) - qty);
          if (hasRevertedBd && tp.syncedSizeBreakdown) {
            tp.syncedSizeBreakdown = subtractSyncedSizeBreakdown(tp.syncedSizeBreakdown, revertedBreakdown);
          }
        });

        await tx.productionOrder.update({
          where: { id: order.id },
          data: {
            washedQty: newWashedQty,
            completedQty: newCompletedQty,
            status: act.includes('FINALIZED') && (order.sentToWashQty || 0) === 0 ? 'FINISHING' : 'WASHING',
            isStockSynced: false,
            stockSyncedAt: null,
            targetProducts: serializeTargetProducts(currentTargetProducts),
          },
        });
      }

      // 2. Revert Send to Wash
      else if (act.includes('SEND_TO_WASH') || (stg === 'WASHING' && act.includes('WASH'))) {
        const newSentToWash = Math.max(0, (order.sentToWashQty || 0) - qty);
        currentTargetProducts.forEach((tp) => {
          tp.sentToWashQty = Math.max(0, (Number(tp.sentToWashQty) || 0) - qty);
        });

        const newStatus = newSentToWash === 0 ? 'LINE' : order.status;

        await tx.productionOrder.update({
          where: { id: order.id },
          data: {
            sentToWashQty: newSentToWash,
            status: newStatus,
            targetProducts: serializeTargetProducts(currentTargetProducts),
          },
        });
      }

      // 3. Revert Daily Sewn
      else if (act.includes('SEWN') || act.includes('LOG_SEWN')) {
        const newSewn = Math.max(0, (order.sewnQty || 0) - qty);
        currentTargetProducts.forEach((tp) => {
          tp.sewnQty = Math.max(0, (Number(tp.sewnQty) || 0) - qty);
        });

        await tx.productionOrder.update({
          where: { id: order.id },
          data: {
            sewnQty: newSewn,
            targetProducts: serializeTargetProducts(currentTargetProducts),
          },
        });
      }

      // 4. Revert Send to Line
      else if (act.includes('SEND_TO_LINE') || (stg === 'LINE' && act.includes('LINE'))) {
        const newLineSent = Math.max(0, ((order as any).lineSentQty || 0) - qty);
        currentTargetProducts.forEach((tp) => {
          tp.sentToLineQty = Math.max(0, (Number(tp.sentToLineQty) || Number(tp.lineSentQty) || 0) - qty);
          tp.lineSentQty = tp.sentToLineQty;
        });

        const newStatus = newLineSent === 0 ? 'CUTTING' : order.status;

        await tx.productionOrder.update({
          where: { id: order.id },
          data: {
            lineSentQty: newLineSent,
            status: newStatus,
            targetProducts: serializeTargetProducts(currentTargetProducts),
          },
        });
      }

      // 5. Permanently delete the corresponding BatchActivityLog entry
      await tx.batchActivityLog.delete({
        where: { id: targetLogId },
      });

      return this.getByIdWithLogs(order.id, tx);
    });
    emitProductionAndStockEvents(result, true);
    return result;
  }

  /**
   * Authoritative Daily Sewn Output Report (Factory Sewing Register).
   * Queries individual `LOG_SEWN` / `SEWN` entries in `batch_activity_logs` within strict
   * Asia/Colombo (+05:30) day boundaries, regardless of the batch's current downstream status
   * (WASHING, FINISHING, COMPLETED, IN STOCK), and computes per-day totals and running cumulative output.
   */
  async getDailySewnLogReport(filters: {
    startDate?: string | Date;
    endDate?: string | Date;
    productId?: number;
    search?: string;
  } = {}) {
    const toColomboYMD = (dt: Date): string =>
      new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Colombo',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      }).format(dt);

    const formatColomboDateTime = (dt: Date): string => {
      const parts = new Intl.DateTimeFormat('en-US', {
        timeZone: 'Asia/Colombo',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        hour12: true,
      }).formatToParts(dt);
      const getPart = (type: Intl.DateTimeFormatPartTypes) =>
        parts.find((p) => p.type === type)?.value || '';
      return `${getPart('year')}-${getPart('month')}-${getPart('day')} ${getPart('hour').padStart(2, '0')}:${getPart('minute').padStart(2, '0')} ${getPart('dayPeriod').toUpperCase() || 'AM'}`;
    };

    const resolveColomboBound = (raw: string | Date | undefined, isEnd: boolean, fallbackYmd: string): Date => {
      if (!raw) {
        return new Date(`${fallbackYmd}T${isEnd ? '23:59:59.999' : '00:00:00.000'}+05:30`);
      }
      if (raw instanceof Date) {
        const ymd = toColomboYMD(raw);
        return new Date(`${ymd}T${isEnd ? '23:59:59.999' : '00:00:00.000'}+05:30`);
      }
      const trimmed = String(raw).trim();
      const ymdMatch = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(trimmed);
      if (ymdMatch) {
        const ymd = `${ymdMatch[1]}-${ymdMatch[2].padStart(2, '0')}-${ymdMatch[3].padStart(2, '0')}`;
        return new Date(`${ymd}T${isEnd ? '23:59:59.999' : '00:00:00.000'}+05:30`);
      }
      const parsed = new Date(trimmed);
      if (!isNaN(parsed.getTime())) {
        const ymd = toColomboYMD(parsed);
        return new Date(`${ymd}T${isEnd ? '23:59:59.999' : '00:00:00.000'}+05:30`);
      }
      return new Date(`${fallbackYmd}T${isEnd ? '23:59:59.999' : '00:00:00.000'}+05:30`);
    };

    const todayYmd = toColomboYMD(new Date());
    const monthStartYmd = `${todayYmd.slice(0, 8)}01`;

    let startBound = resolveColomboBound(filters.startDate, false, monthStartYmd);
    let endBound = resolveColomboBound(filters.endDate, true, todayYmd);

    if (startBound > endBound) {
      const tmp = startBound;
      startBound = new Date(`${toColomboYMD(endBound)}T00:00:00.000+05:30`);
      endBound = new Date(`${toColomboYMD(tmp)}T23:59:59.999+05:30`);
    }

    const parsedProductId =
      filters.productId && !isNaN(Number(filters.productId)) && Number(filters.productId) > 0
        ? Number(filters.productId)
        : undefined;

    const logs = await prisma.batchActivityLog.findMany({
      where: {
        action: { in: ['LOG_SEWN', 'SEWN'] },
        timestamp: { gte: startBound, lte: endBound },
        productionOrder: {
          status: { not: 'CANCELLED' },
          ...(parsedProductId ? { productId: parsedProductId } : {}),
        },
      },
      include: {
        productionOrder: {
          select: {
            id: true,
            productionNo: true,
            status: true,
            productId: true,
            targetProducts: true,
            product: {
              select: {
                id: true,
                name: true,
                images: { take: 1, select: { imageUrl: true } },
                variants: { take: 1, select: { sku: true } },
              },
            },
          },
        },
      },
      orderBy: [{ timestamp: 'asc' }, { id: 'asc' }],
    });

    const searchQ = (filters.search || '').trim().toLowerCase();

    const rawRows = logs
      .map((log) => {
        const order = log.productionOrder;
        const tpList = parseTargetProducts(order?.targetProducts);
        const tpNames = Array.from(new Set(tpList.map((t: any) => t?.productName).filter(Boolean)));
        const garmentName =
          order?.product?.name ||
          (tpNames.length > 0 ? tpNames.join(', ') : `Product #${order?.productId || ''}`);
        const sku = order?.product?.variants?.[0]?.sku || tpList[0]?.sku || '';
        const image = order?.product?.images?.[0]?.imageUrl || null;
        const sewnDate = toColomboYMD(log.timestamp);
        const sewnDateTime = formatColomboDateTime(log.timestamp);
        const qty = Math.max(0, Math.round((Number(log.quantity) || 0) * 100) / 100);

        return {
          id: log.id,
          productionOrderId: log.productionOrderId,
          cuttingNo: order?.productionNo || `#${log.productionOrderId}`,
          productionNo: order?.productionNo || `#${log.productionOrderId}`,
          batchStatus: order?.status || 'LINE',
          productId: order?.productId || 0,
          garmentName,
          productName: garmentName,
          sku,
          image,
          operatorName: log.userName || 'Sewing Supervisor',
          quantity: qty,
          sewnQty: qty,
          sewnDate,
          sewnDateTime,
          timestamp: log.timestamp.toISOString(),
          notes: log.notes || '',
          dayTotalQty: 0,
          cumulativeTotalQty: 0,
        };
      })
      .filter((r) => {
        if (r.quantity <= 0) return false;
        if (!searchQ) return true;
        return (
          r.cuttingNo.toLowerCase().includes(searchQ) ||
          r.garmentName.toLowerCase().includes(searchQ) ||
          r.sku.toLowerCase().includes(searchQ) ||
          r.operatorName.toLowerCase().includes(searchQ) ||
          r.notes.toLowerCase().includes(searchQ)
        );
      });

    // Compute per-day totals and running cumulative output in chronological order
    const dayTotalsMap = new Map<string, number>();
    for (const r of rawRows) {
      dayTotalsMap.set(r.sewnDate, (dayTotalsMap.get(r.sewnDate) || 0) + r.quantity);
    }

    const dayCumulativeMap = new Map<string, number>();
    let runningCumulative = 0;
    const sortedDays = Array.from(dayTotalsMap.keys()).sort();
    for (const day of sortedDays) {
      runningCumulative += dayTotalsMap.get(day) || 0;
      dayCumulativeMap.set(day, runningCumulative);
    }

    const styleMap = new Map<
      number,
      { productId: number; garmentName: string; sku: string; totalSewnQty: number; entryCount: number }
    >();
    const uniqueBatches = new Set<number>();

    for (const r of rawRows) {
      r.dayTotalQty = dayTotalsMap.get(r.sewnDate) || r.quantity;
      r.cumulativeTotalQty = dayCumulativeMap.get(r.sewnDate) || r.quantity;
      uniqueBatches.add(r.productionOrderId);

      const existingStyle = styleMap.get(r.productId);
      if (existingStyle) {
        existingStyle.totalSewnQty += r.quantity;
        existingStyle.entryCount += 1;
      } else {
        styleMap.set(r.productId, {
          productId: r.productId,
          garmentName: r.garmentName,
          sku: r.sku,
          totalSewnQty: r.quantity,
          entryCount: 1,
        });
      }
    }

    const styleBreakdown = Array.from(styleMap.values()).sort(
      (a, b) => b.totalSewnQty - a.totalSewnQty
    );

    // Return newest-first for interactive UI tables (PDF/CSV can sort ASC for register order)
    const itemsDesc = [...rawRows].sort((a, b) => {
      const ta = new Date(a.timestamp).getTime();
      const tb = new Date(b.timestamp).getTime();
      if (tb !== ta) return tb - ta;
      return b.id - a.id;
    });

    return {
      items: itemsDesc,
      summary: {
        totalSewnQty: runningCumulative,
        totalEntries: rawRows.length,
        activeDaysCount: sortedDays.length,
        uniqueStylesCount: styleBreakdown.length,
        uniqueBatchesCount: uniqueBatches.size,
        styleBreakdown,
        startDate: toColomboYMD(startBound),
        endDate: toColomboYMD(endBound),
      },
    };
  }
}

export default new ProductionService();
