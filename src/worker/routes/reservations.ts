import { Hono } from "hono";
import { API_ERROR_CODES, errorBody } from "../../shared/api-errors";
import {
	guestReservationInputSchema,
	reservationParamSchema,
	slotParamSchema,
} from "../../shared/schemas";
import { GUEST_RESERVER_ROLES, RESERVER_ROLES } from "../../shared/user-role";
import { currentTime } from "../clock";
import { createDb } from "../db/client";
import {
	type AuthEnv,
	requireAuth,
	requireProfile,
	requireRole,
} from "../middleware/auth";
import {
	cancelReservation,
	createGuestReservation,
	createReservation,
} from "../services/reservation";
import { validateJson, validateParam } from "../validator";

// /slots と /reservations の2つのパスを持つため、index.ts では "/" に登録する。
// "/" に登録したアプリで use() を使うと、ミドルウェアが /api のすべてのパス（/health など）に掛かるため、
// ミドルウェアはルートごとに掛ける。
// id の形の検証は、ログイン・権限の確認（requireAuth など）の後ろに置く（未ログインなら、送られた id に関係なく 401 を先に返すため）
export const reservationRoutes = new Hono<AuthEnv>()
	.post(
		"/slots/:slotId/reservations",
		requireAuth,
		requireProfile,
		requireRole(...RESERVER_ROLES),
		validateParam(slotParamSchema),
		async (c) => {
			const result = await createReservation(createDb(c.env.DATABASE_URL), {
				slotId: c.req.valid("param").slotId,
				userId: c.get("user").id,
				now: currentTime(),
			});

			if (result.ok) {
				return c.json({ reservation: result.reservation });
			}
			switch (result.reason) {
				case "SLOT_NOT_FOUND":
					return c.json(
						errorBody(API_ERROR_CODES.SLOT_NOT_FOUND, "枠が見つかりません"),
						404,
					);
				case "SLOT_TAKEN":
					return c.json(
						errorBody(
							API_ERROR_CODES.SLOT_TAKEN,
							"この枠はすでに予約されています",
						),
						409,
					);
				case "SLOT_NOT_RESERVABLE":
					return c.json(
						errorBody(
							API_ERROR_CODES.SLOT_NOT_RESERVABLE,
							"この枠は予約できません",
						),
						409,
					);
				// 入口の確認を通ったあとに、管理者が teacher に変えたとき
				case "FORBIDDEN":
					return c.json(
						errorBody(
							API_ERROR_CODES.FORBIDDEN,
							"この操作を行う権限がありません",
						),
						403,
					);
			}
		},
	)
	// ゲスト（ログインできない人）の予約。入れられる役割が上の予約と違うため、パスを分けて入口の役割の確認を分ける
	.post(
		"/slots/:slotId/guest-reservations",
		requireAuth,
		requireProfile,
		requireRole(...GUEST_RESERVER_ROLES),
		validateParam(slotParamSchema),
		validateJson(guestReservationInputSchema),
		async (c) => {
			const result = await createGuestReservation(
				createDb(c.env.DATABASE_URL),
				{
					slotId: c.req.valid("param").slotId,
					guestName: c.req.valid("json").guestName,
					createdById: c.get("user").id,
					now: currentTime(),
				},
			);

			if (result.ok) {
				return c.json({ reservation: result.reservation });
			}
			switch (result.reason) {
				case "SLOT_NOT_FOUND":
					return c.json(
						errorBody(API_ERROR_CODES.SLOT_NOT_FOUND, "枠が見つかりません"),
						404,
					);
				case "SLOT_TAKEN":
					return c.json(
						errorBody(
							API_ERROR_CODES.SLOT_TAKEN,
							"この枠はすでに予約されています",
						),
						409,
					);
				case "SLOT_NOT_RESERVABLE":
					return c.json(
						errorBody(
							API_ERROR_CODES.SLOT_NOT_RESERVABLE,
							"この枠は予約できません",
						),
						409,
					);
			}
		},
	)
	.delete(
		"/reservations/:id",
		requireAuth,
		requireProfile,
		validateParam(reservationParamSchema),
		async (c) => {
			const reservationId = c.req.valid("param").id;
			const result = await cancelReservation(createDb(c.env.DATABASE_URL), {
				reservationId,
				actor: c.get("user"),
				now: currentTime(),
			});

			if (result.ok) {
				return c.json({ id: reservationId });
			}
			switch (result.reason) {
				case "RESERVATION_NOT_FOUND":
					return c.json(
						errorBody(
							API_ERROR_CODES.RESERVATION_NOT_FOUND,
							"予約が見つかりません",
						),
						404,
					);
				case "FORBIDDEN":
					return c.json(
						errorBody(
							API_ERROR_CODES.FORBIDDEN,
							"この予約を取り消す権限がありません",
						),
						403,
					);
				case "RESERVATION_NOT_CANCELABLE":
					return c.json(
						errorBody(
							API_ERROR_CODES.RESERVATION_NOT_CANCELABLE,
							"開始時刻を過ぎた予約・実施済みの予約は取り消せません",
						),
						409,
					);
			}
		},
	);
