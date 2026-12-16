import { Hono } from "hono";
import { API_ERROR_CODES, errorBody } from "../../shared/api-errors";
import {
	dayEventCreateInputSchema,
	dayEventParamSchema,
	dayEventUpdateInputSchema,
} from "../../shared/schemas";
import { DAY_EVENT_WRITER_ROLES } from "../../shared/user-role";
import { currentTime } from "../clock";
import { createDb } from "../db/client";
import {
	type AuthEnv,
	requireAuth,
	requireProfile,
	requireRole,
} from "../middleware/auth";
import {
	type ConflictReservation,
	createDayEvent,
	deleteDayEvent,
	updateDayEvent,
} from "../services/day-event";
import { validateJson, validateParam } from "../validator";

const dayEventNotFound = errorBody(
	API_ERROR_CODES.DAY_EVENT_NOT_FOUND,
	"予定が見つかりません",
);
const forbidden = errorBody(
	API_ERROR_CODES.FORBIDDEN,
	"この予定を変更する権限がありません",
);
const seminarDayPast = errorBody(
	API_ERROR_CODES.SEMINAR_DAY_PAST,
	"今日より前の日の予定は変更できません",
);
const seminarDayClosed = errorBody(
	API_ERROR_CODES.SEMINAR_DAY_CLOSED,
	"休講日の予定は変更できません",
);
const reservationStarted = errorBody(
	API_ERROR_CODES.DAY_EVENT_RESERVATION_STARTED,
	"開始時刻を過ぎた予約や実施済みの予約がある枠は閉じられません",
);

// 枠を閉じる予定の時間帯にある予約の一覧を付けて返す（Issue #60）。画面はこの一覧を確認ダイアログに出し、
// 了承されたら一覧の id を cancelReservationIds に入れて送り直す。重なりの判定をサーバーだけに持たせ、確認した予約と消える予約がずれないようにする
function reservationConflict(reservations: ConflictReservation[]) {
	return errorBody(
		API_ERROR_CODES.DAY_EVENT_RESERVATION_CONFLICT,
		"閉じる時間帯に予約があります",
		{ reservations },
	);
}

// 日別の表の予定（Issue #59）。全体連絡（routes/announcements.ts）と同じ形にそろえ、作成は本文に日付を入れ、編集・削除は id で指す。
// id の形の検証は、ログイン・権限の確認の後ろに置く（未ログインなら、送られた id に関係なく 401 を先に返すため。routes/reservations.ts と同じ）
export const dayEventRoutes = new Hono<AuthEnv>()
	.use(requireAuth)
	.post(
		"/",
		requireProfile,
		requireRole(...DAY_EVENT_WRITER_ROLES),
		validateJson(dayEventCreateInputSchema),
		async (c) => {
			const { date, ...input } = c.req.valid("json");
			const result = await createDayEvent(createDb(c.env.DATABASE_URL), {
				date,
				input,
				authorId: c.get("user").id,
				now: currentTime(),
			});

			if (result.ok) {
				return c.json({
					id: result.id,
					cancelledReservationCount: result.cancelledReservationCount,
				});
			}
			switch (result.reason) {
				case "SEMINAR_DAY_PAST":
					return c.json(seminarDayPast, 409);
				case "SEMINAR_DAY_NOT_FOUND":
					return c.json(
						errorBody(
							API_ERROR_CODES.SEMINAR_DAY_NOT_FOUND,
							"この日は開催日ではありません",
						),
						404,
					);
				case "SEMINAR_DAY_CLOSED":
					return c.json(seminarDayClosed, 409);
				case "DAY_EVENT_RESERVATION_STARTED":
					return c.json(reservationStarted, 409);
				case "DAY_EVENT_RESERVATION_CONFLICT":
					return c.json(reservationConflict(result.reservations), 409);
			}
		},
	)
	// 入れた本人なら役割が変わっていても直せるため、入口では役割で絞らない（services/day-event.ts の isDayEventDeletableBy）。
	// 「閉じる」で保存するときだけ、services/day-event.ts の updateDayEvent が今の役割を確かめる
	.patch(
		"/:id",
		requireProfile,
		validateParam(dayEventParamSchema),
		validateJson(dayEventUpdateInputSchema),
		async (c) => {
			const dayEventId = c.req.valid("param").id;
			const result = await updateDayEvent(createDb(c.env.DATABASE_URL), {
				dayEventId,
				input: c.req.valid("json"),
				actor: c.get("user"),
				now: currentTime(),
			});

			if (result.ok) {
				return c.json({
					id: dayEventId,
					cancelledReservationCount: result.cancelledReservationCount,
				});
			}
			switch (result.reason) {
				case "DAY_EVENT_NOT_FOUND":
					return c.json(dayEventNotFound, 404);
				case "FORBIDDEN":
					return c.json(forbidden, 403);
				case "SEMINAR_DAY_PAST":
					return c.json(seminarDayPast, 409);
				case "SEMINAR_DAY_CLOSED":
					return c.json(seminarDayClosed, 409);
				case "DAY_EVENT_RESERVATION_STARTED":
					return c.json(reservationStarted, 409);
				case "DAY_EVENT_RESERVATION_CONFLICT":
					return c.json(reservationConflict(result.reservations), 409);
			}
		},
	)
	.delete(
		"/:id",
		requireProfile,
		validateParam(dayEventParamSchema),
		async (c) => {
			const dayEventId = c.req.valid("param").id;
			const result = await deleteDayEvent(createDb(c.env.DATABASE_URL), {
				dayEventId,
				actor: c.get("user"),
			});

			if (result.ok) {
				return c.json({ id: dayEventId });
			}
			switch (result.reason) {
				case "DAY_EVENT_NOT_FOUND":
					return c.json(dayEventNotFound, 404);
				case "FORBIDDEN":
					return c.json(forbidden, 403);
			}
		},
	);
