import { categoryIdSchema } from '../schemas/product.schema.ts';

/**
 * Validate Sri Lankan National Identity Card (NIC) numbers.
 * Supports:
 * - Old format: 9 digits followed by 'V' or 'X' (e.g., 901234567V)
 * - New format: 12 digits (e.g., 199012345678)
 */
export const isValidSriLankanNIC = (nic: string): boolean => {
  const clean = nic.trim().toUpperCase();
  const oldNicRegex = /^[0-9]{9}[VX]$/;
  const newNicRegex = /^[0-9]{12}$/;
  return oldNicRegex.test(clean) || newNicRegex.test(clean);
};


export const isValidSriLankanPhone = (phone: string): boolean => {
  const clean = phone.replace(/[\s-]/g, '');
  // Matches 0XXXXXXXXX (10 digits) or +94XXXXXXXXX (12 characters with +94)
  const phoneRegex = /^(?:0|(\+94))[1-9][0-9]{8}$/;
  return phoneRegex.test(clean);
};

/**
 * Rounds any numeric value cleanly to 2 decimal places using Number.EPSILON
 * to eliminate IEEE 754 floating-point precision artifacts (e.g. 0.4000000000000057 -> 0.4).
 * Normalizes NaN, non-finite values, and -0 to 0.
 */
export const round2 = (value: unknown): number => {
  const num = Number(value);
  if (!Number.isFinite(num)) return 0;
  const rounded = Math.round((num + Number.EPSILON) * 100) / 100;
  return Object.is(rounded, -0) ? 0 : rounded;
};

/**
 * Formats any numeric value strictly to 2 decimal places as a string
 * (e.g. 0.4000000000000057 -> "0.40", 20 -> "20.00") for API error messages and logs.
 */
export const formatQty2 = (value: unknown): string => {
  return round2(value).toFixed(2);
};

/**
 * Backend Database Protection: Sanitize Numeric Financial & Inventory Values
 * සෘණ අගයන් සහ NaN මඟින් Database දෝෂ ඇතිවීම වළක්වයි
 */
export const sanitizeSafePrice = (val: any): number => {
  const num = Number(val);
  return isNaN(num) || num < 0 ? 0 : Math.round(num * 100) / 100;
};

export const sanitizeSafeStock = (val: any): number => {
  if (val === undefined || val === null || val === '') return 0;
  const num = parseInt(String(val), 10);
  return isNaN(num) || num < 0 ? 0 : num;
};

/**
 * Server-side Product Payload Hardening
 */
export const validateProductPayload = (
  name: any,
  categoryId: any
): { isValid: boolean; message?: string } => {
  if (typeof name !== 'string' || !name.trim()) {
    return { isValid: false, message: 'Product title is required and cannot be blank' };
  }
  if (name.trim().length < 2 || name.trim().length > 200) {
    return { isValid: false, message: 'Product title must be between 2 and 200 characters' };
  }
  const parsedCat = categoryIdSchema.safeParse(categoryId);
  if (!parsedCat.success) {
    return { isValid: false, message: 'A valid positive integer categoryId is required' };
  }
  return { isValid: true };
};

/**
 * Sanitize multi-value variant strings (colors and sizes)
 * Handles comma-separated values, removes dangerous characters, trims, deduplicates, and limits length.
 */
export const sanitizeMultiValue = (val?: any): string | null => {
  if (!val || typeof val !== 'string') return null;
  const tokens = val
    .split(',')
    .map((s) => s.trim().replace(/[<>"/\\{}]/g, ''))
    .filter(Boolean);
  const unique = Array.from(new Set(tokens));
  if (unique.length === 0) return null;
  return unique.join(', ').slice(0, 190);
};
