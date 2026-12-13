import PDFDocument from 'pdfkit';
import path from 'path';
import fs from 'fs';
import { formatColomboYMD, type ReportModule } from './report.service.ts';

function fmtColomboDate(d: any): string {
  if (!d) return '-';
  const ymd = formatColomboYMD(d);
  return ymd || String(d).split('T')[0] || '-';
}

/**
 * Formats a Date strictly as "YYYY-MM-DD hh:mm AM/PM" in Asia/Colombo (+05:30).
 */
function formatReportTimestamp(date: Date = new Date()): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Colombo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: true,
  }).formatToParts(date);

  const getPart = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((p) => p.type === type)?.value || '';

  return `${getPart('year')}-${getPart('month')}-${getPart('day')} ${getPart('hour').padStart(2, '0')}:${getPart('minute').padStart(2, '0')} ${getPart('dayPeriod').toUpperCase() || 'AM'}`;
}

function formatCurrency(val: number): string {
  return `Rs. ${Number(val || 0).toLocaleString('en-LK', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function formatAmountNum(val: number): string {
  const num = Number(val || 0);
  return num.toLocaleString('en-LK', { minimumFractionDigits: 0, maximumFractionDigits: 2 });
}

/**
 * Formats fabric yardage strictly to 2 decimal places with comma grouping.
 */
function formatYardsNum(val: number): string {
  const num = Number(val || 0);
  return num.toLocaleString('en-LK', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

/**
 * Formats integer piece/roll counts as whole integers with comma grouping (no .00 decimals).
 */
function formatIntCount(val: number): string {
  const num = Math.round(Number(val || 0));
  return num.toLocaleString('en-LK', { minimumFractionDigits: 0, maximumFractionDigits: 0 });
}

interface ColumnDef {
  header: string;
  width: number;
  align?: 'left' | 'center' | 'right';
  key: string;
  format?: (val: any, row: any) => string;
}

interface KpiCard {
  label: string;
  value: string;
  subtext?: string;
}

const MODULE_TITLES: Record<ReportModule, string> = {
  sales: 'SALES & REVENUE REPORT',
  returns: 'RETURNS & RESTOCKING AUDIT',
  inventory: 'INVENTORY & STOCK VALUATION',
  'product-shops': 'PRODUCT SHOP DISTRIBUTION REPORT',
  products: 'PRODUCTS & SALES VELOCITY',
  materials: 'RAW MATERIALS & FABRIC LEDGER',
  production: 'GARMENT PRODUCTION & PIPELINE AUDIT',
  suppliers: 'SUPPLIERS & GOODS RECEIVED NOTES',
  audit: 'INVOICE MODIFICATIONS & AUDIT',
  cheques: 'CHEQUE LEDGER',
  expenses: 'EXPENSES & OPERATIONAL OUTFLOWS',
  customers: 'CUSTOMER DIRECTORY & DUE REPORT',
  monthly_invoices: 'MONTH-WISE INVOICE REPORT',
};

/**
 * Resolves stage-specific columns for the Garment Production PDF report.
 * Every stage configuration sums cleanly to 510.28pt (printable A4 width).
 */
function getProductionStageColumns(stageFilter?: string): (ColumnDef & { sumKey?: string })[] {
  const norm = String(stageFilter || 'ALL STAGES').toUpperCase();
  const fmtDate = (d: any) => fmtColomboDate(d);
  const fmtYards = (v: any) => formatYardsNum(Number(v || 0));
  const fmtInt = (v: any) => formatIntCount(Number(v || 0));
  const fmtStatus = (v: any, r: any) => (r && r.isStockSynced ? 'IN STOCK' : (v || '-'));

  if (norm === 'CUTTING') {
    return [
      { header: 'CUTTING NO', width: 60, key: 'cuttingNo' },
      { header: 'CUT DATE', width: 55, key: 'stageDate', format: fmtDate },
      { header: 'GARMENT / STYLE', width: 120.28, key: 'productName' },
      { header: 'RAW MATERIAL', width: 95, key: 'rawMaterialName' },
      { header: 'ROLLS', width: 35, align: 'center', key: 'rolls', format: fmtInt, sumKey: 'rolls' },
      { header: 'CUT (YARD)', width: 50, align: 'center', key: 'cutQtyYards', format: fmtYards, sumKey: 'cutQtyYards' },
      { header: 'SENT LINE', width: 45, align: 'center', key: 'lineIntakeQty', format: fmtInt, sumKey: 'lineIntakeQty' },
      { header: 'STATUS', width: 50, align: 'center', key: 'status', format: fmtStatus },
    ];
  }

  if (norm === 'SEWING_SEWN') {
    return [
      { header: 'DATE & TIME', width: 92, key: 'sewnDateTime' },
      { header: 'CUTTING NO', width: 65, key: 'cuttingNo' },
      { header: 'GARMENT / STYLE', width: 123.28, key: 'garmentName' },
      { header: 'OPERATOR', width: 70, key: 'operatorName' },
      { header: 'SEWN QTY', width: 52, align: 'right', key: 'sewnQty', format: fmtInt, sumKey: 'sewnQty' },
      { header: 'DAY TOTAL', width: 52, align: 'right', key: 'dayTotalQty', format: fmtInt },
      { header: 'CUMULATIVE', width: 56, align: 'right', key: 'cumulativeTotalQty', format: fmtInt },
    ];
  }

  if (norm === 'SEWING_WASH_READY') {
    return [
      { header: 'CUTTING NO', width: 60, key: 'cuttingNo' },
      { header: 'ACT DATE', width: 55, key: 'stageDate', format: fmtDate },
      { header: 'GARMENT / STYLE', width: 160.28, key: 'productName' },
      { header: 'LINE INTAKE', width: 55, align: 'center', key: 'lineIntakeQty', format: fmtInt, sumKey: 'lineIntakeQty' },
      { header: 'SEWN / WASH READY', width: 75, align: 'center', key: 'washReadyQty', format: fmtInt, sumKey: 'washReadyQty' },
      { header: 'SENT WASH', width: 55, align: 'center', key: 'sentToWashQty', format: fmtInt, sumKey: 'sentToWashQty' },
      { header: 'STATUS', width: 50, align: 'center', key: 'status', format: fmtStatus },
    ];
  }

  if (norm === 'SEWING LINE' || norm === 'SEWING' || norm === 'LINE') {
    return [
      { header: 'CUTTING NO', width: 60, key: 'cuttingNo' },
      { header: 'ACT DATE', width: 55, key: 'stageDate', format: fmtDate },
      { header: 'GARMENT / STYLE', width: 130.28, key: 'productName' },
      { header: 'LINE INTAKE', width: 50, align: 'center', key: 'lineIntakeQty', format: fmtInt, sumKey: 'lineIntakeQty' },
      { header: 'SEWN / WASH READY', width: 70, align: 'center', key: 'sewnQty', format: fmtInt, sumKey: 'sewnQty' },
      { header: 'SENT WASH', width: 48, align: 'center', key: 'sentToWashQty', format: fmtInt, sumKey: 'sentToWashQty' },
      { header: 'REM SEW', width: 47, align: 'center', key: 'remainingToSew', format: fmtInt, sumKey: 'remainingToSew' },
      { header: 'STATUS', width: 50, align: 'center', key: 'status', format: fmtStatus },
    ];
  }

  if (norm === 'WASHING' || norm === 'WASH') {
    return [
      { header: 'CUTTING NO', width: 65, key: 'cuttingNo' },
      { header: 'WASH DATE', width: 60, key: 'stageDate', format: fmtDate },
      { header: 'GARMENT / STYLE', width: 165.28, key: 'productName' },
      { header: 'SENT WASH', width: 58, align: 'center', key: 'sentToWashQty', format: fmtInt, sumKey: 'sentToWashQty' },
      { header: 'WASHED', width: 56, align: 'center', key: 'washedQty', format: fmtInt, sumKey: 'washedQty' },
      { header: 'PENDING', width: 56, align: 'center', key: 'pendingAtWash', format: fmtInt, sumKey: 'pendingAtWash' },
      { header: 'STATUS', width: 50, align: 'center', key: 'status', format: fmtStatus },
    ];
  }

  if (norm === 'FINISHING / PACKING' || norm === 'FINISHING' || norm === 'PACKING') {
    return [
      {
        header: 'DATE & TIME',
        width: 90,
        key: 'dateDisplay',
        format: (v, r) => (r?.timeDisplay ? `${v || ''} ${r.timeDisplay}`.trim() : fmtDate(r?.date || v)),
      },
      {
        header: 'GARMENT / STYLE',
        width: 185.28,
        key: 'productName',
        format: (v, r) => (r?.sku ? `${v || 'Garment'} (${r.sku})` : String(v || 'Garment')),
      },
      { header: 'ACTION', width: 55, align: 'center', key: 'actionType' },
      { header: 'IRONED', width: 60, align: 'right', key: 'ironedQty', format: fmtInt, sumKey: 'ironedQty' },
      { header: 'PACKED', width: 60, align: 'right', key: 'packedQty', format: fmtInt, sumKey: 'packedQty' },
      { header: 'QTY (PCS)', width: 60, align: 'right', key: 'quantity', format: fmtInt, sumKey: 'quantity' },
    ];
  }

  if (norm === 'IN STOCK / COMPLETED' || norm === 'COMPLETED' || norm === 'IN STOCK') {
    return [
      { header: 'CUTTING NO', width: 65, key: 'cuttingNo' },
      { header: 'COMP DATE', width: 60, key: 'stageDate', format: fmtDate },
      { header: 'GARMENT / STYLE', width: 165.28, key: 'productName' },
      { header: 'CUT (YARD)', width: 58, align: 'center', key: 'cutQtyYards', format: fmtYards, sumKey: 'cutQtyYards' },
      { header: 'FINISHED', width: 56, align: 'center', key: 'finishedQty', format: fmtInt, sumKey: 'finishedQty' },
      { header: 'SYNCED', width: 56, align: 'center', key: 'syncedToStockQty', format: fmtInt, sumKey: 'syncedToStockQty' },
      { header: 'STATUS', width: 50, align: 'center', key: 'status', format: fmtStatus },
    ];
  }

  // Default: ALL STAGES
  const fmtAllUpstreamInt = (v: any, row: any) => (row?.rowType === 'FINISHING' ? '—' : fmtInt(v));
  const fmtAllUpstreamYards = (v: any, row: any) => (row?.rowType === 'FINISHING' ? '—' : fmtYards(v));
  return [
    { header: 'CUTTING NO', width: 55, key: 'cuttingNo' },
    { header: 'DATE', width: 52, key: 'stageDate', format: fmtDate },
    {
      header: 'GARMENT / STYLE',
      width: 109.28,
      key: 'productName',
      format: (v, r) => (r?.rowType === 'FINISHING' && r?.sku ? `${v || 'Garment'} (${r.sku})` : String(v || '-')),
    },
    { header: 'CUT (YARD)', width: 48, align: 'center', key: 'cutQtyYards', format: fmtAllUpstreamYards, sumKey: 'cutQtyYards' },
    { header: 'LINE IN', width: 48, align: 'center', key: 'lineIntakeQty', format: fmtAllUpstreamInt, sumKey: 'lineIntakeQty' },
    { header: 'SEWN / WASH READY', width: 50, align: 'center', key: 'sewnQty', format: fmtAllUpstreamInt, sumKey: 'sewnQty' },
    { header: 'WASHED', width: 46, align: 'center', key: 'washedQty', format: fmtAllUpstreamInt, sumKey: 'washedQty' },
    {
      header: 'FINISHING',
      width: 52,
      align: 'center',
      key: 'finishedQty',
      format: (v, row) => {
        if (row?.rowType === 'FINISHING') return fmtInt(row?.quantity ?? v);
        const n = Number(v || 0);
        return n > 0 ? fmtInt(n) : '—';
      },
      sumKey: 'finishedQty',
    },
    { header: 'STATUS', width: 50, align: 'center', key: 'status', format: fmtStatus },
  ];
}

// Module column definitions for tables
function getModuleColumns(module: ReportModule, stageFilter?: string): (ColumnDef & { sumKey?: string })[] {
  switch (module) {
    case 'sales':
      return [
        { header: 'INV #', width: 48, key: 'invoiceNumber' },
        { header: 'DATE', width: 54, key: 'createdAt', format: (d) => fmtColomboDate(d) },
        { header: 'CUSTOMER', width: 88, key: 'customerName' },
        { header: 'ROLE', width: 42, align: 'center', key: 'userRole', format: (r, row) => String(r || row?.role || row?.user?.role || 'SYSTEM').toUpperCase() },
        { header: 'SUBTOTAL', width: 54, align: 'right', key: 'subtotal', format: (v) => formatCurrency(v).replace('Rs. ', ''), sumKey: 'subtotal' },
        { header: 'DISC', width: 40, align: 'right', key: 'discount', format: (v) => (Number(v) > 0 ? `-${formatCurrency(v).replace('Rs. ', '')}` : '-'), sumKey: 'discount' },
        { header: 'NET AMT', width: 58, align: 'right', key: 'totalAmount', format: (v) => formatCurrency(v).replace('Rs. ', ''), sumKey: 'totalAmount' },
        { header: 'PAID', width: 58, align: 'right', key: 'paidAmount', format: (v) => (Number(v) > 0 ? formatCurrency(v).replace('Rs. ', '') : '-'), sumKey: 'paidAmount' },
        { header: 'DUE', width: 68.28, align: 'right', key: 'dueAmount', format: (v) => (Number(v) > 0 ? formatCurrency(v).replace('Rs. ', '') : '-'), sumKey: 'dueAmount' },
      ];

    case 'returns':
      return [
        { header: 'RETURN #', width: 68, key: 'returnId' },
        { header: 'DATE', width: 62, key: 'returnDate', format: (d) => fmtColomboDate(d) },
        { header: 'INV #', width: 55, key: 'invoiceNumber' },
        { header: 'CUSTOMER', width: 85, key: 'customerName' },
        { header: 'REASON', width: 75, key: 'reason' },
        { header: 'ITEMS', width: 85, key: 'itemsSummary' },
        { header: 'QTY', width: 30, align: 'center', key: 'itemsCount' },
        { header: 'REFUND', width: 50.28, align: 'right', key: 'totalRefund', format: (v) => formatCurrency(v).replace('Rs. ', '') },
      ];

    case 'product-shops':
      return [
        { header: 'SHOP / CUSTOMER', width: 118, key: 'shopName' },
        { header: 'TOWN', width: 54, key: 'town' },
        { header: 'PRODUCT', width: 92, key: 'productName' },
        { header: 'SIZE BREAKDOWN', width: 86, key: 'sizeBreakdown' },
        { header: 'SOLD', width: 34, align: 'center', key: 'soldQty', sumKey: 'soldQty' },
        { header: 'RET', width: 30, align: 'center', key: 'returnedQty', sumKey: 'returnedQty' },
        { header: 'NET QTY', width: 38, align: 'center', key: 'netQty', sumKey: 'netQty' },
        { header: 'NET VALUE', width: 58.28, align: 'right', key: 'totalValue', format: (v) => formatCurrency(v).replace('Rs. ', ''), sumKey: 'totalValue' },
      ];

    case 'inventory':
      return [
        { header: 'SKU', width: 75, key: 'sku' },
        { header: 'PRODUCT', width: 110, key: 'productName' },
        { header: 'CATEGORY', width: 70, key: 'categoryName' },
        { header: 'VARIANT', width: 60, key: 'variant' },
        { header: 'STOCK', width: 40, align: 'center', key: 'stock' },
        { header: 'COST', width: 50, align: 'right', key: 'costPrice', format: (v) => formatCurrency(v).replace('Rs. ', '') },
        { header: 'RETAIL', width: 50, align: 'right', key: 'retailPrice', format: (v) => formatCurrency(v).replace('Rs. ', '') },
        { header: 'STATUS', width: 55.28, align: 'center', key: 'status' },
      ];

    case 'products':
      return [
        { header: 'SKU', width: 75, key: 'sku' },
        { header: 'PRODUCT NAME', width: 120, key: 'productName' },
        { header: 'CATEGORY', width: 75, key: 'categoryName' },
        { header: 'VARIANT', width: 60, key: 'variantName' },
        { header: 'SOLD', width: 40, align: 'center', key: 'soldQty' },
        { header: 'REVENUE', width: 65, align: 'right', key: 'totalRevenue', format: (v) => formatCurrency(v).replace('Rs. ', '') },
        { header: 'STOCK', width: 40, align: 'center', key: 'currentStock' },
        { header: 'VELOCITY', width: 35.28, align: 'center', key: 'velocity' },
      ];

    case 'materials':
      return [
        { header: 'CODE', width: 70, key: 'code' },
        { header: 'MATERIAL NAME', width: 120, key: 'name' },
        { header: 'UNIT', width: 45, align: 'center', key: 'unit' },
        {
          header: 'BALANCE',
          width: 65,
          align: 'right',
          key: 'currentStock',
          format: (v, row) =>
            Number(row?.deficitQty || 0) > 0
              ? `0 (Deficit: -${row.deficitQty})`
              : String(v ?? 0),
        },
        { header: 'ALERT', width: 45, align: 'right', key: 'alertThreshold' },
        { header: 'AVG COST', width: 55, align: 'right', key: 'unitCostAverage', format: (v) => formatCurrency(v).replace('Rs. ', '') },
        { header: 'VALUATION', width: 65, align: 'right', key: 'totalValuation', format: (v) => formatCurrency(v).replace('Rs. ', '') },
        { header: 'STATUS', width: 45.28, align: 'center', key: 'status' },
      ];

    case 'production':
      return getProductionStageColumns(stageFilter);

    case 'suppliers':
      return [
        { header: 'SUPPLIER NAME', width: 140, key: 'supplierName' },
        { header: 'CONTACT', width: 85, key: 'phone' },
        { header: 'GRN COUNT', width: 55, align: 'center', key: 'grnCount' },
        { header: 'PURCHASES', width: 75, align: 'right', key: 'totalPurchases', format: (v) => formatCurrency(v).replace('Rs. ', '') },
        { header: 'PAID', width: 75, align: 'right', key: 'totalPaid', format: (v) => formatCurrency(v).replace('Rs. ', '') },
        { header: 'OUTSTANDING', width: 80.28, align: 'right', key: 'outstandingBalance', format: (v) => formatCurrency(v).replace('Rs. ', '') },
      ];

    case 'audit':
      return [
        { header: 'INV #', width: 60, key: 'invoiceNumber' },
        { header: 'CUSTOMER', width: 85, key: 'customerName' },
        { header: 'CASHIER', width: 75, key: 'cashier' },
        { header: 'CREATED', width: 70, key: 'createdAt', format: (d) => fmtColomboDate(d) },
        { header: 'MODIFIED', width: 70, key: 'updatedAt', format: (d) => fmtColomboDate(d) },
        { header: 'DELTA (MIN)', width: 55, align: 'center', key: 'timeDeltaMinutes' },
        { header: 'AMOUNT', width: 55, align: 'right', key: 'totalAmount', format: (v) => formatCurrency(v).replace('Rs. ', '') },
        { header: 'STATUS', width: 40.28, align: 'center', key: 'status' },
      ];

    case 'cheques':
      return [
        { header: 'CHQ #', width: 46, key: 'chequeNumber' },
        { header: 'BANK', width: 38, key: 'bankName' },
        { header: 'MAT. DATE', width: 46, key: 'chequeDate' },
        { header: 'RCVD', width: 46, key: 'receivedDateYmd', format: (v, row) => v || fmtColomboDate(row?.receivedDate || row?.createdAt) },
        { header: 'INV #', width: 38, key: 'invoiceNumber', format: (v, row) => v || row?.invoiceNumberText || '-' },
        { header: 'CUSTOMER', width: 62, key: 'customerName' },
        { header: 'DESCRIPTION', width: 80.28, key: 'chequeDescription', format: (v, row) => v || row?.description || '-' },
        { header: 'AMOUNT', width: 54, align: 'right', key: 'amount', format: (v) => formatCurrency(v).replace('Rs. ', ''), sumKey: 'amount' },
        {
          header: 'STATUS',
          width: 48,
          align: 'center',
          key: 'statusLabel',
          format: (v, row) => {
            const raw = String(v || row?.status || '').toUpperCase();
            if (raw === 'REALIZED' || raw === 'CLEARED' || raw === 'COMPLETE') {
              return 'COMPLETE';
            }
            if (raw === 'BOUNCED' || raw === 'RETURNED') {
              return 'RETURNED';
            }
            return raw || '-';
          },
        },
        {
          header: 'ALERT',
          width: 52,
          align: 'center',
          key: 'maturityAlert',
          format: (v, row) => {
            const rawStatus = String(row?.statusLabel || row?.status || '').toUpperCase();
            const isRealized = rawStatus === 'REALIZED' || rawStatus === 'CLEARED' || rawStatus === 'COMPLETE';
            const alertStr = String(v ?? row?.alert ?? '').trim().toUpperCase();
            if (isRealized || alertStr === 'N/A' || !alertStr) {
              return '';
            }
            if (alertStr === 'DUE_THIS_WEEK') return 'THIS WEEK';
            return alertStr.replace(/_/g, ' ');
          },
        },
      ];

    case 'expenses':
      return [
        { header: 'EXP #', width: 60, key: 'code' },
        { header: 'DATE', width: 60, key: 'date', format: (d) => fmtColomboDate(d) },
        { header: 'PRIMARY CATEGORY', width: 85, key: 'categoryName' },
        { header: 'SUB-CATEGORY', width: 80, key: 'subCategoryName', format: (v) => v || '-' },
        { header: 'DESCRIPTION', width: 140.28, key: 'description', format: (v) => v || '-' },
        { header: 'AMOUNT', width: 80, align: 'right', key: 'amount', format: (v) => formatCurrency(v).replace('Rs. ', '') },
      ];

    case 'customers':
      return [
        { header: '#', width: 24, align: 'center', key: 'rowIndex' },
        { header: 'CUSTOMER NAME', width: 135, key: 'name' },
        { header: 'MOBILE NO', width: 70, key: 'phone', format: (v) => v || '-' },
        { header: 'ADDRESS / CITY', width: 156.28, key: 'fullAddress', format: (v) => v || '-' },
        { header: 'DUE BILLS', width: 45, align: 'center', key: 'unpaidInvoicesCount', format: (v) => formatIntCount(Number(v || 0)) },
        { header: 'DUE BALANCE (RS.)', width: 80, align: 'right', key: 'outstandingBalance', format: (v) => formatCurrency(v).replace('Rs. ', ''), sumKey: 'outstandingBalance' },
      ];

    case 'monthly_invoices':
      return [
        { header: 'INV #', width: 40, key: 'invoiceNumber' },
        { header: 'DATE', width: 48, key: 'dateYmd', format: (d, row) => d || fmtColomboDate(row?.createdAt) },
        { header: 'TOWN', width: 48, key: 'town', format: (v, row) => v || row?.customer?.city || row?.customer?.address || 'Unassigned' },
        { header: 'CUSTOMER / SHOP', width: 68, key: 'customerName' },
        { header: 'REP / ROLE', width: 46, key: 'repRoleLabel', format: (v, row) => v || `${row?.salesRep || '-'} (${row?.userRole || 'SYS'})` },
        { header: 'SUBTOTAL', width: 48, align: 'right', key: 'subtotal', format: (v) => formatAmountNum(v), sumKey: 'subtotal' },
        { header: 'DISC', width: 30, align: 'right', key: 'discount', format: (v) => (Number(v) > 0 ? `-${formatAmountNum(v)}` : '-'), sumKey: 'discount' },
        { header: 'RETURNS', width: 44, align: 'right', key: 'returnedAmount', format: (v) => (Number(v) > 0 ? formatAmountNum(v) : '-'), sumKey: 'returnedAmount' },
        { header: 'NET AMT', width: 46, align: 'right', key: 'totalAmount', format: (v) => formatAmountNum(v), sumKey: 'totalAmount' },
        { header: 'PAID', width: 46, align: 'right', key: 'paidAmount', format: (v) => formatAmountNum(v), sumKey: 'paidAmount' },
        { header: 'DUE', width: 46.28, align: 'right', key: 'dueAmount', format: (v) => (Number(v) > 0 ? formatAmountNum(v) : '-'), sumKey: 'dueAmount' },
      ];
  }
}

// Extract module KPI cards
function getModuleKpiCards(
  module: ReportModule,
  sum: any,
  stageFilter?: string,
  tableItems: any[] = [],
  viewMode: string = 'all'
): KpiCard[] {
  const cards: KpiCard[] = [];
  if (!sum) return cards;

  if (module === 'sales') {
    cards.push(
      { label: 'GROSS SALES', value: formatCurrency(sum.grossSales ?? sum.grossRevenue) },
      { label: 'TOTAL RETURNS', value: formatCurrency(sum.totalReturns) },
      { label: 'NET SALES', value: formatCurrency(sum.netSales) },
      { label: 'TOTAL PAID', value: formatCurrency(sum.totalPaid) },
      ...(Number(sum.priorCreditsApplied || 0) > 0
        ? [{ label: 'PRIOR CREDITS', value: formatCurrency(sum.priorCreditsApplied) }]
        : []),
      { label: 'OUTSTANDING DUE', value: formatCurrency(sum.totalDue) },
      { label: 'COST OF SALE (COGS)', value: formatCurrency(sum.totalCostOfGoodsSold || sum.costOfGoodsSold) },
      { label: 'GROSS PROFIT', value: formatCurrency(sum.grossProfit) },
      { label: 'EXPENSES', value: formatCurrency(sum.totalExpenses) },
      { label: 'NET PROFIT', value: formatCurrency(sum.netProfit) }
    );
  } else if (module === 'monthly_invoices') {
    cards.push(
      { label: 'INVOICES', value: String(sum.orderCount || 0) },
      { label: 'NET SALES', value: formatCurrency(sum.netSales) },
      { label: 'TOTAL RETURNS', value: formatCurrency(sum.totalReturns) },
      { label: 'TOTAL PAID', value: formatCurrency(sum.totalPaid) },
      { label: 'OUTSTANDING DUE', value: formatCurrency(sum.totalDue) }
    );
  } else if (module === 'expenses') {
    cards.push(
      { label: 'TOTAL EXPENSES', value: formatCurrency(sum.totalExpenses) },
      { label: 'TRANSACTIONS', value: String(sum.transactionCount || 0) },
      { label: 'CATEGORIES', value: String(sum.categoryCount || 0) },
      { label: 'TOP CATEGORY', value: String(sum.topCategory || 'N/A') }
    );
  } else if (module === 'returns') {
    cards.push(
      { label: 'RETURN EVENTS', value: String(sum.totalReturnEvents || 0) },
      { label: 'ITEMS RESTOCKED', value: `${sum.totalItemsReturned || 0} Pcs` },
      { label: 'TOTAL RETURN VALUE', value: formatCurrency(sum.totalReturnValue) },
      { label: 'CASH REFUNDED', value: formatCurrency(sum.totalCashRefund) }
    );
  } else if (module === 'inventory') {
    cards.push(
      { label: 'TOTAL SKUs', value: String(sum.totalSkus || 0) },
      { label: 'TOTAL STOCK UNITS', value: `${sum.totalStockUnits || 0} Pcs` },
      { label: 'COST VALUATION', value: formatCurrency(sum.totalCostValuation) },
      { label: 'RETAIL VALUATION', value: formatCurrency(sum.totalRetailValuation) }
    );
  } else if (module === 'products') {
    cards.push(
      { label: 'UNITS SOLD', value: `${sum.totalProductsSold || 0} Pcs` },
      { label: 'TOTAL REVENUE', value: formatCurrency(sum.totalRevenue) },
      { label: 'TOP PRODUCT', value: String(sum.topProduct || 'N/A') },
      { label: 'TOP CATEGORY', value: String(sum.topCategory || 'N/A') }
    );
  } else if (module === 'materials') {
    cards.push(
      { label: 'MATERIAL ITEMS', value: String(sum.totalMaterials || 0) },
      { label: 'STOCK BALANCE', value: `${sum.totalStockUnits || 0}` },
      { label: 'STOCK VALUATION', value: formatCurrency(sum.totalValuation) },
      { label: 'SCRAP/WASTE QTY', value: `${sum.periodScrapQty || 0}` }
    );
  } else if (module === 'production') {
    const normStage = String(stageFilter || '').toUpperCase();
    const isFinishingStage =
      normStage === 'FINISHING / PACKING' || normStage === 'FINISHING' || normStage === 'PACKING';

    if (isFinishingStage) {
      const finRows = tableItems || [];
      const totalIronedQty = finRows.reduce((s, r) => s + Number(r.ironedQty || 0), 0);
      const totalPackedQty = finRows.reduce((s, r) => s + Number(r.packedQty || 0), 0);
      const totalFinishingOutput = totalIronedQty + totalPackedQty;
      cards.push(
        { label: '1. FINISHING RECORDS', value: `${finRows.length} Entries` },
        { label: '2. TOTAL IRONED', value: `${totalIronedQty.toLocaleString('en-LK')} Pcs` },
        { label: '3. TOTAL PACKED', value: `${totalPackedQty.toLocaleString('en-LK')} Pcs` },
        { label: '4. TOTAL FINISHING OUTPUT', value: `${totalFinishingOutput.toLocaleString('en-LK')} Pcs` }
      );
      return cards;
    }

    const isSewnStage = normStage === 'SEWING_SEWN';
    if (isSewnStage) {
      const sewnRows = tableItems || [];
      const totalSewnQty = sewnRows.reduce((s, r) => s + Number(r.sewnQty ?? r.quantity ?? 0), 0);
      const uniqueDays = new Set(sewnRows.map((r) => r.sewnDate).filter(Boolean)).size;
      const uniqueStyles = new Set(sewnRows.map((r) => r.productId).filter(Boolean)).size;
      const uniqueBatches = new Set(sewnRows.map((r) => r.productionOrderId).filter(Boolean)).size;
      cards.push(
        { label: '1. TOTAL SEWN OUTPUT', value: `${totalSewnQty.toLocaleString('en-LK')} Pcs` },
        { label: '2. SEWN LOG ENTRIES', value: `${sewnRows.length} Logs` },
        { label: '3. ACTIVE SEWING DAYS', value: `${uniqueDays} Days` },
        { label: '4. STYLES / BATCHES', value: `${uniqueStyles} Styles • ${uniqueBatches} Cuts` }
      );
      return cards;
    }

    const isActiveMode = String(viewMode || 'all').toLowerCase() === 'active';
    const totalWashReadyOnLine =
      sum.washReadyOnLine !== undefined
        ? Number(sum.washReadyOnLine)
        : (tableItems || []).reduce(
            (s, r) => (Number(r.lineWipQty || 0) > 0 ? s + Number(r.cumulativeWashReadyQty ?? r.washReadyQty ?? 0) : s),
            0
          );
    const totalWashReady = (tableItems || []).reduce((s, r) => s + Number(r.washReadyQty ?? 0), 0);

    const card2Label = isActiveMode ? '2. IN SEWING LINE (WIP)' : '2. TOTAL LINE INTAKE';
    const card2Val = isActiveMode
      ? Number(sum.inSewingWip || sum.currentWip || 0)
      : Number(sum.totalLineIntake || 0);

    const card3Label = isActiveMode ? '3. SEWN / WASH READY (ON LINE)' : '3. SEWN OUTPUT / WASH READY';
    const card3Val = isActiveMode
      ? totalWashReadyOnLine
      : normStage === 'SEWING_WASH_READY'
      ? totalWashReady
      : Number(sum.totalSewnOutput || 0);

    const card4Label = isActiveMode ? '4. IN WASH / PENDING (WIP)' : '4. IN WASH / WASHED';
    const card4Val = isActiveMode
      ? Number(sum.pendingAtWashTotal ?? sum.inWashTotal ?? 0)
      : Number(sum.inWashTotal || 0);

    cards.push(
      { label: '1. TOTAL CUT QTY (YARD)', value: `${formatYardsNum(sum.totalCutQtyYards || sum.totalCutPieces || sum.totalMaterialsCut || 0)} Yards` },
      { label: card2Label, value: `${formatIntCount(card2Val)} Pcs` },
      { label: card3Label, value: `${formatIntCount(card3Val)} Pcs` },
      { label: card4Label, value: `${formatIntCount(card4Val)} Pcs` },
      { label: '5. TOTAL IRONED', value: `${formatIntCount(sum.totalIronedQty || 0)} Pcs` },
      { label: '6. TOTAL PACKED', value: `${formatIntCount(sum.totalPackedQty || 0)} Pcs` }
    );
  } else if (module === 'suppliers') {
    cards.push(
      { label: 'SUPPLIERS', value: String(sum.totalSuppliers || 0) },
      { label: 'TOTAL PURCHASES', value: formatCurrency(sum.totalPurchases) },
      { label: 'TOTAL PAID', value: formatCurrency(sum.totalPaid) },
      { label: 'OUTSTANDING DEBT', value: formatCurrency(sum.totalOutstandingPayables) }
    );
  } else if (module === 'audit') {
    cards.push(
      { label: 'INVOICES AUDITED', value: String(sum.totalInvoicesInPeriod || 0) },
      { label: 'MODIFIED INVOICES', value: String(sum.modifiedInvoicesCount || 0) },
      { label: 'MODIFICATION RATE', value: `${sum.modificationRate || 0}%` },
      { label: 'TOP REVISOR', value: String(sum.topCashierWithEdits || 'N/A') }
    );
  } else if (module === 'cheques') {
    cards.push(
      { label: 'TOTAL CHEQUES', value: `${sum.totalChequesCount || 0}` },
      { label: 'PENDING RECEIVABLES', value: formatCurrency(sum.totalPendingAmount) },
      { label: 'REALIZED INFLOW', value: formatCurrency(sum.totalRealizedAmount) },
      { label: 'RETURNED CHEQUES', value: `${sum.bounceCount || 0} (${formatCurrency(sum.totalBouncedAmount)})` }
    );
  } else if (module === 'customers') {
    cards.push(
      { label: 'TOTAL CUSTOMERS', value: String(sum.totalCustomers || 0) },
      { label: 'ACCOUNTS WITH DUE', value: String(sum.customersWithDueCount || 0), subtext: `${sum.settledCustomersCount || 0} Settled` },
      { label: 'TOTAL DUE BALANCE', value: formatCurrency(sum.totalOutstandingDue) },
      { label: 'TOTAL BILLED VOLUME', value: formatCurrency(sum.totalBilledVolume) }
    );
  }
  return cards;
}

export class ReportPdfService {
  private static readonly startX = 42.5; // 15mm left margin
  private static readonly rightMargin = 552.78; // 15mm right margin (595.28 - 42.5)
  private static readonly pageWidth = 510.28; // 552.78 - 42.5
  private static readonly pageBottomThreshold = 750;

  /**
   * Helper: Draws official Reliance corporate header with crisp monochrome styling
   */
  private static drawHeader(
    doc: InstanceType<typeof PDFDocument>,
    reportTitle: string,
    dateLabel: string,
    generatedTimestamp: string,
    generatedBy: string,
    filterNote?: string
  ): number {
    const headerTop = 35;
    const startX = this.startX;
    const rightMargin = this.rightMargin;

    // Logo path resolution
    const potentialPaths = [
      path.resolve(process.cwd(), 'public', 'images', 'logo.jpg'),
      path.resolve(process.cwd(), 'public', 'logo.jpg'),
      path.resolve(process.cwd(), 'dist', 'public', 'images', 'logo.jpg'),
      path.resolve(process.cwd(), 'public_html', 'images', 'logo.jpg'),
    ];
    const logoPath = potentialPaths.find((p) => fs.existsSync(p));

    let brandTextX = startX;
    if (logoPath && fs.existsSync(logoPath) && fs.statSync(logoPath).size > 0) {
      try {
        doc.image(logoPath, startX, headerTop - 2, { width: 48, height: 48 });
        brandTextX = startX + 56;
      } catch {
        brandTextX = startX;
      }
    }

    // Brand details (Crisp black monochrome typography matching official Reliance Invoice)
    doc.fontSize(22).font('Helvetica-Bold').fillColor('#000000').text('RELIANCE', brandTextX, headerTop - 3, { characterSpacing: 1.5 });
    doc.fontSize(7.5).font('Helvetica-Bold').fillColor('#111111').text('BRANDED MENS CLOTHING', brandTextX, headerTop + 24, { characterSpacing: 2 });
    doc.fontSize(8).font('Helvetica').fillColor('#222222').text('Mawarala Road, Makandura, Matara.', brandTextX, headerTop + 36);
    doc.font('Helvetica-Bold').fontSize(8).text('Tel: ', brandTextX, headerTop + 47, { continued: true }).font('Helvetica').text('041-2268739, 071-1350123');
    doc.font('Helvetica-Bold').fontSize(8).text('Web: ', brandTextX, headerTop + 58, { continued: true }).font('Helvetica').text('relianceapparel.lk');

    // Right-aligned report header section (245pt width keeps long PRINTED BY names + roles on a single line)
    const metaWidth = 245;
    const metaX = rightMargin - metaWidth;

    doc.fontSize(11).font('Helvetica-Bold').fillColor('#000000');
    doc.text(reportTitle, 255, headerTop - 1, { width: rightMargin - 255, align: 'right' });
    const titleBottomY = doc.y;

    let metaY = Math.max(headerTop + 20, titleBottomY + 4);

    const metaRows = [
      { label: 'PERIOD:', value: dateLabel, isBold: true },
      ...(filterNote ? [{ label: 'FILTER / NOTE:', value: filterNote, isBold: true }] : []),
      { label: 'GENERATED:', value: generatedTimestamp, isBold: false },
      { label: 'PRINTED BY:', value: generatedBy, isBold: false },
    ];

    metaRows.forEach((row) => {
      doc.fontSize(7).font('Helvetica-Bold').fillColor('#555555')
        .text(row.label, metaX, metaY, { width: 58, align: 'left' });

      const valFont = row.isBold ? 'Helvetica-Bold' : 'Helvetica';
      doc.fontSize(7.5).font(valFont).fillColor('#000000');
      const valHeight = doc.heightOfString(row.value, { width: metaWidth - 58, align: 'right' });
      doc.text(row.value, metaX + 58, metaY, { width: metaWidth - 58, align: 'right', lineBreak: true });

      metaY += Math.max(10, valHeight + 2);
    });
    const metaBottomY = metaY;

    // Move the Y-cursor dynamically after the header block before drawing top divider line and KPI cards
    const dividerY = Math.max(headerTop + 68, Math.max(titleBottomY, metaBottomY)) + 6;
    doc.moveTo(startX, dividerY).lineTo(rightMargin, dividerY).lineWidth(1.2).strokeColor('#000000').stroke();
    doc.y = dividerY + 12;

    return doc.y;
  }

  /**
   * Helper: Draws Monochrome KPI metric cards
   * Pure white background with crisp 1px clean border (#000000), bold black titles, and black metrics
   */
  private static drawKpiCards(
    doc: InstanceType<typeof PDFDocument>,
    kpiCards: KpiCard[],
    curY: number
  ): number {
    if (kpiCards.length === 0) return curY;

    const startX = this.startX;
    const pageWidth = this.pageWidth;
    const cardGap = 8;
    const cardHeight = 36;
    const chunkSize = kpiCards.length > 4 ? 3 : kpiCards.length;

    for (let i = 0; i < kpiCards.length; i += chunkSize) {
      const chunk = kpiCards.slice(i, i + chunkSize);
      const cardWidth = (pageWidth - (chunk.length - 1) * cardGap) / chunk.length;

      chunk.forEach((card, idx) => {
        const cardX = startX + idx * (cardWidth + cardGap);
        // Pure white card with clean 1px black border
        doc.rect(cardX, curY, cardWidth, cardHeight)
          .lineWidth(0.8)
          .strokeColor('#000000')
          .fillColor('#ffffff')
          .fillAndStroke();

        // Bold black uppercase label
        doc.fontSize(6.5).font('Helvetica-Bold').fillColor('#000000').text(card.label, cardX + 6, curY + 6, { width: cardWidth - 12 });
        // Bold black metric value
        doc.fontSize(9.5).font('Helvetica-Bold').fillColor('#000000').text(card.value, cardX + 6, curY + 18, { width: cardWidth - 12 });
      });

      curY += cardHeight + 8;
    }

    return curY + 6;
  }

  /**
   * Helper: Draws table header row in Monochrome print theme
   * Clean 1px bottom/top border with minimal off-white shading (#f8fafc) and crisp black bold uppercase headers
   */
  private static drawTableHeader(
    doc: InstanceType<typeof PDFDocument>,
    columns: ColumnDef[],
    y: number
  ): number {
    const startX = this.startX;
    const rightMargin = this.rightMargin;
    const pageWidth = this.pageWidth;

    // Off-white light shading
    doc.rect(startX, y, pageWidth, 16).fillColor('#f8fafc').fill();
    // 1px clean black borders on top and bottom
    doc.moveTo(startX, y).lineTo(rightMargin, y).lineWidth(0.8).strokeColor('#000000').stroke();
    doc.moveTo(startX, y + 16).lineTo(rightMargin, y + 16).lineWidth(0.8).strokeColor('#000000').stroke();

    doc.fontSize(7).font('Helvetica-Bold').fillColor('#000000');

    let colX = startX;
    columns.forEach((col) => {
      const align = col.align || 'left';
      doc.text(col.header, colX + 3, y + 4.5, { width: col.width - 6, align });
      colX += col.width;
    });

    return y + 17;
  }

  /**
   * Helper: Draws table rows in Monochrome print theme with dynamic row height and text wrapping
   * Pure white background with thin divider lines (#e2e8f0) ensuring 100% legibility on thermal & B&W printers
   */
  private static drawTableRows(
    doc: InstanceType<typeof PDFDocument>,
    columns: ColumnDef[],
    rows: any[],
    initialY: number,
    onPageBreak: () => number
  ): number {
    const startX = this.startX;
    const rightMargin = this.rightMargin;
    let curY = initialY;

    rows.forEach((row: any) => {
      // 1. Prepare cell texts and widths
      const cellData = columns.map((col) => {
        const rawVal = row[col.key];
        const displayVal = col.format ? col.format(rawVal, row) : String(rawVal ?? '-');
        const colWidth = col.width - 6;
        return {
          col,
          text: displayVal,
          colWidth,
        };
      });

      // 2. Calculate dynamic row height with lineBreak: true
      doc.fontSize(7).font('Helvetica');
      const measuredHeights = cellData.map((c) => doc.heightOfString(c.text, { width: c.colWidth }));
      const dynamicRowHeight = Math.max(...measuredHeights) + 6;
      const rowHeight = Math.max(16, dynamicRowHeight);

      // 3. Check page break with dynamic row height: if y + rowHeight > doc.page.height - 60
      if (curY + rowHeight > doc.page.height - 60) {
        doc.addPage();
        curY = onPageBreak();
        curY = this.drawTableHeader(doc, columns, curY);
      }

      // 4. Render multi-line wrapped cells
      let colX = startX;
      cellData.forEach((cell) => {
        const align = cell.col.align || 'left';
        doc.fontSize(7).font('Helvetica').fillColor('#000000');
        doc.text(cell.text, colX + 3, curY + 3, {
          width: cell.colWidth,
          align,
          lineBreak: true,
        });
        colX += cell.col.width;
      });

      // 5. Draw row divider at curY + rowHeight and advance curY by rowHeight
      doc.moveTo(startX, curY + rowHeight).lineTo(rightMargin, curY + rowHeight).lineWidth(0.4).strokeColor('#e2e8f0').stroke();
      curY += rowHeight;
    });

    return curY;
  }

  /**
   * Helper: Draws authorized sign-off footer columns
   */
  private static drawSignOff(
    doc: InstanceType<typeof PDFDocument>,
    curY: number,
    onPageBreak: () => number
  ): number {
    const startX = this.startX;
    const pageWidth = this.pageWidth;
    const footerNeededHeight = 65;

    if (curY + footerNeededHeight > this.pageBottomThreshold) {
      doc.addPage();
      curY = onPageBreak();
    }

    curY += 20;

    const signColWidth = (pageWidth - 30) / 3;
    const signY = curY;

    // Prepared By
    doc.moveTo(startX, signY + 25).lineTo(startX + signColWidth, signY + 25).lineWidth(0.8).strokeColor('#000000').stroke();
    doc.fontSize(7.5).font('Helvetica-Bold').fillColor('#000000').text('PREPARED BY', startX, signY + 28, { width: signColWidth, align: 'center' });
    doc.fontSize(6.5).font('Helvetica').fillColor('#444444').text('Finance & Reporting Officer', startX, signY + 38, { width: signColWidth, align: 'center' });

    // Checked By
    const checkedX = startX + signColWidth + 15;
    doc.moveTo(checkedX, signY + 25).lineTo(checkedX + signColWidth, signY + 25).lineWidth(0.8).strokeColor('#000000').stroke();
    doc.fontSize(7.5).font('Helvetica-Bold').fillColor('#000000').text('CHECKED & VERIFIED BY', checkedX, signY + 28, { width: signColWidth, align: 'center' });
    doc.fontSize(6.5).font('Helvetica').fillColor('#444444').text('Internal Audit / Accounts', checkedX, signY + 38, { width: signColWidth, align: 'center' });

    // Authorized By
    const authX = checkedX + signColWidth + 15;
    doc.moveTo(authX, signY + 25).lineTo(authX + signColWidth, signY + 25).lineWidth(0.8).strokeColor('#000000').stroke();
    doc.fontSize(7.5).font('Helvetica-Bold').fillColor('#000000').text('AUTHORIZED SIGNATURE', authX, signY + 28, { width: signColWidth, align: 'center' });
    doc.fontSize(6.5).font('Helvetica').fillColor('#444444').text('Managing Director / Partner', authX, signY + 38, { width: signColWidth, align: 'center' });

    // Bottom official legal disclaimer
    const bottomDisclaimerY = 805;
    doc.fontSize(6.5).font('Helvetica').fillColor('#666666').text(
      'Confidential & Proprietary — Reliance Clothing ERP Management Suite. All financial figures are strictly verified against the system ledger.',
      startX,
      bottomDisclaimerY,
      { width: pageWidth, align: 'center' }
    );

    return curY + footerNeededHeight;
  }

  /**
   * Helper: Injects master page numbers across all buffered pages
   */
  private static applyPageNumbers(
    doc: InstanceType<typeof PDFDocument>,
    subtitle: string
  ): void {
    const range = doc.bufferedPageRange();
    const startX = this.startX;
    const pageWidth = this.pageWidth;

    for (let i = range.start; i < range.start + range.count; i++) {
      doc.switchToPage(i);
      doc.fontSize(6.5).font('Helvetica').fillColor('#444444').text(
        `${subtitle}  •  Page ${i + 1} of ${range.count}`,
        startX,
        816,
        { width: pageWidth, align: 'right' }
      );
    }
  }

  /**
   * Helper: Draws totals footer row for stage-wise production tables
   */
  private static drawTableTotalsRow(
    doc: InstanceType<typeof PDFDocument>,
    columns: (ColumnDef & { sumKey?: string })[],
    rows: any[],
    curY: number,
    onPageBreak: () => number
  ): number {
    if (!rows.length) return curY;
    const startX = this.startX;
    const rightMargin = this.rightMargin;
    const pageWidth = this.pageWidth;
    const rowHeight = 20;

    if (curY + rowHeight > this.pageBottomThreshold) {
      doc.addPage();
      curY = onPageBreak();
      curY = this.drawTableHeader(doc, columns, curY);
    }

    doc.rect(startX, curY, pageWidth, rowHeight).fillColor('#ffffff').fill();
    doc.moveTo(startX, curY).lineTo(rightMargin, curY).lineWidth(0.8).strokeColor('#000000').stroke();
    doc.moveTo(startX, curY + rowHeight).lineTo(rightMargin, curY + rowHeight).lineWidth(1.0).strokeColor('#000000').stroke();

    doc.fontSize(6.5).font('Helvetica-Bold').fillColor('#000000');

    let colX = startX;
    const batchOnlyRows = rows.filter((r) => r?.rowType !== 'FINISHING');
    const finOnlyRows = rows.filter((r) => r?.rowType === 'FINISHING');
    const finIronSum = finOnlyRows.reduce((acc, r) => acc + (Number(r?.ironedQty) || 0), 0);
    const finPackSum = finOnlyRows.reduce((acc, r) => acc + (Number(r?.packedQty) || 0), 0);
    const currencyKeys = new Set([
      'outstandingBalance',
      'subtotal',
      'discount',
      'totalAmount',
      'paidAmount',
      'dueAmount',
      'returnAmount',
      'returnedAmount',
    ]);

    columns.forEach((col, idx) => {
      let cellText = '';
      if (idx === 0) {
        cellText = 'TOTAL';
      } else if (col.sumKey) {
        if (col.key === 'finishedQty' && col.header === 'FINISHING') {
          cellText = `Ironed: ${finIronSum.toLocaleString('en-LK')}\nPacked: ${finPackSum.toLocaleString('en-LK')}`;
        } else if (currencyKeys.has(col.key)) {
          const sumVal = rows.reduce((acc, r) => acc + (Number(r?.[col.sumKey!]) || 0), 0);
          cellText = col.key === 'discount' && sumVal > 0
            ? `-${formatCurrency(sumVal).replace('Rs. ', '')}`
            : formatCurrency(sumVal).replace('Rs. ', '');
        } else {
          const sumVal = batchOnlyRows.reduce((acc, r) => acc + (Number(r?.[col.sumKey!]) || 0), 0);
          cellText = col.key === 'cutQtyYards' ? formatYardsNum(sumVal) : formatIntCount(sumVal);
        }
      } else if (col.key === 'name') {
        cellText = `${rows.length} Customers`;
      } else if (col.key === 'status') {
        cellText =
          finOnlyRows.length > 0
            ? `${batchOnlyRows.length} Batches • ${finOnlyRows.length} Fin.`
            : `${batchOnlyRows.length} Batches`;
      } else if (col.key === 'actionType') {
        cellText = `${rows.length} Records`;
      }
      if (cellText) {
        doc.text(cellText, colX + 3, curY + 6, {
          width: col.width - 6,
          align: col.align || 'left',
          lineBreak: false,
        });
      }
      colX += col.width;
    });

    return curY + rowHeight;
  }

  /**
   * 1. GRANULAR SINGLE-MODULE REPORT GENERATION
   * Generates a focused, monochrome-optimized PDF report for the active module.
   */
  static generate(
    module: ReportModule,
    reportData: any,
    user?: { name?: string; role?: string },
    stageFilter?: string
  ): InstanceType<typeof PDFDocument> {
    const doc = new PDFDocument({
      size: 'A4',
      margin: 0,
      bufferPages: true,
    });

    const activeStage = stageFilter || reportData?.stageFilter;
    let reportTitle = MODULE_TITLES[module] || 'EXECUTIVE BUSINESS REPORT';
    if (module === 'production') {
      const normStage = String(activeStage || 'ALL STAGES').toUpperCase();
      const shortStageMap: Record<string, string> = {
        'ALL': '',
        'ALL STAGES': '',
        'CUTTING': 'CUTTING',
        'SEWING LINE': 'SEWING',
        'SEWING': 'SEWING',
        'LINE': 'SEWING',
        'SEWING_SEWN': 'SEWN',
        'SEWING_WASH_READY': 'WASH READY',
        'WASHING': 'WASHING',
        'WASH': 'WASHING',
        'FINISHING / PACKING': 'FINISHING',
        'FINISHING': 'FINISHING',
        'PACKING': 'FINISHING',
        'IN STOCK / COMPLETED': 'COMPLETED',
        'COMPLETED': 'COMPLETED',
        'IN STOCK': 'COMPLETED',
      };
      const shortTag = shortStageMap[normStage] ?? normStage;
      const isCurrentPdf = String(reportData?.viewMode || 'all').toLowerCase() === 'active';
      const modeTag = isCurrentPdf ? 'CURRENT' : 'ALL';
      reportTitle = shortTag ? `PRODUCTION AUDIT [${shortTag} • ${modeTag}]` : `PRODUCTION AUDIT [${modeTag}]`;
    }
    let dateLabel = reportData.dateFilter?.presetLabel || 'All Recorded History';
    if (module === 'expenses' && (reportData.filterCategoryName || reportData.filterSubCategoryName)) {
      const scopeParts: string[] = [];
      if (reportData.filterCategoryName) scopeParts.push(`Primary: ${reportData.filterCategoryName}`);
      if (reportData.filterSubCategoryName) scopeParts.push(`Sub: ${reportData.filterSubCategoryName}`);
      dateLabel = `${dateLabel} | Scope: ${scopeParts.join(' › ')}`;
    } else if (module === 'production' && activeStage && activeStage.toUpperCase() !== 'ALL STAGES' && activeStage.toUpperCase() !== 'ALL') {
      dateLabel = `${dateLabel} | Stage: ${activeStage}`;
    } else if (module === 'customers') {
      const f = reportData.filters || {};
      const parts: string[] = [];
      if (f.dueStatus && f.dueStatus !== 'ALL') {
        parts.push(f.dueStatus === 'WITH_DUE' ? 'With Due Only' : 'Settled Only');
      }
      if (f.customerType && f.customerType !== 'ALL') {
        parts.push(f.customerType);
      }
      if (f.search) {
        parts.push(`Search: "${f.search}"`);
      }
      dateLabel = parts.length > 0 ? `Live Snapshot (${parts.join(' • ')})` : 'Live Customer Directory Snapshot';
    }
    const generatedTimestamp = formatReportTimestamp();
    const generatedBy = user?.name ? `${user.name} (${user.role || 'Staff'})` : 'System Administrator';

    let filterNote: string | undefined = undefined;
    if (module === 'cheques') {
      const noteParts: string[] = [];
      if (reportData.filterDescription) {
        noteParts.push(reportData.filterDescription === '__EMPTY__' ? 'No Description' : reportData.filterDescription);
      }
      if (reportData.filterSearch) {
        noteParts.push(`Search: "${reportData.filterSearch}"`);
      }
      if (noteParts.length > 0) {
        filterNote = noteParts.join(' • ');
      }
    }

    const renderHeader = () => {
      return this.drawHeader(doc, reportTitle, dateLabel, generatedTimestamp, generatedBy, filterNote);
    };

    let curY = renderHeader();

    // ── KPI Summary Cards ──
    const kpiCards = getModuleKpiCards(module, reportData.summary, activeStage, reportData.tableItems, reportData?.viewMode || 'all');
    curY = this.drawKpiCards(doc, kpiCards, curY);

    // ── Data Table ──
    const columns = getModuleColumns(module, activeStage);
    curY = this.drawTableHeader(doc, columns, curY);

    let rows = reportData.tableItems || [];
    const normActiveStage = String(activeStage || 'ALL STAGES').toUpperCase().trim();
    const isAllStagesPdf = !normActiveStage || normActiveStage === 'ALL' || normActiveStage === 'ALL STAGES';
    const finItems = Array.isArray(reportData.finishingItems) ? reportData.finishingItems : [];
    if (module === 'production' && isAllStagesPdf && finItems.length > 0) {
      const mappedBatches = rows.map((b: any) => ({ ...b, rowType: 'BATCH' }));
      const mappedFin = finItems.map((fin: any) => {
        const act = String(fin?.actionType || 'IRON').toUpperCase();
        return {
          ...fin,
          rowType: 'FINISHING',
          cuttingNo: 'FINISHING',
          stageDate: fin?.dateDisplay || (fin?.date ? String(fin.date).slice(0, 10) : ''),
          productionDate: fin?.date || fin?.dateDisplay || '',
          status: `FIN • ${act}`,
          finishedQty: Number(fin?.quantity || 0),
          cutQtyYards: 0,
          lineIntakeQty: 0,
          sewnQty: 0,
          washedQty: 0,
        };
      });
      rows = [...mappedBatches, ...mappedFin].sort((a: any, b: any) => {
        const tsA = new Date(a.productionDate || a.stageDate || a.createdAt || a.date || 0).getTime() || 0;
        const tsB = new Date(b.productionDate || b.stageDate || b.createdAt || b.date || 0).getTime() || 0;
        return tsB - tsA;
      });
    }
    if (module === 'customers') {
      rows = rows.map((r: any, idx: number) => ({
        ...r,
        rowIndex: idx + 1,
      }));
    }
    if (module === 'cheques') {
      rows = rows.map((r: any) => {
        const rawStatus = String(r.statusLabel || r.status || '').toUpperCase();
        const isRealized = rawStatus === 'REALIZED' || rawStatus === 'CLEARED' || rawStatus === 'COMPLETE';
        const rawAlert = String(r.maturityAlert ?? r.alert ?? '').trim().toUpperCase();
        const cleanAlert =
          isRealized || rawAlert === 'N/A' || !rawAlert
            ? ''
            : rawAlert === 'DUE_THIS_WEEK'
            ? 'THIS WEEK'
            : rawAlert.replace(/_/g, ' ');
        return {
          ...r,
          status: isRealized ? 'COMPLETE' : (r.status || '-'),
          statusLabel: isRealized ? 'COMPLETE' : (r.statusLabel || r.status || '-'),
          maturityAlert: cleanAlert,
          alert: cleanAlert,
        };
      });
    }
    // Continuation pages (Page 2+) start at compact top margin (36pt) with table headers only — corporate letterhead is Page 1 only
    const continuationTopY = () => 36;
    curY = this.drawTableRows(doc, columns, rows, curY, continuationTopY);

    if ((module === 'production' || module === 'customers' || module === 'sales' || module === 'monthly_invoices' || module === 'cheques') && rows.length > 0) {
      curY = this.drawTableTotalsRow(doc, columns, rows, curY, continuationTopY);
    }

    // Dedicated Sales Returns & Credit Notes Table (separated from Sales Invoices)
    if (module === 'sales' && Array.isArray(reportData.returnItems) && reportData.returnItems.length > 0) {
      if (curY + 80 > 780) {
        doc.addPage();
        curY = continuationTopY();
      } else {
        curY += 16;
      }

      doc
        .fontSize(9)
        .font('Helvetica-Bold')
        .fillColor('#000000')
        .text('SALES RETURNS & CREDIT NOTES (DEDUCTIONS)', 42.5, curY);
      curY += 14;

      const returnColumns: (ColumnDef & { sumKey?: string })[] = [
        { header: 'INV #', width: 52, key: 'invoiceNumber' },
        { header: 'DATE', width: 58, key: 'dateYmd', format: (d, r) => d || fmtColomboDate(r?.createdAt) },
        { header: 'CUSTOMER', width: 115, key: 'customerName' },
        { header: 'PROCESSED BY', width: 78, key: 'salesRep', format: (v, r) => `${v || '-'} (${r?.userRole || 'SYS'})` },
        { header: 'TYPE', width: 62, key: 'type', format: (v) => (v === 'RETURN_BILL' ? 'Return Bill' : 'Item Return') },
        { header: 'NOTES', width: 85, key: 'reason' },
        { header: 'AMOUNT', width: 60.28, align: 'right', key: 'returnAmount', format: (v) => formatCurrency(v).replace('Rs. ', ''), sumKey: 'returnAmount' },
      ];

      curY = this.drawTableHeader(doc, returnColumns, curY);
      curY = this.drawTableRows(doc, returnColumns, reportData.returnItems, curY, continuationTopY);
      curY = this.drawTableTotalsRow(doc, returnColumns, reportData.returnItems, curY, continuationTopY);
    }

    // ── Sign-Off Block ──
    this.drawSignOff(doc, curY, continuationTopY);

    // ── Master Page Numbers ──
    this.applyPageNumbers(doc, `Reliance ${reportTitle}`);

    return doc;
  }

  /**
   * 2. CONSOLIDATED MASTER AUDIT REPORT GENERATION
   * Compiles all 8 domain modules (Sales, Returns, Inventory, Products, Materials, Production, GRN, Audit)
   * into a unified multi-page executive audit report with Table of Contents and Master Financial Summary.
   */
  static generateConsolidated(
    consolidatedData: any,
    user?: { name?: string; role?: string }
  ): InstanceType<typeof PDFDocument> {
    const doc = new PDFDocument({
      size: 'A4',
      margin: 0,
      bufferPages: true,
    });

    const startX = this.startX;
    const rightMargin = this.rightMargin;
    const pageWidth = this.pageWidth;
    const reportTitle = 'CONSOLIDATED MASTER AUDIT REPORT';
    const dateLabel = consolidatedData.dateFilter?.presetLabel || 'Comprehensive Audit Period';
    const generatedTimestamp = formatReportTimestamp();
    const generatedBy = user?.name ? `${user.name} (${user.role || 'Staff'})` : 'System Administrator';

    const renderHeader = (sectionTitle?: string) => {
      return this.drawHeader(
        doc,
        sectionTitle ? `${reportTitle} — ${sectionTitle}` : reportTitle,
        dateLabel,
        generatedTimestamp,
        generatedBy
      );
    };

    // ══════════════════════════════════════════════════════════════════════
    // PAGE 1: EXECUTIVE COVER & MASTER FINANCIAL AUDIT SUMMARY
    // ══════════════════════════════════════════════════════════════════════
    let curY = renderHeader();

    // Executive Subtitle
    doc.fontSize(10).font('Helvetica-Bold').fillColor('#000000').text('EXECUTIVE FINANCIAL & OPERATIONAL AUDIT SUMMARY', startX, curY);
    curY += 15;

    const master = consolidatedData.masterSummary || {};

    // Master Primary 4 KPI Cards (Financial Core)
    const primaryCards: KpiCard[] = [
      { label: 'GROSS REVENUE', value: formatCurrency(master.grossRevenue) },
      { label: 'NET SALES', value: formatCurrency(master.netSales) },
      { label: 'COLLECTED / PAID', value: formatCurrency(master.totalPaid) },
      { label: 'CUSTOMER DEBT DUE', value: formatCurrency(master.totalDue) },
    ];
    curY = this.drawKpiCards(doc, primaryCards, curY);

    // Master Secondary 4 KPI Cards (Valuation & Procurement)
    const secondaryCards: KpiCard[] = [
      { label: 'FINISHED GOODS VAL.', value: formatCurrency(master.inventoryRetailValuation) },
      { label: 'RAW MATERIALS VAL.', value: formatCurrency(master.materialsValuation) },
      { label: 'PURCHASES (GRN)', value: formatCurrency(master.supplierPurchases) },
      { label: 'SUPPLIER PAYABLES', value: formatCurrency(master.supplierDebt) },
    ];
    curY = this.drawKpiCards(doc, secondaryCards, curY);

    // Master Tertiary KPI Cards (Client-Mandated Standard: Sales - COGS = Gross Profit, Gross Profit - Expenses = Net Profit)
    const profitCards: KpiCard[] = [
      { label: 'COST OF SALE (COGS)', value: formatCurrency(master.costOfGoodsSold) },
      { label: 'GROSS PROFIT', value: formatCurrency(master.grossProfit) },
      { label: 'OPERATIONAL EXPENSES', value: formatCurrency(master.totalExpenses) },
      { label: 'NET PROFIT (BOTTOM LINE)', value: formatCurrency(master.netProfit) },
    ];
    curY = this.drawKpiCards(doc, profitCards, curY);

    // Operational KPI Cards
    const operationalCards: KpiCard[] = [
      { label: 'RETURN EVENTS VALUE', value: formatCurrency(master.totalReturnValue) },
      { label: 'WAREHOUSE UNITS', value: `${master.totalStockUnits || 0} Pcs` },
      { label: 'PRODUCTION OUTPUT', value: `${master.productionCompletedQty || 0} Pcs (${master.productionCutYards || 0} Yards Cut)` },
      { label: 'AUDITED EDITS', value: `${master.modifiedInvoices || 0} / ${master.auditedInvoices || 0}` },
    ];
    curY = this.drawKpiCards(doc, operationalCards, curY);

    // Table of Contents / Domain Audit Index Box
    doc.rect(startX, curY, pageWidth, 135).lineWidth(0.8).strokeColor('#000000').fillColor('#ffffff').fillAndStroke();
    doc.fontSize(8.5).font('Helvetica-Bold').fillColor('#000000').text('TABLE OF CONTENTS & DOMAIN AUDIT INDEX', startX + 12, curY + 10);

    const tocItems = [
      { section: 'SECTION 1', title: 'Sales & Revenue Ledger', desc: 'Customer invoices, retail vs wholesale splits, payment collection metrics' },
      { section: 'SECTION 2', title: 'Returns & Restocking Audit', desc: 'Items returned to stock, reasons breakdown, cash vs credit adjustments' },
      { section: 'SECTION 3', title: 'Inventory & Warehouse Stock', desc: 'Finished garment SKUs, unit stock levels, cost vs retail valuation' },
      { section: 'SECTION 4', title: 'Products & Sales Velocity', desc: 'Fast vs slow moving products, revenue distribution, SKU velocity' },
      { section: 'SECTION 5', title: 'Raw Materials & Fabric Ledger', desc: 'Fabric rolls/yards, weighted average cost valuation, scrap & waste logs' },
      { section: 'SECTION 6', title: 'Garment Production Pipeline', desc: 'Production batches, cutting yardage, stage throughput, and stock sync status' },
      { section: 'SECTION 7', title: 'Suppliers & Goods Received Notes', desc: 'Inward GRN purchase totals, vendor disbursements, outstanding debt' },
      { section: 'SECTION 8', title: 'Expenses & Operational Outflows', desc: 'Itemized operational expenditures, overheads, and category cash ledger' },
      { section: 'SECTION 9', title: 'Invoice Modifications & Security Trail', desc: 'Audit trail of modified sales records, cashier revision frequency' },
    ];

    let tocY = curY + 26;
    tocItems.forEach((item, i) => {
      const isCol2 = i >= 4;
      const colX = isCol2 ? startX + (pageWidth / 2) + 6 : startX + 12;
      const rowY = isCol2 ? tocY + ((i - 4) * 21) : tocY + (i * 21);

      doc.fontSize(7).font('Helvetica-Bold').fillColor('#000000').text(`${item.section}: ${item.title}`, colX, rowY);
      doc.fontSize(6).font('Helvetica').fillColor('#444444').text(item.desc, colX, rowY + 9, { width: (pageWidth / 2) - 20 });
    });

    curY += 132;

    // Executive Notice Box
    doc.rect(startX, curY, pageWidth, 42).lineWidth(0.8).strokeColor('#000000').fillColor('#f8fafc').fillAndStroke();
    doc.fontSize(7).font('Helvetica-Bold').fillColor('#000000').text('EXECUTIVE AUDIT NOTICE & LEDGER VERIFICATION', startX + 10, curY + 8);
    doc.fontSize(6.5).font('Helvetica').fillColor('#333333').text(
      'This Consolidated Master Audit Report aggregates verified operational ledger data across all business domains. ' +
      'All inventory counts, revenue totals, supplier disbursements, and production logs have been cross-checked ' +
      'against physical counts and database transaction records.',
      startX + 10,
      curY + 18,
      { width: pageWidth - 20, lineBreak: true }
    );

    // ══════════════════════════════════════════════════════════════════════
    // DETAILED SECTIONS (1 TO 8)
    // ══════════════════════════════════════════════════════════════════════
    const sectionKeys: ReportModule[] = [
      'sales',
      'returns',
      'inventory',
      'products',
      'materials',
      'production',
      'suppliers',
      'audit',
    ];

    const sectionsData = consolidatedData.sections || {};

    sectionKeys.forEach((mod, sIndex) => {
      // Each major domain starts on its own fresh page for pristine executive presentation
      doc.addPage();
      const secTitle = `SEC ${sIndex + 1}: ${MODULE_TITLES[mod]}`;
      curY = renderHeader(secTitle);

      const modData = sectionsData[mod] || {};

      // Section KPI Cards
      const modKpiCards = getModuleKpiCards(mod, modData.summary);
      curY = this.drawKpiCards(doc, modKpiCards, curY);

      // Section Table Header
      const columns = getModuleColumns(mod);
      curY = this.drawTableHeader(doc, columns, curY);

      // Section Table Rows
      const rows = modData.tableItems || [];
      if (rows.length === 0) {
        doc.rect(startX, curY, pageWidth, 24).fillColor('#ffffff').strokeColor('#e2e8f0').lineWidth(0.4).fillAndStroke();
        doc.fontSize(7.5).font('Helvetica').fillColor('#555555').text('No recorded ledger entries found for this module in the selected period.', startX, curY + 8, { width: pageWidth, align: 'center' });
        curY += 28;
      } else {
        curY = this.drawTableRows(doc, columns, rows, curY, () => 36);
      }
    });

    // ── Sign-Off Block on Final Page ──
    this.drawSignOff(doc, curY, () => 36);

    // ── Master Page Numbers ──
    this.applyPageNumbers(doc, 'Reliance Consolidated Master Audit Report');

    return doc;
  }
}
