import {
	afterEach,
	beforeEach,
	describe,
	expect,
	type Mock,
	spyOn,
	test,
} from "bun:test";
import * as clock from "../../../src/worker/clock";
import { createId } from "../../../src/worker/db/id";
import { app } from "../../../src/worker/index";
import * as reservationService from "../../../src/worker/services/reservation";
import { signInAsNewUser, testEnv, useTestUsers } from "../../helpers/sign-in";
import {
	idAt,
	type ReservationStatus,
	testData,
} from "../../helpers/test-data";
import { deleteSeminarDaysBetween } from "../../helpers/test-db";

// API の現在時刻を固定し、その前後の日を使う（実際の日付によって結果が変わらないように）。ほかのテストが使っていない年にする
const TEST_RANGE = ["2033-03-01", "2033-03-31"] as const;
const NOW = new Date("2033-03-03T12:00:00+09:00");
const FUTURE_DAY = "2033-03-04";
const PAST_DAY = "2033-03-02";
// app.request はパスだけを渡すと http://localhost に送る。ブラウザが同じオリジンから送るときと同じく、Origin を付ける
const SAME_ORIGIN = "http://localhost";

async function request(
	method: "POST" | "DELETE",
	path: string,
	cookie?: string,
	headers: Record<string, string> = { origin: SAME_ORIGIN },
) {
	return app.request(
		path,
		{ method, headers: cookie ? { ...headers, cookie } : headers },
		testEnv(),
	);
}

function postReservation(slotId: string, cookie?: string) {
	return request("POST", `/api/slots/${slotId}/reservations`, cookie);
}

// ゲストの代理予約。本文は JSON で送る（文字列でないものは JSON.stringify する）
function postGuestReservation(slotId: string, body: unknown, cookie?: string) {
	return app.request(
		`/api/slots/${slotId}/guest-reservations`,
		{
			method: "POST",
			headers: {
				origin: SAME_ORIGIN,
				"content-type": "application/json",
				...(cookie ? { cookie } : {}),
			},
			body: JSON.stringify(body),
		},
		testEnv(),
	);
}

function deleteReservation(reservationId: string, cookie?: string) {
	return request("DELETE", `/api/reservations/${reservationId}`, cookie);
}

describe("予約・取消の API（テスト用 DB）", () => {
	const testUsers = useTestUsers();
	const {
		insertDay,
		insertUser,
		insertReservation,
		insertGuestReservation,
		insertReservationOnNewSlot,
		findReservationsBySlot,
		findGuestReservationsBySlot,
		isReservationExisting,
		insertDayEvent,
		signInWithProfile,
	} = testData(testUsers);
	let currentTimeSpy: Mock<typeof clock.currentTime>;

	beforeEach(async () => {
		currentTimeSpy = spyOn(clock, "currentTime").mockReturnValue(NOW);
		await deleteSeminarDaysBetween(testUsers.db(), TEST_RANGE);
	});

	afterEach(() => {
		currentTimeSpy.mockRestore();
	});

	async function insertFreeSlot() {
		return idAt(await insertDay(FUTURE_DAY, { kinds: ["presentation"] }), 0);
	}

	describe("POST /api/slots/:slotId/reservations", () => {
		test("未ログインなら 401 を返す", async () => {
			const slotId = await insertFreeSlot();

			const res = await postReservation(slotId);

			expect(res.status).toBe(401);
			expect(await res.json()).toMatchObject({
				error: { code: "UNAUTHORIZED" },
			});
		});

		test("プロフィール未登録なら 403 と PROFILE_REQUIRED を返し、予約は作られない", async () => {
			const slotId = await insertFreeSlot();
			const cookie = await signInAsNewUser(testUsers.uniqueEmail());

			const res = await postReservation(slotId, cookie);

			expect(res.status).toBe(403);
			expect(await res.json()).toMatchObject({
				error: { code: "PROFILE_REQUIRED" },
			});
			expect(await findReservationsBySlot(slotId)).toEqual([]);
		});

		// 入口の権限の確認を通ったあとに teacher へ変わったとき。この順番はテストで作れないため、services の結果だけを差し替える
		test("予約の処理で FORBIDDEN になったら 403 を返す", async () => {
			const slotId = await insertFreeSlot();
			const { cookie } = await signInWithProfile("student");
			const createReservationSpy = spyOn(
				reservationService,
				"createReservation",
			).mockResolvedValue({ ok: false, reason: "FORBIDDEN" });

			try {
				const res = await postReservation(slotId, cookie);

				expect(createReservationSpy).toHaveBeenCalledTimes(1);
				expect(res.status).toBe(403);
				expect(await res.json()).toMatchObject({
					error: { code: "FORBIDDEN" },
				});
			} finally {
				createReservationSpy.mockRestore();
			}
		});

		test("teacher なら 403 と FORBIDDEN を返し、予約は作られない", async () => {
			const slotId = await insertFreeSlot();
			const { cookie } = await signInWithProfile("teacher");

			const res = await postReservation(slotId, cookie);

			expect(res.status).toBe(403);
			expect(await res.json()).toMatchObject({
				error: { code: "FORBIDDEN" },
			});
			expect(await findReservationsBySlot(slotId)).toEqual([]);
		});

		test.each(["student", "admin"] as const)(
			"%s は空いている枠を予約でき、200 と予約を返す",
			async (role) => {
				const slotId = await insertFreeSlot();
				const { cookie, userId } = await signInWithProfile(role);

				const res = await postReservation(slotId, cookie);

				expect(res.status).toBe(200);
				expect(await res.json()).toEqual({
					reservation: {
						id: expect.any(String),
						slotId,
						status: "reserved",
					},
				});
				expect(await findReservationsBySlot(slotId)).toEqual([
					{ userId, status: "reserved" },
				]);
			},
		);

		test("埋まっている枠なら 409 と SLOT_TAKEN を返す", async () => {
			const slotId = await insertFreeSlot();
			await insertReservation(slotId, await insertUser("Shibata", "B3"));
			const { cookie } = await signInWithProfile();

			const res = await postReservation(slotId, cookie);

			expect(res.status).toBe(409);
			expect(await res.json()).toEqual({
				error: { code: "SLOT_TAKEN", message: expect.any(String) },
			});
		});

		test.each([
			["presentation 以外の枠", FUTURE_DAY, "break", "open"],
			["休止日の枠", FUTURE_DAY, "presentation", "closed"],
			["開始時刻を過ぎた枠", PAST_DAY, "presentation", "open"],
		] as const)(
			"%sなら 409 と SLOT_NOT_RESERVABLE を返し、予約は作られない",
			async (_, date, kind, status) => {
				const slotId = idAt(
					await insertDay(date, { kinds: [kind], status }),
					0,
				);
				const { cookie } = await signInWithProfile();

				const res = await postReservation(slotId, cookie);

				expect(res.status).toBe(409);
				expect(await res.json()).toMatchObject({
					error: { code: "SLOT_NOT_RESERVABLE" },
				});
				expect(await findReservationsBySlot(slotId)).toEqual([]);
			},
		);

		test("存在しない枠なら 404 と SLOT_NOT_FOUND を返す", async () => {
			const { cookie } = await signInWithProfile();

			const res = await postReservation(createId(), cookie);

			expect(res.status).toBe(404);
			expect(await res.json()).toMatchObject({
				error: { code: "SLOT_NOT_FOUND" },
			});
		});

		test.each([
			["31文字", "a".repeat(31)],
			["記号を含む", `${"a".repeat(31)}-`],
			// PostgreSQL の text に渡せず、検証しないと 500 になる
			["NUL を含む", `${"a".repeat(31)}%00`],
		])(
			"枠の id の形が不正（%s）なら 400 と VALIDATION_ERROR を返す",
			async (_, slotId) => {
				const { cookie } = await signInWithProfile();

				const res = await postReservation(slotId, cookie);

				expect(res.status).toBe(400);
				expect(await res.json()).toMatchObject({
					error: { code: "VALIDATION_ERROR" },
				});
			},
		);

		test("未ログインなら、枠の id の形に関係なく 401 を返す", async () => {
			const res = await postReservation("not-an-id");

			expect(res.status).toBe(401);
		});

		test.each([
			[
				"別のサイトのフォーム",
				{
					origin: "https://evil.example",
					"content-type": "application/x-www-form-urlencoded",
				},
			],
			["Origin の無いフォーム", { "content-type": "text/plain" }],
		])(
			"%sから送られたら 403 と FORBIDDEN を返し、予約は作られない",
			async (_, headers) => {
				const slotId = await insertFreeSlot();
				const { cookie } = await signInWithProfile();

				const res = await request(
					"POST",
					`/api/slots/${slotId}/reservations`,
					cookie,
					headers,
				);

				expect(res.status).toBe(403);
				expect(await res.json()).toMatchObject({
					error: { code: "FORBIDDEN" },
				});
				expect(await findReservationsBySlot(slotId)).toEqual([]);
			},
		);

		// ブラウザは同じオリジンへの送信に Sec-Fetch-Site: same-origin を付ける（Origin を付けない古い場合も通す）
		test("Sec-Fetch-Site が same-origin なら、Origin が無くても予約できる", async () => {
			const slotId = await insertFreeSlot();
			const { cookie } = await signInWithProfile();

			const res = await request(
				"POST",
				`/api/slots/${slotId}/reservations`,
				cookie,
				{ "sec-fetch-site": "same-origin" },
			);

			expect(res.status).toBe(200);
		});

		test("同じ枠に同時に2件の予約が来ても、成功するのは1件だけ", async () => {
			const slotId = await insertFreeSlot();
			const first = await signInWithProfile();
			const second = await signInWithProfile();

			const responses = await Promise.all([
				postReservation(slotId, first.cookie),
				postReservation(slotId, second.cookie),
			]);

			expect(responses.map((res) => res.status).sort()).toEqual([200, 409]);
			const rows = await findReservationsBySlot(slotId);
			expect(rows).toHaveLength(1);
			// 残った予約は、200 を受け取った人のもの
			const winner = responses[0]?.status === 200 ? first : second;
			expect(rows).toEqual([{ userId: winner.userId, status: "reserved" }]);
		});
	});

	describe("POST /api/slots/:slotId/guest-reservations", () => {
		test.each(["teacher", "admin"] as const)(
			"%s が名前を送ると、200 と予約を返し、枠に自分が入れたゲストの予約ができる",
			async (role) => {
				const slotId = await insertFreeSlot();
				const { cookie, userId } = await signInWithProfile(role);

				const res = await postGuestReservation(
					slotId,
					{ guestName: "山田" },
					cookie,
				);

				expect(res.status).toBe(200);
				expect(await res.json()).toEqual({
					reservation: {
						id: expect.any(String),
						slotId,
						status: "reserved",
					},
				});
				expect(await findGuestReservationsBySlot(slotId)).toEqual([
					{ guestName: "山田", createdById: userId, status: "reserved" },
				]);
			},
		);

		test("student なら 403 と FORBIDDEN を返し、予約は作られない", async () => {
			const slotId = await insertFreeSlot();
			const { cookie } = await signInWithProfile("student");

			const res = await postGuestReservation(
				slotId,
				{ guestName: "山田" },
				cookie,
			);

			expect(res.status).toBe(403);
			expect(await res.json()).toMatchObject({
				error: { code: "FORBIDDEN" },
			});
			expect(await findReservationsBySlot(slotId)).toEqual([]);
		});

		test("未ログインなら 401 を返す", async () => {
			const slotId = await insertFreeSlot();

			const res = await postGuestReservation(slotId, { guestName: "山田" });

			expect(res.status).toBe(401);
			expect(await res.json()).toMatchObject({
				error: { code: "UNAUTHORIZED" },
			});
		});

		test("プロフィール未登録なら 403 と PROFILE_REQUIRED を返し、予約は作られない", async () => {
			const slotId = await insertFreeSlot();
			const cookie = await signInAsNewUser(testUsers.uniqueEmail());

			const res = await postGuestReservation(
				slotId,
				{ guestName: "山田" },
				cookie,
			);

			expect(res.status).toBe(403);
			expect(await res.json()).toMatchObject({
				error: { code: "PROFILE_REQUIRED" },
			});
			expect(await findReservationsBySlot(slotId)).toEqual([]);
		});

		test.each([
			["名前が空", { guestName: "" }],
			["名前が空白だけ", { guestName: " 　 " }],
			["名前が21文字", { guestName: "あ".repeat(21) }],
			// 1文字はコードポイント単位で数える（絵文字1つ = 1文字）
			["名前が絵文字21個", { guestName: "😀".repeat(21) }],
			// 予約者名として全員に表示されるため、表示名と同じく改行や見えない文字は受け付けない
			["名前に改行", { guestName: "山\n田" }],
			["名前がゼロ幅スペースだけ", { guestName: "\u200B" }],
			["名前のキーが無い", {}],
			// ほかの人として入れられると誤解させないため、余分なキーは黙って無視しない
			["余分なキーがある", { guestName: "山田", userId: createId() }],
		])(
			"%sなら 400 と VALIDATION_ERROR を返し、予約は作られない",
			async (_, body) => {
				const slotId = await insertFreeSlot();
				const { cookie } = await signInWithProfile("teacher");

				const res = await postGuestReservation(slotId, body, cookie);

				expect(res.status).toBe(400);
				expect(await res.json()).toMatchObject({
					error: { code: "VALIDATION_ERROR" },
				});
				expect(await findReservationsBySlot(slotId)).toEqual([]);
			},
		);

		test.each([
			["20文字", "あ".repeat(20)],
			["絵文字20個", "😀".repeat(20)],
		])("名前が%sなら入れられる", async (_, guestName) => {
			const slotId = await insertFreeSlot();
			const { cookie } = await signInWithProfile("teacher");

			const res = await postGuestReservation(slotId, { guestName }, cookie);

			expect(res.status).toBe(200);
			expect(await findGuestReservationsBySlot(slotId)).toMatchObject([
				{ guestName },
			]);
		});

		test("名前の前後の空白は取り除いて保存する", async () => {
			const slotId = await insertFreeSlot();
			const { cookie } = await signInWithProfile("teacher");

			await postGuestReservation(slotId, { guestName: "  山田　" }, cookie);

			expect(await findGuestReservationsBySlot(slotId)).toMatchObject([
				{ guestName: "山田" },
			]);
		});

		test("予約のある枠なら 409 と SLOT_TAKEN を返し、元の予約は変わらない", async () => {
			const slotId = await insertFreeSlot();
			const studentId = await insertUser("Shibata", "B3");
			await insertReservation(slotId, studentId);
			const { cookie } = await signInWithProfile("teacher");

			const res = await postGuestReservation(
				slotId,
				{ guestName: "山田" },
				cookie,
			);

			expect(res.status).toBe(409);
			expect(await res.json()).toEqual({
				error: { code: "SLOT_TAKEN", message: expect.any(String) },
			});
			expect(await findReservationsBySlot(slotId)).toEqual([
				{ userId: studentId, status: "reserved" },
			]);
		});

		test.each([
			["presentation 以外の枠", FUTURE_DAY, "break", "open"],
			["休止日の枠", FUTURE_DAY, "presentation", "closed"],
			["開始時刻を過ぎた枠", PAST_DAY, "presentation", "open"],
		] as const)(
			"%sなら 409 と SLOT_NOT_RESERVABLE を返し、予約は作られない",
			async (_, date, kind, status) => {
				const slotId = idAt(
					await insertDay(date, { kinds: [kind], status }),
					0,
				);
				const { cookie } = await signInWithProfile("teacher");

				const res = await postGuestReservation(
					slotId,
					{ guestName: "山田" },
					cookie,
				);

				expect(res.status).toBe(409);
				expect(await res.json()).toMatchObject({
					error: { code: "SLOT_NOT_RESERVABLE" },
				});
				expect(await findReservationsBySlot(slotId)).toEqual([]);
			},
		);

		test("存在しない枠なら 404 と SLOT_NOT_FOUND を返す", async () => {
			const { cookie } = await signInWithProfile("teacher");

			const res = await postGuestReservation(
				createId(),
				{ guestName: "山田" },
				cookie,
			);

			expect(res.status).toBe(404);
			expect(await res.json()).toMatchObject({
				error: { code: "SLOT_NOT_FOUND" },
			});
		});
	});

	// 枠を閉じる予定（Issue #60）。枠は 13:00 から 10 分ずつ3つ（insertDay の kinds）。
	// 予定は 13:10〜13:20 にし、2つ目の枠に重なり、1つ目（〜13:10）と3つ目（13:20〜）には境目で接するだけにする
	describe("枠を閉じる予定と重なる枠への予約", () => {
		const CLOSING = { startTime: "13:10", endTime: "13:20" };

		async function insertThreeSlots(status: "open" | "closed" = "open") {
			return insertDay(FUTURE_DAY, {
				kinds: ["presentation", "presentation", "presentation"],
				status,
			});
		}

		async function insertClosingEvent(isClosingSlots = true) {
			const authorId = await insertUser("森谷", null, "teacher");
			return insertDayEvent({
				date: FUTURE_DAY,
				authorId,
				...CLOSING,
				isClosingSlots,
			});
		}

		// 予定の作成者として予定の API を呼ぶ（予定を消す・閉じない予定に変えると枠が戻ることを確かめるため）
		function sendDayEventRequest(
			method: "PATCH" | "DELETE",
			dayEventId: string,
			cookie: string,
			body?: unknown,
		) {
			return app.request(
				`/api/day-events/${dayEventId}`,
				{
					method,
					headers: {
						origin: SAME_ORIGIN,
						cookie,
						...(body === undefined
							? {}
							: { "content-type": "application/json" }),
					},
					body: body === undefined ? undefined : JSON.stringify(body),
				},
				testEnv(),
			);
		}

		test("閉じる予定と重なる枠への予約は、409 と SLOT_NOT_RESERVABLE を返し、予約は作られない", async () => {
			const slotIds = await insertThreeSlots();
			await insertClosingEvent();
			const { cookie } = await signInWithProfile();

			const res = await postReservation(idAt(slotIds, 1), cookie);

			expect(res.status).toBe(409);
			expect(await res.json()).toMatchObject({
				error: { code: "SLOT_NOT_RESERVABLE" },
			});
			expect(await findReservationsBySlot(idAt(slotIds, 1))).toEqual([]);
		});

		test("閉じる予定と重なる枠へのゲストの予約も、409 と SLOT_NOT_RESERVABLE を返し、予約は作られない", async () => {
			const slotIds = await insertThreeSlots();
			await insertClosingEvent();
			const { cookie } = await signInWithProfile("teacher");

			const res = await postGuestReservation(
				idAt(slotIds, 1),
				{ guestName: "山田" },
				cookie,
			);

			expect(res.status).toBe(409);
			expect(await res.json()).toMatchObject({
				error: { code: "SLOT_NOT_RESERVABLE" },
			});
			expect(await findReservationsBySlot(idAt(slotIds, 1))).toEqual([]);
		});

		test("閉じない予定と重なる枠には予約できる", async () => {
			const slotIds = await insertThreeSlots();
			await insertClosingEvent(false);
			const { cookie } = await signInWithProfile();

			const res = await postReservation(idAt(slotIds, 1), cookie);

			expect(res.status).toBe(200);
		});

		test.each([
			["前", 0],
			["後ろ", 2],
		] as const)(
			"閉じる予定と境目が接しているだけの%sの枠には予約できる",
			async (_, index) => {
				const slotIds = await insertThreeSlots();
				await insertClosingEvent();
				const { cookie } = await signInWithProfile();

				const res = await postReservation(idAt(slotIds, index), cookie);

				expect(res.status).toBe(200);
			},
		);

		test("閉じる予定を消すと、その枠に予約できる", async () => {
			const slotIds = await insertThreeSlots();
			// ログインと予定の作成を順に待つと、CI（テスト用 DB を6ファイルで同時に使う）で既定の 5 秒を超えるため、同時に送る。
			// ログインは毎回別のアドレスと別の認証で行うため、同時に送ってもぶつからない
			const [author, { cookie }] = await Promise.all([
				signInWithProfile("teacher"),
				signInWithProfile(),
			]);
			const dayEventId = await insertDayEvent({
				date: FUTURE_DAY,
				authorId: author.userId,
				...CLOSING,
				isClosingSlots: true,
			});

			const deleteRes = await sendDayEventRequest(
				"DELETE",
				dayEventId,
				author.cookie,
			);
			const res = await postReservation(idAt(slotIds, 1), cookie);

			expect(deleteRes.status).toBe(200);
			expect(res.status).toBe(200);
		});

		test("同じ枠に重なる閉じる予定が2つあれば、1つを消しても予約できない", async () => {
			const slotIds = await insertThreeSlots();
			// ログインと予定の作成を順に待つと、CI（テスト用 DB を6ファイルで同時に使う）で既定の 5 秒を超えるため、同時に送る。
			// ログインは毎回別のアドレスと別の認証で行うため、同時に送ってもぶつからない
			const [author, { cookie }] = await Promise.all([
				signInWithProfile("teacher"),
				signInWithProfile(),
				insertClosingEvent(),
			]);
			const dayEventId = await insertDayEvent({
				date: FUTURE_DAY,
				authorId: author.userId,
				...CLOSING,
				isClosingSlots: true,
			});

			const deleteRes = await sendDayEventRequest(
				"DELETE",
				dayEventId,
				author.cookie,
			);
			const res = await postReservation(idAt(slotIds, 1), cookie);

			expect(deleteRes.status).toBe(200);
			expect(res.status).toBe(409);
			expect(await res.json()).toMatchObject({
				error: { code: "SLOT_NOT_RESERVABLE" },
			});
		});

		test("閉じる予定を閉じない予定に変えると、その枠に予約できる", async () => {
			const slotIds = await insertThreeSlots();
			// ログインと予定の作成を順に待つと、CI（テスト用 DB を6ファイルで同時に使う）で既定の 5 秒を超えるため、同時に送る。
			// ログインは毎回別のアドレスと別の認証で行うため、同時に送ってもぶつからない
			const [author, { cookie }] = await Promise.all([
				signInWithProfile("teacher"),
				signInWithProfile(),
			]);
			const dayEventId = await insertDayEvent({
				date: FUTURE_DAY,
				authorId: author.userId,
				...CLOSING,
				isClosingSlots: true,
			});

			const patchRes = await sendDayEventRequest(
				"PATCH",
				dayEventId,
				author.cookie,
				{
					...CLOSING,
					title: "研究室会議",
					memo: "",
					isClosingSlots: false,
				},
			);
			const res = await postReservation(idAt(slotIds, 1), cookie);

			expect(patchRes.status).toBe(200);
			expect(res.status).toBe(200);
		});

		test("休止日の枠は、閉じる予定と重なっていても今までどおり SLOT_NOT_RESERVABLE を返す", async () => {
			const slotIds = await insertThreeSlots("closed");
			await insertClosingEvent();
			const { cookie } = await signInWithProfile();

			const res = await postReservation(idAt(slotIds, 1), cookie);

			expect(res.status).toBe(409);
			expect(await res.json()).toMatchObject({
				error: { code: "SLOT_NOT_RESERVABLE" },
			});
		});
	});

	describe("DELETE /api/reservations/:id", () => {
		async function insertReservationOf(
			userId: string,
			{
				date = FUTURE_DAY,
				status = "reserved",
			}: { date?: string; status?: ReservationStatus } = {},
		) {
			return insertReservationOnNewSlot(date, userId, status);
		}

		test("未ログインなら 401 を返し、予約は残る", async () => {
			const reservationId = await insertReservationOf(
				await insertUser("Shibata", "B3"),
			);

			const res = await deleteReservation(reservationId);

			expect(res.status).toBe(401);
			expect(await isReservationExisting(reservationId)).toBe(true);
		});

		test("プロフィール未登録なら 403 と PROFILE_REQUIRED を返す", async () => {
			const reservationId = await insertReservationOf(
				await insertUser("Shibata", "B3"),
			);
			const cookie = await signInAsNewUser(testUsers.uniqueEmail());

			const res = await deleteReservation(reservationId, cookie);

			expect(res.status).toBe(403);
			expect(await res.json()).toMatchObject({
				error: { code: "PROFILE_REQUIRED" },
			});
		});

		test("本人は取り消せ、200 と予約の id を返し、予約が消える", async () => {
			const { cookie, userId } = await signInWithProfile();
			const reservationId = await insertReservationOf(userId);

			const res = await deleteReservation(reservationId, cookie);

			expect(res.status).toBe(200);
			expect(await res.json()).toEqual({ id: reservationId });
			expect(await isReservationExisting(reservationId)).toBe(false);
		});

		test("admin は他人の予約を取り消せる", async () => {
			const { cookie } = await signInWithProfile("admin");
			const reservationId = await insertReservationOf(
				await insertUser("Shibata", "B3"),
			);

			const res = await deleteReservation(reservationId, cookie);

			expect(res.status).toBe(200);
			expect(await isReservationExisting(reservationId)).toBe(false);
		});

		test("他人の予約なら 403 と FORBIDDEN を返し、予約は残る", async () => {
			const { cookie } = await signInWithProfile();
			const reservationId = await insertReservationOf(
				await insertUser("Shibata", "B3"),
			);

			const res = await deleteReservation(reservationId, cookie);

			expect(res.status).toBe(403);
			expect(await res.json()).toMatchObject({
				error: { code: "FORBIDDEN" },
			});
			expect(await isReservationExisting(reservationId)).toBe(true);
		});

		test.each([
			["done の予約", { status: "done" }],
			["開始時刻を過ぎた予約", { date: PAST_DAY }],
		] as const)(
			"本人でも%sなら 409 と RESERVATION_NOT_CANCELABLE を返し、予約は残る",
			async (_, options) => {
				const { cookie, userId } = await signInWithProfile();
				const reservationId = await insertReservationOf(userId, options);

				const res = await deleteReservation(reservationId, cookie);

				expect(res.status).toBe(409);
				expect(await res.json()).toMatchObject({
					error: { code: "RESERVATION_NOT_CANCELABLE" },
				});
				expect(await isReservationExisting(reservationId)).toBe(true);
			},
		);

		// FUTURE_DAY に枠を1つ作り、admin が入れたゲストの予約を入れる。予約の id を返す
		async function insertGuestReservationOnNewSlot() {
			const slotId = await insertFreeSlot();
			const creatorId = await insertUser("管理者", "M1", "admin");
			return insertGuestReservation(slotId, "山田", creatorId);
		}

		test("teacher がゲストの予約を取り消すと、200 を返し、予約が消える", async () => {
			const { cookie } = await signInWithProfile("teacher");
			const reservationId = await insertGuestReservationOnNewSlot();

			const res = await deleteReservation(reservationId, cookie);

			expect(res.status).toBe(200);
			expect(await res.json()).toEqual({ id: reservationId });
			expect(await isReservationExisting(reservationId)).toBe(false);
		});

		test("student がゲストの予約を取り消すと、403 と FORBIDDEN を返し、予約は残る", async () => {
			const { cookie } = await signInWithProfile("student");
			const reservationId = await insertGuestReservationOnNewSlot();

			const res = await deleteReservation(reservationId, cookie);

			expect(res.status).toBe(403);
			expect(await res.json()).toMatchObject({
				error: { code: "FORBIDDEN" },
			});
			expect(await isReservationExisting(reservationId)).toBe(true);
		});

		test("存在しない予約なら 404 と RESERVATION_NOT_FOUND を返す", async () => {
			const { cookie } = await signInWithProfile();

			const res = await deleteReservation(createId(), cookie);

			expect(res.status).toBe(404);
			expect(await res.json()).toMatchObject({
				error: { code: "RESERVATION_NOT_FOUND" },
			});
		});

		test("予約の id の形が不正なら 400 と VALIDATION_ERROR を返す", async () => {
			const { cookie } = await signInWithProfile();

			const res = await deleteReservation(`${"a".repeat(31)}%00`, cookie);

			expect(res.status).toBe(400);
			expect(await res.json()).toMatchObject({
				error: { code: "VALIDATION_ERROR" },
			});
		});

		test("別のサイトから送られたら 403 と FORBIDDEN を返し、予約は残る", async () => {
			const { cookie, userId } = await signInWithProfile();
			const reservationId = await insertReservationOf(userId);

			const res = await request(
				"DELETE",
				`/api/reservations/${reservationId}`,
				cookie,
				{ origin: "https://evil.example", "content-type": "text/plain" },
			);

			expect(res.status).toBe(403);
			expect(await isReservationExisting(reservationId)).toBe(true);
		});
	});
});
