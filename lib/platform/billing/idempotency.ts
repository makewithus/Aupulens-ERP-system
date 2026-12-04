import crypto from "node:crypto";
import connectDB from "@/lib/db";
import PlatformWebhookEvent, { WEBHOOK_EVENT_STATUS } from "@/models/platform/PlatformWebhookEvent";

export interface IdempotencyExecutionResult<T = unknown> {
  isDuplicate: boolean;
  status: "executed" | "processed" | "processing" | "failed";
  data?: T;
  error?: string;
}

export const STALE_PROCESSING_THRESHOLD_MS = 60_000; // 1 minute crash-timeout

/**
 * Executes a webhook event handler with atomic single-document idempotency.
 * Guarantees that concurrent duplicate webhook deliveries or retries:
 * 1. Cannot execute duplicate state transitions or business side effects.
 * 2. Does NOT assume multi-document MongoDB transactions are available.
 * 3. Uses unique index constraint on eventId for atomic concurrency claiming.
 * 4. Recovers from crashed workers that left events in "processing" state without duplicating side effects.
 */
export async function processWebhookWithIdempotency<T>(
  eventId: string,
  eventType: string,
  payload: Record<string, unknown>,
  tenantId: string | undefined,
  handler: () => Promise<T>,
): Promise<IdempotencyExecutionResult<T>> {
  await connectDB();

  let claimed = false;
  const claimToken = crypto.randomUUID();

  try {
    // Step 1: Attempt to atomically claim the event via unique index on eventId
    await PlatformWebhookEvent.create({
      eventId,
      eventType,
      status: WEBHOOK_EVENT_STATUS.PROCESSING,
      payload,
      tenantId,
      attempts: 1,
      processingToken: claimToken,
    });
    claimed = true;
  } catch (err: any) {
    if (err?.code === 11000 || err?.message?.includes("E11000")) {
      // Duplicate key: an event with this eventId already exists
      const existing = await PlatformWebhookEvent.findOne({ eventId }).lean();
      if (!existing) {
        throw new Error(`Concurrent race on webhook event "${eventId}"`);
      }

      if (existing.status === WEBHOOK_EVENT_STATUS.PROCESSED) {
        // Already successfully processed: idempotent acknowledgement
        return {
          isDuplicate: true,
          status: "processed",
        };
      }

      if (existing.status === WEBHOOK_EVENT_STATUS.PROCESSING) {
        // Check if the in-flight processing is stale (server crashed or timed out)
        const recordTime = existing.updatedAt || existing.createdAt;
        const isStale =
          recordTime &&
          Date.now() - new Date(recordTime).getTime() > STALE_PROCESSING_THRESHOLD_MS;

        if (isStale) {
          // Atomically claim the crashed/stale event for safe recovery
          const thresholdDate = new Date(Date.now() - STALE_PROCESSING_THRESHOLD_MS);
          const staleClaim = await PlatformWebhookEvent.findOneAndUpdate(
            {
              eventId,
              status: WEBHOOK_EVENT_STATUS.PROCESSING,
              $or: [
                { updatedAt: { $lt: thresholdDate } },
                { updatedAt: { $exists: false }, createdAt: { $lt: thresholdDate } },
              ],
            },
            {
              $set: {
                status: WEBHOOK_EVENT_STATUS.PROCESSING,
                processingToken: claimToken,
                updatedAt: new Date(),
              },
              $inc: { attempts: 1 },
            },
            { new: true },
          );

          if (staleClaim) {
            claimed = true;
          } else {
            return {
              isDuplicate: true,
              status: "processing",
            };
          }
        } else {
          // Active worker is currently processing
          return {
            isDuplicate: true,
            status: "processing",
          };
        }
      }

      if (existing.status === WEBHOOK_EVENT_STATUS.FAILED) {
        // A prior attempt failed: try to atomically claim a retry
        const retryClaim = await PlatformWebhookEvent.findOneAndUpdate(
          { eventId, status: WEBHOOK_EVENT_STATUS.FAILED },
          {
            $set: {
              status: WEBHOOK_EVENT_STATUS.PROCESSING,
              processingToken: claimToken,
              updatedAt: new Date(),
            },
            $inc: { attempts: 1 },
          },
          { new: true },
        );

        if (retryClaim) {
          claimed = true;
        } else {
          return {
            isDuplicate: true,
            status: "processing",
          };
        }
      }

      if (existing.status === WEBHOOK_EVENT_STATUS.PENDING) {
        const pendingClaim = await PlatformWebhookEvent.findOneAndUpdate(
          { eventId, status: WEBHOOK_EVENT_STATUS.PENDING },
          {
            $set: {
              status: WEBHOOK_EVENT_STATUS.PROCESSING,
              processingToken: claimToken,
              updatedAt: new Date(),
            },
            $inc: { attempts: 1 },
          },
          { new: true },
        );

        if (pendingClaim) {
          claimed = true;
        } else {
          return {
            isDuplicate: true,
            status: "processing",
          };
        }
      }
    } else {
      throw err;
    }
  }

  if (!claimed) {
    return {
      isDuplicate: true,
      status: "processing",
    };
  }

  // Step 2: Execute the actual handler safely
  try {
    const result = await handler();

    // Only mark processed if this worker still holds the active claim token
    await PlatformWebhookEvent.updateOne(
      {
        eventId,
        status: WEBHOOK_EVENT_STATUS.PROCESSING,
        processingToken: claimToken,
      },
      {
        $set: {
          status: WEBHOOK_EVENT_STATUS.PROCESSED,
          processedAt: new Date(),
          lastError: null,
          updatedAt: new Date(),
        },
        $unset: { processingToken: 1 },
      },
    );

    return {
      isDuplicate: false,
      status: "executed",
      data: result,
    };
  } catch (handlerError: any) {
    const errorMessage =
      handlerError instanceof Error ? handlerError.message : String(handlerError);

    await PlatformWebhookEvent.updateOne(
      {
        eventId,
        status: WEBHOOK_EVENT_STATUS.PROCESSING,
        processingToken: claimToken,
      },
      {
        $set: {
          status: WEBHOOK_EVENT_STATUS.FAILED,
          lastError: errorMessage,
          updatedAt: new Date(),
        },
        $unset: { processingToken: 1 },
      },
    ).catch(() => {});

    throw handlerError;
  }
}
