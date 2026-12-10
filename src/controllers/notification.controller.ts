import type { Request, Response, NextFunction } from 'express';
import notificationService from '../services/notification.service.ts';

/**
 * Retrieve the latest 50 system notifications and authoritative unread count
 * for the currently authenticated user.
 */
export const getNotifications = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const userId = Number(req.user?.userId || 0);
    if (!userId) {
      res.status(401).json({ success: false, message: 'Authentication required' });
      return;
    }

    const limit = req.query.limit ? Number(req.query.limit) : 50;
    const result = await notificationService.getRecentNotifications(userId, limit);

    res.status(200).json({
      success: true,
      ...result,
    });
  } catch (error) {
    next(error);
  }
};

/**
 * Mark all notifications as read for the currently authenticated user
 * by updating `users.last_notification_read_at` to the current timestamp.
 */
export const markNotificationsRead = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const userId = Number(req.user?.userId || 0);
    if (!userId) {
      res.status(401).json({ success: false, message: 'Authentication required' });
      return;
    }

    const result = await notificationService.markAllRead(userId);
    res.status(200).json(result);
  } catch (error) {
    next(error);
  }
};
