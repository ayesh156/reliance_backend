import type { Request, Response, NextFunction } from 'express';
import { PaymentService } from '../services/payment.service.ts';
import { sendSuccess } from '../utils/response.ts';

export class PaymentController {
  /**
   * DELETE /payments/:id
   * Handles voiding of payment with full balance rollback
   */
  static async deletePayment(req: Request, res: Response, next: NextFunction) {
    try {
      const rawId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
      const paymentId = Number(rawId);
      const purchaseId = req.query.purchaseId ? Number(req.query.purchaseId) : undefined;
      const type = req.query.type as 'customer' | 'supplier' | undefined;

      const result = await PaymentService.deletePayment(paymentId, { type, purchaseId });
      return sendSuccess(res, result);
    } catch (err) {
      next(err);
    }
  }

  /**
   * PUT /payments/:id
   * Handles editing amount, date, reference, or method with delta balance sync and mandatory audit note
   */
  static async editPayment(req: Request, res: Response, next: NextFunction) {
    try {
      const rawId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
      const paymentId = Number(rawId);
      const { amount, paymentDate, reference, method, notes, purchaseId, type, chequeDate, chequeStatus, chequeDescription, targetOrderId } = req.body;

      const result = await PaymentService.editPayment(paymentId, {
        amount: amount !== undefined ? Number(amount) : undefined,
        paymentDate,
        reference,
        method,
        notes,
        purchaseId: purchaseId ? Number(purchaseId) : undefined,
        type,
        chequeDate,
        chequeStatus,
        chequeDescription,
        targetOrderId: targetOrderId !== undefined && targetOrderId !== null && targetOrderId !== '' ? Number(targetOrderId) : undefined,
      });

      return sendSuccess(res, result);
    } catch (err) {
      next(err);
    }
  }

  /**
   * DELETE /payments/customer/:id
   */
  static async deleteCustomerPayment(req: Request, res: Response, next: NextFunction) {
    try {
      const rawId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
      const paymentId = Number(rawId);
      const result = await PaymentService.deletePayment(paymentId, { type: 'customer' });
      return sendSuccess(res, result);
    } catch (err) {
      next(err);
    }
  }

  /**
   * PUT /payments/customer/:id
   */
  static async editCustomerPayment(req: Request, res: Response, next: NextFunction) {
    try {
      const rawId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
      const paymentId = Number(rawId);
      const { amount, paymentDate, reference, method, notes, chequeDate, chequeStatus, chequeDescription, targetOrderId } = req.body;

      const result = await PaymentService.editPayment(paymentId, {
        amount: amount !== undefined ? Number(amount) : undefined,
        paymentDate,
        reference,
        method,
        notes,
        type: 'customer',
        chequeDate,
        chequeStatus,
        chequeDescription,
        targetOrderId: targetOrderId !== undefined && targetOrderId !== null && targetOrderId !== '' ? Number(targetOrderId) : undefined,
      });

      return sendSuccess(res, result);
    } catch (err) {
      next(err);
    }
  }

  /**
   * DELETE /payments/supplier/:purchaseId/:paymentId
   */
  static async deleteSupplierPayment(req: Request, res: Response, next: NextFunction) {
    try {
      const purchaseId = Number(Array.isArray(req.params.purchaseId) ? req.params.purchaseId[0] : req.params.purchaseId);
      const paymentId = Number(Array.isArray(req.params.paymentId) ? req.params.paymentId[0] : req.params.paymentId);
      const result = await PaymentService.deletePayment(paymentId, { type: 'supplier', purchaseId });
      return sendSuccess(res, result);
    } catch (err) {
      next(err);
    }
  }

  /**
   * PUT /payments/supplier/:purchaseId/:paymentId
   */
  static async editSupplierPayment(req: Request, res: Response, next: NextFunction) {
    try {
      const purchaseId = Number(Array.isArray(req.params.purchaseId) ? req.params.purchaseId[0] : req.params.purchaseId);
      const paymentId = Number(Array.isArray(req.params.paymentId) ? req.params.paymentId[0] : req.params.paymentId);
      const { amount, paymentDate, reference, method, notes } = req.body;

      const result = await PaymentService.editPayment(paymentId, {
        amount: Number(amount),
        paymentDate,
        reference,
        method,
        notes,
        purchaseId,
        type: 'supplier',
      });

      return sendSuccess(res, result);
    } catch (err) {
      next(err);
    }
  }

  /**
   * POST /payments/:id/cancel-replace
   * POST /payments/customer/:id/cancel-replace
   * Cancels a bounced/cancelled cheque and optionally issues a replacement cheque atomically.
   */
  static async cancelAndReplacePayment(req: Request, res: Response, next: NextFunction) {
    try {
      const rawId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
      const paymentId = Number(rawId);
      const { action, replacement, reason, orderId } = req.body;

      const result = await PaymentService.cancelAndReplaceCustomerCheque(paymentId, {
        orderId: orderId ? Number(orderId) : undefined,
        action: action || (replacement ? 'REPLACE' : 'CANCEL'),
        replacement,
        reason,
      });

      return sendSuccess(res, result);
    } catch (err) {
      next(err);
    }
  }

  /**
   * POST /payments/reconcile-matured
   * Manual trigger or webhook to reconcile all matured post-dated cheques.
   */
  static async reconcileMaturedCheques(req: Request, res: Response, next: NextFunction) {
    try {
      const customerId = req.query.customerId ? Number(req.query.customerId) : undefined;
      const orderId = req.query.orderId ? Number(req.query.orderId) : undefined;
      const result = await PaymentService.reconcileMaturedCheques({ customerId, orderId });
      return sendSuccess(res, {
        success: true,
        message: 'Matured post-dated cheques reconciled successfully.',
        ...result,
      });
    } catch (err) {
      next(err);
    }
  }

  /**
   * GET /payments/cheques
   * Lists all customer cheques with rich filtering & summary KPIs.
   */
  static async getCustomerCheques(req: Request, res: Response, next: NextFunction) {
    try {
      const search = typeof req.query.search === 'string' ? req.query.search : undefined;
      const description = typeof req.query.description === 'string' ? req.query.description : undefined;
      const status = typeof req.query.status === 'string' ? req.query.status : undefined;
      const rawDateField = typeof req.query.dateField === 'string' ? req.query.dateField.toLowerCase() : 'chequedate';
      const dateField: 'chequeDate' | 'createdAt' =
        rawDateField === 'createdat' || rawDateField === 'received' ? 'createdAt' : 'chequeDate';
      const startDate = typeof req.query.startDate === 'string' ? req.query.startDate : undefined;
      const endDate = typeof req.query.endDate === 'string' ? req.query.endDate : undefined;
      const customerId = req.query.customerId ? Number(req.query.customerId) : undefined;

      const result = await PaymentService.getCustomerCheques({
        search,
        description,
        status,
        dateField,
        startDate,
        endDate,
        customerId: customerId && !isNaN(customerId) ? customerId : undefined,
      });

      return sendSuccess(res, result);
    } catch (err) {
      next(err);
    }
  }

  /**
   * PATCH /payments/cheques/:id/status
   * Atomically updates cheque status (PENDING | CLEARED | BOUNCED) & description,
   * adjusting invoice paidAmount and customer outstandingBalance on return/restore.
   */
  static async updateChequeStatus(req: Request, res: Response, next: NextFunction) {
    try {
      const rawId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
      const paymentId = Number(rawId);
      const { chequeStatus, chequeDescription, paymentIds } = req.body;

      const result = await PaymentService.updateChequeStatus(paymentId, {
        chequeStatus,
        chequeDescription,
        paymentIds: Array.isArray(paymentIds) ? paymentIds : undefined,
      });

      return sendSuccess(res, result);
    } catch (err) {
      next(err);
    }
  }

  /**
   * PATCH /payments/cheques/:id/description
   * Updates only the chequeDescription text field on a cheque payment.
   */
  static async updateChequeDescription(req: Request, res: Response, next: NextFunction) {
    try {
      const rawId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
      const paymentId = Number(rawId);
      const { chequeDescription, paymentIds } = req.body;

      const result = await PaymentService.updateChequeDescription(
        paymentId,
        String(chequeDescription ?? ''),
        Array.isArray(paymentIds) ? paymentIds : undefined
      );
      return sendSuccess(res, result);
    } catch (err) {
      next(err);
    }
  }
}

