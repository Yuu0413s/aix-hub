import {
	and,
	asc,
	count,
	eq,
	gte,
	lt,
	min,
	notExists,
	type SQL,
	sql,
} from "drizzle-orm";
import { Hono } from "hono";
import { API_ERROR_CODES, errorBody } from "../../shared/api-errors";
import { addMonths, tokyoDate } from "../../shared/date";
import { isDayEventDateCreatable } from "../../shared/day-event";
import { dayParamSchema, monthDaysQuerySchema } from "../../shared/schemas";
import { currentTime } from "../clock";
import { createDb, type Db } from "../db/client";
import {
	dayEvents,
	reservations,
	seminarDays,
	slots,
	users,
} from "../db/schema";
import {
	type AuthEnv,
	type AuthUser,
	isDayEventWriter,
	isGuestReserver,
	isReserver,
	requireAuth,
} from "../middleware/auth";
import {
	isDayEventDayEditable,
	isDayEventDeletableBy,
} from "../services/day-event";
import {
	isNotStarted,
	isReservationCancelableBy,
	isSlotAcceptingReservation,
	isSlotClosedByEvent,
	isSlotStarted,
} from "../services/reservation";
import { validateParam, validateQuery } from "../validator";

export const daysRoutes = new Hono<AuthEnv>()
	.use(requireAuth)
	.get("/", validateQuery(monthDaysQuerySchema), async (c) => {
		const { month } = c.req.valid("query");
		const db = createDb(c.env.DATABASE_URL);
		const now = currentTime();

		const rows = await db
			.select({
				date: seminarDays.date,
				status: seminarDays.status,
				closedReason: seminarDays.closedReason,
				availableSlotCount: count(slots.id),
				// 結合すると枠の数と掛け合わさって空き枠の数が増えるため、副問い合わせで調べる
				isEventExisting: sql<boolean>`exists (select 1 from ${dayEvents} where ${dayEvents.seminarDayId} = ${seminarDays.id})`,
			})
			.from(seminarDays)
			// 枠が1つも無い開催日も 0 件として返すため、inner join ではなく left join にする。
			// 予約のある枠は reserved・done のどちらでも数えない（埋まっている枠を空きと見せないため）。
			// 枠を閉じる予定と重なる枠と、開始時刻を過ぎた枠も数えない（予約できない枠を空きと見せると、カレンダーと日別の表が食い違うため）。
			// 開始前の条件を WHERE に書くと、開始前の枠が無い日（過ぎた開催日など）が一覧から消え、カレンダーから開けなくなるため、結合の条件に書く
			.leftJoin(
				slots,
				and(
					eq(slots.seminarDayId, seminarDays.id),
					eq(slots.kind, "presentation"),
					isNotStarted(now),
					sql`not ${isSlotClosedByEvent()}`,
					notExists(
						db
							.select({ id: reservations.id })
							.from(reservations)
							.where(eq(reservations.slotId, slots.id)),
					),
				),
			)
			// 「翌月の 1 日より前」で区切る。月末の日付（28〜31 日）を計算しなくて済むようにするため
			.where(
				and(
					gte(seminarDays.date, `${month}-01`),
					lt(seminarDays.date, `${addMonths(month, 1)}-01`),
				),
			)
			.groupBy(seminarDays.id)
			.orderBy(asc(seminarDays.date));

		return c.json({
			days: rows.map((row) => {
				const isClosed = row.status === "closed";
				return {
					date: row.date,
					status: row.status,
					// 休止を取り消したあとに古い理由が残っていても、画面に出さないため
					closedReason: isClosed ? row.closedReason : null,
					// 休止日は予約できないため、枠が残っていても空きは 0 にする
					availableSlotCount: isClosed ? 0 : row.availableSlotCount,
					// 休止日の予定をカレンダーから開けるか（予定の無い休止日にはリンクを出さない）を画面が決めるために返す
					isEventExisting: row.isEventExisting,
				};
			}),
		});
	})
	// 今日（日本時間）以降で一番近い開催日の枠。teacher・admin のマイページで、今日（または次の開催日）の予約者を出すために使う。
	// 休止日も飛ばさずに返す（今日や次の開催日が休講だと分かるように。2026-11-14, Issue #28 で決定）。
	// 当日は、枠がすべて終わっても日付が変わるまでは今日を返す（同上）。
	// 開催日が無いのは失敗ではなく普通にありうる状態のため、/:date のような 404 にせず、200 で day を null にして返す（同上）。
	// /:date より前に登録する（後ろに置くと next が /:date に当たり、日付の検証で 400 になるため）
	.get("/next", async (c) => {
		const db = createDb(c.env.DATABASE_URL);
		const now = currentTime();
		// 日付を先に取ってから枠を取ると往復が2回になるため、一番近い日付を副問い合わせにして、開催日と枠の SELECT の条件に入れる
		const nextDate = db
			.select({ date: min(seminarDays.date) })
			.from(seminarDays)
			.where(gte(seminarDays.date, tokyoDate(now)));
		const found = await findDayWithSlots(db, {
			isTargetDay: sql`${seminarDays.date} = (${nextDate})`,
			user: c.get("user"),
			now,
		});
		// 応答をここで組み立てているため、findDayWithSlots の戻り値に項目を足したらここにも足す（/:date と形をそろえるため）
		return c.json({
			day: found?.day ?? null,
			slots: found?.slots ?? [],
			events: found?.events ?? [],
		});
	})
	.get("/:date", validateParam(dayParamSchema), async (c) => {
		const { date } = c.req.valid("param");
		const user = c.get("user");
		const now = currentTime();
		const found = await findDayWithSlots(createDb(c.env.DATABASE_URL), {
			isTargetDay: eq(seminarDays.date, date),
			user,
			now,
		});
		if (!found) {
			// 予定を入れられる人には、行の無い先の日も「未作成」として返す（この画面から最初の予定を入れるため。入れると行ができる）
			if (
				isDayEventWriter(user) &&
				isDayEventDateCreatable(date, tokyoDate(now))
			) {
				return c.json({
					day: {
						date,
						status: "uncreated" as const,
						closedReason: null,
						isEventCreatable: true,
					},
					slots: [],
					events: [],
				});
			}
			return c.json(
				errorBody(
					API_ERROR_CODES.SEMINAR_DAY_NOT_FOUND,
					"この日は開催日ではありません",
				),
				404,
			);
		}
		return c.json(found);
	});

// isTargetDay の条件に合う開催日と、その枠・予約者・予定を取る。開催日が無ければ null を返す。
// GET /:date と GET /next で、返す形と、予約できるか・取り消せるかの条件を食い違わせないため、1か所にまとめる
async function findDayWithSlots(
	db: Db,
	{ isTargetDay, user, now }: { isTargetDay: SQL; user: AuthUser; now: Date },
) {
	// 予約の API（routes/reservations.ts）と同じく、teacher とプロフィール未登録の人は予約できない
	const isUserAllowedToReserve = isReserver(user);
	// ゲストの予約の API と同じく、teacher / admin でプロフィール登録済みの人だけがゲストを入れられる
	const isUserAllowedToReserveGuest = isGuestReserver(user);
	// 予定の作成の API と同じく、teacher / admin でプロフィール登録済みの人だけが予定を入れられる
	const isUserAllowedToCreateEvent = isDayEventWriter(user);
	const today = tokyoDate(now);

	// 開催日・枠・予定を batch で1回で送る（neon-http は問い合わせ1つごとに通信が1往復かかるため）。
	// 分離レベルは既定（READ COMMITTED）のままなので、3つの SELECT が同じ時点を見る保証はない。
	// 表示するだけの API で、ずれても次の取得で正しい表に戻るため許容する
	const [days, slotRows, eventRows] = await db.batch([
		db
			.select({
				date: seminarDays.date,
				status: seminarDays.status,
				closedReason: seminarDays.closedReason,
			})
			.from(seminarDays)
			.where(isTargetDay),
		db
			.select({
				id: slots.id,
				period: slots.period,
				startTime: slots.startTime,
				endTime: slots.endTime,
				kind: slots.kind,
				// 予約できない理由が「開始時刻を過ぎた」なのかを、画面が見分けるために返す（isReservable は役割でも false になり、見分けられない）
				isStarted: sql<boolean>`${isSlotStarted(now)}`,
				// 予約できるか・取り消せるかの条件は、予約・取消の API と同じもの（services/reservation.ts）を使う
				isSlotAccepting: sql<boolean>`${isSlotAcceptingReservation(now)}`,
				reservationId: reservations.id,
				guestName: reservations.guestName,
				// ゲストの予約は userId が無く、下の users との結合が当たらないため、表示名・学年は NULL になる（学年を出さない）
				displayName: users.displayName,
				grade: users.grade,
				// 予約の無い枠では NULL になるが、その枠では使わない
				isCancelable: sql<boolean>`${isReservationCancelableBy(user, now)}`,
			})
			.from(slots)
			.innerJoin(seminarDays, eq(seminarDays.id, slots.seminarDayId))
			// 予約の無い枠も行として返すため left join にする
			.leftJoin(reservations, eq(reservations.slotId, slots.id))
			.leftJoin(users, eq(users.id, reservations.userId))
			.where(isTargetDay)
			.orderBy(asc(slots.startTime)),
		// 休講日の予定も返す（休止しても予定は残し、再開すれば元のとおり出す。2026-12-14, Issue #59 で決定）。
		// 枠と予定の重なりは API では計算せず、画面が shared/day-event.ts で決める
		db
			.select({
				id: dayEvents.id,
				startTime: dayEvents.startTime,
				endTime: dayEvents.endTime,
				title: dayEvents.title,
				memo: dayEvents.memo,
				isClosingSlots: dayEvents.isClosingSlots,
				// 編集・削除できるかの条件は、編集・削除の API と同じもの（services/day-event.ts）を使う
				isDeletable: sql<boolean>`${isDayEventDeletableBy(user)}`,
				isDayEditable: sql<boolean>`${isDayEventDayEditable(today)}`,
			})
			.from(dayEvents)
			.innerJoin(seminarDays, eq(seminarDays.id, dayEvents.seminarDayId))
			.where(isTargetDay)
			.orderBy(
				asc(dayEvents.startTime),
				asc(dayEvents.endTime),
				asc(dayEvents.createdAt),
			),
	]);

	const day = days[0];
	if (!day) {
		return null;
	}

	return {
		day: {
			date: day.date,
			status: day.status,
			// GET / と同じく、休止を取り消したあとに古い理由が残っていても出さない
			closedReason: day.status === "closed" ? day.closedReason : null,
			// 休止日にも入れられる（2026-12-23, Issue #66 で決定）。日付の条件は、作成の API（services/day-event.ts の createDayEvent）と同じ
			isEventCreatable:
				isUserAllowedToCreateEvent && isDayEventDateCreatable(day.date, today),
		},
		slots: slotRows.map((row) => {
			// 予約を受け付けている枠で、まだ誰も予約していないか（自分の予約とゲストの予約の両方の前提）
			const isSlotVacant = row.isSlotAccepting && row.reservationId === null;
			return {
				id: row.id,
				period: row.period,
				// DB の time は 13:30:00 で返るため、時間割（schedule-template.ts）と同じ HH:MM にそろえる
				startTime: row.startTime.slice(0, 5),
				endTime: row.endTime.slice(0, 5),
				kind: row.kind,
				isStarted: row.isStarted,
				isReservable: isUserAllowedToReserve && isSlotVacant,
				isGuestReservable: isUserAllowedToReserveGuest && isSlotVacant,
				// 予約があるかは予約の id で判定する（表示名は users の列が NULL を許すため、予約の有無の判定に使わない）
				reservation:
					row.reservationId === null
						? null
						: {
								id: row.reservationId,
								guestName: row.guestName,
								displayName: row.displayName,
								grade: row.grade,
								isCancelable: row.isCancelable,
							},
			};
		}),
		events: eventRows.map((row) => ({
			id: row.id,
			startTime: row.startTime.slice(0, 5),
			endTime: row.endTime.slice(0, 5),
			title: row.title,
			memo: row.memo,
			// どの枠が閉じたかは API では計算せず、画面が shared/day-event.ts の closingEventsOfSlot で決める（予定の重なりと同じ）。
			// 予約できるか（ボタンを出すか）は、上の isReservable / isGuestReservable で決める
			isClosingSlots: row.isClosingSlots,
			// 編集できるのは、削除できる人が、今日以降の日の予定を直すとき（編集の API の UPDATE と同じ条件）
			isEditable: row.isDeletable && row.isDayEditable,
			isDeletable: row.isDeletable,
		})),
	};
}
