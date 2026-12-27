import type { Request, Response, NextFunction } from 'express';
import { customerService } from '../services/customer.service.ts';
import { sendSuccess, sendCreated } from '../utils/response.ts';
import { CustomerType } from '@prisma/client';
import { createCustomerSchema } from '../schemas/customer.schema.ts';
import { CustomerCreditService } from '../services/customerCredit.service.ts';

/**
 * Handle listing customers with sanitized query keyword and validated customer type
 */
export const getCustomers = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const userRole = String((req as any).user?.role || '').toUpperCase();
    const rawQuery = typeof req.query.query === 'string' ? req.query.query.trim().slice(0, 100) : undefined;
    let rawType = typeof req.query.type === 'string' ? req.query.type.toUpperCase() : undefined;
    // RBAC Rule: Master data (Customers, Products, Supplier Shops) has global read access
    // across ADMIN, STAFF, and REP roles regardless of creator or account type.

    const type = (rawType && Object.values(CustomerType).includes(rawType as CustomerType))
      ? (rawType as CustomerType)
      : undefined;

    const customers = await customerService.getCustomers(rawQuery, type);
    sendSuccess(res, customers);
  } catch (err) {
    next(err);
  }
};

/**
 * Handle retrieving single customer profile details with positive integer ID check
 */
export const getCustomerById = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const rawId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
    const id = parseInt(String(rawId), 10);
    if (!id || isNaN(id) || id <= 0) {
      return res.status(400).json({ error: 'Valid positive integer customer ID is required' });
    }
    const customer = await customerService.getCustomerById(id);
    if (!customer) {
      return res.status(404).json({ error: 'Customer not found' });
    }

    sendSuccess(res, customer);
  } catch (err) {
    next(err);
  }
};

/**
 * Handle creation of a new customer account with payload sanitization and opening balance support.
 * Allows Sales Representatives (REP) to register wholesale accounts with legacy/opening ledger balances.
 */
export const createCustomer = async (req: Request, res: Response, next: NextFunction) => {
  try {
    if (!req.body || typeof req.body !== 'object') {
      return res.status(400).json({ error: 'Invalid request body' });
    }

    const userRole = String((req as any).user?.role || '').toUpperCase();
    const userId = (req as any).user?.id ? Number((req as any).user?.id) : undefined;
    const { id: _forbiddenId, ...safePayload } = req.body;

    // Explicitly parse and preserve opening / old due balance for both Admins and Sales Representatives
    if (req.body.outstandingBalance !== undefined && req.body.outstandingBalance !== '') {
      safePayload.outstandingBalance = Number(req.body.outstandingBalance) || 0;
    }

    // Sales Representatives strictly manage wholesale shop partners and auto-link repId
    if (userRole === 'REP') {
      safePayload.type = CustomerType.WHOLESALE;
      if (userId && !safePayload.repId) {
        safePayload.repId = userId;
      }
    }

    const parsedCustomer = createCustomerSchema.safeParse(safePayload);
    if (!parsedCustomer.success) {
      return res.status(400).json({ error: parsedCustomer.error.issues[0]?.message || 'Invalid customer data' });
    }
    const customer = await customerService.createCustomer({
      ...safePayload,
      ...parsedCustomer.data,
    });
    sendCreated(res, customer);
  } catch (err) {
    next(err);
  }
};

/**
 * Handle updating an existing customer record with strict ID check
 */
export const updateCustomer = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const rawId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
    const id = parseInt(String(rawId), 10);
    if (!id || isNaN(id) || id <= 0) {
      return res.status(400).json({ error: 'Valid positive integer customer ID is required' });
    }

    if (!req.body || typeof req.body !== 'object') {
      return res.status(400).json({ error: 'Invalid request payload' });
    }

    const userRole = String((req as any).user?.role || '').toUpperCase();
    if (userRole === 'REP') {
      const existing = await customerService.getCustomerById(id);
      if (!existing) {
        return res.status(404).json({ error: 'Customer not found' });
      }
    }

    const { id: _forbiddenId, createdAt: _forbiddenCreated, ...safeUpdateData } = req.body;
    if (req.body.outstandingBalance !== undefined) {
      safeUpdateData.outstandingBalance = Number(req.body.outstandingBalance) || 0;
    }

    if (userRole === 'REP') {
      safeUpdateData.type = CustomerType.WHOLESALE;
    }

    const updated = await customerService.updateCustomer(id, safeUpdateData);
    sendSuccess(res, updated);
  } catch (err) {
    next(err);
  }
};

/**
 * Handle safe deletion of customer record with strict ID validation
 * ⭐ Handles soft deletion/archiving gracefully when orders or debt ledgers exist
 */
export const deleteCustomer = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const userRole = String((req as any).user?.role || '').toUpperCase();
    if (userRole === 'REP') {
      return res.status(403).json({ error: 'Forbidden: Representatives are not permitted to delete customer records.' });
    }

    const rawId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
    const id = parseInt(String(rawId), 10);
    if (!id || isNaN(id) || id <= 0) {
      return res.status(400).json({ error: 'Valid positive integer customer ID is required' });
    }
    const result = await customerService.deleteCustomer(id);
    sendSuccess(res, result || { success: true, message: 'Customer record deleted or archived successfully' });
  } catch (err) {
    next(err);
  }
};

/**
 * Handle on-demand reconciliation of customer balances against active invoice ledgers
 */
export const reconcileCustomerBalances = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const customerId = req.body?.customerId ? Number(req.body.customerId) : undefined;
    const result = await customerService.reconcileCustomerBalances(customerId);
    sendSuccess(res, result);
  } catch (err) {
    next(err);
  }
};
/**
 * GET /api/customers/:id/receipts
 * Retrieve all customer payment receipts with order details
 */
export const getCustomerReceipts = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const rawId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
    const customerId = parseInt(String(rawId), 10);
    if (!customerId || isNaN(customerId) || customerId <= 0) {
      return res.status(400).json({ error: 'Valid positive customer ID is required' });
    }
    const { startDate, endDate, search } = req.query;
    const receipts = await CustomerCreditService.getCustomerReceipts(customerId, {
      startDate: startDate ? String(startDate) : undefined,
      endDate: endDate ? String(endDate) : undefined,
      search: search ? String(search) : undefined,
    });
    sendSuccess(res, receipts);
  } catch (err) {
    next(err);
  }
};

/**
 * GET /api/customers/receipts/:receiptId
 * Retrieve single customer payment receipt by ID
 */
export const getCustomerReceiptById = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const rawId = Array.isArray(req.params.receiptId) ? req.params.receiptId[0] : req.params.receiptId;
    const receiptId = parseInt(String(rawId), 10);
    if (!receiptId || isNaN(receiptId) || receiptId <= 0) {
      return res.status(400).json({ error: 'Valid positive receipt ID is required' });
    }
    const receipt = await CustomerCreditService.getReceiptById(receiptId);
    if (!receipt) {
      return res.status(404).json({ error: 'Customer receipt not found' });
    }
    sendSuccess(res, receipt);
  } catch (err) {
    next(err);
  }
};

/**
 * GET /api/customers/:id/statement
 * Retrieve customer profile and non-cancelled orders with order payments for 80mm statement
 */
export const getCustomerStatement = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const rawId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
    const customerId = parseInt(String(rawId), 10);
    if (!customerId || isNaN(customerId) || customerId <= 0) {
      return res.status(400).json({ error: 'Valid positive customer ID is required' });
    }
    const statement = await CustomerCreditService.getCustomerStatement(customerId);
    sendSuccess(res, statement);
  } catch (err) {
    next(err);
  }
};

/**
 * GET /api/customers/monthly-summary
 * Town-grouped monthly sales & reconciled outstanding summary (Town ASC, Shop ASC)
 */
export const getTownGroupedMonthlySummary = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const month = req.query.month ? Number(req.query.month) : undefined;
    const year = req.query.year ? Number(req.query.year) : undefined;
    const withOutstandingOnly = String(req.query.withOutstandingOnly || 'false').toLowerCase() === 'true';
    const search = typeof req.query.search === 'string' ? req.query.search.trim().slice(0, 100) : undefined;
    const rawType = typeof req.query.type === 'string' ? req.query.type.toUpperCase() : undefined;
    const type = (rawType && Object.values(CustomerType).includes(rawType as CustomerType))
      ? (rawType as CustomerType)
      : undefined;

    const data = await customerService.getTownGroupedMonthlySummary({
      month,
      year,
      withOutstandingOnly,
      search,
      type,
    });
    sendSuccess(res, data);
  } catch (err) {
    next(err);
  }
};

/**
 * GET /api/customers/:id/monthly-ledger
 * Detailed shop invoices & return/credit records for the Slide-Over Side Drawer
 */
export const getCustomerMonthlyLedger = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const rawId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
    const customerId = parseInt(String(rawId), 10);
    if (!customerId || isNaN(customerId) || customerId <= 0) {
      return res.status(400).json({ error: 'Valid positive customer ID is required' });
    }
    const month = req.query.month ? Number(req.query.month) : undefined;
    const year = req.query.year ? Number(req.query.year) : undefined;
    const ledger = await customerService.getCustomerMonthlyLedger(customerId, { month, year });
    sendSuccess(res, ledger);
  } catch (err) {
    next(err);
  }
};

/**
 * GET /api/customers/:id/pd-statement
 * Retrieve 3-column Customer Account & Post-Dated (PD) Cheque Statement data
 */
export const getCustomerPdStatement = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const rawId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
    const customerId = parseInt(String(rawId), 10);
    if (!customerId || isNaN(customerId) || customerId <= 0) {
      return res.status(400).json({ error: 'Valid positive customer ID is required' });
    }
    const startDate = typeof req.query.startDate === 'string' ? req.query.startDate.trim() : undefined;
    const endDate = typeof req.query.endDate === 'string' ? req.query.endDate.trim() : undefined;
    const pdStatement = await customerService.getCustomerPdStatement(customerId, { startDate, endDate });
    sendSuccess(res, pdStatement);
  } catch (err) {
    next(err);
  }
};
