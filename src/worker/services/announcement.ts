import { and, asc, eq, type SQL, sql } from "drizzle-orm";
import { ANNOUNCEMENT_DEFAULT_DISPLAY_LEAD_DAYS } from "../../shared/announcement";
import type { Db } from "../db/client";
import { createId } from "../db/id";
import { announcements } from "../db/schema";
import type { Actor } from "./actor";

// 連絡を「編集できるか」「表示中か」「表示前か」の条件は、ここの SQL にだけ書き、
// 書き込み（UPDATE / DELETE）と表示（routes/announcements.ts の一覧・isEditable）の両方で使う（services/reservation.ts と同じ理由）

// 開始日が空のとき、連絡の日付の何日前から表示するか（画面の送る前の確かめと同じ値。shared/announcement.ts）
const defaultLeadDays = sql.raw(String(ANNOUNCEMENT_DEFAULT_DISPLAY_LEAD_DAYS));

// 表示を始める日。開始日が空なら、作成日と「連絡の日付の7日前」の遅いほう。
// 何か月も先の連絡を書いたときに、その間ずっとトップに出続けないようにするため（2026-11-30, Issue #53 で決定）。
// 作成日時は UTC で持つため、日本時間の日付にしてから使う（設計メモ リスク6）
function displayStartDate(): SQL {
	return sql`coalesce(${announcements.displayFrom}, greatest((${announcements.createdAt} at time zone 'Asia/Tokyo')::date, ${announcements.date} - ${defaultLeadDays}))`;
}

// 表示を終える日（この日まで表示する）。終了日が空なら連絡の日付
function displayEndDate(): SQL {
	return sql`coalesce(${announcements.displayUntil}, ${announcements.date})`;
}

// today（日本時間の YYYY-MM-DD）が表示期間に入っているか。
// 条件を返す関数は、ほかの条件と組み合わせても優先順位がずれないよう、全体を括弧で囲む
export function isAnnouncementDisplayed(today: string): SQL {
	return sql`(${displayStartDate()} <= ${today}::date and ${today}::date <= ${displayEndDate()})`;
}

// まだ表示が始まっていないか（表示を始める日が today より後）
export function isAnnouncementUpcoming(today: string): SQL {
	return sql`(${displayStartDate()} > ${today}::date)`;
}

// actor が連絡を編集・削除できるか。admin は全員分、それ以外は自分が書いた分だけ。
// 書いた本人は、あとで役割が変わっても自分の分を直せる（2026-10-30, Issue #9 で決定）
export function isAnnouncementEditableBy(actor: Actor): SQL {
	if (actor.role === "admin") {
		return sql`true`;
	}
	return sql`(${announcements.authorId} = ${actor.id})`;
}

// 一覧の並び順。表示を始める日の昇順で、同じ日なら作成した順
export function announcementDisplayOrder(): SQL[] {
	return [asc(displayStartDate()), asc(announcements.createdAt)];
}

export type AnnouncementInput = {
	// 連絡を書く日（YYYY-MM-DD。金曜だけ。shared/schemas.ts で確かめる）
	date: string;
	body: string;
	displayFrom: string | null;
	displayUntil: string | null;
};

export async function createAnnouncement(
	db: Db,
	{
		input,
		authorId,
		now,
	}: { input: AnnouncementInput; authorId: string; now: Date },
): Promise<{ id: string }> {
	const id = createId();
	await db.insert(announcements).values({
		id,
		date: input.date,
		authorId,
		body: input.body,
		displayFrom: input.displayFrom,
		displayUntil: input.displayUntil,
		createdAt: now,
	});
	return { id };
}

export type UpdateAnnouncementResult =
	| { ok: true }
	| { ok: false; reason: "ANNOUNCEMENT_NOT_FOUND" | "FORBIDDEN" };

export async function updateAnnouncement(
	db: Db,
	{
		announcementId,
		input,
		actor,
	}: { announcementId: string; input: AnnouncementInput; actor: Actor },
): Promise<UpdateAnnouncementResult> {
	// 予約の取消（services/reservation.ts）と同じく、編集できるかを条件にした1文の UPDATE にし、
	// 書き換えられなかったときの理由を調べる SELECT を batch で一緒に送る
	const [updated, found] = await db.batch([
		db
			.update(announcements)
			.set({
				date: input.date,
				body: input.body,
				displayFrom: input.displayFrom,
				displayUntil: input.displayUntil,
			})
			.where(
				and(
					eq(announcements.id, announcementId),
					isAnnouncementEditableBy(actor),
				),
			)
			.returning({ id: announcements.id }),
		findEditability(db, announcementId, actor),
	]);

	if (updated.length > 0) {
		return { ok: true };
	}
	return {
		ok: false,
		reason: found[0] ? "FORBIDDEN" : "ANNOUNCEMENT_NOT_FOUND",
	};
}

export type DeleteAnnouncementResult =
	| { ok: true }
	| { ok: false; reason: "ANNOUNCEMENT_NOT_FOUND" | "FORBIDDEN" };

export async function deleteAnnouncement(
	db: Db,
	{ announcementId, actor }: { announcementId: string; actor: Actor },
): Promise<DeleteAnnouncementResult> {
	const [deleted, found] = await db.batch([
		db
			.delete(announcements)
			.where(
				and(
					eq(announcements.id, announcementId),
					isAnnouncementEditableBy(actor),
				),
			)
			.returning({ id: announcements.id }),
		findEditability(db, announcementId, actor),
	]);

	if (deleted.length > 0) {
		return { ok: true };
	}
	return {
		ok: false,
		reason: found[0] ? "FORBIDDEN" : "ANNOUNCEMENT_NOT_FOUND",
	};
}

// 書き込めなかったときの理由を調べる。理由はレスポンスを分けるためだけに使い、書き込むかどうかの判断には使わない
function findEditability(db: Db, announcementId: string, actor: Actor) {
	return db
		.select({ isEditable: sql<boolean>`${isAnnouncementEditableBy(actor)}` })
		.from(announcements)
		.where(eq(announcements.id, announcementId));
}
