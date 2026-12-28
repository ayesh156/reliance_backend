import type { Request, Response } from 'express';
import { reportService, resolveDateFilter, formatColomboYMD, type ReportModule } from '../services/report.service.ts';
import { ReportPdfService } from '../services/report-pdf.service.ts';
import { auditService } from '../services/audit.service.ts';
import { HttpException } from '../middleware/error.middleware.ts';

const VALID_MODULES: ReportModule[] = [
  'sales',
  'returns',
  'inventory',
  'product-shops',
  'products',
  'materials',
  'production',
  'suppliers',
  'audit',
  'cheques',
  'expenses',
  'customers',
  'monthly_invoices',
];

/**
 * Controller handling report data extraction and streamed PDF generation
 */
export async function getReportData(req: Request, res: Response): Promise<void> {
  const rawParam = Array.isArray(req.params.module) ? req.params.module[0] : req.params.module;
  const moduleParam = String(rawParam || '').toLowerCase() as ReportModule;

  if (!VALID_MODULES.includes(moduleParam)) {
    throw new HttpException(400, `Invalid report module '${moduleParam}'. Valid modules: ${VALID_MODULES.join(', ')}`);
  }

  const userRole = String(req.user?.role || '').toUpperCase();
  if (userRole === 'REP' && moduleParam !== 'sales' && moduleParam !== 'customers' && moduleParam !== 'monthly_invoices') {
    throw new HttpException(403, 'Forbidden: Representatives are restricted to viewing sales and customer reports.');
  }

  if (moduleParam === 'customers') {
    const queryRepId = req.query.repId || req.query.repUserId || req.query.userId;
    const cleanRepId =
      queryRepId && queryRepId !== 'all' && !isNaN(Number(queryRepId)) && Number(queryRepId) > 0
        ? Number(queryRepId)
        : undefined;
    const report = await reportService.getCustomersReport({
      search: req.query.search ? String(req.query.search) : undefined,
      customerType: req.query.customerType ? String(req.query.customerType) : undefined,
      dueStatus: req.query.dueStatus ? String(req.query.dueStatus) : undefined,
      repId: cleanRepId,
      sortBy: req.query.sortBy ? String(req.query.sortBy) : undefined,
    });
    res.status(200).json({
      success: true,
      data: report,
    });
    return;
  }

  if (moduleParam === 'product-shops') {
    await getProductShopDistributionReport(req, res);
    return;
  }

  if (moduleParam === 'monthly_invoices') {
    const queryRepId = req.query.repUserId || req.query.userId;
    const cleanRepId = queryRepId && queryRepId !== 'all' && !isNaN(Number(queryRepId)) && Number(queryRepId) > 0
      ? Number(queryRepId)
      : undefined;
    const effectiveRepUserId = userRole === 'REP' ? Number(req.user?.userId) : cleanRepId;
    const queryCustomerId = req.query.customerId && req.query.customerId !== 'all' && !isNaN(Number(req.query.customerId))
      ? Number(req.query.customerId)
      : undefined;

    const report = await reportService.getMonthlyInvoicesReport({
      month: req.query.month ? Number(req.query.month) : undefined,
      year: req.query.year ? Number(req.query.year) : undefined,
      town: req.query.town ? String(req.query.town) : undefined,
      customerId: queryCustomerId,
      repUserId: effectiveRepUserId,
    });
    res.status(200).json({
      success: true,
      data: report,
    });
    return;
  }

  const dateFilter = resolveDateFilter({
    preset: req.query.preset as string,
    startDate: (req.query.startDate || req.query.from) as string,
    endDate: (req.query.endDate || req.query.to) as string,
    from: req.query.from as string,
    to: req.query.to as string,
  });

  const queryRepId = req.query.repUserId || req.query.userId;
  const cleanRepId = queryRepId && !isNaN(Number(queryRepId)) && Number(queryRepId) > 0 ? Number(queryRepId) : undefined;
  const effectiveRepUserId = userRole === 'REP' ? Number(req.user?.userId) : cleanRepId;
  const queryCategoryId = req.query.categoryId && req.query.categoryId !== 'all' ? Number(req.query.categoryId) : undefined;
  const querySubCategoryId = req.query.subCategoryId && req.query.subCategoryId !== 'all' ? Number(req.query.subCategoryId) : undefined;
  const queryStage = req.query.stage ? String(req.query.stage) : undefined;
  const queryViewMode = (req.query.viewMode || req.query.mode) ? String(req.query.viewMode || req.query.mode) : undefined;
  const querySize = req.query.size && String(req.query.size).toUpperCase() !== 'ALL' ? String(req.query.size).trim() : undefined;
  const rawProdId = req.query.productId ? String(req.query.productId).trim() : '';
  const queryProductId =
    rawProdId && rawProdId.toUpperCase() !== 'ALL' && !isNaN(Number(rawProdId)) && Number(rawProdId) > 0
      ? Number(rawProdId)
      : undefined;
  const queryDescription = req.query.description ? String(req.query.description) : undefined;
  const querySearch = req.query.search ? String(req.query.search) : undefined;
  const rawCustomerId = req.query.customerId ? String(req.query.customerId).trim() : '';
  const queryCustomerId =
    rawCustomerId && rawCustomerId.toUpperCase() !== 'ALL' && !isNaN(Number(rawCustomerId)) && Number(rawCustomerId) > 0
      ? Number(rawCustomerId)
      : undefined;
  const report = await reportService.getReportData(moduleParam, dateFilter, effectiveRepUserId, queryCategoryId, querySubCategoryId, queryStage, queryViewMode, queryProductId, querySize, queryDescription, querySearch, queryCustomerId);

  res.status(200).json({
    success: true,
    data: report,
  });
}

/**
 * Builds a descriptive, conflict-free production PDF filename reflecting
 * the active stage filter, viewMode, and date range.
 */
function buildBackendProductionFilename(
  stageFilter?: string,
  viewMode?: string,
  startDate?: Date,
  endDate?: Date
): string {
  const normStage = String(stageFilter || 'ALL STAGES').toUpperCase();
  const stageSlugMap: Record<string, string> = {
    'ALL': 'full-report',
    'ALL STAGES': 'full-report',
    'CUTTING': 'cutting',
    'SEWING LINE': 'sewing-line',
    'SEWING': 'sewing-line',
    'LINE': 'sewing-line',
    'SEWING_SEWN': 'sewn-output',
    'SEWING_WASH_READY': 'wash-ready',
    'WASHING': 'washing',
    'WASH': 'washing',
    'FINISHING / PACKING': 'finishing-packing',
    'FINISHING': 'finishing-packing',
    'PACKING': 'finishing-packing',
    'IN STOCK / COMPLETED': 'completed-stock',
    'COMPLETED': 'completed-stock',
    'IN STOCK': 'completed-stock',
  };
  const stageSlug = stageSlugMap[normStage] || normStage.toLowerCase().replace(/[^a-z0-9]+/g, '-');
  const normView = String(viewMode || 'all').toLowerCase() === 'active' ? 'current' : 'all';
  const isUnfilteredAll = stageSlug === 'full-report' && normView === 'all';
  const viewPart = isUnfilteredAll ? '' : `-${normView}`;
  const startYmd = startDate ? formatColomboYMD(startDate) : formatColomboYMD(new Date());
  const endYmd = endDate ? formatColomboYMD(endDate) : startYmd;
  return `reliance-production-${stageSlug}${viewPart}-${startYmd}-to-${endYmd}.pdf`;
}

/**
 * Controller handling streamed PDF report export
 */
export async function downloadReportPdf(req: Request, res: Response): Promise<void> {
  const rawParam = Array.isArray(req.params.module) ? req.params.module[0] : req.params.module;
  const moduleParam = String(rawParam || '').toLowerCase() as ReportModule;

  if (!VALID_MODULES.includes(moduleParam)) {
    throw new HttpException(400, `Invalid report module '${moduleParam}'. Valid modules: ${VALID_MODULES.join(', ')}`);
  }

  const userRole = String(req.user?.role || '').toUpperCase();
  if (userRole === 'REP' && moduleParam !== 'sales' && moduleParam !== 'customers' && moduleParam !== 'monthly_invoices') {
    throw new HttpException(403, 'Forbidden: Representatives are restricted to downloading sales and customer reports.');
  }

  if (moduleParam === 'customers') {
    const queryRepId = req.query.repId || req.query.repUserId || req.query.userId;
    const cleanRepId =
      queryRepId && queryRepId !== 'all' && !isNaN(Number(queryRepId)) && Number(queryRepId) > 0
        ? Number(queryRepId)
        : undefined;
    const report = await reportService.getCustomersReport({
      search: req.query.search ? String(req.query.search) : undefined,
      customerType: req.query.customerType ? String(req.query.customerType) : undefined,
      dueStatus: req.query.dueStatus ? String(req.query.dueStatus) : undefined,
      repId: cleanRepId,
      sortBy: req.query.sortBy ? String(req.query.sortBy) : undefined,
    });
    const pdfDoc = ReportPdfService.generate('customers', report, req.user);
    const dateTag = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Colombo' });
    const filename = `reliance-customers-due-report-${dateTag}.pdf`;

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');

    pdfDoc.pipe(res);
    pdfDoc.end();
    return;
  }

  if (moduleParam === 'product-shops') {
    await getProductShopDistributionReport(req, res);
    return;
  }

  if (moduleParam === 'monthly_invoices') {
    const queryRepId = req.query.repUserId || req.query.userId;
    const cleanRepId = queryRepId && queryRepId !== 'all' && !isNaN(Number(queryRepId)) && Number(queryRepId) > 0
      ? Number(queryRepId)
      : undefined;
    const effectiveRepUserId = userRole === 'REP' ? Number(req.user?.userId) : cleanRepId;
    const queryCustomerId = req.query.customerId && req.query.customerId !== 'all' && !isNaN(Number(req.query.customerId))
      ? Number(req.query.customerId)
      : undefined;

    const report = await reportService.getMonthlyInvoicesReport({
      month: req.query.month ? Number(req.query.month) : undefined,
      year: req.query.year ? Number(req.query.year) : undefined,
      town: req.query.town ? String(req.query.town) : undefined,
      customerId: queryCustomerId,
      repUserId: effectiveRepUserId,
    });
    const pdfDoc = ReportPdfService.generate('monthly_invoices', report, req.user);
    const dateTag = report.dateFilter?.startDateYmd || formatColomboYMD(new Date());
    const filename = `reliance-monthly-invoices-report-${dateTag}.pdf`;

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');

    pdfDoc.pipe(res);
    pdfDoc.end();
    return;
  }

  const dateFilter = resolveDateFilter({
    preset: req.query.preset as string,
    startDate: (req.query.startDate || req.query.from) as string,
    endDate: (req.query.endDate || req.query.to) as string,
    from: req.query.from as string,
    to: req.query.to as string,
  });

  const queryRepId = req.query.repUserId || req.query.userId;
  const cleanRepId = queryRepId && !isNaN(Number(queryRepId)) && Number(queryRepId) > 0 ? Number(queryRepId) : undefined;
  const effectiveRepUserId = userRole === 'REP' ? Number(req.user?.userId) : cleanRepId;
  const queryCategoryId = req.query.categoryId && req.query.categoryId !== 'all' ? Number(req.query.categoryId) : undefined;
  const querySubCategoryId = req.query.subCategoryId && req.query.subCategoryId !== 'all' ? Number(req.query.subCategoryId) : undefined;
  const queryStage = req.query.stage ? String(req.query.stage) : undefined;
  const queryViewMode = (req.query.viewMode || req.query.mode) ? String(req.query.viewMode || req.query.mode) : undefined;
  const querySize = req.query.size && String(req.query.size).toUpperCase() !== 'ALL' ? String(req.query.size).trim() : undefined;
  const rawProdId = req.query.productId ? String(req.query.productId).trim() : '';
  const queryProductId =
    rawProdId && rawProdId.toUpperCase() !== 'ALL' && !isNaN(Number(rawProdId)) && Number(rawProdId) > 0
      ? Number(rawProdId)
      : undefined;
  const queryDescription = req.query.description ? String(req.query.description) : undefined;
  const querySearch = req.query.search ? String(req.query.search) : undefined;
  const rawCustomerId = req.query.customerId ? String(req.query.customerId).trim() : '';
  const queryCustomerId =
    rawCustomerId && rawCustomerId.toUpperCase() !== 'ALL' && !isNaN(Number(rawCustomerId)) && Number(rawCustomerId) > 0
      ? Number(rawCustomerId)
      : undefined;
  const report = await reportService.getReportData(moduleParam, dateFilter, effectiveRepUserId, queryCategoryId, querySubCategoryId, queryStage, queryViewMode, queryProductId, querySize, queryDescription, querySearch, queryCustomerId);
  const pdfDoc = ReportPdfService.generate(moduleParam, report, req.user, queryStage);

  const dateTag = formatColomboYMD(dateFilter.startDate);
  const selectedCustSlug =
    moduleParam === 'cheques' && (report as any)?.selectedCustomer?.name
      ? `-${String((report as any).selectedCustomer.name).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40)}`
      : '';
  const filename =
    moduleParam === 'production'
      ? buildBackendProductionFilename(queryStage, queryViewMode, dateFilter.startDate, dateFilter.endDate)
      : moduleParam === 'cheques'
      ? `reliance-cheque-ledger${selectedCustSlug}-${dateTag}.pdf`
      : `reliance-${moduleParam}-report-${dateTag}.pdf`;

  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');

  pdfDoc.pipe(res);
  pdfDoc.end();
}

/**
 * Controller handling Consolidated Master Audit data extraction
 */
export async function getConsolidatedReportData(req: Request, res: Response): Promise<void> {
  const dateFilter = resolveDateFilter({
    preset: req.query.preset as string,
    startDate: (req.query.startDate || req.query.from) as string,
    endDate: (req.query.endDate || req.query.to) as string,
    from: req.query.from as string,
    to: req.query.to as string,
  });

  const report = await reportService.getConsolidatedReportData(dateFilter);

  res.status(200).json({
    success: true,
    data: report,
  });
}

/**
 * Controller handling streamed Consolidated Master Audit PDF report export
 */
export async function downloadConsolidatedReportPdf(req: Request, res: Response): Promise<void> {
  const dateFilter = resolveDateFilter({
    preset: req.query.preset as string,
    startDate: (req.query.startDate || req.query.from) as string,
    endDate: (req.query.endDate || req.query.to) as string,
    from: req.query.from as string,
    to: req.query.to as string,
  });

  const consolidatedReport = await reportService.getConsolidatedReportData(dateFilter);
  const pdfDoc = ReportPdfService.generateConsolidated(consolidatedReport, req.user);

  const dateTag = formatColomboYMD(dateFilter.startDate);
  const filename = `reliance-consolidated-master-report-${dateTag}.pdf`;

  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');

  pdfDoc.pipe(res);
  pdfDoc.end();
}

/**
 * Controller handling Product-Wise Shop Quantity Distribution report data extraction.
 * Supports date-range clamping plus optional productId, variantId, size, and shop search filters.
 */
export async function getProductShopDistributionReport(req: Request, res: Response): Promise<void> {
  const dateFilter = resolveDateFilter({
    preset: req.query.preset as string,
    startDate: (req.query.startDate || req.query.from) as string,
    endDate: (req.query.endDate || req.query.to) as string,
    from: req.query.from as string,
    to: req.query.to as string,
  });

  const rawProductId = req.query.productId ? String(req.query.productId).trim() : '';
  const productId =
    rawProductId && rawProductId.toUpperCase() !== 'ALL' && !isNaN(Number(rawProductId)) && Number(rawProductId) > 0
      ? Number(rawProductId)
      : undefined;

  const rawVariantId = req.query.variantId ? String(req.query.variantId).trim() : '';
  const variantId =
    rawVariantId && rawVariantId.toUpperCase() !== 'ALL' && !isNaN(Number(rawVariantId)) && Number(rawVariantId) > 0
      ? Number(rawVariantId)
      : undefined;

  const size = req.query.size ? String(req.query.size).trim() : undefined;
  const search = req.query.search ? String(req.query.search).trim() : undefined;

  const report = await reportService.getProductShopDistributionReport({
    dateFilter,
    productId,
    variantId,
    size,
    search,
  });

  res.status(200).json({
    success: true,
    data: report,
  });
}

/**
 * Controller handling Financial Audit & Operational Revenue data calculation
 */
export async function getFinancialAuditData(req: Request, res: Response): Promise<void> {
  const auditData = await auditService.getFinancialAuditData({
    preset: req.query.preset as string,
    startDate: (req.query.startDate || req.query.from) as string,
    endDate: (req.query.endDate || req.query.to) as string,
  });

  res.status(200).json({
    success: true,
    data: auditData,
  });
}

/**
 * Controller handling streamed Master Financial Audit PDF summary export
 */
export async function downloadFinancialAuditPdf(req: Request, res: Response): Promise<void> {
  const auditData = await auditService.getFinancialAuditData({
    preset: req.query.preset as string,
    startDate: (req.query.startDate || req.query.from) as string,
    endDate: (req.query.endDate || req.query.to) as string,
  });

  const pdfDoc = auditService.generateMasterAuditPdf(auditData, req.user);
  const dateTag = auditData.dateFilter.startDate.toISOString().split('T')[0];
  const filename = `reliance-master-financial-audit-${dateTag}.pdf`;

  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');

  pdfDoc.pipe(res);
  pdfDoc.end();
}
