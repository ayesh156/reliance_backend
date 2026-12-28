import { prisma } from '../lib/prisma.ts';
import { CustomerType, OrderStatus } from '@prisma/client';
import { HttpException } from '../middleware/error.middleware.ts';
import { isValidSriLankanPhone, isValidSriLankanNIC } from '../utils/validators.ts';
import { PaymentService } from './payment.service.ts';
import { resolveDateFilter, formatColomboYMD } from './report.service.ts';
import { parseOrderStructuredNotes } from './order.service.ts';
import { computeReconciledOrderAmounts } from '../utils/orderLedger.ts';
import { consolidatePhysicalCheques } from '../utils/chequeConsolidator.ts';

function resolveTownName(city?: string | null, address?: string | null): string {
  const toTitle = (s: string) =>
    s
      .trim()
      .toLowerCase()
      .replace(/\b\w/g, (ch) => ch.toUpperCase());

  if (city && city.trim()) {
    return toTitle(city);
  }
  if (address && address.trim()) {
    const parts = address
      .split(',')
      .map((x) => x.trim())
      .filter(Boolean);
    if (parts.length > 0) {
      return toTitle(parts[parts.length - 1]);
    }
  }
  return 'Unassigned';
}

export class CustomerService {
  /**
   * Fetch customers with connection pool protection, explicit projection, query limits,
   * and live dynamic debt reconciliation against active non-cancelled invoice ledgers.
   */
  async getCustomers(query?: string, type?: CustomerType) {
    const cleanQuery = query ? query.trim().slice(0, 100) : undefined;

    const customers = await prisma.customer.findMany({
      where: {
        isActive: true, // ⭐ Exclude archived customers
        ...(type ? { type } : {}),
        ...(cleanQuery
          ? {
              OR: [
                { name: { contains: cleanQuery } },
                { phone: { contains: cleanQuery } },
                { nic: { contains: cleanQuery } },
              ],
            }
          : {}),
      },
      select: {
        id: true,
        name: true,
        phone: true,
        type: true,
        email: true,
        address: true,
        city: true,
        creditLimit: true,
        outstandingBalance: true,
        notes: true,
        nic: true,
        repId: true,
        createdAt: true,
        updatedAt: true,
        rep: {
          select: { id: true, name: true },
        },
        orders: {
          where: { status: { not: 'CANCELLED' } },
          select: {
            totalAmount: true,
            paidAmount: true,
            subtotal: true,
            discount: true,
            notes: true,
            isReturnBill: true,
            paymentMethod: true,
            payments: {
              select: {
                method: true,
                amount: true,
                chequeStatus: true,
              },
            },
          },
        },
      },
      orderBy: { createdAt: 'desc' },
      take: 200,
    });

    // Reconcile and calculate live dynamic debt for each customer,
    // preserving any opening / initial ledger balance recorded on customer profile.
    return customers.map((c) => {
      let positiveInvoiceDue = 0;
      let totalReturnCreditAppliedToOrders = 0;
      let totalCreditReturnBills = 0;
      let totalHealedDueDelta = 0;

      for (const o of c.orders) {
        const reconciled = computeReconciledOrderAmounts(o);
        if (reconciled.isReturnBill) {
          const method = String(o.paymentMethod || '').toUpperCase();
          if (method !== 'CASH') {
            totalCreditReturnBills += Math.abs(reconciled.effectiveTotal);
          }
        } else {
          positiveInvoiceDue += reconciled.effectiveDue;
          totalHealedDueDelta += reconciled.healedDueDelta;
          for (const p of (o.payments || [])) {
            if (String(p.method || '').toUpperCase() === 'RETURN_CREDIT') {
              totalReturnCreditAppliedToOrders += Math.max(0, Number(p.amount) || 0);
            }
          }
        }
      }

      const unappliedReturnCredit = Math.max(0, Math.round((totalCreditReturnBills - totalReturnCreditAppliedToOrders) * 100) / 100);
      const reconciledDebt = Math.max(0, Math.round((positiveInvoiceDue - unappliedReturnCredit) * 100) / 100);
      const storedBal = Math.round((Number(c.outstandingBalance) || 0) * 100) / 100;
      // Subtract any un-synced order due healed by embedded returns or realized cheques, while preserving opening balances.
      const adjustedStoredBal = Math.max(0, Math.round((storedBal - totalHealedDueDelta) * 100) / 100);
      const effectiveDue = Math.max(adjustedStoredBal, reconciledDebt);
      const { orders: _orders, ...rest } = c;

      return {
        ...rest,
        outstandingBalance: effectiveDue,
        totalOutstandingDue: effectiveDue,
      };
    }).sort((a, b) => {
      const aTown = (a.city || '').trim();
      const bTown = (b.city || '').trim();
      if (!aTown && bTown) return 1;
      if (aTown && !bTown) return -1;
      const townCmp = aTown.localeCompare(bTown, undefined, { sensitivity: 'base' });
      if (townCmp !== 0) return townCmp;
      return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
    });
  }

  /**
   * Retrieve a single customer profile by primary key ID with live reconciled debt
   */
  async getCustomerById(id: number) {
    // Automatically reconcile matured cheques for this customer before retrieving profile
    try {
      await PaymentService.reconcileMaturedCheques({ customerId: Number(id) });
    } catch (reconcileErr) {
      console.error('[CustomerService.getCustomerById] Warning: Failed to reconcile matured cheques:', reconcileErr);
    }

    const customer = await prisma.customer.findUnique({
      where: { id: Number(id) },
      include: {
        rep: { select: { id: true, name: true } },
        orders: {
          take: 20,
          orderBy: { createdAt: 'desc' },
          select: {
            id: true,
            invoiceNumber: true,
            totalAmount: true,
            paidAmount: true,
            status: true,
            source: true,
            createdAt: true,
          },
        },
      },
    });

    if (!customer) {
      throw new HttpException(404, 'Customer record not found');
    }

    const allActiveOrders = await prisma.order.findMany({
      where: { customerId: Number(id), status: { not: 'CANCELLED' } },
      select: {
        id: true,
        totalAmount: true,
        paidAmount: true,
        subtotal: true,
        discount: true,
        notes: true,
        status: true,
        isReturnBill: true,
        paymentMethod: true,
        payments: {
          select: { method: true, amount: true, chequeStatus: true },
        },
      },
    });

    let positiveInvoiceDue = 0;
    let totalReturnCreditAppliedToOrders = 0;
    let totalCreditReturnBills = 0;
    let totalHealedDueDelta = 0;

    for (const o of allActiveOrders) {
      const reconciled = computeReconciledOrderAmounts(o);
      if (reconciled.isReturnBill) {
        if (String(o.paymentMethod || '').toUpperCase() !== 'CASH') {
          totalCreditReturnBills += Math.abs(reconciled.effectiveTotal);
        }
      } else {
        positiveInvoiceDue += reconciled.effectiveDue;
        totalHealedDueDelta += reconciled.healedDueDelta;

        // Heal out-of-sync Order rows (e.g. legacy embedded returns or realized cheques with paidAmount = 0)
        const targetStatus = reconciled.effectiveDue <= 0.01 ? OrderStatus.PAID : o.status;
        if (reconciled.needsOrderSync || o.status !== targetStatus) {
          await prisma.order.update({
            where: { id: o.id },
            data: {
              totalAmount: reconciled.effectiveTotal,
              paidAmount: reconciled.effectivePaid,
              status: targetStatus,
              updatedAt: new Date(),
            },
          });
        }

        for (const p of (o.payments || [])) {
          if (String(p.method || '').toUpperCase() === 'RETURN_CREDIT') {
            totalReturnCreditAppliedToOrders += Math.max(0, Number(p.amount) || 0);
          }
        }
      }
    }
    const unappliedReturnCredit = Math.max(0, Math.round((totalCreditReturnBills - totalReturnCreditAppliedToOrders) * 100) / 100);
    const reconciledDebt = Math.max(0, Math.round((positiveInvoiceDue - unappliedReturnCredit) * 100) / 100);
    const storedBal = Math.round((Number(customer.outstandingBalance) || 0) * 100) / 100;
    const adjustedStoredBal = Math.max(0, Math.round((storedBal - totalHealedDueDelta) * 100) / 100);
    const effectiveDue = Math.max(adjustedStoredBal, reconciledDebt);

    // Sync customer.outstandingBalance if open invoices exceed stored balance OR orders were healed
    if (Math.abs(storedBal - effectiveDue) > 0.01 && (storedBal < reconciledDebt || totalHealedDueDelta > 0.01)) {
      await prisma.customer.update({
        where: { id: Number(id) },
        data: { outstandingBalance: effectiveDue },
      });
    }

    return {
      ...customer,
      outstandingBalance: effectiveDue,
      totalOutstandingDue: effectiveDue,
    };
  }

  /**
   * Create a new retail or wholesale customer with duplicate phone validation
   */
  async createCustomer(data: {
    name: string;
    phone: string;
    type?: CustomerType;
    email?: string;
    address?: string;
    city?: string;
    creditLimit?: number;
    outstandingBalance?: number;
    notes?: string;
    nic?: string;
    repId?: number;
  }) {
    const cleanPhone = data.phone.trim();
    if (!data.name.trim() || !cleanPhone) {
      throw new HttpException(400, 'Customer name and phone number are required');
    }

    // Validate Sri Lankan phone number format
    if (!isValidSriLankanPhone(cleanPhone)) {
      throw new HttpException(400, 'Invalid Sri Lankan phone number (Use 07XXXXXXXX, 0XXXXXXXXX, or +94...)');
    }

    // Validate Sri Lankan NIC if provided
    if (data.nic && data.nic.trim()) {
      if (!isValidSriLankanNIC(data.nic.trim())) {
        throw new HttpException(400, 'Invalid Sri Lankan NIC (Requires 9 digits + V/X or 12 digits)');
      }
    }

    const existing = await prisma.customer.findUnique({
      where: { phone: cleanPhone },
      select: { id: true },
    });

    if (existing) {
      throw new HttpException(400, `A customer with phone ${cleanPhone} already exists`);
    }

    // Email format validation
    let cleanEmail: string | null = null;
    if (data.email && data.email.trim()) {
      cleanEmail = data.email.trim().toLowerCase();
      const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
      if (!emailRegex.test(cleanEmail)) {
        throw new HttpException(400, 'Invalid customer email address format');
      }
    }

    const sanitizedCreditLimit = Math.max(0, Number(data.creditLimit) || 0);
    const sanitizedOutstandingBalance = Number(data.outstandingBalance) || 0;

    const resolvedCity = resolveTownName(data.city, data.address);

    return prisma.customer.create({
      data: {
        name: data.name.trim().slice(0, 100),
        phone: cleanPhone,
        type: data.type || CustomerType.RETAIL,
        email: cleanEmail,
        address: data.address?.trim() ? data.address.trim().slice(0, 255) : null,
        city: resolvedCity !== 'Unassigned' ? resolvedCity.slice(0, 100) : null,
        creditLimit: sanitizedCreditLimit,
        outstandingBalance: sanitizedOutstandingBalance,
        notes: data.notes?.trim() ? data.notes.trim().slice(0, 500) : null,
        nic: data.nic?.trim() ? data.nic.trim().slice(0, 20) : null,
        repId: data.repId && !isNaN(Number(data.repId)) && Number(data.repId) > 0 ? Number(data.repId) : null,
      },
    });
  }

  /**
   * Update an existing customer profile details and credit configuration
   */
  async updateCustomer(
    id: number,
    data: {
      name?: string;
      phone?: string;
      type?: CustomerType;
      email?: string;
      address?: string;
      city?: string;
      creditLimit?: number;
      outstandingBalance?: number;
      notes?: string;
      nic?: string;
      repId?: number;
    }
  ) {
    const customer = await prisma.customer.findUnique({ where: { id: Number(id) } });
    if (!customer) {
      throw new HttpException(404, 'Customer record not found');
    }

    if (data.phone && data.phone.trim() !== customer.phone) {
      const cleanPhone = data.phone.trim();
      if (!isValidSriLankanPhone(cleanPhone)) {
        throw new HttpException(400, 'Invalid Sri Lankan phone number');
      }

      const duplicate = await prisma.customer.findUnique({
        where: { phone: cleanPhone },
        select: { id: true },
      });
      if (duplicate) {
        throw new HttpException(400, `Phone number ${cleanPhone} is already used`);
      }
    }

    // Update එකේදී email validate කිරීම
    let updatedEmail: string | null | undefined = undefined;
    if (data.email !== undefined) {
      if (data.email && data.email.trim()) {
        const val = data.email.trim().toLowerCase();
        const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
        if (!emailRegex.test(val)) {
          throw new HttpException(400, 'Invalid customer email address format');
        }
        updatedEmail = val;
      } else {
        updatedEmail = null;
      }
    }

    const updatedCreditLimit = data.creditLimit !== undefined
      ? Math.max(0, Number(data.creditLimit) || 0)
      : undefined;

    let updatedOutstandingBalance = data.outstandingBalance !== undefined
      ? Number(data.outstandingBalance) || 0
      : undefined;

    // Financial Safety Guard: prevent accidental zero-overwrites from wiping active invoice debt
    if (updatedOutstandingBalance !== undefined) {
      const activeDebtOrders = await prisma.order.findMany({
        where: { customerId: Number(id), status: { not: 'CANCELLED' } },
        select: { totalAmount: true, paidAmount: true },
      });
      const computedInvoiceDebt = activeDebtOrders.reduce(
        (sum, o) => sum + Math.max(0, (Number(o.totalAmount) || 0) - (Number(o.paidAmount) || 0)),
        0
      );
      if (computedInvoiceDebt > 0 && updatedOutstandingBalance < computedInvoiceDebt) {
        updatedOutstandingBalance = Math.round(computedInvoiceDebt * 100) / 100;
      }
    }

    return prisma.customer.update({
      where: { id: Number(id) },
      data: {
        ...(data.name ? { name: data.name.trim().slice(0, 100) } : {}),
        ...(data.phone ? { phone: data.phone.trim() } : {}),
        ...(data.type ? { type: data.type } : {}),
        email: updatedEmail,
        address: data.address !== undefined ? (data.address ? data.address.trim().slice(0, 255) : null) : undefined,
        city: data.city !== undefined ? (data.city ? data.city.trim().slice(0, 100) : null) : undefined,
        creditLimit: updatedCreditLimit,
        ...(updatedOutstandingBalance !== undefined ? { outstandingBalance: updatedOutstandingBalance } : {}),
        notes: data.notes !== undefined ? (data.notes ? data.notes.trim().slice(0, 500) : null) : undefined,
        nic: data.nic !== undefined ? (data.nic ? data.nic.trim().slice(0, 20) : null) : undefined,
        repId: data.repId !== undefined ? (data.repId && !isNaN(Number(data.repId)) && Number(data.repId) > 0 ? Number(data.repId) : null) : undefined,
      },
    });
  }

  /**
   * Reconcile customer outstanding balances with actual active invoice debts.
   * Updates any customer whose stored outstandingBalance does not match the sum of open invoices (creditDue > 0).
   */
  async reconcileCustomerBalances(customerId?: number) {
    // Reconcile matured cheques before recalculating active customer balances
    try {
      await PaymentService.reconcileMaturedCheques(customerId ? { customerId: Number(customerId) } : undefined);
    } catch (reconcileErr) {
      console.error('[CustomerService.reconcileCustomerBalances] Warning: Failed to reconcile matured cheques:', reconcileErr);
    }

    const whereClause = {
      ...(customerId ? { id: Number(customerId) } : {}),
      isActive: true,
    };

    const customers = await prisma.customer.findMany({
      where: whereClause,
      include: {
        orders: {
          where: { status: { not: 'CANCELLED' } },
          select: {
            id: true,
            totalAmount: true,
            paidAmount: true,
            subtotal: true,
            discount: true,
            notes: true,
            status: true,
            isReturnBill: true,
            paymentMethod: true,
            payments: {
              select: { method: true, amount: true, chequeStatus: true },
            },
          },
        },
      },
    });

    const reconciled: Array<{ id: number; name: string; oldBalance: number; newBalance: number }> = [];

    for (const c of customers) {
      let positiveInvoiceDue = 0;
      let totalReturnCreditAppliedToOrders = 0;
      let totalCreditReturnBills = 0;
      let totalHealedDueDelta = 0;

      for (const o of c.orders) {
        const orderReconciled = computeReconciledOrderAmounts(o);
        if (orderReconciled.isReturnBill) {
          if (String(o.paymentMethod || '').toUpperCase() !== 'CASH') {
            totalCreditReturnBills += Math.abs(orderReconciled.effectiveTotal);
          }
        } else {
          positiveInvoiceDue += orderReconciled.effectiveDue;
          totalHealedDueDelta += orderReconciled.healedDueDelta;

          const targetStatus = orderReconciled.effectiveDue <= 0.01 ? OrderStatus.PAID : o.status;
          if (orderReconciled.needsOrderSync || o.status !== targetStatus) {
            await prisma.order.update({
              where: { id: o.id },
              data: {
                totalAmount: orderReconciled.effectiveTotal,
                paidAmount: orderReconciled.effectivePaid,
                status: targetStatus,
                updatedAt: new Date(),
              },
            });
          }

          for (const p of (o.payments || [])) {
            if (String(p.method || '').toUpperCase() === 'RETURN_CREDIT') {
              totalReturnCreditAppliedToOrders += Math.max(0, Number(p.amount) || 0);
            }
          }
        }
      }

      const unappliedReturnCredit = Math.max(0, Math.round((totalCreditReturnBills - totalReturnCreditAppliedToOrders) * 100) / 100);
      const roundedDebt = Math.max(0, Math.round((positiveInvoiceDue - unappliedReturnCredit) * 100) / 100);
      const storedDebt = Math.round((Number(c.outstandingBalance) || 0) * 100) / 100;
      const adjustedStoredDebt = Math.max(0, Math.round((storedDebt - totalHealedDueDelta) * 100) / 100);
      const targetDebt = Math.max(adjustedStoredDebt, roundedDebt);

      if (Math.abs(storedDebt - targetDebt) > 0.01 && (storedDebt < roundedDebt || totalHealedDueDelta > 0.01)) {
        await prisma.customer.update({
          where: { id: c.id },
          data: { outstandingBalance: targetDebt },
        });
        reconciled.push({
          id: c.id,
          name: c.name,
          oldBalance: storedDebt,
          newBalance: targetDebt,
        });
      }
    }

    return {
      success: true,
      totalChecked: customers.length,
      reconciledCount: reconciled.length,
      reconciled,
    };
  }

  /**
   * Delete customer record after verifying zero active debt and relational audit history
   */
  async deleteCustomer(id: number) {
    const customer = await prisma.customer.findUnique({
      where: { id: Number(id) },
      include: {
        orders: {
          select: {
            id: true,
            totalAmount: true,
            paidAmount: true,
            status: true,
          },
        },
      },
    });

    if (!customer) {
      throw new HttpException(404, 'Customer record not found');
    }

    // Financial Guard: Check if unpaid credit exists
    const activeDebt = customer.orders.reduce((sum, o) => {
      if (o.status === 'CANCELLED') return sum;
      return sum + Math.max(0, (Number(o.totalAmount) || 0) - (Number(o.paidAmount) || 0));
    }, 0);

    if (activeDebt > 0.01) {
      throw new HttpException(400, `Cannot delete customer with outstanding debt of Rs. ${activeDebt.toFixed(2)}`);
    }

    // Orders තිබේ නම් (Debt = 0 අවස්ථාවේදී) customer deactivate කර list එකෙන් hide කිරීම
    if (customer.orders.length > 0) {
      await prisma.customer.update({
        where: { id: Number(id) },
        data: { isActive: false },
      });
      return { success: true, message: 'Customer archived and hidden from directory.' };
    }

    await prisma.customer.delete({ where: { id: Number(id) } });
    return { success: true, message: 'Customer deleted successfully.' };
  }

  /**
   * Town-Grouped Monthly Sales & Reconciled Outstanding Summary (Customers Section).
   * - Towns sorted strictly ASC (with 'Unassigned' placed at the bottom).
   * - Shops under each Town sorted strictly ASC.
   * - Aggregated strictly by customerId using Asia/Colombo month boundaries.
   */
  async getTownGroupedMonthlySummary(params: {
    month?: number;
    year?: number;
    withOutstandingOnly?: boolean;
    search?: string;
    type?: CustomerType;
  } = {}) {
    try {
      await PaymentService.reconcileMaturedCheques();
    } catch (err) {
      console.error('[CustomerService.getTownGroupedMonthlySummary] Warning: reconcileMaturedCheques failed:', err);
    }

    const dateFilter = resolveDateFilter({
      month: params.month,
      year: params.year,
    });
    const { startDate, endDate } = dateFilter;

    const customers = await prisma.customer.findMany({
      where: {
        isActive: true,
        ...(params.type ? { type: params.type } : {}),
      },
      select: {
        id: true,
        name: true,
        phone: true,
        type: true,
        email: true,
        address: true,
        city: true,
        creditLimit: true,
        outstandingBalance: true,
        nic: true,
        repId: true,
        rep: { select: { id: true, name: true } },
        orders: {
          where: { status: { not: OrderStatus.CANCELLED } },
          select: {
            id: true,
            invoiceNumber: true,
            totalAmount: true,
            paidAmount: true,
            isReturnBill: true,
            returnCreditApplied: true,
            paymentMethod: true,
            notes: true,
            createdAt: true,
            updatedAt: true,
            payments: {
              select: { method: true, amount: true },
            },
          },
          orderBy: { createdAt: 'desc' },
        },
      },
    });

    const round2 = (v: number) => Math.round((Number(v) || 0) * 100) / 100;
    const cleanSearch = String(params.search || '').trim().toLowerCase();

    const shopRows = customers.map((c) => {
      let positiveInvoiceDue = 0;
      let totalReturnCreditAppliedToOrders = 0;
      let totalCreditReturnBills = 0;

      let monthlyGrossSales = 0;
      let monthlyReturns = 0;
      let monthlyPaid = 0;
      let monthlyOrderCount = 0;
      const seenReturnIds = new Set<string>();

      for (const o of c.orders) {
        const amt = Number(o.totalAmount) || 0;
        const paid = Number(o.paidAmount) || 0;
        const isRet = Boolean(o.isReturnBill || amt < 0);
        const returnCreditOnOrder = (o.payments || [])
          .filter((p) => String(p.method || '').toUpperCase() === 'RETURN_CREDIT')
          .reduce((s, p) => s + Math.max(0, Number(p.amount) || 0), 0);

        if (isRet) {
          if (String(o.paymentMethod || '').toUpperCase() !== 'CASH') {
            totalCreditReturnBills += Math.abs(amt);
          }
        } else {
          positiveInvoiceDue += Math.max(0, amt - paid);
          totalReturnCreditAppliedToOrders += returnCreditOnOrder;
        }

        // Monthly activity check (Asia/Colombo month boundaries)
        const inMonth = o.createdAt >= startDate && o.createdAt <= endDate;
        if (inMonth) {
          monthlyOrderCount += 1;
          if (isRet) {
            monthlyReturns += Math.abs(amt);
          } else {
            const parsed = parseOrderStructuredNotes(o.notes);
            const originalBilled = parsed.originalTotalAmount !== undefined ? Number(parsed.originalTotalAmount) : amt;
            monthlyGrossSales += originalBilled;
            monthlyPaid += Math.max(0, round2(paid - returnCreditOnOrder));
          }
        }

        // Inline returns recorded in notes whose returnDate falls inside the selected month
        if (!isRet && o.notes && o.notes.includes('returns')) {
          const parsed = parseOrderStructuredNotes(o.notes);
          if (Array.isArray(parsed.returns)) {
            for (const ret of parsed.returns) {
              const retId = ret.returnId || `${o.id}-${ret.returnDate}`;
              if (seenReturnIds.has(retId)) continue;
              const retDate = new Date(ret.returnDate || o.updatedAt || o.createdAt);
              if (!isNaN(retDate.getTime()) && retDate >= startDate && retDate <= endDate) {
                seenReturnIds.add(retId);
                monthlyReturns += Number(ret.totalReturnRefund || 0);
              }
            }
          }
        }
      }

      const unappliedReturnCredit = Math.max(0, round2(totalCreditReturnBills - totalReturnCreditAppliedToOrders));
      const reconciledDebt = Math.max(0, round2(positiveInvoiceDue - unappliedReturnCredit));
      const storedBal = round2(Number(c.outstandingBalance) || 0);
      const liveOutstanding = round2(Math.max(storedBal, reconciledDebt));

      const monthlyNetSales = Math.max(0, round2(monthlyGrossSales - monthlyReturns));
      const townName = resolveTownName(c.city, c.address);

      return {
        id: c.id,
        name: c.name,
        phone: c.phone,
        type: c.type,
        address: c.address || '',
        city: c.city || '',
        town: townName,
        creditLimit: round2(Number(c.creditLimit) || 0),
        repName: c.rep?.name || '-',
        monthlyOrderCount,
        monthlySales: monthlyNetSales,
        monthlyReturns: round2(monthlyReturns),
        monthlyPaid: round2(monthlyPaid),
        outstandingBalance: liveOutstanding,
      };
    });

    // Apply filters
    let filtered = shopRows;
    if (params.withOutstandingOnly) {
      filtered = filtered.filter((s) => s.outstandingBalance > 0.01);
    }
    if (cleanSearch) {
      filtered = filtered.filter((s) =>
        [s.town, s.name, s.phone, s.address]
          .filter(Boolean)
          .some((f) => String(f).toLowerCase().includes(cleanSearch))
      );
    }

    // Group strictly by Town (case-insensitive normalization while preserving display label)
    const townMap = new Map<string, {
      town: string;
      isUnassigned: boolean;
      shops: typeof filtered;
      shopCount: number;
      monthlySales: number;
      monthlyReturns: number;
      monthlyPaid: number;
      totalOutstanding: number;
    }>();

    for (const shop of filtered) {
      const isUnassigned = shop.town === 'Unassigned';
      const key = isUnassigned ? '__UNASSIGNED__' : shop.town.toLowerCase();
      if (!townMap.has(key)) {
        townMap.set(key, {
          town: shop.town,
          isUnassigned,
          shops: [],
          shopCount: 0,
          monthlySales: 0,
          monthlyReturns: 0,
          monthlyPaid: 0,
          totalOutstanding: 0,
        });
      }
      const grp = townMap.get(key)!;
      grp.shops.push(shop);
      grp.shopCount += 1;
      grp.monthlySales = round2(grp.monthlySales + shop.monthlySales);
      grp.monthlyReturns = round2(grp.monthlyReturns + shop.monthlyReturns);
      grp.monthlyPaid = round2(grp.monthlyPaid + shop.monthlyPaid);
      grp.totalOutstanding = round2(grp.totalOutstanding + shop.outstandingBalance);
    }

    // Sort Towns ASC (with Unassigned at the bottom) and Shops ASC within each Town
    const towns = Array.from(townMap.values()).sort((a, b) => {
      if (a.isUnassigned !== b.isUnassigned) return a.isUnassigned ? 1 : -1;
      return a.town.localeCompare(b.town, undefined, { sensitivity: 'base' });
    });

    for (const t of towns) {
      t.shops.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
    }

    const summary = {
      totalTowns: towns.length,
      totalShops: filtered.length,
      shopsWithOutstanding: filtered.filter((s) => s.outstandingBalance > 0.01).length,
      monthlySales: round2(filtered.reduce((s, x) => s + x.monthlySales, 0)),
      monthlyReturns: round2(filtered.reduce((s, x) => s + x.monthlyReturns, 0)),
      monthlyPaid: round2(filtered.reduce((s, x) => s + x.monthlyPaid, 0)),
      totalOutstanding: round2(filtered.reduce((s, x) => s + x.outstandingBalance, 0)),
    };

    return {
      dateFilter: {
        startDate: formatColomboYMD(startDate),
        endDate: formatColomboYMD(endDate),
        presetLabel: dateFilter.presetLabel,
      },
      summary,
      towns,
    };
  }

  /**
   * Detailed Shop Ledger for the Slide-Over Side Drawer:
   * Returns itemized invoices (highlighting unpaid/partial) and return/credit records
   * for a specific customerId, plus selected month totals.
   */
  async getCustomerMonthlyLedger(customerId: number, params: { month?: number; year?: number } = {}) {
    const id = Number(customerId);
    if (!id || isNaN(id)) {
      throw new HttpException(400, 'Invalid customer ID');
    }

    // Auto-clear matured cheques (2+ days past maturity in Asia/Colombo) before building monthly ledger
    try {
      await PaymentService.reconcileMaturedCheques({ customerId: id });
    } catch (err) {
      console.error('[CustomerService.getCustomerMonthlyLedger] Warning: reconcileMaturedCheques failed:', err);
    }

    const dateFilter = resolveDateFilter({ month: params.month, year: params.year });
    const { startDate, endDate } = dateFilter;

    const customer = await prisma.customer.findUnique({
      where: { id },
      select: {
        id: true,
        name: true,
        phone: true,
        type: true,
        address: true,
        city: true,
        creditLimit: true,
        outstandingBalance: true,
        rep: { select: { id: true, name: true } },
        orders: {
          where: { status: { not: OrderStatus.CANCELLED } },
          select: {
            id: true,
            invoiceNumber: true,
            totalAmount: true,
            subtotal: true,
            discount: true,
            paidAmount: true,
            isReturnBill: true,
            returnCreditApplied: true,
            refundedCashAmount: true,
            paymentMethod: true,
            status: true,
            notes: true,
            createdAt: true,
            updatedAt: true,
            payments: {
              select: { id: true, method: true, amount: true, reference: true, createdAt: true },
            },
          },
          orderBy: { createdAt: 'desc' },
        },
      },
    });

    if (!customer) {
      throw new HttpException(404, 'Customer record not found');
    }

    const round2 = (v: number) => Math.round((Number(v) || 0) * 100) / 100;

    let positiveInvoiceDue = 0;
    let totalReturnCreditAppliedToOrders = 0;
    let totalCreditReturnBills = 0;

    let monthlyGrossSales = 0;
    let monthlyReturns = 0;
    let monthlyPaid = 0;
    const seenReturnIds = new Set<string>();

    const invoices: Array<{
      id: number;
      invoiceNumber: string;
      date: string;
      netAmount: number;
      paidAmount: number;
      returnCreditApplied: number;
      dueAmount: number;
      status: string;
      paymentMethod: string;
      inSelectedMonth: boolean;
    }> = [];

    const returnRecords: Array<{
      id: string;
      invoiceNumber: string;
      date: string;
      type: 'RETURN_BILL' | 'INLINE_RETURN';
      amount: number;
      creditApplied: number;
      cashRefunded: number;
      reason: string;
      inSelectedMonth: boolean;
    }> = [];

    for (const o of customer.orders) {
      const amt = Number(o.totalAmount) || 0;
      const paid = Number(o.paidAmount) || 0;
      const isRet = Boolean(o.isReturnBill || amt < 0);
      const inMonth = o.createdAt >= startDate && o.createdAt <= endDate;
      const returnCreditOnOrder = (o.payments || [])
        .filter((p) => String(p.method || '').toUpperCase() === 'RETURN_CREDIT')
        .reduce((s, p) => s + Math.max(0, Number(p.amount) || 0), 0);

      if (isRet) {
        const absVal = Math.abs(amt);
        const method = String(o.paymentMethod || '').toUpperCase();
        const cashRef = Number(o.refundedCashAmount || 0);
        const creditApp = method === 'CASH' ? 0 : round2(Number(o.returnCreditApplied || Math.max(0, absVal - cashRef)));
        if (method !== 'CASH') {
          totalCreditReturnBills += absVal;
        }
        if (inMonth) {
          monthlyReturns += absVal;
        }
        const parsed = parseOrderStructuredNotes(o.notes);
        returnRecords.push({
          id: `rb-${o.id}`,
          invoiceNumber: o.invoiceNumber || `INV${o.id}`,
          date: formatColomboYMD(o.createdAt),
          type: 'RETURN_BILL',
          amount: round2(absVal),
          creditApplied: creditApp,
          cashRefunded: round2(cashRef),
          reason: parsed.userNotes || 'Return Invoice / Credit Note',
          inSelectedMonth: inMonth,
        });
      } else {
        const due = Math.max(0, round2(amt - paid));
        positiveInvoiceDue += due;
        totalReturnCreditAppliedToOrders += returnCreditOnOrder;
        const actualPaid = Math.max(0, round2(paid - returnCreditOnOrder));

        if (inMonth) {
          const parsed = parseOrderStructuredNotes(o.notes);
          const originalBilled = parsed.originalTotalAmount !== undefined ? Number(parsed.originalTotalAmount) : amt;
          monthlyGrossSales += originalBilled;
          monthlyPaid += actualPaid;
        }

        invoices.push({
          id: o.id,
          invoiceNumber: o.invoiceNumber || `INV${o.id}`,
          date: formatColomboYMD(o.createdAt),
          netAmount: round2(amt),
          paidAmount: round2(paid),
          returnCreditApplied: round2(returnCreditOnOrder),
          dueAmount: due,
          status: o.status,
          paymentMethod: o.paymentMethod || 'CASH',
          inSelectedMonth: inMonth,
        });

        // Inline returns in notes
        if (o.notes && o.notes.includes('returns')) {
          const parsed = parseOrderStructuredNotes(o.notes);
          if (Array.isArray(parsed.returns)) {
            for (const ret of parsed.returns) {
              const retId = ret.returnId || `${o.id}-${ret.returnDate}`;
              if (seenReturnIds.has(retId)) continue;
              seenReturnIds.add(retId);
              const retDate = new Date(ret.returnDate || o.updatedAt || o.createdAt);
              const retInMonth = !isNaN(retDate.getTime()) && retDate >= startDate && retDate <= endDate;
              const retAmt = Number(ret.totalReturnRefund || 0);
              if (retInMonth) {
                monthlyReturns += retAmt;
              }
              returnRecords.push({
                id: String(retId),
                invoiceNumber: o.invoiceNumber || `INV${o.id}`,
                date: formatColomboYMD(retDate),
                type: 'INLINE_RETURN',
                amount: round2(retAmt),
                creditApplied: round2(Number(ret.creditDueAdjustment ?? (retAmt - Number(ret.cashRefundAmount || 0)))),
                cashRefunded: round2(Number(ret.cashRefundAmount || 0)),
                reason: ret.reason || 'Item Return',
                inSelectedMonth: retInMonth,
              });
            }
          }
        }
      }
    }

    const unappliedReturnCredit = Math.max(0, round2(totalCreditReturnBills - totalReturnCreditAppliedToOrders));
    const reconciledDebt = Math.max(0, round2(positiveInvoiceDue - unappliedReturnCredit));
    const storedBal = round2(Number(customer.outstandingBalance) || 0);
    const liveOutstanding = round2(Math.max(storedBal, reconciledDebt));

    // Sort invoices: unpaid/due > 0 first, then newest date first
    invoices.sort((a, b) => {
      const aHasDue = a.dueAmount > 0.01 ? 0 : 1;
      const bHasDue = b.dueAmount > 0.01 ? 0 : 1;
      if (aHasDue !== bHasDue) return aHasDue - bHasDue;
      return b.date.localeCompare(a.date);
    });

    returnRecords.sort((a, b) => b.date.localeCompare(a.date));

    return {
      customer: {
        id: customer.id,
        name: customer.name,
        phone: customer.phone,
        type: customer.type,
        address: customer.address || '',
        city: customer.city || '',
        town: resolveTownName(customer.city, customer.address),
        creditLimit: round2(Number(customer.creditLimit) || 0),
        repName: customer.rep?.name || '-',
        outstandingBalance: liveOutstanding,
      },
      monthSummary: {
        presetLabel: dateFilter.presetLabel,
        monthlySales: Math.max(0, round2(monthlyGrossSales - monthlyReturns)),
        monthlyReturns: round2(monthlyReturns),
        monthlyPaid: round2(monthlyPaid),
        outstandingBalance: liveOutstanding,
      },
      invoices,
      returnRecords,
    };
  }

  /**
   * Build structured 3-column Customer Account & Post-Dated (PD) Cheque Statement payload.
   * Consolidates multi-invoice physical cheques via `consolidatePhysicalCheques` so a single
   * cheque spanning multiple bills is never duplicated across rows.
   */
  async getCustomerPdStatement(
    customerId: number,
    params: { startDate?: string; endDate?: string } = {}
  ) {
    const id = Number(customerId);
    if (!id || isNaN(id)) {
      throw new HttpException(400, 'Invalid customer ID');
    }

    // Auto-clear matured cheques (2+ days past maturity in Asia/Colombo) before building statement
    try {
      await PaymentService.reconcileMaturedCheques({ customerId: id });
    } catch (err) {
      console.error('[CustomerService.getCustomerPdStatement] Warning: reconcileMaturedCheques failed:', err);
    }

    const customer = await prisma.customer.findUnique({
      where: { id },
      select: {
        id: true,
        name: true,
        phone: true,
        address: true,
        city: true,
        creditLimit: true,
        outstandingBalance: true,
        orders: {
          where: { status: { not: OrderStatus.CANCELLED } },
          select: {
            id: true,
            invoiceNumber: true,
            totalAmount: true,
            paidAmount: true,
            isReturnBill: true,
            returnCreditApplied: true,
            refundedCashAmount: true,
            paymentMethod: true,
            status: true,
            createdAt: true,
            updatedAt: true,
            payments: {
              select: {
                id: true,
                orderId: true,
                amount: true,
                method: true,
                reference: true,
                chequeDate: true,
                chequeStatus: true,
                chequeDescription: true,
                chequeGroupId: true,
                customerReceiptId: true,
                createdAt: true,
                customerReceipt: {
                  select: { id: true, receiptNumber: true },
                },
              },
              orderBy: { createdAt: 'asc' },
            },
          },
          orderBy: { createdAt: 'asc' },
        },
      },
    });

    if (!customer) {
      throw new HttpException(404, 'Customer record not found');
    }

    const round2 = (v: number) => Math.round((Number(v) || 0) * 100) / 100;
    const todayYmd = formatColomboYMD(new Date());
    const firstOrder = customer.orders[0];
    const firstBillDate = firstOrder ? formatColomboYMD(firstOrder.createdAt) : todayYmd;

    const fromDate =
      params.startDate && /^\d{4}-\d{2}-\d{2}/.test(params.startDate.trim())
        ? params.startDate.trim().slice(0, 10)
        : firstBillDate;
    const toDate =
      params.endDate && /^\d{4}-\d{2}-\d{2}/.test(params.endDate.trim())
        ? params.endDate.trim().slice(0, 10)
        : todayYmd;

    let totalBilled = 0;
    let totalReturns = 0;
    let positiveInvoiceDue = 0;
    let totalReturnCreditAppliedToOrders = 0;
    let totalCreditReturnBills = 0;
    let lastActivityDate = firstBillDate;

    const column1Bills: Array<{
      date: string;
      invoiceNumber: string;
      type: 'SALE' | 'RETURN';
      amount: number;
      status: string;
    }> = [];

    const allChequePayments: any[] = [];
    const nonChequePayments: Array<{
      date: string;
      method: 'CASH' | 'CARD' | 'BANK' | 'RETURN_CREDIT';
      reference: string;
      amount: number;
    }> = [];

    for (const o of customer.orders) {
      const oYmd = formatColomboYMD(o.createdAt);
      if (oYmd > lastActivityDate) lastActivityDate = oYmd;
      const inRange = oYmd >= fromDate && oYmd <= toDate;

      const amt = Number(o.totalAmount) || 0;
      const paid = Number(o.paidAmount) || 0;
      const isRet = Boolean(o.isReturnBill || amt < 0);
      const invNo = o.invoiceNumber || `INV${o.id}`;

      const returnCreditOnOrder = (o.payments || [])
        .filter((p) => String(p.method || '').toUpperCase() === 'RETURN_CREDIT')
        .reduce((s, p) => s + Math.max(0, Number(p.amount) || 0), 0);

      if (isRet) {
        const absVal = round2(Math.abs(amt));
        const method = String(o.paymentMethod || '').toUpperCase();
        if (method !== 'CASH') {
          totalCreditReturnBills += absVal;
        }
        if (inRange) {
          totalReturns = round2(totalReturns + absVal);
          column1Bills.push({
            date: oYmd,
            invoiceNumber: invNo,
            type: 'RETURN',
            amount: -absVal,
            status: String(o.status || 'COMPLETED'),
          });
        }
      } else {
        const grossAmt = round2(Math.max(0, amt));
        const dueAmount = Math.max(0, round2(amt - paid));
        positiveInvoiceDue += dueAmount;
        totalReturnCreditAppliedToOrders += returnCreditOnOrder;

        if (inRange) {
          totalBilled = round2(totalBilled + grossAmt);
          column1Bills.push({
            date: oYmd,
            invoiceNumber: invNo,
            type: 'SALE',
            amount: grossAmt,
            status: String(o.status || 'COMPLETED'),
          });
        }
      }

      for (const p of o.payments || []) {
        const pYmd = formatColomboYMD(p.createdAt);
        if (pYmd > lastActivityDate) lastActivityDate = pYmd;
        const rawMethod = String(p.method || 'CASH').toUpperCase();

        if (rawMethod === 'CHEQUE') {
          allChequePayments.push({
            ...p,
            order: {
              id: o.id,
              invoiceNumber: invNo,
              customerId: customer.id,
              customer: {
                id: customer.id,
                name: customer.name,
                phone: customer.phone,
                address: customer.address,
                city: customer.city,
                outstandingBalance: customer.outstandingBalance,
              },
            },
          });
        } else if (pYmd >= fromDate && pYmd <= toDate) {
          let mappedMethod: 'CASH' | 'CARD' | 'BANK' | 'RETURN_CREDIT' = 'CASH';
          if (rawMethod === 'CARD') mappedMethod = 'CARD';
          else if (rawMethod.includes('BANK') || rawMethod === 'TRANSFER') mappedMethod = 'BANK';
          else if (rawMethod === 'RETURN_CREDIT') mappedMethod = 'RETURN_CREDIT';

          nonChequePayments.push({
            date: pYmd,
            method: mappedMethod,
            reference: p.reference ? `${invNo} (${p.reference})` : invNo,
            amount: round2(Number(p.amount) || 0),
          });
        }
      }
    }

    const consolidatedCheques = consolidatePhysicalCheques(allChequePayments);

    let totalCashAndCardPaid = 0;
    const column2Payments: Array<{
      date: string;
      method: 'CASH' | 'CARD' | 'BANK' | 'CHEQUE_CLEARED' | 'RETURN_CREDIT';
      reference: string;
      chequeNumber?: string;
      bankName?: string;
      amount: number;
    }> = [];

    for (const p of nonChequePayments) {
      if (p.method !== 'RETURN_CREDIT') {
        totalCashAndCardPaid = round2(totalCashAndCardPaid + p.amount);
      }
      column2Payments.push({
        date: p.date,
        method: p.method,
        reference: p.reference,
        amount: p.amount,
      });
    }

    let clearedCount = 0;
    let clearedAmount = 0;
    let pendingCount = 0;
    let pendingAmount = 0;
    let bouncedCount = 0;
    let bouncedAmount = 0;

    const column3PendingPdCheques: Array<{
      maturityDate: string;
      receivedDate: string;
      chequeNumber: string;
      bankName: string;
      invoiceNumbersText: string;
      description: string;
      amount: number;
      isOverdue: boolean;
    }> = [];

    for (const chq of consolidatedCheques) {
      const status = String(chq.chequeStatus || 'PENDING').toUpperCase();
      const chqAmt = round2(Number(chq.amount) || 0);
      const chqDateYmd = chq.chequeDate || formatColomboYMD(chq.maturityDate || chq.createdAt);

      if (status === 'CLEARED') {
        if (chqDateYmd >= fromDate && chqDateYmd <= toDate) {
          clearedCount += 1;
          clearedAmount = round2(clearedAmount + chqAmt);
          column2Payments.push({
            date: chqDateYmd,
            method: 'CHEQUE_CLEARED',
            reference: chq.invoiceNumberText || '-',
            chequeNumber: chq.chequeNumber,
            bankName: chq.bankName,
            amount: chqAmt,
          });
        }
      } else if (status === 'BOUNCED') {
        bouncedCount += 1;
        bouncedAmount = round2(bouncedAmount + chqAmt);
      } else {
        pendingCount += 1;
        pendingAmount = round2(pendingAmount + chqAmt);
        column3PendingPdCheques.push({
          maturityDate: chqDateYmd,
          receivedDate: chq.receivedDateYmd || formatColomboYMD(chq.createdAt),
          chequeNumber: chq.chequeNumber || '-',
          bankName: chq.bankName || '-',
          invoiceNumbersText: chq.invoiceNumberText || '-',
          description: chq.chequeDescription || '',
          amount: chqAmt,
          isOverdue: Boolean(chq.isOverdue),
        });
      }
    }

    column1Bills.sort((a, b) => a.date.localeCompare(b.date));
    column2Payments.sort((a, b) => a.date.localeCompare(b.date));
    column3PendingPdCheques.sort((a, b) => a.maturityDate.localeCompare(b.maturityDate));

    const unappliedReturnCredit = Math.max(0, round2(totalCreditReturnBills - totalReturnCreditAppliedToOrders));
    const reconciledDebt = Math.max(0, round2(positiveInvoiceDue - unappliedReturnCredit));
    const storedBal = round2(Number(customer.outstandingBalance) || 0);
    const outstandingDue = round2(Math.max(storedBal, reconciledDebt));

    const netBilled = round2(totalBilled - totalReturns);
    const totalPaidAndRealized = round2(totalCashAndCardPaid + clearedAmount);
    const openUncoveredDue = Math.max(0, round2(outstandingDue - pendingAmount));

    return {
      customer: {
        id: customer.id,
        name: customer.name,
        phone: customer.phone,
        address: customer.address || '',
        city: customer.city || '',
        town: resolveTownName(customer.city, customer.address),
        creditLimit: round2(Number(customer.creditLimit) || 0),
        outstandingBalance: outstandingDue,
      },
      period: {
        firstBillDate,
        lastActivityDate,
        fromDate,
        toDate,
      },
      summary: {
        totalBilled,
        totalReturns,
        netBilled,
        totalCashAndCardPaid,
        totalClearedCheques: { count: clearedCount, amount: clearedAmount },
        totalPaidAndRealized,
        totalPendingPdCheques: { count: pendingCount, amount: pendingAmount },
        totalBouncedCheques: { count: bouncedCount, amount: bouncedAmount },
        outstandingDue,
        openUncoveredDue,
      },
      column1Bills,
      column2Payments,
      column3PendingPdCheques,
    };
  }
}

export const customerService = new CustomerService();