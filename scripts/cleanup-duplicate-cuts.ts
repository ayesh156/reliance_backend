import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MaterialMovementType } from '@prisma/client';
import { prisma } from '../src/lib/prisma.ts';
import { RawMaterialMovementService } from '../src/services/rawMaterialMovement.service.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/**
 * Returns true if the supplied operator/role label is a generic system fallback
 * rather than a specific named cutting operator (e.g., "Ravindra").
 */
function isGenericOperatorLabel(label?: string | null): boolean {
  const norm = (label || '').trim().toUpperCase();
  return (
    !norm ||
    norm === 'ADMIN' ||
    norm === 'STAFF' ||
    norm === 'CUTTING MASTER' ||
    norm === 'SYSTEM' ||
    norm === 'USER'
  );
}

/**
 * Formats a Date into `YYYY-MM-DD_HH-mm-ss` for backup filenames.
 */
function formatBackupTimestamp(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return (
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_` +
    `${pad(d.getHours())}-${pad(d.getMinutes())}-${pad(d.getSeconds())}`
  );
}

/**
 * Safely parses `ProductionOrder.targetProducts` JSON into product names.
 */
function extractTargetProductNames(targetProducts: string | null, fallbackName: string): string {
  if (!targetProducts) return fallbackName;
  try {
    const parsed = JSON.parse(targetProducts);
    if (Array.isArray(parsed) && parsed.length > 0) {
      const names = Array.from(
        new Set(parsed.map((p: any) => p?.productName || p?.name).filter(Boolean))
      );
      if (names.length > 0) return names.join(', ');
    }
  } catch {
    // Fallback to primary product name
  }
  return fallbackName;
}

/**
 * CLI Entrypoint:
 * Safely previews (`--dry-run`, default) or atomically cleans (`--apply`) duplicate
 * `INITIAL_CUT` / `CUTTING` BatchActivityLogs, duplicate MaterialCutLogs, and stale
 * pre-edit `PRODUCTION_USE` RawMaterialMovements while preserving named operators (e.g. Ravindra).
 */
async function main() {
  const isApply = process.argv.includes('--apply');
  const modeLabel = isApply ? 'APPLY' : 'DRY-RUN';

  console.log(`\n=== Reliance ERP: Duplicate Cutting Log Cleanup (${modeLabel}) ===\n`);

  const orders = await prisma.productionOrder.findMany({
    where: { status: { not: 'CANCELLED' } },
    include: {
      product: { select: { name: true } },
      activityLogs: {
        where: {
          stage: 'CUTTING',
          action: { in: ['INITIAL_CUT', 'CUTTING'] },
        },
        orderBy: { id: 'asc' },
      },
      cutLogs: {
        orderBy: { id: 'asc' },
      },
      materialUsages: {
        include: {
          rawMaterial: { select: { id: true, name: true, unit: true } },
        },
        orderBy: { id: 'asc' },
      },
    },
    orderBy: { id: 'asc' },
  });

  const activityUpdates: Array<{
    orderId: number;
    productionNo: string;
    keeperId: number;
    keeperOperator: string;
    notes: string;
    quantity: number;
  }> = [];
  const activityIdsToDelete: number[] = [];
  const cutLogIdsToDelete: number[] = [];
  const cleanedOrderIds = new Set<number>();

  // Step B & C: Scan for duplicate INITIAL_CUT/CUTTING activity logs and clone MaterialCutLogs
  for (const order of orders) {
    // 1. Deduplicate INITIAL_CUT / CUTTING BatchActivityLogs
    if (order.activityLogs.length > 1) {
      const timestamps = order.activityLogs.map((l) => new Date(l.timestamp).getTime());
      const minTs = Math.min(...timestamps);
      const maxTs = Math.max(...timestamps);
      const within60Seconds = maxTs - minTs <= 60_000;

      if (within60Seconds || order.cutLogs.length <= 1) {
        const keeper =
          order.activityLogs.find(
            (l) => l.action === 'INITIAL_CUT' && !isGenericOperatorLabel(l.userName)
          ) ||
          order.activityLogs.find((l) => !isGenericOperatorLabel(l.userName)) ||
          order.activityLogs.find((l) => l.action === 'INITIAL_CUT') ||
          order.activityLogs[0];

        const matSummary = order.materialUsages
          .map((u) => {
            const rolls = u.piecesCount || 1;
            return `${u.issuedQty} ${u.rawMaterial?.unit || 'units'} of ${u.rawMaterial?.name || 'Material'} (${rolls} Roll${rolls > 1 ? 's' : ''})`;
          })
          .join(', ');
        const prodSummary = extractTargetProductNames(
          order.targetProducts,
          order.product?.name || 'Garment'
        );
        const authoritativeQty = order.cutQty || order.targetQuantity || keeper.quantity || 0;
        const authoritativeNotes = matSummary
          ? `Cut ${matSummary} for target products: ${prodSummary}${order.notes?.trim() ? ` — Notes: ${order.notes.trim()}` : ''}`
          : keeper.notes || '';

        activityUpdates.push({
          orderId: order.id,
          productionNo: order.productionNo,
          keeperId: keeper.id,
          keeperOperator: keeper.userName || 'System',
          notes: authoritativeNotes,
          quantity: authoritativeQty,
        });

        for (const log of order.activityLogs) {
          if (log.id !== keeper.id) {
            activityIdsToDelete.push(log.id);
          }
        }
        cleanedOrderIds.add(order.id);
      }
    } else if (order.activityLogs.length === 1) {
      // Normalize single cutting log if its action drifted to 'CUTTING' or its notes/quantity are stale
      const single = order.activityLogs[0];
      const matSummary = order.materialUsages
        .map((u) => {
          const rolls = u.piecesCount || 1;
          return `${u.issuedQty} ${u.rawMaterial?.unit || 'units'} of ${u.rawMaterial?.name || 'Material'} (${rolls} Roll${rolls > 1 ? 's' : ''})`;
        })
        .join(', ');
      const prodSummary = extractTargetProductNames(
        order.targetProducts,
        order.product?.name || 'Garment'
      );
      const authoritativeQty = order.cutQty || order.targetQuantity || single.quantity || 0;
      const authoritativeNotes = matSummary
        ? `Cut ${matSummary} for target products: ${prodSummary}${order.notes?.trim() ? ` — Notes: ${order.notes.trim()}` : ''}`
        : single.notes || '';

      if (
        single.action !== 'INITIAL_CUT' ||
        single.notes !== authoritativeNotes ||
        Number(single.quantity || 0) !== authoritativeQty
      ) {
        activityUpdates.push({
          orderId: order.id,
          productionNo: order.productionNo,
          keeperId: single.id,
          keeperOperator: single.userName || 'System',
          notes: authoritativeNotes,
          quantity: authoritativeQty,
        });
        cleanedOrderIds.add(order.id);
      }
    }

    // 2. Deduplicate identical MaterialCutLog clones within the same minute
    if (order.cutLogs.length > 1) {
      const groups = new Map<string, typeof order.cutLogs>();
      for (const cl of order.cutLogs) {
        const qtyKey = Math.round(Number(cl.quantityCut || 0) * 100);
        const minuteKey = Math.floor(new Date(cl.cutDate).getTime() / 60_000);
        const key = `${order.id}|${cl.rawMaterialId}|${qtyKey}|${minuteKey}`;
        const list = groups.get(key) || [];
        list.push(cl);
        groups.set(key, list);
      }

      for (const group of groups.values()) {
        if (group.length > 1) {
          const keeper =
            group.find((g) => !isGenericOperatorLabel(g.loggedByRole)) || group[0];
          for (const g of group) {
            if (g.id !== keeper.id) {
              cutLogIdsToDelete.push(g.id);
              cleanedOrderIds.add(order.id);
            }
          }
        }
      }
    }
  }

  // Scan candidate duplicate/stale PRODUCTION_USE movements for preview & backup
  const allProdMovements = await prisma.rawMaterialMovement.findMany({
    where: { movementType: MaterialMovementType.PRODUCTION_USE },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  });

  const orderById = new Map(orders.map((o) => [o.id, o]));
  const ordersDesc = [...orders].sort(
    (a, b) => (b.productionNo?.length || 0) - (a.productionNo?.length || 0)
  );

  const movsByOrderAndMaterial = new Map<string, typeof allProdMovements>();
  for (const mov of allProdMovements) {
    let resolvedId = mov.productionOrderId || undefined;
    if (!resolvedId && mov.reference) {
      const refUpper = mov.reference.toUpperCase();
      const matched = ordersDesc.find(
        (o) => o.productionNo && refUpper.includes(o.productionNo.trim().toUpperCase())
      );
      resolvedId = matched?.id;
    }
    if (resolvedId && orderById.has(resolvedId)) {
      const key = `${resolvedId}|${mov.rawMaterialItemId}`;
      const list = movsByOrderAndMaterial.get(key) || [];
      list.push(mov);
      movsByOrderAndMaterial.set(key, list);
    }
  }

  const previewStaleMovements: Array<{
    movementId: number;
    productionNo: string;
    rawMaterialItemId: number;
    quantity: number;
    reason: string;
  }> = [];

  for (const [key, list] of movsByOrderAndMaterial.entries()) {
    const [orderIdStr, rmIdStr] = key.split('|');
    const orderId = Number(orderIdStr);
    const rawMaterialItemId = Number(rmIdStr);
    const order = orderById.get(orderId)!;
    const matchingUsages = order.materialUsages.filter((u) => u.rawMaterialId === rawMaterialItemId);

    if (matchingUsages.length === 0) {
      // Cross-material swap: order was edited to a different fabric, so ALL movements on this old material are stale
      for (const m of list) {
        previewStaleMovements.push({
          movementId: m.id,
          productionNo: order.productionNo,
          rawMaterialItemId: m.rawMaterialItemId,
          quantity: m.quantity,
          reason: 'Cross-material swap (no usage on this material)',
        });
        cleanedOrderIds.add(order.id);
      }
      continue;
    }

    if (list.length > 1) {
      const usageSum = matchingUsages.reduce(
        (s, u) => s + Number(u.issuedQty || u.netConsumedQty || 0),
        0
      );
      const keeper =
        list.find((m) => Math.abs(Number(m.quantity) - usageSum) < 0.01) || list[0];
      for (const m of list) {
        if (m.id !== keeper.id) {
          previewStaleMovements.push({
            movementId: m.id,
            productionNo: order.productionNo,
            rawMaterialItemId: m.rawMaterialItemId,
            quantity: m.quantity,
            reason: 'Duplicate/stale pre-edit movement',
          });
          cleanedOrderIds.add(order.id);
        }
      }
    }
  }

  // Print dry-run / pre-apply preview table
  console.log(`Candidate Orders with Duplicate Activity Logs : ${activityUpdates.length}`);
  if (activityUpdates.length > 0) {
    console.table(
      activityUpdates.map((u) => ({
        Order: u.productionNo,
        KeeperLogId: u.keeperId,
        PreservedOperator: u.keeperOperator,
        AuthoritativeQty: u.quantity,
      }))
    );
  }
  console.log(`Duplicate INITIAL_CUT / CUTTING Logs to Remove : ${activityIdsToDelete.length}`);
  console.log(`Duplicate MaterialCutLog Clones to Remove      : ${cutLogIdsToDelete.length}`);
  console.log(`Stale/Duplicate PRODUCTION_USE Rows Detected   : ${previewStaleMovements.length}`);
  if (previewStaleMovements.length > 0) {
    console.table(previewStaleMovements);
  }

  if (!isApply) {
    console.log('\n[DRY-RUN] No database rows were modified. Re-run with `--apply` to execute cleanup.\n');
    return;
  }

  // Step A: Write automatic pre-cleanup JSON backup snapshot
  const backupsDir = path.resolve(__dirname, '../backups');
  fs.mkdirSync(backupsDir, { recursive: true });
  const backupFilePath = path.join(
    backupsDir,
    `duplicate-cuts-backup-${formatBackupTimestamp(new Date())}.json`
  );

  const affectedMaterialIds = Array.from(
    new Set(allProdMovements.map((m) => m.rawMaterialItemId))
  );
  const [backupActivityLogs, backupCutLogs, backupRawMaterials] = await Promise.all([
    activityIdsToDelete.length > 0 || activityUpdates.length > 0
      ? prisma.batchActivityLog.findMany({
          where: {
            id: {
              in: [
                ...activityIdsToDelete,
                ...activityUpdates.map((u) => u.keeperId),
              ],
            },
          },
        })
      : [],
    cutLogIdsToDelete.length > 0
      ? prisma.materialCutLog.findMany({
          where: { id: { in: cutLogIdsToDelete } },
        })
      : [],
    affectedMaterialIds.length > 0
      ? prisma.rawMaterialItem.findMany({
          where: { id: { in: affectedMaterialIds } },
        })
      : [],
  ]);

  fs.writeFileSync(
    backupFilePath,
    JSON.stringify(
      {
        createdAt: new Date().toISOString(),
        activityUpdates,
        backupActivityLogs,
        backupCutLogs,
        candidateMovements: allProdMovements,
        affectedRawMaterialItems: backupRawMaterials,
      },
      null,
      2
    ),
    'utf8'
  );
  console.log(`\nBackup snapshot written to: ${backupFilePath}`);

  // Step B & C: Atomic cleanup transaction for BatchActivityLog & MaterialCutLog
  await prisma.$transaction(async (tx) => {
    for (const upd of activityUpdates) {
      await tx.batchActivityLog.update({
        where: { id: upd.keeperId },
        data: {
          action: 'INITIAL_CUT',
          notes: upd.notes,
          quantity: upd.quantity,
        },
      });
    }

    if (activityIdsToDelete.length > 0) {
      await tx.batchActivityLog.deleteMany({
        where: { id: { in: activityIdsToDelete } },
      });
    }

    if (cutLogIdsToDelete.length > 0) {
      await tx.materialCutLog.deleteMany({
        where: { id: { in: cutLogIdsToDelete } },
      });
    }
  });

  // Step D: Authoritative 1-to-1 RawMaterialMovement sync & full ledger replay
  const reconcileResult = await RawMaterialMovementService.reconcileAllLedgers();

  console.log('\n=== Cleanup Summary Report ===');
  console.log(`Orders Cleaned                  : ${cleanedOrderIds.size}`);
  console.log(`Duplicate Activity Logs Removed : ${activityIdsToDelete.length}`);
  console.log(`Duplicate Cut Logs Removed      : ${cutLogIdsToDelete.length}`);
  console.log(`Materials Reconciled            : ${reconcileResult.totalItemsReconciled}`);
  console.log(`Stale Movements Removed         : ${reconcileResult.duplicatesRemoved}`);
  console.log(`Backup File Path                : ${backupFilePath}\n`);
}

main()
  .catch((err) => {
    console.error('Cleanup failed:', err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
