import { Router } from 'express';
import { verifyToken } from '../middleware/auth.middleware.ts';
import { getNotifications, markNotificationsRead } from '../controllers/notification.controller.ts';

const router = Router();

// Accessible to all authenticated roles (SUPER_ADMIN, ADMIN, STAFF, CASHIER, REP)
router.get('/', verifyToken, getNotifications);
router.post('/mark-read', verifyToken, markNotificationsRead);

export default router;
