import {
	afterEach,
	beforeEach,
	describe,
	expect,
	type Mock,
	spyOn,
	test,
} from "bun:test";
import { eq } from "drizzle-orm";
import * as clock from "../../../src/worker/clock";
import { createId } from "../../../src/worker/db/id";
import { dayEvents, users } from "../../../src/worker/db/schema";
import { app } from "../../../src/worker/index";
import { testEnv, useTestUsers } from "../../helpers/sign-in";
import { testData } from "../../helpers/test-data";
import { deleteSeminarDaysBetween } from "../../helpers/test-db";

// API の現在時刻を固定し、その前後の日を使う（実際の日付によって結果が変わらないように）。ほかのテストが使っていない年にする
const TEST_RANGE = ["2041-03-01", "2041-03-31"] as const;
// 今日は木曜
const NOW = new Date("2041-03-14T12:00:00+09:00");
const TODAY = "2041-03-14";
// 予定を入れる開催日（金曜。今日より後）
const DAY = "2041-03-15";
// 今日より前の開催日
const PAST_DAY = "2041-03-08";
// 開催日の行が無い日（範囲の中で、どのテストも行を作らない金曜）
const NO_ROW_DAY = "2041-03-29";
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
		...overrides,
	};
}

function updateInput(overrides: Record<string, unknown> = {}) {
	return {
		startTime: "14:00",
		endTime: "15:20",
		title: "教授会",
		memo: "場所は会議室",
		...overrides,
	};
}

describe("日別の表の予定の API（テスト用 DB）", () => {
	const testUsers = useTestUsers();
	const {
		insertDay,
		insertUser,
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
			await insertDay(TODAY);
			const { cookie } = await signInWithProfile("teacher");

			const res = await request("POST", "/api/day-events", {
				cookie,
				body: createInput({ date: TODAY }),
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
			["メモが無い", { memo: undefined }],
			["余計なキーがある", { authorId: createId() }],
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

		test("休止日なら 409 と SEMINAR_DAY_CLOSED を返し、DB に入らない", async () => {
			await insertDay(DAY, { status: "closed", closedReason: "大学祭" });
			const { cookie, userId } = await signInWithProfile("teacher");

			const res = await request("POST", "/api/day-events", {
				cookie,
				body: createInput(),
			});

			expect(res.status).toBe(409);
			expect(await res.json()).toMatchObject({
				error: { code: "SEMINAR_DAY_CLOSED" },
			});
			expect(await countEventsBy(userId)).toBe(0);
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

		// 過去かは引数だけで決まるため、行が無いことより先に返す（休止・再開の API と同じ順）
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

		test("開催日の行が無い日なら 404 と SEMINAR_DAY_NOT_FOUND を返す", async () => {
			const { cookie, userId } = await signInWithProfile("teacher");

			const res = await request("POST", "/api/day-events", {
				cookie,
				body: createInput({ date: NO_ROW_DAY }),
			});

			expect(res.status).toBe(404);
			expect(await res.json()).toMatchObject({
				error: { code: "SEMINAR_DAY_NOT_FOUND" },
			});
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
			expect(await res.json()).toEqual({ id });
			expect(await findDayEvent(id)).toEqual({
				date: DAY,
				startTime: "14:00:00",
				endTime: "15:20:00",
				title: "教授会",
				memo: "場所は会議室",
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

		test("休止日の予定は、作成者でも 409 と SEMINAR_DAY_CLOSED を返し、DB は変わらない", async () => {
			await insertDay(DAY, { status: "closed" });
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

			expect(res.status).toBe(409);
			expect(await res.json()).toMatchObject({
				error: { code: "SEMINAR_DAY_CLOSED" },
			});
			expect(await findDayEvent(id)).toMatchObject({ title: "研究室会議" });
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
