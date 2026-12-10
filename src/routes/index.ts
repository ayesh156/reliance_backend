import { Router } from 'express';
import authRoutes from './auth.routes.ts';
import productRoutes from './product.routes.ts';
import settingsRoutes from './settings.routes.ts';
import attributeRoutes from './attribute.routes.ts';
import customerRoutes from './customer.routes.ts';
import orderRoutes from './order.routes.ts';
import rawMaterialShopRoutes from './rawMaterialShop.routes.ts';
import rawMaterialItemRoutes from './rawMaterialItem.routes.ts';
import buyRawMaterialRoutes from './buyRawMaterial.routes.ts';
import customerCreditRoutes from './customerCredit.routes.ts';
import paymentRoutes from './payment.routes.ts';
import productionRoutes from './production.routes.ts';
import finishingRoutes from './finishing.routes.ts';
import reportRoutes from './report.routes.ts';
import userRoutes from './user.routes.ts';
import salesOrderRoutes from './salesOrder.routes.ts';
import expenseRoutes from './expense.routes.ts';
import notificationRoutes from './notification.routes.ts';
import syncRouter from '../gateways/sse.gateway.ts';

const router = Router();

// Modular Route Aggregation
router.use('/auth', authRoutes);
router.use('/users', userRoutes);
router.use('/sales-persons', userRoutes);
router.use('/products', productRoutes);
router.use('/settings', settingsRoutes);
router.use('/attributes', attributeRoutes);
router.use('/customers', customerRoutes);
router.use('/orders', orderRoutes);
// Alias route for Frontend Invoice PDF and ledger endpoints
router.use('/invoices', orderRoutes);
// Presales Orders routes
router.use('/sales-orders', salesOrderRoutes);
router.use('/buy-raw-materials', buyRawMaterialRoutes);
router.use('/raw-materials', buyRawMaterialRoutes);
router.use('/raw-material-shops', rawMaterialShopRoutes);
router.use('/raw-material-items', rawMaterialItemRoutes);
router.use('/credit', customerCreditRoutes);
router.use('/payments', paymentRoutes);
router.use('/production', productionRoutes);
// Production Orders alias route
router.use('/production-orders', productionRoutes);
// Fallback aliases for duplicate /api requests
router.use('/api/production', productionRoutes);
router.use('/api/production-orders', productionRoutes);
// Finishing (Iron & Pack) Production Module
router.use('/finishing', finishingRoutes);
router.use('/api/finishing', finishingRoutes);
// Expenses & Operational Payments Module
router.use('/expenses', expenseRoutes);
router.use('/api/expenses', expenseRoutes);
// Persistent Real-Time Notifications Module
router.use('/notifications', notificationRoutes);
router.use('/reports', reportRoutes);
// Real-time Server-Sent Events (SSE) Synchronization Routes
router.use('/sync', syncRouter);
router.use('/sse', syncRouter);

export default router;
