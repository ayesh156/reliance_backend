import { Router } from 'express';
import * as reportController from '../controllers/report.controller.ts';
import { verifyToken, requireRole } from '../middleware/auth.middleware.ts';

const router = Router();

/**
 * Enterprise Reports & Analytics Endpoints
 * Protected by JWT authentication and role authorization (ADMIN, STAFF, CASHIER, REP)
 */
// Consolidated Master Audit Endpoints (Must precede /:module parameter)
router.get(
  '/consolidated/data',
  verifyToken,
  requireRole('ADMIN', 'STAFF', 'CASHIER'),
  reportController.getConsolidatedReportData
);

router.get(
  '/consolidated/pdf',
  verifyToken,
  requireRole('ADMIN', 'STAFF', 'CASHIER'),
  reportController.downloadConsolidatedReportPdf
);

// Dedicated Financial Audit & Operational Revenue Summary Endpoints
router.get(
  '/financial-audit/data',
  verifyToken,
  requireRole('ADMIN', 'STAFF', 'CASHIER'),
  reportController.getFinancialAuditData
);

router.get(
  '/financial-audit/pdf',
  verifyToken,
  requireRole('ADMIN', 'STAFF', 'CASHIER'),
  reportController.downloadFinancialAuditPdf
);

// Product-Wise Shop Quantity Distribution Report Endpoint (Must precede /:module parameter)
router.get(
  '/product-shops',
  verifyToken,
  requireRole('ADMIN', 'STAFF', 'CASHIER', 'REP'),
  reportController.getProductShopDistributionReport
);

router.get(
  '/:module/data',
  verifyToken,
  requireRole('ADMIN', 'STAFF', 'CASHIER', 'REP'),
  reportController.getReportData
);

router.get(
  '/:module/pdf',
  verifyToken,
  requireRole('ADMIN', 'STAFF', 'CASHIER', 'REP'),
  reportController.downloadReportPdf
);

export default router;
