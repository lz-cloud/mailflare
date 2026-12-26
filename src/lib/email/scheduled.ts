import { and, eq, exists, isNotNull } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { getDb } from "@/db";
import { messages, outboundJobs } from "@/db/schema";
import { logMessageHidden } from "@/lib/email/draft-access";
import { moveSendQuota, releaseSendQuota } from "@/lib/email/send-quota";
import { getEmailAddressList, splitEmailAddressList } from "@/lib/email/address";

/** Recipients a queued job reserved quota for, read back from its payload. */
function reservedRecipients(payload: string): number {
	try {
		const input = JSON.parse(payload) as { to?: string | string[]; cc?: string | string[]; bcc?: string | string[] };
		const count = (value: string | string[] | undefined) =>
			(Array.isArray(value) ? value : splitEmailAddressList(value)).filter((entry) => getEmailAddressList(entry).length).length;
		return Math.max(1, count(input.to) + count(input.cc) + count(input.bcc));
	} catch {
		return 1;
	}
}

/** Matches outbound messages whose send job is still waiting for its scheduled time. */
export function scheduledMessageCondition(db: ReturnType<typeof getDb>): SQL {
	return and(
		eq(messages.direction, "outbound"),
		eq(messages.status, "queued"),
		exists(
			db
				.select({ id: outboundJobs.id })
				.from(outboundJobs)
				.where(and(eq(outboundJobs.messageId, messages.id), eq(outboundJobs.status, "queued"), isNotNull(outboundJobs.scheduledAt))),
		),
	)!;
}

/** When a queued outbound message is scheduled to go out; null when it is not scheduled. */
export async function getScheduledTime(db: ReturnType<typeof getDb>, messageId: string): Promise<Date | null> {
	const [job] = await db
		.select({ scheduledAt: outboundJobs.scheduledAt })
		.from(outboundJobs)
		.where(and(eq(outboundJobs.messageId, messageId), eq(outboundJobs.status, "queued"), isNotNull(outboundJobs.scheduledAt)))
		.limit(1);
	return job?.scheduledAt ?? null;
}

/** Moves a still-queued scheduled send to a new time. Returns the job id so the caller can
 * wake the queue at the new time, or null when the send already left the queue. */
export async function rescheduleScheduledSend(db: ReturnType<typeof getDb>, messageId: string, scheduledAt: Date): Promise<string | null> {
	const [queued] = await db
		.select({ userId: outboundJobs.userId, payload: outboundJobs.payload, scheduledAt: outboundJobs.scheduledAt })
		.from(outboundJobs)
		.where(and(eq(outboundJobs.messageId, messageId), eq(outboundJobs.status, "queued"), isNotNull(outboundJobs.scheduledAt)))
		.limit(1);
	if (!queued?.scheduledAt) return null;
	// The quota reservation follows the delivery day; a full day refuses the
	// move (SendQuotaError) and leaves the original time and reservation alone.
	const recipients = reservedRecipients(queued.payload);
	await moveSendQuota(db, { userId: queued.userId, recipients, from: queued.scheduledAt, to: scheduledAt });
	const [job] = await db
		.update(outboundJobs)
		.set({ scheduledAt, updatedAt: new Date() })
		.where(and(eq(outboundJobs.messageId, messageId), eq(outboundJobs.status, "queued"), eq(outboundJobs.scheduledAt, queued.scheduledAt)))
		.returning({ id: outboundJobs.id });
	if (!job) {
		// Claimed or cancelled between the read and the write: undo the move.
		await moveSendQuota(db, { userId: queued.userId, recipients, from: scheduledAt, to: queued.scheduledAt }).catch(() => undefined);
		return null;
	}
	return job.id;
}

/** Cancels a scheduled send and returns the message to Drafts. Deletes only a job that is
 * still waiting: the queue consumer claims it (queued -> sending) before delivering, so a
 * send already under way is left alone. Returns false when there was nothing to cancel. */
export async function cancelScheduledSend(db: ReturnType<typeof getDb>, messageId: string): Promise<boolean> {
	const deleted = await db
		.delete(outboundJobs)
		.where(and(eq(outboundJobs.messageId, messageId), eq(outboundJobs.status, "queued"), isNotNull(outboundJobs.scheduledAt)))
		.returning({ id: outboundJobs.id, userId: outboundJobs.userId, payload: outboundJobs.payload, scheduledAt: outboundJobs.scheduledAt });
	if (!deleted.length) return false;
	// The mail never goes out, so its quota reservation for that day is freed.
	if (deleted[0].scheduledAt) {
		await releaseSendQuota(db, {
			userId: deleted[0].userId,
			recipients: reservedRecipients(deleted[0].payload),
			deliverAt: deleted[0].scheduledAt,
		}).catch(() => undefined);
	}
	const [cancelled] = await db.update(messages).set({ status: "draft", privateDraft: true }).where(and(eq(messages.id, messageId), eq(messages.status, "queued")))
		.returning({ mailboxId: messages.mailboxId, threadId: messages.threadId });
	// Drafts are private to their author: tell the JMAP change feeds readers of a shared mailbox lose sight of it.
	if (cancelled) await logMessageHidden(db, { id: messageId, ...cancelled });
	return true;
}
