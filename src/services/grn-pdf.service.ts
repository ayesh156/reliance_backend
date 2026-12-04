import PDFDocument from 'pdfkit';
import path from 'path';
import fs from 'fs';

export class GrnPdfService {
  /**
   * Generate A4 Goods Received Note (GRN) PDF identical to standard business layout
   */
  static generate(purchase: any): InstanceType<typeof PDFDocument> {
    const doc = new PDFDocument({
      size: 'A4',
      margin: 36,
      bufferPages: true,
    });

    // Strict vertical pagination bounds: 20pt breathing room above the bottom page-number bar
    const PAGE_TOP = 36;
    const PAGE_BOTTOM = doc.page.height - 56;

    const grnNo = purchase.invoiceNumber || `PO-${String(purchase.id).padStart(4, '0')}`;
    const dateStr = purchase.purchaseDate
      ? new Date(purchase.purchaseDate).toISOString().split('T')[0]
      : new Date().toISOString().split('T')[0];

    const total = Number(purchase.totalAmount || 0);
    const paid = Number(purchase.paidAmount || 0);
    const due = Math.max(0, total - paid);
    const paymentMethod = purchase.paymentMethod ? String(purchase.paymentMethod).toUpperCase() : 'CASH';

    const startX = 42.5; 
    const rightMargin = 552.78; 
    const pageWidth = rightMargin - startX;
    const headerTop = 51;

    // Header Logo & Brand
    const potentialPaths = [
      path.resolve(process.cwd(), 'public', 'images', 'logo.jpg'),
      path.resolve(process.cwd(), 'public', 'logo.jpg'),
      path.resolve(process.cwd(), 'dist', 'public', 'images', 'logo.jpg'),
    ];
    const logoPath = potentialPaths.find((p) => fs.existsSync(p));

    let brandTextX = startX;
    if (logoPath && fs.existsSync(logoPath) && fs.statSync(logoPath).size > 0) {
      try {
        doc.image(logoPath, startX, headerTop - 3, { width: 62, height: 62 });
        brandTextX = startX + 74; 
      } catch (e) {
        brandTextX = startX;
      }
    }

    doc.fontSize(22).font('Helvetica-Bold').fillColor('#000000').text('RELIANCE', brandTextX, headerTop - 3);
    doc.fontSize(7.5).font('Helvetica-Bold').fillColor('#111111').text('BRANDED MENS CLOTHING', brandTextX, headerTop + 24, { characterSpacing: 2 });
    doc.fontSize(8).font('Helvetica').fillColor('#222222').text('Mawarala Road, Makandura, Matara.', brandTextX, headerTop + 36);
    doc.font('Helvetica-Bold').text('Tel: ', brandTextX, headerTop + 47, { continued: true }).font('Helvetica').text('041-2268739, 071-1350123');
    doc.font('Helvetica-Bold').text('Web: ', brandTextX, headerTop + 58, { continued: true }).font('Helvetica').text('relianceapparel.lk');

    // ⭐ GOODS RECEIVED NOTE මාතෘකාව විශාල කර (STOCK-IN VOUCHER) ඉවත් කිරීම
    doc.fontSize(21).font('Helvetica-Bold').fillColor('#000000').text('GOODS RECEIVED NOTE', 260, headerTop - 2, { width: 292.78, align: 'right', characterSpacing: 1 });

    const metaY = headerTop + 26; // ⭐ ඉඩ ප්‍රමාණය ප්‍රශස්ත කිරීම සඳහා මෙටා දත්ත පෙළ මඳක් ඉහළට ගැනීම
    doc.fontSize(8).font('Helvetica-Bold').fillColor('#444444').text('GRN / PO NO:', 380, metaY, { width: 85, align: 'right' });
    doc.fontSize(9.5).font('Helvetica-Bold').fillColor('#000000').text(grnNo, 470, metaY - 1, { width: 82.78, align: 'right' });

    doc.fontSize(8).font('Helvetica-Bold').fillColor('#444444').text('RECEIVED DATE:', 380, metaY + 14, { width: 85, align: 'right' });
    doc.fontSize(8.6).font('Helvetica').fillColor('#000000').text(dateStr, 470, metaY + 13.5, { width: 82.78, align: 'right' });

    // Divider
    const dividerY = headerTop + 68;
    doc.moveTo(startX, dividerY).lineTo(rightMargin, dividerY).lineWidth(1.2).strokeColor('#000000').stroke();

    // Supplier Section
    const suppTop = dividerY + 10;
    doc.fontSize(8).font('Helvetica-Bold').fillColor('#000000').text('SUPPLIER DETAILS', startX, suppTop);
    doc.fontSize(10).font('Helvetica-Bold').text(purchase.shop?.name || 'Unknown Supplier', startX, suppTop + 14);
    doc.fontSize(8.5).font('Helvetica').text(`Phone: ${purchase.shop?.phone || '-'} | Contact: ${purchase.shop?.contactPerson || '-'}`, startX, suppTop + 27);

    // Items Table
    const tableTop = suppTop + 48;
    const colWidths = { num: 25.5, code: 80, name: 195, qty: 65, cost: 70, total: 74.78 };
    const colX = {
      num: startX,
      code: startX + colWidths.num,
      name: startX + colWidths.num + colWidths.code,
      qty: startX + colWidths.num + colWidths.code + colWidths.name,
      cost: startX + colWidths.num + colWidths.code + colWidths.name + colWidths.qty,
      total: startX + colWidths.num + colWidths.code + colWidths.name + colWidths.qty + colWidths.cost,
    };

    const drawGrnTableHeader = (y: number): number => {
      doc.moveTo(startX, y).lineTo(rightMargin, y).lineWidth(1.2).strokeColor('#000000').stroke();
      const thY = y + 6;
      doc.fontSize(8).font('Helvetica-Bold').fillColor('#000000');
      doc.text('#', colX.num, thY, { width: colWidths.num, align: 'center', lineBreak: false });
      doc.text('ITEM CODE', colX.code + 3, thY, { width: colWidths.code, lineBreak: false });
      doc.text('MATERIAL DESCRIPTION', colX.name + 3, thY, { width: colWidths.name, lineBreak: false });
      doc.text('RECEIVED QTY', colX.qty, thY, { width: colWidths.qty, align: 'center', lineBreak: false });
      doc.text('UNIT COST', colX.cost, thY, { width: colWidths.cost, align: 'right', lineBreak: false });
      doc.text('TOTAL AMOUNT', colX.total, thY, { width: colWidths.total - 3, align: 'right', lineBreak: false });
      doc.moveTo(startX, y + 18).lineTo(rightMargin, y + 18).lineWidth(1.2).strokeColor('#000000').stroke();
      return y + 24;
    };

    let curY = drawGrnTableHeader(tableTop);

    /**
     * Centralized explicit pagination guard for GRN PDF.
     * Pre-checks `neededHeight` against `PAGE_BOTTOM`, adds a page, resets `curY = PAGE_TOP`,
     * and optionally re-draws the table header.
     */
    const ensureSpace = (neededHeight: number, onNewPage?: () => void): number => {
      if (curY + neededHeight > PAGE_BOTTOM) {
        doc.addPage();
        curY = PAGE_TOP;
        if (onNewPage) {
          onNewPage();
        }
      }
      return curY;
    };

    (purchase.items || []).forEach((item: any, idx: number) => {
      const mat = item.rawMaterialItem || {};
      const unit = mat.unit ? mat.unit.toLowerCase() : '';
      const matName = mat.name || 'Raw Material Item';

      doc.fontSize(8.5).font('Helvetica-Bold');
      const nameHeight = doc.heightOfString(matName, { width: colWidths.name - 6 });
      const rowHeight = Math.max(20, nameHeight + 8);

      curY = ensureSpace(rowHeight, () => {
        curY = drawGrnTableHeader(curY);
      });

      doc.fontSize(8.5).font('Helvetica').fillColor('#444444').text(String(idx + 1), colX.num, curY, { width: colWidths.num, align: 'center', lineBreak: false });
      doc.font('Helvetica-Bold').fillColor('#000000').text(mat.code || '-', colX.code + 3, curY, { width: colWidths.code, lineBreak: false });
      doc.text(matName, colX.name + 3, curY, { width: colWidths.name - 6 });
      doc.text(`${item.quantity} ${unit}`, colX.qty, curY, { width: colWidths.qty, align: 'center', lineBreak: false });
      doc.font('Helvetica').text(`Rs. ${Number(item.pricePerUnit).toLocaleString()}`, colX.cost, curY, { width: colWidths.cost, align: 'right', lineBreak: false });
      doc.font('Helvetica-Bold').text(`Rs. ${Number(item.rowTotal || (item.quantity * item.pricePerUnit)).toLocaleString()}`, colX.total, curY, { width: colWidths.total - 3, align: 'right', lineBreak: false });

      curY += rowHeight;
      doc.moveTo(startX, curY - 3).lineTo(rightMargin, curY - 3).lineWidth(0.5).strokeColor('#cccccc').dash(2, { space: 2 }).stroke().undash();
    });

    // Summary Section
    const sumWidth = 265;
    const sumX = rightMargin - sumWidth;
    const labelWidth = 155;
    const valX = sumX + labelWidth;
    const valWidth = sumWidth - labelWidth; // 110pt
    curY += 10;

    const renderSummaryRow = (label: string, value: string, isBold = false, fontSize = 9, valColor = '#000000') => {
      curY = ensureSpace(18);
      doc.fontSize(fontSize).font(isBold ? 'Helvetica-Bold' : 'Helvetica').fillColor('#000000').text(label, sumX, curY, { width: labelWidth, align: 'left' });
      doc.font('Helvetica-Bold').fillColor(valColor).text(value, valX, curY, { width: valWidth, align: 'right' });
      curY += 16;
    };

    renderSummaryRow('Total Stock-In Value:', `Rs. ${total.toLocaleString('en-LK', { minimumFractionDigits: 2 })}`, true, 9);
    renderSummaryRow(`Paid Amount (${paymentMethod}):`, `Rs. ${paid.toLocaleString('en-LK', { minimumFractionDigits: 2 })}`, false, 8.8);

    curY = ensureSpace(24);
    doc.moveTo(sumX, curY - 2).lineTo(rightMargin, curY - 2).lineWidth(1).strokeColor('#000000').stroke();
    curY += 3;
    renderSummaryRow('Outstanding Due Balance:', `Rs. ${due.toLocaleString('en-LK', { minimumFractionDigits: 2 })}`, true, 10, due > 0 ? '#b91c1c' : '#15803d');
    doc.moveTo(sumX, curY).lineTo(rightMargin, curY).lineWidth(1.5).strokeColor('#000000').stroke();

    // Atomic Keep-Together Signatures & Footer Block
    const signatureAndFooterHeight = 92;
    curY = ensureSpace(signatureAndFooterHeight);
    const sigY = Math.max(curY + 22, PAGE_BOTTOM - 70);
    const sigW = 95;
    const sigGap = (pageWidth - sigW * 4) / 3;
    ['STORE KEEPER', 'CHECKED BY (QUALITY)', 'WAREHOUSE OFFICER', 'AUTHORIZED MANAGER'].forEach((title, i) => {
      const sX = startX + i * (sigW + sigGap);
      doc.moveTo(sX, sigY).lineTo(sX + sigW, sigY).lineWidth(0.75).strokeColor('#000000').stroke();
      doc.fontSize(6.5).font('Helvetica-Bold').fillColor('#000000').text(title, sX, sigY + 4, { width: sigW, align: 'center', characterSpacing: 0.5, lineBreak: false });
    });

    const footerLineY = sigY + 38;
    doc.moveTo(startX, footerLineY).lineTo(rightMargin, footerLineY).lineWidth(0.75).strokeColor('#000000').stroke();
    doc.fontSize(8.5).font('Helvetica-Bold').fillColor('#000000').text('RELIANCE CLOTHING · WAREHOUSE & INVENTORY DIVISION', startX, footerLineY + 8, { width: pageWidth, align: 'center', characterSpacing: 1.1, lineBreak: false });
    doc.fontSize(7.5).font('Helvetica').fillColor('#222222').text('Goods received are verified and entered into raw material stock ledger. For inquiries contact warehouse manager.', startX, footerLineY + 20, { width: pageWidth, align: 'center', lineBreak: false });

    // Two-pass Page X of Y numbering
    const range = doc.bufferedPageRange();
    for (let i = 0; i < range.count; i++) {
      doc.switchToPage(range.start + i);
      const prevBottomMargin = doc.page.margins.bottom;
      doc.page.margins.bottom = 0;
      doc
        .fontSize(7.5)
        .font('Helvetica')
        .fillColor('#666666')
        .text(`Page ${i + 1} of ${range.count}`, startX, doc.page.height - 24, {
          width: pageWidth,
          align: 'right',
          lineBreak: false,
        });
      doc.page.margins.bottom = prevBottomMargin;
    }

    return doc;
  }
}