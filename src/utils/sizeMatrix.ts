/**
 * Shared Size-Wise Inventory, Even-Step Size Range, Per-Size Dynamic Pricing,
 * and Pack/Set Distribution Engine (Backend).
 */

export interface SizeStockEntry {
  size: string;                   // e.g. "28", "30", "32", "34", "36", "38", "40"
  stock: number;                  // non-negative integer stock for this specific size
  wholesalePrice?: number | null; // optional per-size wholesale price override (null/undefined = inherit variant wholesalePrice)
  retailPrice?: number | null;    // optional per-size retail price override (null/undefined = inherit variant retailPrice)
  costPrice?: number | null;      // optional per-size cost price override (null/undefined = inherit variant costPrice)
}

export type SizeBreakdownMap = Record<string, number>;

export interface VariantPriceContext {
  wholesalePrice: number;
  retailPrice: number;
  costPrice?: number;
}

export interface PackBreakdownResult {
  breakdown: SizeBreakdownMap;
  totalQty: number;
  cappedSizes: string[];
}

/**
 * Expands a size label into an ordered list of individual sizes.
 * - Numeric hyphenated ranges ("28-40", "28 - 36"): expands strictly by step (default 2).
 * - Comma-separated values ("38, 40, 44" or "S, M, L, XL"): trims and returns each non-empty token.
 * - Single numeric/text size ("32" or "XL"): returns ["32"] or ["XL"].
 */
export function expandSizeRange(sizeLabel?: string | null, step = 2): string[] {
  const raw = String(sizeLabel ?? '').trim();
  if (!raw) return [];

  const safeStep = Number.isFinite(step) && step >= 1 ? Math.floor(step) : 2;

  // Match numeric range like "28-40" or "28 - 36"
  const rangeMatch = raw.match(/^(\d+)\s*[-–—]\s*(\d+)$/);
  if (rangeMatch) {
    const start = parseInt(rangeMatch[1], 10);
    const end = parseInt(rangeMatch[2], 10);
    if (Number.isFinite(start) && Number.isFinite(end) && end >= start && (end - start) <= 200) {
      const sizes: string[] = [];
      for (let s = start; s <= end; s += safeStep) {
        sizes.push(String(s));
      }
      return sizes;
    }
  }

  // Match comma-separated sizes like "28, 30, 32" or "S, M, L, XL"
  if (raw.includes(',')) {
    return raw
      .split(',')
      .map((part) => part.trim())
      .filter(Boolean);
  }

  return [raw];
}

/**
 * Sorts size strings naturally (numeric sizes ascending first, then alpha sizes).
 */
export function sortSizeLabels(sizes: string[]): string[] {
  const alphaOrder: Record<string, number> = {
    XS: 1, S: 2, M: 3, L: 4, XL: 5, XXL: 6, '2XL': 6, '3XL': 7, '4XL': 8, '5XL': 9,
  };
  return [...sizes].sort((a, b) => {
    const na = Number(a);
    const nb = Number(b);
    if (Number.isFinite(na) && Number.isFinite(nb)) return na - nb;
    if (Number.isFinite(na)) return -1;
    if (Number.isFinite(nb)) return 1;
    const oa = alphaOrder[a.toUpperCase()];
    const ob = alphaOrder[b.toUpperCase()];
    if (oa !== undefined && ob !== undefined) return oa - ob;
    return a.localeCompare(b);
  });
}

/**
 * Safely parses `ProductVariant.sizeStockJson` into normalized `SizeStockEntry[]`.
 * Returns `[]` for null/empty/invalid JSON.
 */
export function parseSizeStockJson(raw?: string | null): SizeStockEntry[] {
  if (!raw || typeof raw !== 'string') return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const normalized: SizeStockEntry[] = [];
    const seen = new Set<string>();
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue;
      const size = String(item.size ?? '').trim();
      if (!size || seen.has(size)) continue;
      seen.add(size);
      const stockNum = Math.max(0, Math.floor(Number(item.stock) || 0));
      const sanitizePrice = (v: unknown): number | null => {
        if (v === null || v === undefined || v === '') return null;
        const n = Number(v);
        return Number.isFinite(n) && n > 0 ? n : null;
      };
      normalized.push({
        size,
        stock: stockNum,
        wholesalePrice: sanitizePrice(item.wholesalePrice),
        retailPrice: sanitizePrice(item.retailPrice),
        costPrice: sanitizePrice(item.costPrice),
      });
    }
    return normalized;
  } catch {
    return [];
  }
}

/**
 * Serializes `SizeStockEntry[]` cleanly, or returns `null` if empty.
 */
export function serializeSizeStockJson(entries: SizeStockEntry[]): string | null {
  if (!Array.isArray(entries) || entries.length === 0) return null;
  const cleaned = entries
    .map((e) => ({
      size: String(e.size ?? '').trim(),
      stock: Math.max(0, Math.floor(Number(e.stock) || 0)),
      wholesalePrice: e.wholesalePrice && Number(e.wholesalePrice) > 0 ? Number(e.wholesalePrice) : null,
      retailPrice: e.retailPrice && Number(e.retailPrice) > 0 ? Number(e.retailPrice) : null,
      costPrice: e.costPrice && Number(e.costPrice) > 0 ? Number(e.costPrice) : null,
    }))
    .filter((e) => e.size.length > 0);
  return cleaned.length > 0 ? JSON.stringify(cleaned) : null;
}

/**
 * Safely parses `sizeBreakdownJson` into a normalized `{ [size]: positiveInt }` map.
 */
export function parseSizeBreakdownJson(raw?: string | SizeBreakdownMap | null): SizeBreakdownMap {
  if (!raw) return {};
  try {
    const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: SizeBreakdownMap = {};
    for (const [k, v] of Object.entries(parsed)) {
      const size = String(k).trim();
      const qty = Math.floor(Number(v) || 0);
      if (size && qty > 0) {
        out[size] = qty;
      }
    }
    return out;
  } catch {
    return {};
  }
}

/**
 * Serializes a `SizeBreakdownMap` (keeping only positive integer quantities), or returns `null` if empty.
 */
export function serializeSizeBreakdownJson(map?: SizeBreakdownMap | null): string | null {
  if (!map || typeof map !== 'object') return null;
  const cleaned: SizeBreakdownMap = {};
  for (const size of sortSizeLabels(Object.keys(map))) {
    const qty = Math.floor(Number(map[size]) || 0);
    if (size.trim() && qty > 0) {
      cleaned[size.trim()] = qty;
    }
  }
  return Object.keys(cleaned).length > 0 ? JSON.stringify(cleaned) : null;
}

/**
 * Computes total stock across all `SizeStockEntry` items.
 */
export function sumSizeStocks(entries: SizeStockEntry[]): number {
  return entries.reduce((sum, e) => sum + Math.max(0, Math.floor(Number(e.stock) || 0)), 0);
}

/**
 * Computes total quantity across a `SizeBreakdownMap`.
 */
export function sumSizeBreakdown(map?: SizeBreakdownMap | null): number {
  if (!map) return 0;
  return Object.values(map).reduce((sum, q) => sum + Math.max(0, Math.floor(Number(q) || 0)), 0);
}

/**
 * Resolves the effective unit price for a specific size entry and tier,
 * falling back to the variant's base price when no override (> 0) is set.
 */
export function resolveEffectiveSizePrice(
  entry: SizeStockEntry | undefined,
  variant: VariantPriceContext,
  tier: 'WHOLESALE' | 'RETAIL'
): number {
  if (tier === 'WHOLESALE') {
    if (entry?.wholesalePrice && Number(entry.wholesalePrice) > 0) {
      return Number(entry.wholesalePrice);
    }
    return Number(variant.wholesalePrice) || 0;
  }
  if (entry?.retailPrice && Number(entry.retailPrice) > 0) {
    return Number(entry.retailPrice);
  }
  return Number(variant.retailPrice) || 0;
}

/**
 * Returns the min/max price range across all sizes of a variant for the given tier.
 */
export function getVariantPriceRange(
  entries: SizeStockEntry[],
  variant: VariantPriceContext,
  tier: 'WHOLESALE' | 'RETAIL'
): { min: number; max: number; hasCustomPrices: boolean } {
  const basePrice = tier === 'WHOLESALE' ? Number(variant.wholesalePrice) || 0 : Number(variant.retailPrice) || 0;
  if (!entries.length) {
    return { min: basePrice, max: basePrice, hasCustomPrices: false };
  }
  const prices = entries.map((e) => resolveEffectiveSizePrice(e, variant, tier));
  const min = Math.min(...prices);
  const max = Math.max(...prices);
  const hasCustomPrices = entries.some((e) =>
    tier === 'WHOLESALE'
      ? e.wholesalePrice !== null && e.wholesalePrice !== undefined && Number(e.wholesalePrice) > 0
      : e.retailPrice !== null && e.retailPrice !== undefined && Number(e.retailPrice) > 0
  );
  return { min, max, hasCustomPrices };
}

/**
 * Builds a uniform pack breakdown (e.g. Full Set = 5/size, Half Set = 3/size).
 * Caps each size at `entry.stock` when `!isReturnMode`; never caps when `isReturnMode === true`.
 */
export function buildPackBreakdown(
  entries: SizeStockEntry[],
  perSizeQty: number,
  isReturnMode = false
): PackBreakdownResult {
  const qty = Math.max(0, Math.floor(Number(perSizeQty) || 0));
  const breakdown: SizeBreakdownMap = {};
  const cappedSizes: string[] = [];

  for (const entry of entries) {
    if (qty <= 0) continue;
    if (!isReturnMode && qty > entry.stock) {
      if (entry.stock > 0) {
        breakdown[entry.size] = entry.stock;
      }
      cappedSizes.push(entry.size);
    } else {
      breakdown[entry.size] = qty;
    }
  }

  return {
    breakdown,
    totalQty: sumSizeBreakdown(breakdown),
    cappedSizes,
  };
}

/**
 * Evenly distributes a target total quantity across sizes (e.g. 25 across 5 sizes -> 5 each).
 * When `!isReturnMode`, respects per-size `entry.stock` caps and redistributes remainder if possible.
 */
export function distributeTotalAcrossSizes(
  entries: SizeStockEntry[],
  targetTotal: number,
  isReturnMode = false
): PackBreakdownResult {
  const total = Math.max(0, Math.floor(Number(targetTotal) || 0));
  const breakdown: SizeBreakdownMap = {};
  const cappedSizes: string[] = [];
  if (total === 0 || entries.length === 0) {
    return { breakdown, totalQty: 0, cappedSizes };
  }

  const n = entries.length;
  const baseEach = Math.floor(total / n);
  let remainder = total % n;

  // Initial even pass
  for (const entry of entries) {
    let desired = baseEach + (remainder > 0 ? 1 : 0);
    if (remainder > 0) remainder--;
    if (!isReturnMode && desired > entry.stock) {
      desired = entry.stock;
      cappedSizes.push(entry.size);
    }
    if (desired > 0) {
      breakdown[entry.size] = desired;
    }
  }

  // If some sizes were capped and we still have unallocated units, fill remaining capacity
  let allocated = sumSizeBreakdown(breakdown);
  if (!isReturnMode && allocated < total) {
    let remainingToPlace = total - allocated;
    for (const entry of entries) {
      if (remainingToPlace <= 0) break;
      const current = breakdown[entry.size] || 0;
      const spare = Math.max(0, entry.stock - current);
      if (spare > 0) {
        const add = Math.min(spare, remainingToPlace);
        breakdown[entry.size] = current + add;
        remainingToPlace -= add;
      }
    }
  }

  allocated = sumSizeBreakdown(breakdown);
  return {
    breakdown,
    totalQty: allocated,
    cappedSizes: Array.from(new Set(cappedSizes)),
  };
}

/**
 * Formats a SizeBreakdownMap as a compact string: "28:5, 30:5, 32:5, 34:5, 36:5".
 */
export function formatSizeBreakdownCompact(map?: SizeBreakdownMap | null, parensStyle = false): string {
  if (!map) return '';
  const keys = sortSizeLabels(Object.keys(map)).filter((k) => (map[k] || 0) > 0);
  if (keys.length === 0) return '';
  return keys
    .map((k) => (parensStyle ? `${k}(${map[k]})` : `${k}:${map[k]}`))
    .join(', ');
}

/**
 * Deducts a breakdown (or a plain total quantity if breakdown is empty) from `SizeStockEntry[]`.
 * Throws an Error with a descriptive message if `!isReturnMode` and requested qty exceeds size stock.
 */
export function applySizeStockDeduction(
  entries: SizeStockEntry[],
  quantity: number,
  breakdownMap?: SizeBreakdownMap | null
): SizeStockEntry[] {
  if (entries.length === 0) return entries;
  const next = entries.map((e) => ({ ...e }));
  const bySize = new Map(next.map((e) => [e.size, e]));
  const breakdownKeys = breakdownMap ? Object.keys(breakdownMap).filter((k) => (breakdownMap[k] || 0) > 0) : [];

  if (breakdownKeys.length > 0) {
    for (const size of breakdownKeys) {
      const req = Math.floor(Number(breakdownMap![size]) || 0);
      if (req <= 0) continue;
      const target = bySize.get(size);
      if (!target) {
        throw new Error(`Size ${size} is not configured on this variant.`);
      }
      if (target.stock < req) {
        throw new Error(`Insufficient stock for Size ${size} (Available: ${target.stock}, Requested: ${req})`);
      }
      target.stock -= req;
    }
    return next;
  }

  // Fallback when a quick sale has no explicit sizeBreakdown: deduct from highest-stock sizes first
  let remaining = Math.max(0, Math.floor(Number(quantity) || 0));
  const totalAvail = sumSizeStocks(next);
  if (remaining > totalAvail) {
    throw new Error(`Insufficient total size stock (Available: ${totalAvail}, Requested: ${remaining})`);
  }

  const ordered = [...next].sort((a, b) => b.stock - a.stock);
  for (const entry of ordered) {
    if (remaining <= 0) break;
    if (entry.stock <= 0) continue;
    const take = Math.min(entry.stock, remaining);
    entry.stock -= take;
    remaining -= take;
  }

  return next;
}

/**
 * Restores a breakdown (or a plain total quantity if breakdown is empty) back into `SizeStockEntry[]`.
 */
export function applySizeStockRestoration(
  entries: SizeStockEntry[],
  quantity: number,
  breakdownMap?: SizeBreakdownMap | null
): SizeStockEntry[] {
  if (entries.length === 0) return entries;
  const next = entries.map((e) => ({ ...e }));
  const bySize = new Map(next.map((e) => [e.size, e]));
  const breakdownKeys = breakdownMap ? Object.keys(breakdownMap).filter((k) => (breakdownMap[k] || 0) > 0) : [];

  if (breakdownKeys.length > 0) {
    for (const size of breakdownKeys) {
      const add = Math.floor(Number(breakdownMap![size]) || 0);
      if (add <= 0) continue;
      const target = bySize.get(size);
      if (target) {
        target.stock += add;
      } else {
        next.push({ size, stock: add, wholesalePrice: null, retailPrice: null, costPrice: null });
      }
    }
    return next;
  }

  // Fallback: evenly restore quantity across configured sizes
  let remaining = Math.max(0, Math.floor(Number(quantity) || 0));
  if (remaining === 0) return next;
  const base = Math.floor(remaining / next.length);
  let rem = remaining % next.length;
  for (const entry of next) {
    const add = base + (rem > 0 ? 1 : 0);
    if (rem > 0) rem--;
    entry.stock += add;
  }
  return next;
}

/**
 * Computes remaining unsynced per-size quantities:
 * `remaining[sz] = Math.max(0, (cut[sz] || 0) - (synced[sz] || 0))`.
 */
export function computeRemainingSizeBreakdown(
  cutBreakdown?: SizeBreakdownMap | null,
  syncedBreakdown?: SizeBreakdownMap | null
): SizeBreakdownMap {
  const cut = parseSizeBreakdownJson(cutBreakdown);
  const synced = parseSizeBreakdownJson(syncedBreakdown);
  const out: SizeBreakdownMap = {};
  for (const sz of sortSizeLabels(Object.keys(cut))) {
    const rem = Math.max(0, (cut[sz] || 0) - (synced[sz] || 0));
    if (rem > 0) {
      out[sz] = rem;
    }
  }
  return out;
}

/**
 * Proportionally distributes `targetQty` across `remainingSizes` using
 * largest-remainder integer rounding so the resulting sum equals `targetQty` exactly.
 */
export function distributeProportionalSizes(
  remainingSizes: SizeBreakdownMap,
  targetQty: number
): SizeBreakdownMap {
  const totalTarget = Math.max(0, Math.floor(Number(targetQty) || 0));
  const keys = sortSizeLabels(Object.keys(remainingSizes)).filter((k) => (remainingSizes[k] || 0) > 0);
  if (totalTarget === 0 || keys.length === 0) return {};

  const totalRemaining = keys.reduce((s, k) => s + (remainingSizes[k] || 0), 0);
  if (totalRemaining <= 0) return {};

  const exactShares = keys.map((sz) => {
    const exact = (totalTarget * (remainingSizes[sz] || 0)) / totalRemaining;
    const floored = Math.floor(exact);
    return { sz, floored, remainder: exact - floored };
  });

  const allocated = exactShares.reduce((s, x) => s + x.floored, 0);
  let leftover = totalTarget - allocated;

  // Largest-remainder pass (tie-break by natural size order)
  const byRemainder = [...exactShares].sort((a, b) => b.remainder - a.remainder);
  for (let i = 0; i < byRemainder.length && leftover > 0; i++) {
    byRemainder[i].floored += 1;
    leftover -= 1;
  }

  const out: SizeBreakdownMap = {};
  for (const item of exactShares) {
    if (item.floored > 0) {
      out[item.sz] = item.floored;
    }
  }
  return out;
}

/**
 * Computes the General / Unsized bulk stock on a ProductVariant:
 * `unsizedStock = Math.max(0, Math.round(Number(totalStock || 0)) - sumSizeStocks(entries))`.
 */
export function getUnsizedStock(totalStock: number, entries: SizeStockEntry[]): number {
  return Math.max(0, Math.round(Number(totalStock || 0)) - sumSizeStocks(entries));
}

/**
 * Merges incoming size-tracked stock into `existingEntries` WITHOUT ever auto-distributing
 * existing unsized bulk stock into fake per-size numbers.
 * Preserves all existing per-size price overrides (`wholesalePrice`, `retailPrice`, `costPrice`).
 */
export function mergeIncomingSizeStock(
  existingEntries: SizeStockEntry[],
  incomingBreakdown: SizeBreakdownMap,
  sizeLabel?: string | null,
  sizeStep = 2
): SizeStockEntry[] {
  const cleanedIncoming = parseSizeBreakdownJson(incomingBreakdown);
  const incomingKeys = Object.keys(cleanedIncoming);
  if (incomingKeys.length === 0) {
    return existingEntries.map((e) => ({ ...e }));
  }

  let next: SizeStockEntry[];
  if (existingEntries.length > 0) {
    next = existingEntries.map((e) => ({ ...e }));
  } else {
    const baseSizes = expandSizeRange(sizeLabel, sizeStep);
    const allInitSizes = sortSizeLabels(Array.from(new Set([...baseSizes, ...incomingKeys])));
    next = allInitSizes.map((sz) => ({
      size: sz,
      stock: 0,
      wholesalePrice: null,
      retailPrice: null,
      costPrice: null,
    }));
  }

  const bySize = new Map(next.map((e) => [e.size, e]));
  for (const sz of incomingKeys) {
    const add = cleanedIncoming[sz] || 0;
    if (add <= 0) continue;
    const target = bySize.get(sz);
    if (target) {
      target.stock += add;
    } else {
      const created: SizeStockEntry = {
        size: sz,
        stock: add,
        wholesalePrice: null,
        retailPrice: null,
        costPrice: null,
      };
      next.push(created);
      bySize.set(sz, created);
    }
  }

  const orderedSizes = sortSizeLabels(next.map((e) => e.size));
  return orderedSizes.map((sz) => bySize.get(sz)!);
}

/**
 * Atomic hybrid stock deduction for POS / Invoice sales.
 * - With `requestedBreakdown`: deducts from each matching size first, then draws overflow from `unsizedStock`.
 * - Without `requestedBreakdown`: deducts from `unsizedStock` first so size-tracked counts stay intact,
 *   and only draws from `existingEntries` (largest stock first) if `unsizedStock` reaches 0.
 */
export function deductHybridSizeStock(
  totalStock: number,
  existingEntries: SizeStockEntry[],
  requestedBreakdown: SizeBreakdownMap | null | undefined,
  requestedTotalQty: number
): {
  updatedEntries: SizeStockEntry[];
  remainingUnsizedStock: number;
  newTotalStock: number;
} {
  const next = existingEntries.map((e) => ({ ...e }));
  let remainingUnsizedStock = getUnsizedStock(totalStock, next);
  const bySize = new Map(next.map((e) => [e.size, e]));

  const breakdownMap = parseSizeBreakdownJson(requestedBreakdown);
  const breakdownKeys = Object.keys(breakdownMap).filter((k) => (breakdownMap[k] || 0) > 0);

  if (breakdownKeys.length > 0) {
    for (const size of breakdownKeys) {
      const qty = Math.floor(Number(breakdownMap[size]) || 0);
      if (qty <= 0) continue;
      const target = bySize.get(size);
      const entryStock = target ? target.stock : 0;
      const fromSize = Math.min(entryStock, qty);
      const overflow = qty - fromSize;

      if (overflow > remainingUnsizedStock) {
        throw new Error(
          `Insufficient stock for Size ${size} (Sized: ${entryStock}, General/Unsized: ${remainingUnsizedStock}, Requested: ${qty})`
        );
      }

      if (target) {
        target.stock -= fromSize;
      }
      remainingUnsizedStock -= overflow;
    }

    return {
      updatedEntries: next,
      remainingUnsizedStock,
      newTotalStock: sumSizeStocks(next) + remainingUnsizedStock,
    };
  }

  // Plain quick sale without size breakdown: draw from unsizedStock first
  const qtyToDeduct = Math.max(0, Math.floor(Number(requestedTotalQty) || 0));
  const fromUnsized = Math.min(remainingUnsizedStock, qtyToDeduct);
  remainingUnsizedStock -= fromUnsized;
  let remainder = qtyToDeduct - fromUnsized;

  if (remainder > 0) {
    const totalSizedAvail = sumSizeStocks(next);
    if (remainder > totalSizedAvail) {
      throw new Error(
        `Insufficient stock (Available: ${totalSizedAvail + fromUnsized}, Requested: ${qtyToDeduct})`
      );
    }
    const ordered = [...next].sort((a, b) => b.stock - a.stock);
    for (const entry of ordered) {
      if (remainder <= 0) break;
      if (entry.stock <= 0) continue;
      const take = Math.min(entry.stock, remainder);
      entry.stock -= take;
      remainder -= take;
    }
  }

  return {
    updatedEntries: next,
    remainingUnsizedStock,
    newTotalStock: sumSizeStocks(next) + remainingUnsizedStock,
  };
}
