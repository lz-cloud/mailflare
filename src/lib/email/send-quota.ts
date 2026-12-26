import { and, eq, gte, sql } from "drizzle-orm";
import type { getDb } from "@/db";
import { sendQuotaDaily } from "@/db/schema";

/**
 * Daily sending limits sized for the Resend free plan (100 emails/day,
 * 3,000/month; the daily caps below keep a month under 3,000 on their own).
 *
 * A send reserves quota at the `sendEmail` entry point, before anything is
 * stored, so a refused send leaves no message, job or draft behind and the
 * caller gets the error synchronously. The queue consumer deliberately does
 * not re-check: a queued or scheduled message was already counted for its
 * delivery day, and refusing it at delivery time would silently drop mail
 * the user was told was queued. Cancelling a scheduled send releases its
 * reservation; a delivery that fails after queueing does not, because the
 * provider may already have counted the attempt.
 *
 * Counts are per recipient (to + cc + bcc), matching how providers meter a
 * message with several recipients, and days are UTC days, matching Resend's
 * daily reset. System mail (password resets and the like) is exempt from
 * the user and site caps — the 10/day gap between the site cap and Resend's
 * 100 is reserved for it — but has its own 10/day cap so a reset-mail flood
 * cannot eat the whole provider quota either.
 */
export const SEND_QUOTA_LIMITS = Object.freeze({
	/** Per account, per UTC day. */
	userPerDay: 30,
	/** All user mail together, per UTC day. */
	sitePerDay: 90,
	/** System mail (sendSystemEmail), per UTC day. */
	systemPerDay: 10,
});

export const SEND_QUOTA_CODE = "SEND_QUOTA_EXCEEDED";

export type SendQuotaScope = "user" | "site" | "system";

/** Thrown before anything is stored or sent when a daily sending limit is reached. */
export class SendQuotaError extends Error {
	readonly code = SEND_QUOTA_CODE;
	constructor(
		readonly scope: "user" | "site",
		readonly limit: number,
	) {
		super(
			scope === "user"
				? `Daily sending limit reached: you can send at most ${limit} emails per day. Try again tomorrow.`
				: `Daily sending limit reached: this site can send at most ${limit} emails per day. Try again tomorrow.`,
		);
	}
}

/** Body of the 429 that /api/send and /api/v1/send answer with. */
export function sendQuotaBody(error: SendQuotaError) {
	return { error: error.message, code: error.code, scope: error.scope, limit: error.limit };
}

/** The UTC day a delivery counts against, as `YYYY-MM-DD`. */
export function quotaDay(at: Date): string {
	return at.toISOString().slice(0, 10);
}

type Db = ReturnType<typeof getDb>;

const counterId = (day: string, scope: SendQuotaScope, subjectId: string) => `${day}|${scope}|${subjectId}`;

/**
 * Atomically adds `amount` to one counter if it stays within `limit`.
 * The conditional UPDATE is the claim: concurrent sends cannot both pass
 * the last slot. A missing row is created with the first amount; losing
 * that insert race falls back to the conditional UPDATE once more.
 */
async function claim(db: Db, day: string, scope: SendQuotaScope, subjectId: string, amount: number, limit: number): Promise<boolean> {
	if (amount > limit) return false;
	const id = counterId(day, scope, subjectId);
	for (let attempt = 0; attempt < 2; attempt++) {
		const updated = await db
			.update(sendQuotaDaily)
			.set({ count: sql`${sendQuotaDaily.count} + ${amount}`, updatedAt: new Date() })
			.where(and(eq(sendQuotaDaily.id, id), sql`${sendQuotaDaily.count} + ${amount} <= ${limit}`))
			.returning({ id: sendQuotaDaily.id });
		if (updated.length) return true;
		const inserted = await db
			.insert(sendQuotaDaily)
			.values({ id, day, scope, subjectId, count: amount })
			.onConflictDoNothing()
			.returning({ id: sendQuotaDaily.id });
		if (inserted.length) return true;
		// The row exists but the update matched nothing: either it is at the
		// limit, or another send created it between our update and insert.
		// One more conditional update tells the two apart.
	}
	return false;
}

/** Gives a reservation back; never drops a counter below zero. */
async function release(db: Db, day: string, scope: SendQuotaScope, subjectId: string, amount: number): Promise<void> {
	await db
		.update(sendQuotaDaily)
		.set({ count: sql`${sendQuotaDaily.count} - ${amount}`, updatedAt: new Date() })
		.where(and(eq(sendQuotaDaily.id, counterId(day, scope, subjectId)), gte(sendQuotaDaily.count, amount)));
}

export type SendQuotaReservation = {
	day: string;
	userId: string;
	recipients: number;
	/** Undo the reservation (the send never reached the queue). Safe to call once. */
	release: () => Promise<void>;
};

/**
 * Reserves `recipients` slots for `userId` on the delivery day, enforcing
 * the per-user cap first and then the site cap. Throws SendQuotaError
 * naming the cap that refused; a site refusal rolls the user claim back.
 */
export async function reserveSendQuota(
	db: Db,
	input: { userId: string; recipients: number; deliverAt: Date },
): Promise<SendQuotaReservation> {
	const day = quotaDay(input.deliverAt);
	const amount = Math.max(1, input.recipients);
	if (!(await claim(db, day, "user", input.userId, amount, SEND_QUOTA_LIMITS.userPerDay))) {
		throw new SendQuotaError("user", SEND_QUOTA_LIMITS.userPerDay);
	}
	if (!(await claim(db, day, "site", "", amount, SEND_QUOTA_LIMITS.sitePerDay))) {
		await release(db, day, "user", input.userId, amount).catch(() => undefined);
		throw new SendQuotaError("site", SEND_QUOTA_LIMITS.sitePerDay);
	}
	let released = false;
	return {
		day,
		userId: input.userId,
		recipients: amount,
		release: async () => {
			if (released) return;
			released = true;
			await release(db, day, "user", input.userId, amount);
			await release(db, day, "site", "", amount);
		},
	};
}

/** Releases the reservation a scheduled send made for its delivery day (cancel path). */
export async function releaseSendQuota(
	db: Db,
	input: { userId: string; recipients: number; deliverAt: Date },
): Promise<void> {
	const day = quotaDay(input.deliverAt);
	const amount = Math.max(1, input.recipients);
	await release(db, day, "user", input.userId, amount);
	await release(db, day, "site", "", amount);
}

/**
 * Moves a scheduled send's reservation to a new delivery day. Same-day
 * moves are free. Throws SendQuotaError when the new day has no room, in
 * which case the original reservation is untouched.
 */
export async function moveSendQuota(
	db: Db,
	input: { userId: string; recipients: number; from: Date; to: Date },
): Promise<void> {
	if (quotaDay(input.from) === quotaDay(input.to)) return;
	await reserveSendQuota(db, { userId: input.userId, recipients: input.recipients, deliverAt: input.to });
	await releaseSendQuota(db, { userId: input.userId, recipients: input.recipients, deliverAt: input.from });
}

/**
 * System mail's own daily cap. Returns false when today's system allowance
 * is used up; the caller already treats "cannot send" as a normal outcome.
 */
export async function claimSystemSendQuota(db: Db, at = new Date()): Promise<boolean> {
	return claim(db, quotaDay(at), "system", "", 1, SEND_QUOTA_LIMITS.systemPerDay);
}
