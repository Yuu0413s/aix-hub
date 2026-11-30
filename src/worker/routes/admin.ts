import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import {
	ACADEMIC_CALENDAR_MAX_BYTES,
	type AcademicCalendarMimeType,
} from "../../shared/academic-calendar";
import { API_ERROR_CODES, errorBody } from "../../shared/api-errors";
import {
	academicCalendarFormSchema,
	adminDayParamSchema,
	adminSlotParamSchema,
	adminUserParamSchema,
	closeSeminarDaysInputSchema,
	gradePromotionInputSchema,
	seminarDayStatusInputSchema,
	slotInputSchema,
	userRoleInputSchema,
} from "../../shared/schemas";
import { currentTime } from "../clock";
import { createDb } from "../db/client";
import { createGeminiClient } from "../gemini";
import { type AuthEnv, requireAuth, requireRole } from "../middleware/auth";
import {
	buildClosureCandidates,
	listClosureCandidates,
	readAcademicCalendar,
} from "../services/academic-calendar";
import {
	executeGradePromotion,
	getGradePromotionStatus,
} from "../services/grade-promotion";
import {
	closeSeminarDays,
	updateSeminarDayStatus,
} from "../services/seminar-day";
import { updateSlot } from "../services/slot";
import { listUsers, updateUserRole } from "../services/user";
import { validateForm, validateJson, validateParam } from "../validator";

// 学年暦のファイルの先頭のバイト。ファイルの形式はブラウザが付けた値で、送り手が自由に変えられるため、中身でも確かめる
// （形式が違うファイルを Gemini に送ると、Gemini の回数を無駄に使う）
const FILE_SIGNATURES: Record<AcademicCalendarMimeType, number[]> = {
	// %PDF-
	"application/pdf": [0x25, 0x50, 0x44, 0x46, 0x2d],
	"image/jpeg": [0xff, 0xd8, 0xff],
	"image/png": [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
};

// mimeType は academicCalendarFormSchema で確かめた値
function isFileSignatureMatching(bytes: ArrayBuffer, mimeType: string) {
	const signature = FILE_SIGNATURES[mimeType as AcademicCalendarMimeType];
	if (!signature) {
		return false;
	}
	const head = new Uint8Array(
		bytes,
		0,
		Math.min(bytes.byteLength, signature.length),
	);
	return signature.every((byte, index) => head[index] === byte);
}

// 管理画面の API。admin だけが使える（設計メモ「役割」）。
// 表示名は使わないため、発表回数一覧（routes/stats.ts）と同じく requireProfile は掛けない
export const adminRoutes = new Hono<AuthEnv>()
	.use(requireAuth, requireRole("admin"))
	// 開催日の休止・再開と休止理由。行が無い日は作る（services/seminar-day.ts の updateSeminarDayStatus）
	.patch(
		"/days/:date",
		validateParam(adminDayParamSchema),
		validateJson(seminarDayStatusInputSchema),
		async (c) => {
			const result = await updateSeminarDayStatus(
				createDb(c.env.DATABASE_URL),
				{
					date: c.req.valid("param").date,
					input: c.req.valid("json"),
					now: currentTime(),
				},
			);

			if (!result.ok) {
				return c.json(
					errorBody(
						API_ERROR_CODES.SEMINAR_DAY_PAST,
						"今日より前の開催日は変更できません",
					),
					409,
				);
			}
			return c.json({
				day: result.day,
				deletedReservationCount: result.deletedReservationCount,
			});
		},
	)
	// 学年暦のファイルを Gemini で読み、休止の候補を返す。何も書き込まない（休止にするのは /days/close）。
	// ファイルはどこにも保存しない（Gemini の Files API に送り、読み取りが終わったら消す。gemini.ts）
	.post(
		"/days/import",
		// 大きな本文を全部読んでから断ると、Workers のメモリ（128MB）を使うため、上限を超えたら読むのをやめる。
		// 上限はファイルの上限に、フォームの区切りなどの分（64KB）を足したもの。api.md の「入力の検証エラーは 400」に合わせ、413 ではなく 400 にする
		bodyLimit({
			maxSize: ACADEMIC_CALENDAR_MAX_BYTES + 64 * 1024,
			onError: (c) =>
				c.json(
					errorBody(
						API_ERROR_CODES.VALIDATION_ERROR,
						"入力内容を確認してください",
					),
					400,
				),
		}),
		validateForm(academicCalendarFormSchema),
		async (c) => {
			const { file } = c.req.valid("form");
			const bytes = await file.arrayBuffer();
			if (!isFileSignatureMatching(bytes, file.type)) {
				return c.json(
					errorBody(
						API_ERROR_CODES.VALIDATION_ERROR,
						"入力内容を確認してください",
					),
					400,
				);
			}

			const apiKey = c.env.GEMINI_API_KEY;
			if (!apiKey) {
				return c.json(
					errorBody(
						API_ERROR_CODES.ACADEMIC_CALENDAR_NOT_CONFIGURED,
						"学年暦の読み取りが設定されていません。管理者に連絡してください",
					),
					503,
				);
			}

			const now = currentTime();
			const read = await readAcademicCalendar(
				createGeminiClient({ apiKey, model: c.env.GEMINI_MODEL }),
				{ bytes, mimeType: file.type },
			);
			// ステータスは、送り直して変わるかで分ける（画面は 4xx か 5xx かでやり直すかを決める。client/lib/api.ts の isClientError）。
			// ファイルの中身の問題は 4xx（422 は使わない規約のため 400）、混雑は時間をおけば通るため 5xx
			if (!read.ok) {
				switch (read.reason) {
					case "NOT_CONFIGURED":
						return c.json(
							errorBody(
								API_ERROR_CODES.ACADEMIC_CALENDAR_NOT_CONFIGURED,
								"学年暦の読み取りが設定されていません。管理者に連絡してください",
							),
							503,
						);
					case "RATE_LIMITED":
						return c.json(
							errorBody(
								API_ERROR_CODES.ACADEMIC_CALENDAR_RATE_LIMITED,
								"読み取りの回数の上限に達しました。時間をおいてやり直してください",
							),
							429,
						);
					case "UNREADABLE":
						return c.json(
							errorBody(
								API_ERROR_CODES.ACADEMIC_CALENDAR_UNREADABLE,
								"学年暦を読み取れませんでした。別のファイルで試してください",
							),
							400,
						);
					case "READ_FAILED":
						return c.json(
							errorBody(
								API_ERROR_CODES.ACADEMIC_CALENDAR_READ_FAILED,
								"学年暦の読み取りに失敗しました。時間をおいてやり直してください",
							),
							502,
						);
				}
			}

			const built = buildClosureCandidates(read.reading, now);
			if (!built.ok) {
				return c.json(
					errorBody(
						API_ERROR_CODES.ACADEMIC_CALENDAR_FISCAL_YEAR_UNREADABLE,
						"学年暦の年度を読み取れませんでした",
					),
					400,
				);
			}
			// 候補が0件でも失敗にしない（読めた結果が0件のため）
			return c.json({
				fiscalYear: built.fiscalYear,
				candidates: await listClosureCandidates(
					createDb(c.env.DATABASE_URL),
					built.candidates,
					now,
				),
			});
		},
	)
	// 学年暦から選んだ日のまとめての休止（services/seminar-day.ts の closeSeminarDays）。
	// 「休止」以外（再開）は受け付けないため、PATCH /days ではなく操作の名前を URL に入れる
	.post("/days/close", validateJson(closeSeminarDaysInputSchema), async (c) => {
		const result = await closeSeminarDays(createDb(c.env.DATABASE_URL), {
			days: c.req.valid("json").days,
			now: currentTime(),
		});

		if (!result.ok) {
			// 画面がどの日を外せばよいか分かるよう、今日より前の日を dates で返す
			return c.json(
				errorBody(
					API_ERROR_CODES.SEMINAR_DAY_PAST,
					"今日より前の開催日は変更できません",
					{ dates: result.dates },
				),
				409,
			);
		}
		return c.json({
			closedDayCount: result.closedDayCount,
			reasonChangedDayCount: result.reasonChangedDayCount,
			deletedReservationCount: result.deletedReservationCount,
		});
	})
	// 枠の種類・開始時刻・終了時刻の変更。presentation から presentation 以外にしたら予約を消す（services/slot.ts の updateSlot）
	.patch(
		"/slots/:id",
		validateParam(adminSlotParamSchema),
		validateJson(slotInputSchema),
		async (c) => {
			const { previous, ...input } = c.req.valid("json");
			const result = await updateSlot(createDb(c.env.DATABASE_URL), {
				slotId: c.req.valid("param").id,
				input,
				previous,
				now: currentTime(),
			});

			if (result.ok) {
				const { slot } = result;
				return c.json({
					slot: {
						...slot,
						// DB の time は 13:30:00 で返るため、日別の表（routes/days.ts）と同じ HH:MM にそろえる
						startTime: slot.startTime.slice(0, 5),
						endTime: slot.endTime.slice(0, 5),
					},
					deletedReservationCount: result.deletedReservationCount,
				});
			}
			switch (result.reason) {
				case "SLOT_NOT_FOUND":
					return c.json(
						errorBody(API_ERROR_CODES.SLOT_NOT_FOUND, "枠が見つかりません"),
						404,
					);
				case "SLOT_STARTED":
					return c.json(
						errorBody(
							API_ERROR_CODES.SLOT_STARTED,
							"開始時刻を過ぎた枠は変更できません",
						),
						409,
					);
				case "SLOT_START_TIME_TAKEN":
					return c.json(
						errorBody(
							API_ERROR_CODES.SLOT_START_TIME_TAKEN,
							"同じ日に同じ開始時刻の枠があります",
						),
						409,
					);
				case "SLOT_CHANGED":
					return c.json(
						errorBody(
							API_ERROR_CODES.SLOT_CHANGED,
							"画面を開いたあとに枠が変わっています",
						),
						409,
					);
			}
		},
	)
	.get("/users", async (c) => {
		return c.json({ users: await listUsers(createDb(c.env.DATABASE_URL)) });
	})
	// 役割の変更。最後の admin は外せず、teacher にしたら学年と開始前の予約を消し、学年の無い人を student にするときは学年が要る（services/user.ts の updateUserRole）
	.patch(
		"/users/:id",
		validateParam(adminUserParamSchema),
		validateJson(userRoleInputSchema),
		async (c) => {
			const result = await updateUserRole(createDb(c.env.DATABASE_URL), {
				actorId: c.get("user").id,
				userId: c.req.valid("param").id,
				...c.req.valid("json"),
				now: currentTime(),
			});

			if (result.ok) {
				return c.json({
					user: result.user,
					deletedReservationCount: result.deletedReservationCount,
				});
			}
			switch (result.reason) {
				// 入口の確認を通ったあとに、ほかの管理者に外されたとき
				case "FORBIDDEN":
					return c.json(
						errorBody(
							API_ERROR_CODES.FORBIDDEN,
							"この操作を行う権限がありません",
						),
						403,
					);
				case "USER_NOT_FOUND":
					return c.json(
						errorBody(API_ERROR_CODES.USER_NOT_FOUND, "利用者が見つかりません"),
						404,
					);
				case "LAST_ADMIN":
					return c.json(
						errorBody(
							API_ERROR_CODES.LAST_ADMIN,
							"在籍中の管理者がいなくなるため、変更できません",
						),
						409,
					);
				case "GRADE_REQUIRED":
					return c.json(
						errorBody(API_ERROR_CODES.GRADE_REQUIRED, "学年を選んでください"),
						409,
					);
			}
		},
	)
	// 今の年度の学年更新の状況と対象者
	.get("/grade-promotions", async (c) => {
		return c.json(
			await getGradePromotionStatus(
				createDb(c.env.DATABASE_URL),
				currentTime(),
			),
		);
	})
	// 学年更新の実行（services/grade-promotion.ts の executeGradePromotion）
	.post(
		"/grade-promotions",
		validateJson(gradePromotionInputSchema),
		async (c) => {
			const result = await executeGradePromotion(createDb(c.env.DATABASE_URL), {
				actorId: c.get("user").id,
				paths: c.req.valid("json").paths,
				now: currentTime(),
			});

			if (result.ok) {
				return c.json({
					academicYear: result.academicYear,
					updatedCount: result.updatedCount,
					graduatedCount: result.graduatedCount,
					deletedReservationCount: result.deletedReservationCount,
				});
			}
			switch (result.reason) {
				case "NOT_OPEN":
					return c.json(
						errorBody(
							API_ERROR_CODES.GRADE_PROMOTION_NOT_OPEN,
							"学年更新は4月の間だけ実行できます",
						),
						409,
					);
				case "ALREADY_EXECUTED":
					return c.json(
						errorBody(
							API_ERROR_CODES.GRADE_PROMOTION_ALREADY_EXECUTED,
							"この年度の学年更新は実行済みです",
						),
						409,
					);
				case "PATH_REQUIRED":
					return c.json(
						errorBody(
							API_ERROR_CODES.GRADE_PROMOTION_PATH_REQUIRED,
							"進路を選んでいない人がいます",
						),
						409,
					);
				case "LAST_ADMIN":
					return c.json(
						errorBody(
							API_ERROR_CODES.LAST_ADMIN,
							"在籍中の管理者がいなくなるため、実行できません",
						),
						409,
					);
			}
		},
	);
