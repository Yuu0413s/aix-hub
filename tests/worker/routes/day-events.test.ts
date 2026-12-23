import {
	afterEach,
	beforeEach,
	describe,
	expect,
	type Mock,
	spyOn,
	test,
} from "bun:test";
import { asc, eq } from "drizzle-orm";
import { SCHEDULE_TEMPLATE } from "../../../src/shared/schedule-template";
import * as clock from "../../../src/worker/clock";
import { createId } from "../../../src/worker/db/id";
import {
	dayEvents,
	seminarDays,
	slots,
	users,
} from "../../../src/worker/db/schema";
import { app } from "../../../src/worker/index";
import { testEnv, useTestUsers } from "../../helpers/sign-in";
import { idAt, testData } from "../../helpers/test-data";
import { deleteSeminarDaysBetween } from "../../helpers/test-db";

// API の現在時刻を固定し、その前後の日を使う（実際の日付によって結果が変わらないように）。ほかのテストが使っていない年にする
const TEST_RANGE = ["2041-03-01", "2041-04-30"] as const;
// 今日は木曜
const NOW = new Date("2041-03-14T12:00:00+09:00");
const TODAY = "2041-03-14";
// 予定を入れる開催日（金曜。今日より後）
const DAY = "2041-03-15";
// 今日より前の開催日
const PAST_DAY = "2041-03-08";
// 開催日の行が無い日。今日から5回目の金曜で、Cron が作る4回分（2041-04-05 まで）より先にする
// （4週以内の日だと、4週より先に入れられない実装でも通ってしまうため）
const NO_ROW_DAY = "2041-04-12";
// 今日が金曜の開催日（DAY）になる現在時刻
const NOW_ON_DAY = new Date("2041-03-15T12:00:00+09:00");
// app.request はパスだけを渡すと http://localhost に送る。ブラウザが同じオリジンから送るときと同じく、Origin を付ける
const SAME_ORIGIN = "http://localhost";

type Method = "POST" | "PATCH" | "DELETE";

function request(
	method: Method,
	path: string,
	{ cookie, body }: { cookie?: string; body?: unknown } = {},
) {
	return app.request(
		path,
		{
			method,
			headers: {
				origin: SAME_ORIGIN,
				...(cookie ? { cookie } : {}),
				...(body !== undefined ? { "content-type": "application/json" } : {}),
			},
			body: body === undefined ? undefined : JSON.stringify(body),
		},
		testEnv(),
	);
}

// 作成で送る値。編集では date を除いた同じ形を送る
function createInput(overrides: Record<string, unknown> = {}) {
	return {
		date: DAY,
		startTime: "13:30",
		endTime: "15:00",
		title: "研究室会議",
		memo: "",
		isClosingSlots: false,
		...overrides,
	};
}

function updateInput(overrides: Record<string, unknown> = {}) {
	return {
		startTime: "14:00",
		endTime: "15:20",
		title: "教授会",
		memo: "場所は会議室",
		isClosingSlots: false,
		...overrides,
	};
}

describe("日別の表の予定の API（テスト用 DB）", () => {
	const testUsers = useTestUsers();
	const {
		insertDay,
		insertDayWithSlots,
		insertUser,
		insertReservation,
		insertGuestReservation,
		isReservationExisting,
		insertDayEvent,
		findDayEvent,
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

	async function changeRole(userId: string, role: "student" | "teacher") {
		await testUsers
			.db()
			.update(users)
			.set({ role, grade: role === "student" ? "B3" : null })
			.where(eq(users.id, userId));
	}

	// author が入れた予定の件数（入らなかったことを確かめるため）
	async function countEventsBy(authorId: string) {
		const rows = await testUsers
			.db()
			.select({ id: dayEvents.id })
			.from(dayEvents)
			.where(eq(dayEvents.authorId, authorId));
		return rows.length;
	}

	function findDays(date: string) {
		return testUsers
			.db()
			.select({
				status: seminarDays.status,
				closedReason: seminarDays.closedReason,
			})
			.from(seminarDays)
			.where(eq(seminarDays.date, date));
	}

	// その日の枠を開始時刻の順に、時間割（SCHEDULE_TEMPLATE）と同じ形で返す
	async function findSlots(date: string) {
		const rows = await testUsers
			.db()
			.select({
				id: slots.id,
				period: slots.period,
				startTime: slots.startTime,
				endTime: slots.endTime,
				kind: slots.kind,
			})
			.from(slots)
			.innerJoin(seminarDays, eq(seminarDays.id, slots.seminarDayId))
			.where(eq(seminarDays.date, date))
			.orderBy(asc(slots.startTime));
		return rows.map((row) => ({
			...row,
			startTime: row.startTime.slice(0, 5),
			endTime: row.endTime.slice(0, 5),
		}));
	}

	// 枠が時間割どおりにできているか（id 以外を比べる）
	async function expectScheduledSlots(date: string) {
		const rows = await findSlots(date);
		expect(rows.map(({ id: _, ...slot }) => slot)).toEqual([
			...SCHEDULE_TEMPLATE,
		]);
	}

	async function reserveAsStudent(slotId: string) {
		const { cookie } = await signInWithProfile("student");
		return request("POST", `/api/slots/${slotId}/reservations`, { cookie });
	}

	describe("dayEvents テーブルの CHECK 制約", () => {
		test("開始時刻が終了時刻と同じ行は DB に入れられない", async () => {
			await insertDay(DAY);
			const authorId = await insertUser("森谷", null, "teacher");

			await expect(
				insertDayEvent({
					date: DAY,
					authorId,
					startTime: "13:30",
					endTime: "13:30",
				}),
			).rejects.toThrow();
		});
	});

	describe("POST /api/day-events", () => {
		test("teacher が今日より後の開催日に入れると、200 で id を返し、時刻・タイトル・メモ・作成者が DB に入る", async () => {
			await insertDay(DAY);
			const { cookie, userId } = await signInWithProfile("teacher");

			const res = await request("POST", "/api/day-events", {
				cookie,
				body: createInput({ memo: "1行目\n2行目" }),
			});

			expect(res.status).toBe(200);
			const { id } = (await res.json()) as { id: string };
			expect(await findDayEvent(id)).toEqual({
				date: DAY,
				startTime: "13:30:00",
				endTime: "15:00:00",
				title: "研究室会議",
				memo: "1行目\n2行目",
				isClosingSlots: false,
				authorId: userId,
			});
		});

		test("admin も入れられる", async () => {
			await insertDay(DAY);
			const { cookie, userId } = await signInWithProfile("admin");

			const res = await request("POST", "/api/day-events", {
				cookie,
				body: createInput(),
			});

			expect(res.status).toBe(200);
			const { id } = (await res.json()) as { id: string };
			expect(await findDayEvent(id)).toMatchObject({ authorId: userId });
		});

		test("メモが空欄（空白だけを含む）なら、DB の memo は null になる", async () => {
			await insertDay(DAY);
			const { cookie } = await signInWithProfile("teacher");

			const res = await request("POST", "/api/day-events", {
				cookie,
				body: createInput({ memo: "  \n " }),
			});

			const { id } = (await res.json()) as { id: string };
			expect(await findDayEvent(id)).toMatchObject({ memo: null });
		});

		test("タイトルとメモの前後の空白は除いて保存する", async () => {
			await insertDay(DAY);
			const { cookie } = await signInWithProfile("teacher");

			const res = await request("POST", "/api/day-events", {
				cookie,
				body: createInput({ title: " 研究室会議 ", memo: "\n場所\n" }),
			});

			const { id } = (await res.json()) as { id: string };
			expect(await findDayEvent(id)).toMatchObject({
				title: "研究室会議",
				memo: "場所",
			});
		});

		test("今日が開催日なら、今日にも入れられる", async () => {
			currentTimeSpy.mockReturnValue(NOW_ON_DAY);
			await insertDay(DAY);
			const { cookie } = await signInWithProfile("teacher");

			const res = await request("POST", "/api/day-events", {
				cookie,
				body: createInput(),
			});

			expect(res.status).toBe(200);
		});

		test("今日は日本時間で決める。UTC ではまだ前日でも、日本時間の今日の開催日に入れられる", async () => {
			// UTC では 2041-03-14 の 15:30
			currentTimeSpy.mockReturnValue(new Date("2041-03-15T00:30:00+09:00"));
			await insertDay(DAY);
			const { cookie } = await signInWithProfile("teacher");

			const res = await request("POST", "/api/day-events", {
				cookie,
				body: createInput(),
			});

			expect(res.status).toBe(200);
		});

		test("student は 403 と FORBIDDEN を返し、DB に入らない", async () => {
			await insertDay(DAY);
			const { cookie, userId } = await signInWithProfile("student");

			const res = await request("POST", "/api/day-events", {
				cookie,
				body: createInput(),
			});

			expect(res.status).toBe(403);
			expect(await res.json()).toMatchObject({
				error: { code: "FORBIDDEN" },
			});
			expect(await countEventsBy(userId)).toBe(0);
		});

		test("student が開催日の行が無い日に入れようとすると 403 を返し、開催日もできない", async () => {
			const { cookie } = await signInWithProfile("student");

			const res = await request("POST", "/api/day-events", {
				cookie,
				body: createInput({ date: NO_ROW_DAY }),
			});

			expect(res.status).toBe(403);
			expect(await findDays(NO_ROW_DAY)).toEqual([]);
		});

		test("未ログインなら 401 を返す", async () => {
			await insertDay(DAY);

			const res = await request("POST", "/api/day-events", {
				body: createInput(),
			});

			expect(res.status).toBe(401);
			expect(await res.json()).toMatchObject({
				error: { code: "UNAUTHORIZED" },
			});
		});

		test("プロフィール未登録の teacher は 403 と PROFILE_REQUIRED を返す", async () => {
			await insertDay(DAY);
			const { cookie, userId } = await signInWithProfile("teacher");
			await testUsers
				.db()
				.update(users)
				.set({ displayName: null })
				.where(eq(users.id, userId));

			const res = await request("POST", "/api/day-events", {
				cookie,
				body: createInput(),
			});

			expect(res.status).toBe(403);
			expect(await res.json()).toMatchObject({
				error: { code: "PROFILE_REQUIRED" },
			});
		});

		test.each([
			["開始と終了が同じ", { startTime: "13:30", endTime: "13:30" }],
			["開始が終了より後", { startTime: "15:00", endTime: "13:30" }],
			["タイトルが空", { title: "" }],
			["タイトルが空白だけ", { title: "  　" }],
			["タイトルが51文字", { title: "あ".repeat(51) }],
			["タイトルに改行がある", { title: "研究室\n会議" }],
			["メモが501文字", { memo: "あ".repeat(501) }],
			["開始時刻が 24:00", { startTime: "24:00" }],
			["終了時刻の分が1桁", { endTime: "15:0" }],
			["日付が実在しない", { date: "2041-02-30" }],
			// 開催日は毎週金曜。受け付けると、金曜以外の開催日ができる
			["日付が金曜でない", { date: "2041-03-16" }],
			["メモが無い", { memo: undefined }],
			["余計なキーがある", { authorId: createId() }],
			// 送り忘れで、閉じる予定が黙って「閉じない」に変わらないよう、必須にする
			["枠を閉じるかが無い", { isClosingSlots: undefined }],
			["枠を閉じるかが真偽値でない", { isClosingSlots: "true" }],
			// 閉じない予定では予約を取り消さないため、取り消したと誤解させないよう検証エラーにする
			[
				"閉じないのに取り消す予約の id がある",
				{ isClosingSlots: false, cancelReservationIds: [createId()] },
			],
			[
				"取り消す予約の id の形が違う",
				{ isClosingSlots: true, cancelReservationIds: ["not-an-id"] },
			],
			[
				"取り消す予約の id が101個ある",
				{
					isClosingSlots: true,
					cancelReservationIds: Array.from({ length: 101 }, () => createId()),
				},
			],
		])("%sなら 400 と VALIDATION_ERROR を返す", async (_, overrides) => {
			await insertDay(DAY);
			const { cookie, userId } = await signInWithProfile("teacher");

			const res = await request("POST", "/api/day-events", {
				cookie,
				body: createInput(overrides),
			});

			expect(res.status).toBe(400);
			expect(await res.json()).toMatchObject({
				error: { code: "VALIDATION_ERROR" },
			});
			expect(await countEventsBy(userId)).toBe(0);
		});

		test("タイトルが絵文字を含めて50文字なら入れられる", async () => {
			await insertDay(DAY);
			const { cookie } = await signInWithProfile("teacher");

			const res = await request("POST", "/api/day-events", {
				cookie,
				body: createInput({ title: `😀${"あ".repeat(49)}` }),
			});

			expect(res.status).toBe(200);
		});

		test("休止日にも 200 で入り、休止と理由はそのままで、枠も増えない", async () => {
			await insertDay(DAY, {
				status: "closed",
				closedReason: "大学祭",
				kinds: ["presentation"],
			});
			const { cookie } = await signInWithProfile("teacher");

			const res = await request("POST", "/api/day-events", {
				cookie,
				body: createInput(),
			});

			expect(res.status).toBe(200);
			const { id } = (await res.json()) as { id: string };
			expect(await findDayEvent(id)).toMatchObject({ date: DAY });
			expect(await findDays(DAY)).toEqual([
				{ status: "closed", closedReason: "大学祭" },
			]);
			expect(await findSlots(DAY)).toHaveLength(1);
		});

		test("休止日に閉じない予定を入れても、その日の枠の予約は 409 と SLOT_NOT_RESERVABLE のまま", async () => {
			const slotIds = await insertDay(DAY, {
				status: "closed",
				kinds: ["presentation"],
			});
			const { cookie } = await signInWithProfile("teacher");
			const eventRes = await request("POST", "/api/day-events", {
				cookie,
				body: createInput({ isClosingSlots: false }),
			});
			expect(eventRes.status).toBe(200);

			const res = await reserveAsStudent(idAt(slotIds, 0));

			expect(res.status).toBe(409);
			expect(await res.json()).toMatchObject({
				error: { code: "SLOT_NOT_RESERVABLE" },
			});
		});

		test("その日の枠に無い夜の時間帯（18:40〜20:00）にも入れられる", async () => {
			await insertDay(DAY, { kinds: ["presentation"] });
			const { cookie } = await signInWithProfile("teacher");

			const res = await request("POST", "/api/day-events", {
				cookie,
				body: createInput({ startTime: "18:40", endTime: "20:00" }),
			});

			expect(res.status).toBe(200);
			const { id } = (await res.json()) as { id: string };
			expect(await findDayEvent(id)).toMatchObject({
				startTime: "18:40:00",
				endTime: "20:00:00",
			});
		});

		test("今日より前の開催日なら 409 と SEMINAR_DAY_PAST を返し、DB に入らない", async () => {
			await insertDay(PAST_DAY);
			const { cookie, userId } = await signInWithProfile("teacher");

			const res = await request("POST", "/api/day-events", {
				cookie,
				body: createInput({ date: PAST_DAY }),
			});

			expect(res.status).toBe(409);
			expect(await res.json()).toMatchObject({
				error: { code: "SEMINAR_DAY_PAST" },
			});
			expect(await countEventsBy(userId)).toBe(0);
		});

		test("今日より前で開催日の行も無い日なら、409 と SEMINAR_DAY_PAST を返す", async () => {
			const { cookie } = await signInWithProfile("teacher");

			const res = await request("POST", "/api/day-events", {
				cookie,
				body: createInput({ date: "2041-03-01" }),
			});

			expect(res.status).toBe(409);
			expect(await res.json()).toMatchObject({
				error: { code: "SEMINAR_DAY_PAST" },
			});
		});

		test("開催日の行が無い先の金曜なら、開催日と時間割どおりの枠も一緒にできて、予定が入る", async () => {
			const { cookie } = await signInWithProfile("teacher");

			const res = await request("POST", "/api/day-events", {
				cookie,
				body: createInput({ date: NO_ROW_DAY }),
			});

			expect(res.status).toBe(200);
			const { id } = (await res.json()) as { id: string };
			expect(await findDayEvent(id)).toMatchObject({
				date: NO_ROW_DAY,
				isClosingSlots: false,
			});
			expect(await findDays(NO_ROW_DAY)).toEqual([
				{ status: "open", closedReason: null },
			]);
			await expectScheduledSlots(NO_ROW_DAY);
		});

		test("開催日の行が無い日に続けて2件入れても、開催日は1つ・枠は時間割どおりのままで、予定が2件になる", async () => {
			const { cookie, userId } = await signInWithProfile("teacher");

			for (const title of ["研究室会議", "教授会"]) {
				const res = await request("POST", "/api/day-events", {
					cookie,
					body: createInput({ date: NO_ROW_DAY, title }),
				});
				expect(res.status).toBe(200);
			}

			expect(await findDays(NO_ROW_DAY)).toHaveLength(1);
			await expectScheduledSlots(NO_ROW_DAY);
			expect(await countEventsBy(userId)).toBe(2);
		});

		test("開催日の行が無い日に閉じない予定を入れると、できた空き枠を student が予約できる", async () => {
			const { cookie } = await signInWithProfile("teacher");
			const eventRes = await request("POST", "/api/day-events", {
				cookie,
				body: createInput({ date: NO_ROW_DAY, isClosingSlots: false }),
			});
			expect(eventRes.status).toBe(200);
			const slot = (await findSlots(NO_ROW_DAY)).find(
				({ kind }) => kind === "presentation",
			);
			if (!slot) {
				throw new Error("発表の枠がありません");
			}

			const res = await reserveAsStudent(slot.id);

			expect(res.status).toBe(200);
		});

		test("枠を変えてある開催日に入れても、枠は増えない", async () => {
			await insertDay(DAY, { kinds: ["presentation", "break"] });
			const { cookie } = await signInWithProfile("teacher");

			const res = await request("POST", "/api/day-events", {
				cookie,
				body: createInput(),
			});

			expect(res.status).toBe(200);
			expect(await findSlots(DAY)).toHaveLength(2);
		});

		test("今月を含めて14か月目の金曜なら 409 と SEMINAR_DAY_TOO_FAR を返し、開催日も予定もできない", async () => {
			const tooFarDay = "2042-04-04";
			// TEST_RANGE の外のため、前に失敗したときの残りをここで消す
			await deleteSeminarDaysBetween(testUsers.db(), [tooFarDay, tooFarDay]);
			const { cookie, userId } = await signInWithProfile("teacher");

			const res = await request("POST", "/api/day-events", {
				cookie,
				body: createInput({ date: tooFarDay }),
			});

			expect(res.status).toBe(409);
			expect(await res.json()).toMatchObject({
				error: { code: "SEMINAR_DAY_TOO_FAR" },
			});
			expect(await findDays(tooFarDay)).toEqual([]);
			expect(await countEventsBy(userId)).toBe(0);
		});

		test("同じ日に時間帯の重なる予定があっても入れられる", async () => {
			await insertDay(DAY);
			const { cookie, userId } = await signInWithProfile("teacher");
			await insertDayEvent({
				date: DAY,
				authorId: userId,
				startTime: "13:00",
				endTime: "14:00",
			});

			const res = await request("POST", "/api/day-events", {
				cookie,
				body: createInput({ startTime: "13:30", endTime: "15:00" }),
			});

			expect(res.status).toBe(200);
			expect(await countEventsBy(userId)).toBe(2);
		});
	});

	describe("PATCH /api/day-events/:id", () => {
		test("作成者は時刻・タイトル・メモを変えられる。日付と作成者は変わらない", async () => {
			await insertDay(DAY);
			const { cookie, userId } = await signInWithProfile("teacher");
			const id = await insertDayEvent({
				date: DAY,
				authorId: userId,
				startTime: "13:30",
				endTime: "15:00",
			});

			const res = await request("PATCH", `/api/day-events/${id}`, {
				cookie,
				body: updateInput(),
			});

			expect(res.status).toBe(200);
			expect(await res.json()).toEqual({ id, cancelledReservationCount: 0 });
			expect(await findDayEvent(id)).toEqual({
				date: DAY,
				startTime: "14:00:00",
				endTime: "15:20:00",
				title: "教授会",
				memo: "場所は会議室",
				isClosingSlots: false,
				authorId: userId,
			});
		});

		test("メモを空欄にすると、DB の memo は null になる", async () => {
			await insertDay(DAY);
			const { cookie, userId } = await signInWithProfile("teacher");
			const id = await insertDayEvent({
				date: DAY,
				authorId: userId,
				startTime: "13:30",
				endTime: "15:00",
				memo: "古いメモ",
			});

			await request("PATCH", `/api/day-events/${id}`, {
				cookie,
				body: updateInput({ memo: "" }),
			});

			expect(await findDayEvent(id)).toMatchObject({ memo: null });
		});

		test("admin はほかの人の予定を変えられる。作成者は変わらない", async () => {
			await insertDay(DAY);
			const authorId = await insertUser("森谷", null, "teacher");
			const id = await insertDayEvent({
				date: DAY,
				authorId,
				startTime: "13:30",
				endTime: "15:00",
			});
			const { cookie } = await signInWithProfile("admin");

			const res = await request("PATCH", `/api/day-events/${id}`, {
				cookie,
				body: updateInput(),
			});

			expect(res.status).toBe(200);
			expect(await findDayEvent(id)).toMatchObject({
				title: "教授会",
				authorId,
			});
		});

		test("teacher がほかの teacher の予定を変えると 403 と FORBIDDEN を返し、DB は変わらない", async () => {
			await insertDay(DAY);
			const authorId = await insertUser("森谷", null, "teacher");
			const id = await insertDayEvent({
				date: DAY,
				authorId,
				startTime: "13:30",
				endTime: "15:00",
			});
			const { cookie } = await signInWithProfile("teacher");

			const res = await request("PATCH", `/api/day-events/${id}`, {
				cookie,
				body: updateInput(),
			});

			expect(res.status).toBe(403);
			expect(await res.json()).toMatchObject({
				error: { code: "FORBIDDEN" },
			});
			expect(await findDayEvent(id)).toMatchObject({
				startTime: "13:30:00",
				title: "研究室会議",
			});
		});

		// 他人の予定の日付（過去・休止）を知らせないため、日の状態より先に権限を確かめる
		test("teacher がほかの teacher の休止日の予定を変えようとすると、403 と FORBIDDEN を返す", async () => {
			await insertDay(DAY, { status: "closed" });
			const authorId = await insertUser("森谷", null, "teacher");
			const id = await insertDayEvent({
				date: DAY,
				authorId,
				startTime: "13:30",
				endTime: "15:00",
			});
			const { cookie } = await signInWithProfile("teacher");

			const res = await request("PATCH", `/api/day-events/${id}`, {
				cookie,
				body: updateInput(),
			});

			expect(res.status).toBe(403);
			expect(await res.json()).toMatchObject({
				error: { code: "FORBIDDEN" },
			});
		});

		test("作成者があとで student に変わっていても、自分の予定は変えられる", async () => {
			await insertDay(DAY);
			const { cookie, userId } = await signInWithProfile("teacher");
			const id = await insertDayEvent({
				date: DAY,
				authorId: userId,
				startTime: "13:30",
				endTime: "15:00",
			});
			await changeRole(userId, "student");

			const res = await request("PATCH", `/api/day-events/${id}`, {
				cookie,
				body: updateInput(),
			});

			expect(res.status).toBe(200);
			expect(await findDayEvent(id)).toMatchObject({ title: "教授会" });
		});

		test("本文に date を含むと 400 と VALIDATION_ERROR を返し、DB は変わらない", async () => {
			await insertDay(DAY);
			await insertDay("2041-03-22");
			const { cookie, userId } = await signInWithProfile("teacher");
			const id = await insertDayEvent({
				date: DAY,
				authorId: userId,
				startTime: "13:30",
				endTime: "15:00",
			});

			const res = await request("PATCH", `/api/day-events/${id}`, {
				cookie,
				body: updateInput({ date: "2041-03-22" }),
			});

			expect(res.status).toBe(400);
			expect(await res.json()).toMatchObject({
				error: { code: "VALIDATION_ERROR" },
			});
			expect(await findDayEvent(id)).toMatchObject({
				date: DAY,
				title: "研究室会議",
			});
		});

		test.each([
			["開始と終了が同じ", { startTime: "14:00", endTime: "14:00" }],
			["開始が終了より後", { startTime: "15:20", endTime: "14:00" }],
			["タイトルが51文字", { title: "あ".repeat(51) }],
			["枠を閉じるかが無い", { isClosingSlots: undefined }],
			[
				"閉じないのに取り消す予約の id がある",
				{ isClosingSlots: false, cancelReservationIds: [createId()] },
			],
		])("%sなら 400 と VALIDATION_ERROR を返す", async (_, overrides) => {
			await insertDay(DAY);
			const { cookie, userId } = await signInWithProfile("teacher");
			const id = await insertDayEvent({
				date: DAY,
				authorId: userId,
				startTime: "13:30",
				endTime: "15:00",
			});

			const res = await request("PATCH", `/api/day-events/${id}`, {
				cookie,
				body: updateInput(overrides),
			});

			expect(res.status).toBe(400);
			expect(await res.json()).toMatchObject({
				error: { code: "VALIDATION_ERROR" },
			});
		});

		test("予定が無ければ 404 と DAY_EVENT_NOT_FOUND を返す", async () => {
			const { cookie } = await signInWithProfile("admin");

			const res = await request("PATCH", `/api/day-events/${createId()}`, {
				cookie,
				body: updateInput(),
			});

			expect(res.status).toBe(404);
			expect(await res.json()).toMatchObject({
				error: { code: "DAY_EVENT_NOT_FOUND" },
			});
		});

		test("休止日の予定も作成者が変えられ、休止と理由はそのまま", async () => {
			await insertDay(DAY, { status: "closed", closedReason: "大学祭" });
			const { cookie, userId } = await signInWithProfile("teacher");
			const id = await insertDayEvent({
				date: DAY,
				authorId: userId,
				startTime: "13:30",
				endTime: "15:00",
			});

			const res = await request("PATCH", `/api/day-events/${id}`, {
				cookie,
				body: updateInput(),
			});

			expect(res.status).toBe(200);
			expect(await findDayEvent(id)).toMatchObject({ title: "教授会" });
			expect(await findDays(DAY)).toEqual([
				{ status: "closed", closedReason: "大学祭" },
			]);
		});

		test("開催日の行が無かった先の日に入れた予定を、同じ人が続けて変えられる", async () => {
			const { cookie } = await signInWithProfile("teacher");
			const createRes = await request("POST", "/api/day-events", {
				cookie,
				body: createInput({ date: NO_ROW_DAY }),
			});
			expect(createRes.status).toBe(200);
			const { id } = (await createRes.json()) as { id: string };

			const res = await request("PATCH", `/api/day-events/${id}`, {
				cookie,
				body: updateInput(),
			});

			expect(res.status).toBe(200);
			expect(await findDayEvent(id)).toMatchObject({
				date: NO_ROW_DAY,
				title: "教授会",
			});
		});

		test("今日より前の日の予定は、admin でも 409 と SEMINAR_DAY_PAST を返し、DB は変わらない", async () => {
			await insertDay(PAST_DAY);
			const authorId = await insertUser("森谷", null, "teacher");
			const id = await insertDayEvent({
				date: PAST_DAY,
				authorId,
				startTime: "13:30",
				endTime: "15:00",
			});
			const { cookie } = await signInWithProfile("admin");

			const res = await request("PATCH", `/api/day-events/${id}`, {
				cookie,
				body: updateInput(),
			});

			expect(res.status).toBe(409);
			expect(await res.json()).toMatchObject({
				error: { code: "SEMINAR_DAY_PAST" },
			});
			expect(await findDayEvent(id)).toMatchObject({ title: "研究室会議" });
		});

		test("今日の予定は変えられる", async () => {
			await insertDay(TODAY);
			const { cookie, userId } = await signInWithProfile("teacher");
			const id = await insertDayEvent({
				date: TODAY,
				authorId: userId,
				startTime: "13:30",
				endTime: "15:00",
			});

			const res = await request("PATCH", `/api/day-events/${id}`, {
				cookie,
				body: updateInput(),
			});

			expect(res.status).toBe(200);
		});
	});

	// 枠を閉じる予定（Issue #60）。DAY の枠は 13:00 から 10 分ずつ4つ（insertDay の kinds）。
	// 閉じる予定は 13:10〜13:30 にし、2つ目・3つ目の枠に重なり、1つ目（〜13:10）と4つ目（13:30〜）には境目で接するだけにする
	describe("枠を閉じる予定", () => {
		const CLOSING = { startTime: "13:10", endTime: "13:30" };

		// 予約の一覧の要素（409 の error.reservations）
		function conflict(
			id: string,
			startTime: string,
			endTime: string,
			reserver: {
				guestName?: string | null;
				displayName?: string | null;
				grade?: string | null;
			},
		) {
			return {
				id,
				startTime,
				endTime,
				guestName: null,
				displayName: null,
				grade: null,
				...reserver,
			};
		}

		async function insertDayWithFourSlots(
			date: string = DAY,
			status: "open" | "closed" = "open",
		) {
			return insertDay(date, {
				kinds: ["presentation", "presentation", "presentation", "presentation"],
				status,
			});
		}

		describe("POST /api/day-events", () => {
			test("重なる枠に予約が無ければ、200 で取り消した件数 0 を返し、DB に閉じる予定として入る", async () => {
				await insertDayWithFourSlots();
				const { cookie } = await signInWithProfile("teacher");

				const res = await request("POST", "/api/day-events", {
					cookie,
					body: createInput({ ...CLOSING, isClosingSlots: true }),
				});

				expect(res.status).toBe(200);
				const body = (await res.json()) as {
					id: string;
					cancelledReservationCount: number;
				};
				expect(body).toEqual({
					id: expect.any(String),
					cancelledReservationCount: 0,
				});
				expect(await findDayEvent(body.id)).toMatchObject({
					startTime: "13:10:00",
					endTime: "13:30:00",
					isClosingSlots: true,
				});
			});

			test("閉じない予定なら、重なる枠に予約があっても 200 で入り、予約は残る", async () => {
				const slotIds = await insertDayWithFourSlots();
				const reservationId = await insertReservation(
					idAt(slotIds, 1),
					await insertUser("山田", "B3"),
				);
				const { cookie } = await signInWithProfile("teacher");

				const res = await request("POST", "/api/day-events", {
					cookie,
					body: createInput({ ...CLOSING, isClosingSlots: false }),
				});

				expect(res.status).toBe(200);
				const body = (await res.json()) as {
					id: string;
					cancelledReservationCount: number;
				};
				expect(body).toEqual({ id: body.id, cancelledReservationCount: 0 });
				expect(await findDayEvent(body.id)).toMatchObject({
					isClosingSlots: false,
				});
				expect(await isReservationExisting(reservationId)).toBe(true);
			});

			test("重なる枠に予約があり、取り消す id を送っていなければ、409 と DAY_EVENT_RESERVATION_CONFLICT で予約の一覧を枠の時刻の順に返し、予定は入らず予約も残る", async () => {
				const slotIds = await insertDayWithFourSlots();
				const { cookie, userId } = await signInWithProfile("teacher");
				// 一覧の順を確かめるため、遅い枠から入れる
				const guestReservationId = await insertGuestReservation(
					idAt(slotIds, 2),
					"ゲスト",
					userId,
				);
				const reservationId = await insertReservation(
					idAt(slotIds, 1),
					await insertUser("山田", "B3"),
				);

				const res = await request("POST", "/api/day-events", {
					cookie,
					body: createInput({ ...CLOSING, isClosingSlots: true }),
				});

				expect(res.status).toBe(409);
				expect(await res.json()).toEqual({
					error: {
						code: "DAY_EVENT_RESERVATION_CONFLICT",
						message: expect.any(String),
						reservations: [
							conflict(reservationId, "13:10", "13:20", {
								displayName: "山田",
								grade: "B3",
							}),
							conflict(guestReservationId, "13:20", "13:30", {
								guestName: "ゲスト",
							}),
						],
					},
				});
				expect(await countEventsBy(userId)).toBe(0);
				expect(await isReservationExisting(reservationId)).toBe(true);
				expect(await isReservationExisting(guestReservationId)).toBe(true);
			});

			test("境目が接しているだけの枠の予約は、一覧に入らず、取り消されない", async () => {
				const slotIds = await insertDayWithFourSlots();
				const studentId = await insertUser("山田", "B3");
				const beforeId = await insertReservation(idAt(slotIds, 0), studentId);
				const afterId = await insertReservation(
					idAt(slotIds, 3),
					await insertUser("佐藤", "B4"),
				);
				const { cookie } = await signInWithProfile("teacher");

				const res = await request("POST", "/api/day-events", {
					cookie,
					body: createInput({ ...CLOSING, isClosingSlots: true }),
				});

				expect(res.status).toBe(200);
				expect(await res.json()).toMatchObject({
					cancelledReservationCount: 0,
				});
				expect(await isReservationExisting(beforeId)).toBe(true);
				expect(await isReservationExisting(afterId)).toBe(true);
			});

			test("一覧の id をすべて送ると、200 で取り消した件数を返し、予約が消えて予定が入る", async () => {
				const slotIds = await insertDayWithFourSlots();
				const { cookie, userId } = await signInWithProfile("teacher");
				const reservationId = await insertReservation(
					idAt(slotIds, 1),
					await insertUser("山田", "B3"),
				);
				const guestReservationId = await insertGuestReservation(
					idAt(slotIds, 2),
					"ゲスト",
					userId,
				);

				const res = await request("POST", "/api/day-events", {
					cookie,
					body: createInput({
						...CLOSING,
						isClosingSlots: true,
						cancelReservationIds: [reservationId, guestReservationId],
					}),
				});

				expect(res.status).toBe(200);
				const body = (await res.json()) as {
					id: string;
					cancelledReservationCount: number;
				};
				expect(body).toEqual({ id: body.id, cancelledReservationCount: 2 });
				expect(await findDayEvent(body.id)).toMatchObject({
					isClosingSlots: true,
				});
				expect(await isReservationExisting(reservationId)).toBe(false);
				expect(await isReservationExisting(guestReservationId)).toBe(false);
			});

			test("確認したあとに重なる枠へ新しい予約が入っていれば、409 で新しい予約も含めた一覧を返し、予定は入らずどの予約も消えない", async () => {
				const slotIds = await insertDayWithFourSlots();
				const { cookie, userId } = await signInWithProfile("teacher");
				const confirmedId = await insertReservation(
					idAt(slotIds, 1),
					await insertUser("山田", "B3"),
				);
				// 確認のあとに入った予約
				const newId = await insertReservation(
					idAt(slotIds, 2),
					await insertUser("佐藤", "B4"),
				);

				const res = await request("POST", "/api/day-events", {
					cookie,
					body: createInput({
						...CLOSING,
						isClosingSlots: true,
						cancelReservationIds: [confirmedId],
					}),
				});

				expect(res.status).toBe(409);
				expect(await res.json()).toMatchObject({
					error: {
						code: "DAY_EVENT_RESERVATION_CONFLICT",
						reservations: [{ id: confirmedId }, { id: newId }],
					},
				});
				expect(await countEventsBy(userId)).toBe(0);
				expect(await isReservationExisting(confirmedId)).toBe(true);
				expect(await isReservationExisting(newId)).toBe(true);
			});

			test("送った id にすでに取り消された予約の id が混ざっていても、今の予約がすべて含まれていれば 200 で保存する", async () => {
				const slotIds = await insertDayWithFourSlots();
				const { cookie } = await signInWithProfile("teacher");
				const reservationId = await insertReservation(
					idAt(slotIds, 1),
					await insertUser("山田", "B3"),
				);

				const res = await request("POST", "/api/day-events", {
					cookie,
					body: createInput({
						...CLOSING,
						isClosingSlots: true,
						cancelReservationIds: [createId(), reservationId],
					}),
				});

				expect(res.status).toBe(200);
				expect(await res.json()).toMatchObject({
					cancelledReservationCount: 1,
				});
				expect(await isReservationExisting(reservationId)).toBe(false);
			});

			test("閉じる時間帯の外の枠の予約の id を送っても、その予約は消えない", async () => {
				const slotIds = await insertDayWithFourSlots();
				const { cookie } = await signInWithProfile("teacher");
				const insideId = await insertReservation(
					idAt(slotIds, 1),
					await insertUser("山田", "B3"),
				);
				const outsideId = await insertReservation(
					idAt(slotIds, 3),
					await insertUser("佐藤", "B4"),
				);

				const res = await request("POST", "/api/day-events", {
					cookie,
					body: createInput({
						...CLOSING,
						isClosingSlots: true,
						cancelReservationIds: [insideId, outsideId],
					}),
				});

				expect(res.status).toBe(200);
				expect(await res.json()).toMatchObject({
					cancelledReservationCount: 1,
				});
				expect(await isReservationExisting(insideId)).toBe(false);
				expect(await isReservationExisting(outsideId)).toBe(true);
			});

			test("重なる枠に done の予約があると、id を送っていても 409 と DAY_EVENT_RESERVATION_STARTED を返し、予定は入らず予約も残る", async () => {
				const slotIds = await insertDayWithFourSlots();
				const { cookie, userId } = await signInWithProfile("teacher");
				const doneId = await insertReservation(
					idAt(slotIds, 1),
					await insertUser("山田", "B3"),
					"done",
				);

				const res = await request("POST", "/api/day-events", {
					cookie,
					body: createInput({
						...CLOSING,
						isClosingSlots: true,
						cancelReservationIds: [doneId],
					}),
				});

				expect(res.status).toBe(409);
				expect(await res.json()).toMatchObject({
					error: { code: "DAY_EVENT_RESERVATION_STARTED" },
				});
				expect(await countEventsBy(userId)).toBe(0);
				expect(await isReservationExisting(doneId)).toBe(true);
			});

			test("今日の、開始時刻を過ぎた枠に予約があると、id を送っていても 409 と DAY_EVENT_RESERVATION_STARTED を返し、予約は残る", async () => {
				// 今は 12:00。1つ目の枠は開始後、2つ目は開始前
				currentTimeSpy.mockReturnValue(NOW_ON_DAY);
				const slotIds = await insertDayWithSlots(DAY, [
					{
						period: 2,
						startTime: "11:50",
						endTime: "12:10",
						kind: "presentation",
					},
					{
						period: 2,
						startTime: "12:10",
						endTime: "12:30",
						kind: "presentation",
					},
				]);
				const { cookie, userId } = await signInWithProfile("teacher");
				const startedId = await insertReservation(
					idAt(slotIds, 0),
					await insertUser("山田", "B3"),
				);

				const res = await request("POST", "/api/day-events", {
					cookie,
					body: createInput({
						startTime: "11:50",
						endTime: "12:30",
						isClosingSlots: true,
						cancelReservationIds: [startedId],
					}),
				});

				expect(res.status).toBe(409);
				expect(await res.json()).toMatchObject({
					error: { code: "DAY_EVENT_RESERVATION_STARTED" },
				});
				expect(await countEventsBy(userId)).toBe(0);
				expect(await isReservationExisting(startedId)).toBe(true);
			});

			test("開始後・実施済みの予約と、了承していない予約が両方あると、DAY_EVENT_RESERVATION_STARTED を返す", async () => {
				const slotIds = await insertDayWithFourSlots();
				const { cookie } = await signInWithProfile("teacher");
				await insertReservation(
					idAt(slotIds, 1),
					await insertUser("山田", "B3"),
					"done",
				);
				await insertReservation(
					idAt(slotIds, 2),
					await insertUser("佐藤", "B4"),
				);

				const res = await request("POST", "/api/day-events", {
					cookie,
					body: createInput({ ...CLOSING, isClosingSlots: true }),
				});

				expect(res.status).toBe(409);
				expect(await res.json()).toMatchObject({
					error: { code: "DAY_EVENT_RESERVATION_STARTED" },
				});
			});

			test("休止日でも、重なる枠に予約が無ければ閉じる予定が 200 で入り、休止のまま", async () => {
				await insertDayWithFourSlots(DAY, "closed");
				const { cookie } = await signInWithProfile("teacher");

				const res = await request("POST", "/api/day-events", {
					cookie,
					body: createInput({ ...CLOSING, isClosingSlots: true }),
				});

				expect(res.status).toBe(200);
				const { id } = (await res.json()) as { id: string };
				expect(await findDayEvent(id)).toMatchObject({ isClosingSlots: true });
				expect(await findDays(DAY)).toMatchObject([{ status: "closed" }]);
			});

			test("今日より前の開催日なら、閉じる予定でも 409 と SEMINAR_DAY_PAST を返し、予約は消えない", async () => {
				const slotIds = await insertDayWithFourSlots(PAST_DAY);
				const { cookie } = await signInWithProfile("teacher");
				const reservationId = await insertReservation(
					idAt(slotIds, 1),
					await insertUser("山田", "B3"),
				);

				const res = await request("POST", "/api/day-events", {
					cookie,
					body: createInput({
						...CLOSING,
						date: PAST_DAY,
						isClosingSlots: true,
						cancelReservationIds: [reservationId],
					}),
				});

				expect(res.status).toBe(409);
				expect(await res.json()).toMatchObject({
					error: { code: "SEMINAR_DAY_PAST" },
				});
				expect(await isReservationExisting(reservationId)).toBe(true);
			});

			test("開催日の行が無い日なら、閉じる予定でも開催日と時間割どおりの枠ができ、閉じる予定として入る", async () => {
				const { cookie } = await signInWithProfile("teacher");

				const res = await request("POST", "/api/day-events", {
					cookie,
					body: createInput({
						...CLOSING,
						date: NO_ROW_DAY,
						isClosingSlots: true,
					}),
				});

				expect(res.status).toBe(200);
				const { id } = (await res.json()) as { id: string };
				expect(await findDayEvent(id)).toMatchObject({
					date: NO_ROW_DAY,
					isClosingSlots: true,
				});
				expect(await findDays(NO_ROW_DAY)).toHaveLength(1);
				await expectScheduledSlots(NO_ROW_DAY);
			});
		});

		describe("PATCH /api/day-events/:id", () => {
			test("閉じない予定を閉じる予定に変えるとき、重なる枠に予約があれば 409 で一覧を返し、DB は変わらない。id を送れば予約が消えて閉じる予定になる", async () => {
				const slotIds = await insertDayWithFourSlots();
				const { cookie, userId } = await signInWithProfile("teacher");
				const id = await insertDayEvent({
					date: DAY,
					authorId: userId,
					...CLOSING,
				});
				const reservationId = await insertReservation(
					idAt(slotIds, 1),
					await insertUser("山田", "B3"),
				);
				const closingInput = updateInput({ ...CLOSING, isClosingSlots: true });

				const conflictRes = await request("PATCH", `/api/day-events/${id}`, {
					cookie,
					body: closingInput,
				});

				expect(conflictRes.status).toBe(409);
				expect(await conflictRes.json()).toMatchObject({
					error: {
						code: "DAY_EVENT_RESERVATION_CONFLICT",
						reservations: [{ id: reservationId }],
					},
				});
				expect(await findDayEvent(id)).toMatchObject({
					title: "研究室会議",
					isClosingSlots: false,
				});
				expect(await isReservationExisting(reservationId)).toBe(true);

				const res = await request("PATCH", `/api/day-events/${id}`, {
					cookie,
					body: { ...closingInput, cancelReservationIds: [reservationId] },
				});

				expect(res.status).toBe(200);
				expect(await res.json()).toEqual({ id, cancelledReservationCount: 1 });
				expect(await findDayEvent(id)).toMatchObject({
					title: "教授会",
					isClosingSlots: true,
				});
				expect(await isReservationExisting(reservationId)).toBe(false);
			});

			test("休止日の予定も、閉じる予定に変えられる", async () => {
				await insertDayWithFourSlots(DAY, "closed");
				const { cookie, userId } = await signInWithProfile("teacher");
				const id = await insertDayEvent({
					date: DAY,
					authorId: userId,
					...CLOSING,
				});

				const res = await request("PATCH", `/api/day-events/${id}`, {
					cookie,
					body: updateInput({ ...CLOSING, isClosingSlots: true }),
				});

				expect(res.status).toBe(200);
				expect(await findDayEvent(id)).toMatchObject({ isClosingSlots: true });
			});

			test("閉じる予定の時間帯を広げ、広げた先の枠に予約があれば、409 で広げた先の予約の一覧を返す", async () => {
				const slotIds = await insertDayWithFourSlots();
				const { cookie, userId } = await signInWithProfile("teacher");
				const id = await insertDayEvent({
					date: DAY,
					authorId: userId,
					startTime: "13:10",
					endTime: "13:20",
					isClosingSlots: true,
				});
				const reservationId = await insertReservation(
					idAt(slotIds, 2),
					await insertUser("山田", "B3"),
				);

				const res = await request("PATCH", `/api/day-events/${id}`, {
					cookie,
					body: updateInput({ ...CLOSING, isClosingSlots: true }),
				});

				expect(res.status).toBe(409);
				expect(await res.json()).toMatchObject({
					error: {
						code: "DAY_EVENT_RESERVATION_CONFLICT",
						reservations: [{ id: reservationId }],
					},
				});
				expect(await findDayEvent(id)).toMatchObject({
					endTime: "13:20:00",
				});
			});

			test("閉じる予定を閉じない予定に変えると、重なる枠に予約があっても確認なしに 200 で変わり、予約は残る", async () => {
				const slotIds = await insertDayWithFourSlots();
				const { cookie, userId } = await signInWithProfile("teacher");
				const id = await insertDayEvent({
					date: DAY,
					authorId: userId,
					...CLOSING,
					isClosingSlots: true,
				});
				// 閉じる前から残っていた予約（管理者の枠の編集で閉じる時間帯に入った場合など）
				const reservationId = await insertReservation(
					idAt(slotIds, 1),
					await insertUser("山田", "B3"),
				);

				const res = await request("PATCH", `/api/day-events/${id}`, {
					cookie,
					body: updateInput({ ...CLOSING, isClosingSlots: false }),
				});

				expect(res.status).toBe(200);
				expect(await res.json()).toEqual({ id, cancelledReservationCount: 0 });
				expect(await findDayEvent(id)).toMatchObject({ isClosingSlots: false });
				expect(await isReservationExisting(reservationId)).toBe(true);
			});

			test("作成者があとで student に変わっていると、閉じる予定にする編集は 403 と FORBIDDEN で DB は変わらず、閉じない予定のままの編集は 200", async () => {
				await insertDayWithFourSlots();
				const { cookie, userId } = await signInWithProfile("teacher");
				const id = await insertDayEvent({
					date: DAY,
					authorId: userId,
					...CLOSING,
				});
				await changeRole(userId, "student");

				const closingRes = await request("PATCH", `/api/day-events/${id}`, {
					cookie,
					body: updateInput({ isClosingSlots: true }),
				});

				expect(closingRes.status).toBe(403);
				expect(await closingRes.json()).toMatchObject({
					error: { code: "FORBIDDEN" },
				});
				expect(await findDayEvent(id)).toMatchObject({
					title: "研究室会議",
					isClosingSlots: false,
				});

				const res = await request("PATCH", `/api/day-events/${id}`, {
					cookie,
					body: updateInput({ isClosingSlots: false }),
				});

				expect(res.status).toBe(200);
				expect(await findDayEvent(id)).toMatchObject({ title: "教授会" });
			});

			test("予定が無ければ、student が閉じる予定にしようとしても 404 と DAY_EVENT_NOT_FOUND を返す", async () => {
				const { cookie } = await signInWithProfile("student");

				const res = await request("PATCH", `/api/day-events/${createId()}`, {
					cookie,
					body: updateInput({ isClosingSlots: true }),
				});

				expect(res.status).toBe(404);
				expect(await res.json()).toMatchObject({
					error: { code: "DAY_EVENT_NOT_FOUND" },
				});
			});

			// 他人の予定の時間帯に予約があるかを知らせないため、予約の確認より先に権限を確かめる
			test("teacher がほかの teacher の予定を閉じる予定にしようとすると、重なる枠に予約があっても 403 と FORBIDDEN を返し、予約は消えない", async () => {
				const slotIds = await insertDayWithFourSlots();
				const authorId = await insertUser("森谷", null, "teacher");
				const id = await insertDayEvent({ date: DAY, authorId, ...CLOSING });
				const reservationId = await insertReservation(
					idAt(slotIds, 1),
					await insertUser("山田", "B3"),
				);
				const { cookie } = await signInWithProfile("teacher");

				const res = await request("PATCH", `/api/day-events/${id}`, {
					cookie,
					body: updateInput({
						...CLOSING,
						isClosingSlots: true,
						cancelReservationIds: [reservationId],
					}),
				});

				expect(res.status).toBe(403);
				expect(await res.json()).toMatchObject({
					error: { code: "FORBIDDEN" },
				});
				expect(await findDayEvent(id)).toMatchObject({ isClosingSlots: false });
				expect(await isReservationExisting(reservationId)).toBe(true);
			});

			test("今日より前の日の予定は、閉じる予定にしても 409 と SEMINAR_DAY_PAST を返し、予約は消えない", async () => {
				const slotIds = await insertDayWithFourSlots(PAST_DAY);
				const authorId = await insertUser("森谷", null, "teacher");
				const id = await insertDayEvent({
					date: PAST_DAY,
					authorId,
					...CLOSING,
				});
				const reservationId = await insertReservation(
					idAt(slotIds, 1),
					await insertUser("山田", "B3"),
				);
				const { cookie } = await signInWithProfile("admin");

				const res = await request("PATCH", `/api/day-events/${id}`, {
					cookie,
					body: updateInput({
						...CLOSING,
						isClosingSlots: true,
						cancelReservationIds: [reservationId],
					}),
				});

				expect(res.status).toBe(409);
				expect(await res.json()).toMatchObject({
					error: { code: "SEMINAR_DAY_PAST" },
				});
				expect(await findDayEvent(id)).toMatchObject({ isClosingSlots: false });
				expect(await isReservationExisting(reservationId)).toBe(true);
			});
		});
	});

	describe("DELETE /api/day-events/:id", () => {
		test("作成者は自分の予定を消せる", async () => {
			await insertDay(DAY);
			const { cookie, userId } = await signInWithProfile("teacher");
			const id = await insertDayEvent({
				date: DAY,
				authorId: userId,
				startTime: "13:30",
				endTime: "15:00",
			});

			const res = await request("DELETE", `/api/day-events/${id}`, { cookie });

			expect(res.status).toBe(200);
			expect(await res.json()).toEqual({ id });
			expect(await findDayEvent(id)).toBeUndefined();
		});

		test("admin はほかの人の予定も消せる", async () => {
			await insertDay(DAY);
			const authorId = await insertUser("森谷", null, "teacher");
			const id = await insertDayEvent({
				date: DAY,
				authorId,
				startTime: "13:30",
				endTime: "15:00",
			});
			const { cookie } = await signInWithProfile("admin");

			const res = await request("DELETE", `/api/day-events/${id}`, { cookie });

			expect(res.status).toBe(200);
			expect(await findDayEvent(id)).toBeUndefined();
		});

		test("teacher がほかの teacher の予定を消すと 403 と FORBIDDEN を返し、DB に残る", async () => {
			await insertDay(DAY);
			const authorId = await insertUser("森谷", null, "teacher");
			const id = await insertDayEvent({
				date: DAY,
				authorId,
				startTime: "13:30",
				endTime: "15:00",
			});
			const { cookie } = await signInWithProfile("teacher");

			const res = await request("DELETE", `/api/day-events/${id}`, { cookie });

			expect(res.status).toBe(403);
			expect(await res.json()).toMatchObject({
				error: { code: "FORBIDDEN" },
			});
			expect(await findDayEvent(id)).toBeDefined();
		});

		test("作成者があとで student に変わっていても、自分の予定は消せる", async () => {
			await insertDay(DAY);
			const { cookie, userId } = await signInWithProfile("teacher");
			const id = await insertDayEvent({
				date: DAY,
				authorId: userId,
				startTime: "13:30",
				endTime: "15:00",
			});
			await changeRole(userId, "student");

			const res = await request("DELETE", `/api/day-events/${id}`, { cookie });

			expect(res.status).toBe(200);
			expect(await findDayEvent(id)).toBeUndefined();
		});

		test.each([
			["今日より前の日", PAST_DAY, "open"],
			["休止日", DAY, "closed"],
		] as const)("%sの予定も、作成者は消せる", async (_, date, status) => {
			await insertDay(date, { status });
			const { cookie, userId } = await signInWithProfile("teacher");
			const id = await insertDayEvent({
				date,
				authorId: userId,
				startTime: "13:30",
				endTime: "15:00",
			});

			const res = await request("DELETE", `/api/day-events/${id}`, { cookie });

			expect(res.status).toBe(200);
			expect(await findDayEvent(id)).toBeUndefined();
		});

		test("予定が無ければ 404 と DAY_EVENT_NOT_FOUND を返す", async () => {
			const { cookie } = await signInWithProfile("admin");

			const res = await request("DELETE", `/api/day-events/${createId()}`, {
				cookie,
			});

			expect(res.status).toBe(404);
			expect(await res.json()).toMatchObject({
				error: { code: "DAY_EVENT_NOT_FOUND" },
			});
		});

		test("id の形が違えば 400 と VALIDATION_ERROR を返す", async () => {
			const { cookie } = await signInWithProfile("admin");

			const res = await request("DELETE", "/api/day-events/not-an-id", {
				cookie,
			});

			expect(res.status).toBe(400);
			expect(await res.json()).toMatchObject({
				error: { code: "VALIDATION_ERROR" },
			});
		});
	});
});
