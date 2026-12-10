import { prisma } from '../lib/prisma.ts';
import { broadcastLiveEvent } from '../gateways/sse.gateway.ts';

export interface EmitNotificationInput {
  type: 'INVOICE_CREATED' | 'RETURN_BILL_CREATED' | 'SALES_ORDER_CREATED' | string;
  title: string;
  message: string;
  entityType: 'INVOICE' | 'SALES_ORDER' | string;
  entityId?: number | null;
  actorId?: number | null;
  actorName?: string | null;
  actorRole?: string | null;
  amount?: number | null;
}

/**
 * Lightweight, high-performance persistent notification service.
 * Persists notifications in `system_notifications` and immediately broadcasts
 * over the existing single-way SSE stream (`/api/sync/stream`) with zero polling.
 */
class NotificationService {
  /**
   * Persists a new notification row and immediately broadcasts `notification_created`
   * over SSE. Wrapped in try/catch so notification issues never block POS checkout.
   */
  async emitAndPersistNotification(input: EmitNotificationInput) {
    try {
      let resolvedActorName = input.actorName || null;
      let resolvedActorRole = input.actorRole || null;

      if (input.actorId && (!resolvedActorName || !resolvedActorRole)) {
        const actor = await prisma.user.findUnique({
          where: { id: Number(input.actorId) },
          select: { name: true, role: true },
        });
        if (actor) {
          resolvedActorName = resolvedActorName || actor.name;
          resolvedActorRole = resolvedActorRole || String(actor.role);
        }
      }

      const record = await prisma.systemNotification.create({
        data: {
          type: input.type || 'INVOICE_CREATED',
          title: input.title,
          message: input.message,
          entityType: input.entityType || 'INVOICE',
          entityId: input.entityId ?? null,
          actorId: input.actorId ?? null,
          actorName: resolvedActorName,
          actorRole: resolvedActorRole,
          amount: Math.max(0, Number(input.amount) || 0),
        },
      });

      // Broadcast instantaneously over existing single-way SSE stream (/api/sync/stream)
      try {
        broadcastLiveEvent('notification_created', record);
      } catch (sseErr) {
        console.error('[NotificationService] SSE broadcast warning:', sseErr);
      }

      // Opportunistic lightweight pruning (~2% of writes) to keep table small & fast
      if (Math.random() < 0.02) {
        const ninetyDaysAgo = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000);
        void prisma.systemNotification
          .deleteMany({
            where: { createdAt: { lt: ninetyDaysAgo } },
          })
          .catch((pruneErr) => {
            console.error('[NotificationService] Opportunistic prune warning:', pruneErr);
          });
      }

      return record;
    } catch (err) {
      console.error('[NotificationService] Failed to persist notification:', err);
      return null;
    }
  }

  /**
   * Fetches the latest notifications (capped at 50) along with the authenticated
   * user's authoritative unread count using O(1) timestamp comparison.
   */
  async getRecentNotifications(userId: number, limit = 50) {
    const safeLimit = Math.min(50, Math.max(1, Number(limit) || 50));

    const [user, rawNotifications] = await Promise.all([
      prisma.user.findUnique({
        where: { id: Number(userId) },
        select: { lastNotificationReadAt: true },
      }),
      prisma.systemNotification.findMany({
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: safeLimit,
      }),
    ]);

    const lastReadAt = user?.lastNotificationReadAt || null;

    const unreadCount = lastReadAt
      ? await prisma.systemNotification.count({
          where: { createdAt: { gt: lastReadAt } },
        })
      : rawNotifications.length;

    const notifications = rawNotifications.map((n) => ({
      ...n,
      isRead: Boolean(lastReadAt && new Date(n.createdAt).getTime() <= new Date(lastReadAt).getTime()),
    }));

    return {
      notifications,
      unreadCount,
      lastNotificationReadAt: lastReadAt ? lastReadAt.toISOString() : null,
    };
  }

  /**
   * Marks all notifications read for the authenticated user via a single O(1)
   * primary-key timestamp update on `users.last_notification_read_at`.
   */
  async markAllRead(userId: number) {
    const now = new Date();
    await prisma.user.update({
      where: { id: Number(userId) },
      data: { lastNotificationReadAt: now },
    });

    return {
      success: true,
      unreadCount: 0,
      lastNotificationReadAt: now.toISOString(),
    };
  }
}

export const notificationService = new NotificationService();
export default notificationService;
