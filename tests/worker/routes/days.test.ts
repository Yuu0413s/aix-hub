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
import { seminarDays, users } from "../../../src/worker/db/schema";
import { app } from "../../../src/worker/index";
import { signInAsNewUser, testEnv, useTestUsers } from "../../helpers/sign-in";
import { idAt, testData } from "../../helpers/test-data";
import { deleteSeminarDaysBetween } from "../../helpers/test-db";

// テストで使う期間（毎回この期間だけを片付ける）。
// ほかのテストが使っていない 2032 年にし、2032-03 の前後の月の境目も含める
const TEST_RANGE = ["2032-02-01", "2032-04-30"] as const;

// 空き枠の数・予約できるか・取り消せるかは API の現在時刻で決まるため、現在時刻を固定する（実際の日付によって結果が変わらないように）。
// 2032-03-05 などの日はこれより後になる
const NOW = new Date("2032-03-01T12:00:00+09:00");
// 開始時刻を過ぎた枠を確かめるための過去の日（NOW より前）。TEST_RANGE の中にし、片付けを1回で済ませる
const PAST_DAY = "2032-02-27";

// 当日の途中の時刻。insertDay の枠（13:00 から10分ずつ）の2つ目がちょうど始まるときで、境目（開始時刻ちょうど）も確かめられる
const SECOND_SLOT_START = new Date("2032-03-05T13:10:00+09:00");

function request(path: string, cookie?: string) {
	return app.request(path, { headers: cookie ? { cookie } : {} }, testEnv());
}

describe("GET /api/days（テスト用 DB）", () => {
	const testUsers = useTestUsers();
	const { insertDay, insertUser, insertReservation, insertDayEvent } =
		testData(testUsers);
	let currentTimeSpy: Mock<typeof clock.currentTime>;

	beforeEach(async () => {
		currentTimeSpy = spyOn(clock, "currentTime").mockReturnValue(NOW);
		await deleteSeminarDaysBetween(testUsers.db(), TEST_RANGE);
	});

	afterEach(() => {
		currentTimeSpy.mockRestore();
	});

	async function signIn() {
		return signInAsNewUser(testUsers.uniqueEmail());
	}

	test("未ログインなら 401 を返す", async () => {
		const res = await request("/api/days?month=2032-03");

		expect(res.status).toBe(401);
		expect(await res.json()).toMatchObject({
			error: { code: "UNAUTHORIZED" },
		});
	});

	test("month が無いなら 400 と VALIDATION_ERROR を返す", async () => {
		const cookie = await signIn();

		const res = await request("/api/days", cookie);

		expect(res.status).toBe(400);
		expect(await res.json()).toMatchObject({
			error: { code: "VALIDATION_ERROR" },
		});
	});

	test.each([
		["月が1桁", "2032-3"],
		["13月", "2032-13"],
		["0月", "2032-00"],
		// 年は 2000〜2099 に絞る（西暦 0 年などを通すと DB でエラーになり 500 になるため）
		["1999年", "1999-12"],
		["2100年", "2100-01"],
		["区切りが無い", "203203"],
		["日付まで含む", "2032-03-01"],
		["空文字", ""],
		// どちらの月を返すか決められないため、黙ってどちらかを選ばずにエラーにする
		["month が2つある", "2032-03&month=2032-04"],
	])(
		"month が不正（%s）なら 400 と VALIDATION_ERROR を返す",
		async (_, month) => {
			const cookie = await signIn();

			const res = await request(`/api/days?month=${month}`, cookie);

			expect(res.status).toBe(400);
			expect(await res.json()).toMatchObject({
				error: { code: "VALIDATION_ERROR" },
			});
		},
	);

	test.each([
		"2000-01",
		// 翌月の 1 日が 2100 年になっても、DB のエラーにならない
		"2099-12",
	])("範囲の端の %s は 200 を返す", async (month) => {
		const cookie = await signIn();

		const res = await request(`/api/days?month=${month}`, cookie);

		expect(res.status).toBe(200);
	});

	test("その月の開催日だけを日付の順に返す。前月の末日と翌月の 1 日は含まない", async () => {
		const cookie = await signIn();
		// 並び順を確かめるため、日付の順ではなく入れる
		await insertDay("2032-03-31");
		await insertDay("2032-04-01");
		await insertDay("2032-03-01");
		await insertDay("2032-02-29");
		await insertDay("2032-03-12");

		const res = await request("/api/days?month=2032-03", cookie);

		expect(res.status).toBe(200);
		const body = (await res.json()) as { days: { date: string }[] };
		expect(body.days.map((day) => day.date)).toEqual([
			"2032-03-01",
			"2032-03-12",
			"2032-03-31",
		]);
	});

	test("空き枠の数は、presentation の枠だけを数える", async () => {
		const cookie = await signIn();
		await insertDay("2032-03-05", {
			kinds: [
				"teacher_share",
				"presentation",
				"break",
				"presentation",
				"unavailable",
			],
		});

		const res = await request("/api/days?month=2032-03", cookie);

		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({
			days: [
				{
					date: "2032-03-05",
					status: "open",
					closedReason: null,
					availableSlotCount: 2,
					isEventExisting: false,
				},
			],
		});
	});

	test("予約のある presentation の枠は、空き枠の数に数えない", async () => {
		const cookie = await signIn();
		const slotIds = await insertDay("2032-03-05", {
			kinds: ["presentation", "presentation", "presentation"],
		});
		const userId = await insertUser("Shibata", "B3");
		await insertReservation(idAt(slotIds, 0), userId);

		const res = await request("/api/days?month=2032-03", cookie);

		expect(await res.json()).toEqual({
			days: [
				{
					date: "2032-03-05",
					status: "open",
					closedReason: null,
					availableSlotCount: 2,
					isEventExisting: false,
				},
			],
		});
	});

	// 実施済みの枠も埋まっているため、空きに数えない
	test("done の予約がある枠も、空き枠の数に数えない", async () => {
		const cookie = await signIn();
		const slotIds = await insertDay("2032-03-05", {
			kinds: ["presentation", "presentation"],
		});
		const userId = await insertUser("Shibata", "B3");
		await insertReservation(idAt(slotIds, 0), userId, "done");

		const res = await request("/api/days?month=2032-03", cookie);

		expect(await res.json()).toMatchObject({
			days: [{ date: "2032-03-05", availableSlotCount: 1 }],
		});
	});

	test("閉じる予定と重なる空き枠は、空き枠の数に数えない。閉じない予定と重なる枠・境目が接しているだけの枠は数える", async () => {
		const cookie = await signIn();
		await insertDay("2032-03-05", {
			kinds: ["presentation", "presentation", "presentation", "presentation"],
		});
		const authorId = await insertUser("森谷", null, "teacher");
		// 2つ目の枠（13:10〜13:20）だけに重なる閉じる予定と、3つ目の枠に重なる閉じない予定
		await insertDayEvent({
			date: "2032-03-05",
			authorId,
			startTime: "13:10",
			endTime: "13:20",
			isClosingSlots: true,
		});
		await insertDayEvent({
			date: "2032-03-05",
			authorId,
			startTime: "13:20",
			endTime: "13:30",
			isClosingSlots: false,
		});

		const res = await request("/api/days?month=2032-03", cookie);

		expect(await res.json()).toMatchObject({
			days: [{ date: "2032-03-05", availableSlotCount: 3 }],
		});
	});

	test("当日は、開始時刻を過ぎた枠（開始時刻ちょうどを含む）を空き枠の数に数えない", async () => {
		currentTimeSpy.mockReturnValue(SECOND_SLOT_START);
		const cookie = await signIn();
		await insertDay("2032-03-05", {
			kinds: ["presentation", "presentation", "presentation"],
		});

		const res = await request("/api/days?month=2032-03", cookie);

		expect(await res.json()).toMatchObject({
			days: [{ date: "2032-03-05", availableSlotCount: 1 }],
		});
	});

	// 過ぎた日もカレンダーから日別の表を開けるよう、一覧からは消さない
	test("今日より前の開催日は、予約の無い枠があっても、一覧に残して空き枠の数を 0 で返す", async () => {
		const cookie = await signIn();
		await insertDay(PAST_DAY, { kinds: ["presentation"] });

		const res = await request("/api/days?month=2032-02", cookie);

		expect(await res.json()).toEqual({
			days: [
				{
					date: PAST_DAY,
					status: "open",
					closedReason: null,
					availableSlotCount: 0,
					isEventExisting: false,
				},
			],
		});
	});

	test("枠が1つも無い開催日は、空き枠の数を 0 で返す", async () => {
		const cookie = await signIn();
		await insertDay("2032-03-19");

		const res = await request("/api/days?month=2032-03", cookie);

		expect(await res.json()).toEqual({
			days: [
				{
					date: "2032-03-19",
					status: "open",
					closedReason: null,
					availableSlotCount: 0,
					isEventExisting: false,
				},
			],
		});
	});

	test("休止日は、休止理由を返し、presentation の枠があっても空き枠の数を 0 で返す", async () => {
		const cookie = await signIn();
		await insertDay("2032-03-12", {
			status: "closed",
			closedReason: "大学祭",
			kinds: ["presentation", "presentation"],
		});

		const res = await request("/api/days?month=2032-03", cookie);

		expect(await res.json()).toEqual({
			days: [
				{
					date: "2032-03-12",
					status: "closed",
					closedReason: "大学祭",
					availableSlotCount: 0,
					isEventExisting: false,
				},
			],
		});
	});

	// 休止を取り消したあとに古い理由が残っていても、画面に出ないようにする
	test("開いている日は、DB に休止理由が残っていても closedReason を null で返す", async () => {
		const cookie = await signIn();
		await insertDay("2032-03-26", {
			closedReason: "古い理由",
			kinds: ["presentation"],
		});

		const res = await request("/api/days?month=2032-03", cookie);

		expect(await res.json()).toEqual({
			days: [
				{
					date: "2032-03-26",
					status: "open",
					closedReason: null,
					availableSlotCount: 1,
					isEventExisting: false,
				},
			],
		});
	});

	test("予定のある日は、開催日でも休止日でも isEventExisting が true、予定の無い日は false", async () => {
		const cookie = await signIn();
		const authorId = await insertUser("森谷", null, "teacher");
		await insertDay("2032-03-05");
		await insertDay("2032-03-12", { status: "closed" });
		await insertDay("2032-03-19");
		for (const date of ["2032-03-05", "2032-03-12"]) {
			await insertDayEvent({
				date,
				authorId,
				startTime: "13:30",
				endTime: "15:00",
			});
		}

		const res = await request("/api/days?month=2032-03", cookie);

		expect(await res.json()).toMatchObject({
			days: [
				{ date: "2032-03-05", isEventExisting: true },
				{ date: "2032-03-12", isEventExisting: true },
				{ date: "2032-03-19", isEventExisting: false },
			],
		});
	});

	test("予定が2件ある開催日でも、空き枠の数は枠の数のまま増えない", async () => {
		const cookie = await signIn();
		const authorId = await insertUser("森谷", null, "teacher");
		await insertDay("2032-03-05", { kinds: ["presentation", "presentation"] });
		for (const title of ["研究室会議", "教授会"]) {
			await insertDayEvent({
				date: "2032-03-05",
				authorId,
				startTime: "18:40",
				endTime: "20:00",
				title,
			});
		}

		const res = await request("/api/days?month=2032-03", cookie);

		expect(await res.json()).toMatchObject({
			days: [
				{
					date: "2032-03-05",
					availableSlotCount: 2,
					isEventExisting: true,
				},
			],
		});
	});

	test("開催日の無い月は、空の配列を返す", async () => {
		const cookie = await signIn();
		await insertDay("2032-02-27");
		await insertDay("2032-04-02");

		const res = await request("/api/days?month=2032-03", cookie);

		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ days: [] });
	});
});

describe("GET /api/days/:date（テスト用 DB）", () => {
	const testUsers = useTestUsers();
	const {
		insertDay,
		insertDayWithSlots,
		insertUser,
		insertReservation,
		insertGuestReservation,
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

	// 予約できるか（isReservable）を確かめられるよう、プロフィール登録済みの学生としてログインする
	async function signIn() {
		const { cookie } = await signInWithProfile();
		return cookie;
	}

	test("未ログインなら 401 を返す", async () => {
		await insertDay("2032-03-05");

		const res = await request("/api/days/2032-03-05");

		expect(res.status).toBe(401);
		expect(await res.json()).toMatchObject({
			error: { code: "UNAUTHORIZED" },
		});
	});

	test.each([
		["月日が1桁", "2032-3-5"],
		// 形式は合っていても実在しない日（通すと DB でエラーになり 500 になるため）
		["2月30日", "2032-02-30"],
		["うるう年でない2月29日", "2031-02-29"],
		["1999年", "1999-12-31"],
		["2100年", "2100-01-01"],
		["区切りが無い", "20320305"],
		["日付でない文字列", "today"],
	])("日付が不正（%s）なら 400 と VALIDATION_ERROR を返す", async (_, date) => {
		const cookie = await signIn();

		const res = await request(`/api/days/${date}`, cookie);

		expect(res.status).toBe(400);
		expect(await res.json()).toMatchObject({
			error: { code: "VALIDATION_ERROR" },
		});
	});

	test("開催日でない日なら 404 と SEMINAR_DAY_NOT_FOUND を返す", async () => {
		const cookie = await signIn();
		// 前後の日に開催日があっても、その日だけを見る
		await insertDay("2032-03-04");
		await insertDay("2032-03-06");

		const res = await request("/api/days/2032-03-05", cookie);

		expect(res.status).toBe(404);
		expect(await res.json()).toMatchObject({
			error: { code: "SEMINAR_DAY_NOT_FOUND" },
		});
	});

	test.each(["teacher", "admin"] as const)(
		"開催日の行が無い先の金曜は、%s には uncreated の空の表を返し、開いただけでは開催日はできない",
		async (role) => {
			// 6回目の金曜。Cron が作る4回分（2032-03-26 まで）より先
			const date = "2032-04-09";
			const { cookie } = await signInWithProfile(role);

			const res = await request(`/api/days/${date}`, cookie);

			expect(res.status).toBe(200);
			expect(await res.json()).toEqual({
				day: {
					date,
					status: "uncreated",
					closedReason: null,
					isEventCreatable: true,
				},
				slots: [],
				events: [],
			});
			const days = await testUsers
				.db()
				.select({ id: seminarDays.id })
				.from(seminarDays)
				.where(eq(seminarDays.date, date));
			expect(days).toEqual([]);
		},
	);

	test.each([
		["今日より前の金曜", PAST_DAY],
		["金曜でない日", "2032-04-08"],
		["今月を含めて14か月目の金曜", "2033-04-01"],
	])(
		"開催日の行が無い%sは、teacher にも 404 と SEMINAR_DAY_NOT_FOUND を返す",
		async (_, date) => {
			const { cookie } = await signInWithProfile("teacher");

			const res = await request(`/api/days/${date}`, cookie);

			expect(res.status).toBe(404);
			expect(await res.json()).toMatchObject({
				error: { code: "SEMINAR_DAY_NOT_FOUND" },
			});
		},
	);

	test("開催日の枠を開始時刻の順に、時刻を HH:MM で返す。presentation 以外の枠も返す", async () => {
		const cookie = await signIn();
		// 並び順を確かめるため、開始時刻の順ではなく入れる
		const [presentationId, teacherShareId, unavailableId, breakId] =
			await insertDayWithSlots("2032-03-05", [
				{
					period: 3,
					startTime: "13:30",
					endTime: "13:50",
					kind: "presentation",
				},
				{
					period: 3,
					startTime: "13:10",
					endTime: "13:30",
					kind: "teacher_share",
				},
				{
					period: 4,
					startTime: "15:00",
					endTime: "15:20",
					kind: "unavailable",
				},
				{ period: 3, startTime: "13:50", endTime: "14:00", kind: "break" },
			]);

		const res = await request("/api/days/2032-03-05", cookie);

		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({
			day: {
				date: "2032-03-05",
				status: "open",
				closedReason: null,
				// student は予定を入れられない
				isEventCreatable: false,
			},
			slots: [
				{
					id: teacherShareId,
					period: 3,
					startTime: "13:10",
					endTime: "13:30",
					kind: "teacher_share",
					isStarted: false,
					isReservable: false,
					isGuestReservable: false,
					reservation: null,
				},
				{
					id: presentationId,
					period: 3,
					startTime: "13:30",
					endTime: "13:50",
					kind: "presentation",
					isStarted: false,
					isReservable: true,
					isGuestReservable: false,
					reservation: null,
				},
				{
					id: breakId,
					period: 3,
					startTime: "13:50",
					endTime: "14:00",
					kind: "break",
					isStarted: false,
					isReservable: false,
					isGuestReservable: false,
					reservation: null,
				},
				{
					id: unavailableId,
					period: 4,
					startTime: "15:00",
					endTime: "15:20",
					kind: "unavailable",
					isStarted: false,
					isReservable: false,
					isGuestReservable: false,
					reservation: null,
				},
			],
			events: [],
		});
	});

	test("予約のある枠は予約の id・予約者の表示名・学年を返し、予約の無い枠は reservation を null で返す", async () => {
		const cookie = await signIn();
		const slotIds = await insertDay("2032-03-05", {
			kinds: ["presentation", "presentation"],
		});
		const takenSlotId = idAt(slotIds, 0);
		const freeSlotId = idAt(slotIds, 1);
		const userId = await insertUser("Shibata", "B3");
		const reservationId = await insertReservation(takenSlotId, userId);

		const res = await request("/api/days/2032-03-05", cookie);

		const body = (await res.json()) as {
			slots: { id: string; reservation: unknown }[];
		};
		// 予約あり・なしの両方が1件ずつあることを確かめてから、中身を見る（空振りで通らないように）
		expect(body.slots.map((slot) => slot.id)).toEqual([
			takenSlotId,
			freeSlotId,
		]);
		expect(body.slots.map((slot) => slot.reservation)).toEqual([
			{
				id: reservationId,
				guestName: null,
				displayName: "Shibata",
				grade: "B3",
				isCancelable: false,
			},
			null,
		]);
	});

	test("教員（学年なし）の予約は grade を null で返す", async () => {
		const cookie = await signIn();
		const slotIds = await insertDay("2032-03-05", { kinds: ["presentation"] });
		const userId = await insertUser("森谷", null);
		await insertReservation(idAt(slotIds, 0), userId);

		const res = await request("/api/days/2032-03-05", cookie);

		expect(await res.json()).toMatchObject({
			slots: [{ reservation: { displayName: "森谷", grade: null } }],
		});
	});

	// 学年を出さないことを API で保証する（公開範囲の制御は API で行う）
	test("ゲストの予約は guestName を返し、displayName と grade は null で返す", async () => {
		const cookie = await signIn();
		const slotIds = await insertDay("2032-03-05", { kinds: ["presentation"] });
		const creatorId = await insertUser("森谷", null, "teacher");
		const reservationId = await insertGuestReservation(
			idAt(slotIds, 0),
			"山田",
			creatorId,
		);

		const slots = await fetchSlots("2032-03-05", cookie);

		expect(slots.map((slot) => slot.reservation)).toEqual([
			{
				id: reservationId,
				guestName: "山田",
				displayName: null,
				grade: null,
				isCancelable: false,
			},
		]);
	});

	// 過去の日を開いても、誰が発表したかが分かるようにする
	test("done の予約も予約者を返す", async () => {
		const cookie = await signIn();
		const slotIds = await insertDay("2032-03-05", { kinds: ["presentation"] });
		const userId = await insertUser("Shibata", "MIDS_B3");
		await insertReservation(idAt(slotIds, 0), userId, "done");

		const res = await request("/api/days/2032-03-05", cookie);

		expect(await res.json()).toMatchObject({
			slots: [{ reservation: { displayName: "Shibata", grade: "MIDS_B3" } }],
		});
	});

	test("別の日の枠・予約は含まない", async () => {
		const cookie = await signIn();
		const [slotId] = await insertDay("2032-03-05", { kinds: ["presentation"] });
		const otherDaySlotIds = await insertDay("2032-03-12", {
			kinds: ["presentation", "break"],
		});
		const userId = await insertUser("Shibata", "B3");
		await insertReservation(idAt(otherDaySlotIds, 0), userId);

		const res = await request("/api/days/2032-03-05", cookie);

		const body = (await res.json()) as {
			day: { date: string };
			slots: { id: string; reservation: unknown }[];
		};
		expect(body.day.date).toBe("2032-03-05");
		expect(body.slots).toEqual([
			expect.objectContaining({ id: slotId, reservation: null }),
		]);
	});

	test("休止日は、休止理由と枠を返す", async () => {
		const cookie = await signIn();
		const [slotId] = await insertDay("2032-03-05", {
			status: "closed",
			closedReason: "大学祭",
			kinds: ["presentation"],
		});

		const res = await request("/api/days/2032-03-05", cookie);

		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({
			day: {
				date: "2032-03-05",
				status: "closed",
				closedReason: "大学祭",
				isEventCreatable: false,
			},
			slots: [
				{
					id: slotId,
					period: 3,
					startTime: "13:00",
					endTime: "13:10",
					kind: "presentation",
					isStarted: false,
					// 休止日は予約できない
					isReservable: false,
					isGuestReservable: false,
					reservation: null,
				},
			],
			events: [],
		});
	});

	// 休止を取り消したあとに古い理由が残っていても、画面に出ないようにする（GET /api/days と同じ）
	test("開いている日は、DB に休止理由が残っていても closedReason を null で返す", async () => {
		const cookie = await signIn();
		await insertDay("2032-03-05", { closedReason: "古い理由" });

		const res = await request("/api/days/2032-03-05", cookie);

		expect(await res.json()).toMatchObject({
			day: { status: "open", closedReason: null },
		});
	});

	test("枠が1つも無い開催日は、slots を空の配列で返す", async () => {
		const cookie = await signIn();
		await insertDay("2032-03-05");

		const res = await request("/api/days/2032-03-05", cookie);

		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({
			day: {
				date: "2032-03-05",
				status: "open",
				closedReason: null,
				isEventCreatable: false,
			},
			slots: [],
			events: [],
		});
	});

	type SlotBody = {
		isStarted: boolean;
		isReservable: boolean;
		isGuestReservable: boolean;
		reservation: {
			id: string;
			guestName: string | null;
			displayName: string | null;
			grade: string | null;
			isCancelable: boolean;
		} | null;
	};

	async function fetchSlots(date: string, cookie: string) {
		const res = await request(`/api/days/${date}`, cookie);
		expect(res.status).toBe(200);
		return ((await res.json()) as { slots: SlotBody[] }).slots;
	}

	describe("isStarted（開始時刻を過ぎたか）", () => {
		test("当日は、開始時刻を過ぎた枠（開始時刻ちょうどを含む）で true、これからの枠で false を返す", async () => {
			currentTimeSpy.mockReturnValue(SECOND_SLOT_START);
			const cookie = await signIn();
			await insertDay("2032-03-05", {
				kinds: ["presentation", "presentation", "presentation"],
			});

			const slots = await fetchSlots("2032-03-05", cookie);

			expect(slots.map((slot) => slot.isStarted)).toEqual([true, true, false]);
		});

		test("開始時刻を過ぎた枠に予約があれば、true と一緒に予約者名も返す", async () => {
			const cookie = await signIn();
			const slotIds = await insertDay(PAST_DAY, { kinds: ["presentation"] });
			const userId = await insertUser("Shibata", "B3");
			await insertReservation(idAt(slotIds, 0), userId);

			const slots = await fetchSlots(PAST_DAY, cookie);

			expect(slots).toMatchObject([
				{ isStarted: true, reservation: { displayName: "Shibata" } },
			]);
		});

		// 画面が isReservable の代わりに isStarted を使う理由。teacher は開始前の枠でも isReservable が false になる
		test("teacher には、開始前の空き枠で isReservable が false でも、isStarted は false を返す", async () => {
			const { cookie } = await signInWithProfile("teacher");
			await insertDay("2032-03-05", { kinds: ["presentation"] });

			const slots = await fetchSlots("2032-03-05", cookie);

			expect(slots).toMatchObject([{ isReservable: false, isStarted: false }]);
		});
	});

	describe("isReservable（予約できるか）", () => {
		test("予約済みの枠は false を返す", async () => {
			const cookie = await signIn();
			const slotIds = await insertDay("2032-03-05", {
				kinds: ["presentation", "presentation"],
			});
			const userId = await insertUser("Shibata", "B3");
			await insertReservation(idAt(slotIds, 0), userId);

			const slots = await fetchSlots("2032-03-05", cookie);

			expect(slots.map((slot) => slot.isReservable)).toEqual([false, true]);
		});

		test("開始時刻を過ぎた枠は false を返す", async () => {
			const cookie = await signIn();
			await insertDay(PAST_DAY, { kinds: ["presentation"] });

			const slots = await fetchSlots(PAST_DAY, cookie);

			expect(slots.map((slot) => slot.isReservable)).toEqual([false]);
		});

		test("teacher には、空いている枠も false を返す", async () => {
			const { cookie } = await signInWithProfile("teacher");
			await insertDay("2032-03-05", { kinds: ["presentation"] });

			const slots = await fetchSlots("2032-03-05", cookie);

			expect(slots.map((slot) => slot.isReservable)).toEqual([false]);
		});

		test("プロフィール未登録の人には、空いている枠も false を返す", async () => {
			const cookie = await signInAsNewUser(testUsers.uniqueEmail());
			await insertDay("2032-03-05", { kinds: ["presentation"] });

			const slots = await fetchSlots("2032-03-05", cookie);

			expect(slots.map((slot) => slot.isReservable)).toEqual([false]);
		});

		test("admin には、空いている枠で true を返す", async () => {
			const { cookie } = await signInWithProfile("admin");
			await insertDay("2032-03-05", { kinds: ["presentation"] });

			const slots = await fetchSlots("2032-03-05", cookie);

			expect(slots.map((slot) => slot.isReservable)).toEqual([true]);
		});
	});

	describe("isGuestReservable（ゲストを入れられるか）", () => {
		test.each(["teacher", "admin"] as const)(
			"%s には、空いている開始前の presentation の枠だけ true を返す",
			async (role) => {
				const { cookie } = await signInWithProfile(role);
				const slotIds = await insertDay("2032-03-05", {
					kinds: ["presentation", "presentation", "break", "teacher_share"],
				});
				const creatorId = await insertUser("森谷", null, "teacher");
				await insertGuestReservation(idAt(slotIds, 0), "山田", creatorId);

				const slots = await fetchSlots("2032-03-05", cookie);

				// 予約済み・空き・休憩・先生からの共有
				expect(slots.map((slot) => slot.isGuestReservable)).toEqual([
					false,
					true,
					false,
					false,
				]);
			},
		);

		test("student には、空いている枠も false を返す", async () => {
			const cookie = await signIn();
			await insertDay("2032-03-05", { kinds: ["presentation"] });

			const slots = await fetchSlots("2032-03-05", cookie);

			// 学生自身は予約できる枠であることを確かめてから見る（空振りで通らないように）
			expect(slots.map((slot) => slot.isReservable)).toEqual([true]);
			expect(slots.map((slot) => slot.isGuestReservable)).toEqual([false]);
		});

		test("teacher には、休止日・開始時刻を過ぎた枠で false を返す", async () => {
			const { cookie } = await signInWithProfile("teacher");
			await insertDay("2032-03-05", {
				kinds: ["presentation"],
				status: "closed",
				closedReason: "大学祭",
			});
			await insertDay(PAST_DAY, { kinds: ["presentation"] });

			const closedSlots = await fetchSlots("2032-03-05", cookie);
			const pastSlots = await fetchSlots(PAST_DAY, cookie);

			expect(closedSlots.map((slot) => slot.isGuestReservable)).toEqual([
				false,
			]);
			expect(pastSlots.map((slot) => slot.isGuestReservable)).toEqual([false]);
		});

		test("プロフィール未登録の人には、空いている枠も false を返す", async () => {
			const cookie = await signInAsNewUser(testUsers.uniqueEmail());
			await insertDay("2032-03-05", { kinds: ["presentation"] });

			const slots = await fetchSlots("2032-03-05", cookie);

			expect(slots.map((slot) => slot.isGuestReservable)).toEqual([false]);
		});
	});

	// 枠を閉じる予定（Issue #60）。枠は 13:00 から 10 分ずつ4つ。
	// 閉じる予定を2つ目の枠（13:10〜13:20）に、閉じない予定を3つ目の枠（13:20〜13:30）に重ねる。
	// 1つ目と4つ目は、閉じる予定と境目が接しないか、接するだけの枠
	describe("枠を閉じる予定と重なる枠", () => {
		async function insertDayWithClosingEvent() {
			await insertDay("2032-03-05", {
				kinds: ["presentation", "presentation", "presentation", "presentation"],
			});
			const authorId = await insertUser("森谷", null, "teacher");
			const closingId = await insertDayEvent({
				date: "2032-03-05",
				authorId,
				startTime: "13:10",
				endTime: "13:20",
				isClosingSlots: true,
			});
			const openId = await insertDayEvent({
				date: "2032-03-05",
				authorId,
				startTime: "13:20",
				endTime: "13:30",
				isClosingSlots: false,
			});
			return { closingId, openId };
		}

		test("events に、枠を閉じる予定かを isClosingSlots で返す", async () => {
			const cookie = await signIn();
			const { closingId, openId } = await insertDayWithClosingEvent();

			const res = await request("/api/days/2032-03-05", cookie);

			const { events } = (await res.json()) as {
				events: { id: string; isClosingSlots: boolean }[];
			};
			expect(
				events.map(({ id, isClosingSlots }) => ({ id, isClosingSlots })),
			).toEqual([
				{ id: closingId, isClosingSlots: true },
				{ id: openId, isClosingSlots: false },
			]);
		});

		test.each(["student", "admin"] as const)(
			"%s には、閉じる予定と重なる枠だけ isReservable を false で返す",
			async (role) => {
				const { cookie } = await signInWithProfile(role);
				await insertDayWithClosingEvent();

				const slots = await fetchSlots("2032-03-05", cookie);

				expect(slots.map((slot) => slot.isReservable)).toEqual([
					true,
					false,
					true,
					true,
				]);
			},
		);

		test.each(["teacher", "admin"] as const)(
			"%s には、閉じる予定と重なる枠だけ isGuestReservable を false で返す",
			async (role) => {
				const { cookie } = await signInWithProfile(role);
				await insertDayWithClosingEvent();

				const slots = await fetchSlots("2032-03-05", cookie);

				expect(slots.map((slot) => slot.isGuestReservable)).toEqual([
					true,
					false,
					true,
					true,
				]);
			},
		);

		test("閉じる予定の時間帯を編集で動かすと、元の時間帯の枠は予約できるように戻り、新しい時間帯の枠が予約できなくなる", async () => {
			const cookie = await signIn();
			await insertDay("2032-03-05", {
				kinds: ["presentation", "presentation", "presentation"],
			});
			const author = await signInWithProfile("teacher");
			const id = await insertDayEvent({
				date: "2032-03-05",
				authorId: author.userId,
				startTime: "13:00",
				endTime: "13:10",
				isClosingSlots: true,
			});
			const before = await fetchSlots("2032-03-05", cookie);

			const patchRes = await app.request(
				`/api/day-events/${id}`,
				{
					method: "PATCH",
					headers: {
						origin: "http://localhost",
						cookie: author.cookie,
						"content-type": "application/json",
					},
					body: JSON.stringify({
						startTime: "13:20",
						endTime: "13:30",
						title: "研究室会議",
						memo: "",
						isClosingSlots: true,
					}),
				},
				testEnv(),
			);
			const after = await fetchSlots("2032-03-05", cookie);

			expect(patchRes.status).toBe(200);
			expect(before.map((slot) => slot.isReservable)).toEqual([
				false,
				true,
				true,
			]);
			expect(after.map((slot) => slot.isReservable)).toEqual([
				true,
				true,
				false,
			]);
		});
	});

	describe("isCancelable（取り消せるか）", () => {
		test("本人の、開始前の reserved の予約は true、他人の予約は false を返す", async () => {
			const { cookie, userId } = await signInWithProfile();
			const slotIds = await insertDay("2032-03-05", {
				kinds: ["presentation", "presentation"],
			});
			const otherUserId = await insertUser("Shibata", "B3");
			await insertReservation(idAt(slotIds, 0), userId);
			await insertReservation(idAt(slotIds, 1), otherUserId);

			const slots = await fetchSlots("2032-03-05", cookie);

			expect(slots.map((slot) => slot.reservation?.isCancelable)).toEqual([
				true,
				false,
			]);
		});

		test("本人の予約でも、done なら false を返す", async () => {
			const { cookie, userId } = await signInWithProfile();
			const slotIds = await insertDay("2032-03-05", {
				kinds: ["presentation"],
			});
			await insertReservation(idAt(slotIds, 0), userId, "done");

			const slots = await fetchSlots("2032-03-05", cookie);

			expect(slots.map((slot) => slot.reservation?.isCancelable)).toEqual([
				false,
			]);
		});

		test("本人の予約でも、開始時刻を過ぎていれば false を返す", async () => {
			const { cookie, userId } = await signInWithProfile();
			const slotIds = await insertDay(PAST_DAY, {
				kinds: ["presentation"],
			});
			await insertReservation(idAt(slotIds, 0), userId);

			const slots = await fetchSlots(PAST_DAY, cookie);

			expect(slots.map((slot) => slot.reservation?.isCancelable)).toEqual([
				false,
			]);
		});

		// student の条件は userId で比べるため、userId の無いゲストの予約で null にならず false になることも確かめる
		test("ゲストの予約は、teacher と admin には true、student には false を返す", async () => {
			const slotIds = await insertDay("2032-03-05", {
				kinds: ["presentation"],
			});
			const creatorId = await insertUser("森谷", null, "teacher");
			await insertGuestReservation(idAt(slotIds, 0), "山田", creatorId);
			// 3人分のログインと取得を順に待つと、CI（テスト用 DB を6ファイルで同時に使う）で既定の 5 秒を超えるため、同時に送る。
			// ログインは毎回別のアドレスと別の認証で行うため、同時に送ってもぶつからない
			const [teacher, admin, student] = await Promise.all([
				signInWithProfile("teacher"),
				signInWithProfile("admin"),
				signInWithProfile("student"),
			]);

			const [teacherSlots, adminSlots, studentSlots] = await Promise.all([
				fetchSlots("2032-03-05", teacher.cookie),
				fetchSlots("2032-03-05", admin.cookie),
				fetchSlots("2032-03-05", student.cookie),
			]);

			expect(
				teacherSlots.map((slot) => slot.reservation?.isCancelable),
			).toEqual([true]);
			expect(adminSlots.map((slot) => slot.reservation?.isCancelable)).toEqual([
				true,
			]);
			expect(
				studentSlots.map((slot) => slot.reservation?.isCancelable),
			).toEqual([false]);
		});

		test("teacher には、開始後・done のゲストの予約も true、学生の予約は false を返す", async () => {
			const { cookie } = await signInWithProfile("teacher");
			const slotIds = await insertDay(PAST_DAY, {
				kinds: ["presentation", "presentation", "presentation"],
			});
			const creatorId = await insertUser("森谷", null, "teacher");
			await insertGuestReservation(idAt(slotIds, 0), "山田", creatorId);
			await insertGuestReservation(idAt(slotIds, 1), "佐藤", creatorId, "done");
			await insertReservation(
				idAt(slotIds, 2),
				await insertUser("Shibata", "B3"),
			);

			const slots = await fetchSlots(PAST_DAY, cookie);

			expect(slots.map((slot) => slot.reservation?.isCancelable)).toEqual([
				true,
				true,
				false,
			]);
		});

		test("admin には、他人の予約も、done・開始後の予約も true を返す", async () => {
			const { cookie } = await signInWithProfile("admin");
			const futureSlotIds = await insertDay("2032-03-05", {
				kinds: ["presentation", "presentation"],
			});
			const pastSlotIds = await insertDay(PAST_DAY, {
				kinds: ["presentation"],
			});
			const otherUserId = await insertUser("Shibata", "B3");
			await insertReservation(idAt(futureSlotIds, 0), otherUserId);
			await insertReservation(idAt(futureSlotIds, 1), otherUserId, "done");
			await insertReservation(idAt(pastSlotIds, 0), otherUserId);

			const futureSlots = await fetchSlots("2032-03-05", cookie);
			const pastSlots = await fetchSlots(PAST_DAY, cookie);

			expect(futureSlots.map((slot) => slot.reservation?.isCancelable)).toEqual(
				[true, true],
			);
			expect(pastSlots.map((slot) => slot.reservation?.isCancelable)).toEqual([
				true,
			]);
		});
	});

	describe("events（予定）と isEventCreatable（予定を入れられるか）", () => {
		type EventBody = {
			id: string;
			startTime: string;
			endTime: string;
			title: string;
			memo: string | null;
			isClosingSlots: boolean;
			isEditable: boolean;
			isDeletable: boolean;
		};

		async function fetchDay(date: string, cookie: string) {
			const res = await request(`/api/days/${date}`, cookie);
			expect(res.status).toBe(200);
			return (await res.json()) as {
				day: { isEventCreatable: boolean };
				events: EventBody[];
			};
		}

		test("予定を開始時刻の順（同じなら終了時刻の順）に、時刻を HH:MM で返す", async () => {
			const cookie = await signIn();
			await insertDay("2032-03-05", { kinds: ["presentation"] });
			const authorId = await insertUser("森谷", null, "teacher");
			// 並び順を確かめるため、開始時刻の順ではなく入れる
			await insertDayEvent({
				date: "2032-03-05",
				authorId,
				startTime: "14:00",
				endTime: "15:00",
				title: "C",
			});
			await insertDayEvent({
				date: "2032-03-05",
				authorId,
				startTime: "13:30",
				endTime: "15:00",
				title: "B",
			});
			await insertDayEvent({
				date: "2032-03-05",
				authorId,
				startTime: "13:30",
				endTime: "14:00",
				title: "A",
			});

			const { events } = await fetchDay("2032-03-05", cookie);

			expect(
				events.map(({ title, startTime, endTime }) => ({
					title,
					startTime,
					endTime,
				})),
			).toEqual([
				{ title: "A", startTime: "13:30", endTime: "14:00" },
				{ title: "B", startTime: "13:30", endTime: "15:00" },
				{ title: "C", startTime: "14:00", endTime: "15:00" },
			]);
		});

		test("作成者でない student にも予定をタイトル・メモと一緒に返し、isEditable と isDeletable は false", async () => {
			const cookie = await signIn();
			await insertDay("2032-03-05");
			const authorId = await insertUser("森谷", null, "teacher");
			const id = await insertDayEvent({
				date: "2032-03-05",
				authorId,
				startTime: "13:30",
				endTime: "15:00",
				title: "研究室会議",
				memo: "1行目\n2行目",
			});

			const { events } = await fetchDay("2032-03-05", cookie);

			expect(events).toEqual([
				{
					id,
					startTime: "13:30",
					endTime: "15:00",
					title: "研究室会議",
					memo: "1行目\n2行目",
					isClosingSlots: false,
					isEditable: false,
					isDeletable: false,
				},
			]);
		});

		test("ほかの日の予定は返さない", async () => {
			const cookie = await signIn();
			await insertDay("2032-03-05");
			await insertDay("2032-03-12");
			const authorId = await insertUser("森谷", null, "teacher");
			const id = await insertDayEvent({
				date: "2032-03-05",
				authorId,
				startTime: "13:30",
				endTime: "15:00",
			});
			await insertDayEvent({
				date: "2032-03-12",
				authorId,
				startTime: "13:30",
				endTime: "15:00",
			});

			const { events } = await fetchDay("2032-03-05", cookie);

			expect(events.map((event) => event.id)).toEqual([id]);
		});

		test("今日以降の日の予定は、作成者には isEditable と isDeletable が true", async () => {
			const { cookie, userId } = await signInWithProfile("teacher");
			// 今日（NOW の日付）と、今日より後の日
			await insertDay("2032-03-01");
			await insertDay("2032-03-05");
			await insertDayEvent({
				date: "2032-03-01",
				authorId: userId,
				startTime: "13:30",
				endTime: "15:00",
			});
			await insertDayEvent({
				date: "2032-03-05",
				authorId: userId,
				startTime: "13:30",
				endTime: "15:00",
			});

			const today = await fetchDay("2032-03-01", cookie);
			const later = await fetchDay("2032-03-05", cookie);

			expect([...today.events, ...later.events]).toEqual([
				expect.objectContaining({ isEditable: true, isDeletable: true }),
				expect.objectContaining({ isEditable: true, isDeletable: true }),
			]);
		});

		test("teacher には、ほかの人の予定の isEditable と isDeletable を false で返す", async () => {
			const { cookie } = await signInWithProfile("teacher");
			await insertDay("2032-03-05");
			const authorId = await insertUser("森谷", null, "teacher");
			await insertDayEvent({
				date: "2032-03-05",
				authorId,
				startTime: "13:30",
				endTime: "15:00",
			});

			const { events } = await fetchDay("2032-03-05", cookie);

			expect(events).toEqual([
				expect.objectContaining({ isEditable: false, isDeletable: false }),
			]);
		});

		test("admin には、ほかの人の予定でも isEditable と isDeletable が true", async () => {
			const { cookie } = await signInWithProfile("admin");
			await insertDay("2032-03-05");
			const authorId = await insertUser("森谷", null, "teacher");
			await insertDayEvent({
				date: "2032-03-05",
				authorId,
				startTime: "13:30",
				endTime: "15:00",
			});

			const { events } = await fetchDay("2032-03-05", cookie);

			expect(events).toEqual([
				expect.objectContaining({ isEditable: true, isDeletable: true }),
			]);
		});

		test("作成者があとで student に変わっていても、自分の予定は isEditable と isDeletable が true で、ほかの人の予定は false", async () => {
			// student としてログインし、teacher のときに入れた予定がある状態を作る
			const { cookie, userId } = await signInWithProfile("student");
			await insertDay("2032-03-05");
			const otherId = await insertUser("森谷", null, "teacher");
			await insertDayEvent({
				date: "2032-03-05",
				authorId: userId,
				startTime: "13:30",
				endTime: "14:00",
				title: "自分",
			});
			await insertDayEvent({
				date: "2032-03-05",
				authorId: otherId,
				startTime: "14:00",
				endTime: "15:00",
				title: "ほかの人",
			});

			const { events } = await fetchDay("2032-03-05", cookie);

			expect(events).toEqual([
				expect.objectContaining({
					title: "自分",
					isEditable: true,
					isDeletable: true,
				}),
				expect.objectContaining({
					title: "ほかの人",
					isEditable: false,
					isDeletable: false,
				}),
			]);
		});

		test("今日より前の日の予定は、作成者にも isEditable が false で、isDeletable は true", async () => {
			const { cookie, userId } = await signInWithProfile("teacher");
			await insertDay(PAST_DAY);
			await insertDayEvent({
				date: PAST_DAY,
				authorId: userId,
				startTime: "13:30",
				endTime: "15:00",
			});

			const { events } = await fetchDay(PAST_DAY, cookie);

			expect(events).toEqual([
				expect.objectContaining({ isEditable: false, isDeletable: true }),
			]);
		});

		test("休止日の予定も、作成者には isEditable と isDeletable が true", async () => {
			const { cookie, userId } = await signInWithProfile("teacher");
			await insertDay("2032-03-05", { status: "closed" });
			await insertDayEvent({
				date: "2032-03-05",
				authorId: userId,
				startTime: "13:30",
				endTime: "15:00",
			});

			const { events } = await fetchDay("2032-03-05", cookie);

			expect(events).toEqual([
				expect.objectContaining({ isEditable: true, isDeletable: true }),
			]);
		});

		test("休講日も予定を返す", async () => {
			const cookie = await signIn();
			await insertDay("2032-03-05", {
				status: "closed",
				closedReason: "大学祭",
			});
			const authorId = await insertUser("森谷", null, "teacher");
			const id = await insertDayEvent({
				date: "2032-03-05",
				authorId,
				startTime: "13:30",
				endTime: "15:00",
			});

			const { events } = await fetchDay("2032-03-05", cookie);

			expect(events.map((event) => event.id)).toEqual([id]);
		});

		test.each([
			["teacher・今日より後の開催日", "teacher", "open"],
			["admin・今日より後の開催日", "admin", "open"],
			["teacher・今日より後の休止日", "teacher", "closed"],
		] as const)("%sは isEventCreatable が true", async (_, role, status) => {
			const { cookie } = await signInWithProfile(role);
			await insertDay("2032-03-05", { status });

			const { day } = await fetchDay("2032-03-05", cookie);

			expect(day.isEventCreatable).toBe(true);
		});

		test("teacher・今日の開催日は isEventCreatable が true", async () => {
			// 予定を入れられるのは金曜だけのため、今日を金曜にする
			currentTimeSpy.mockReturnValue(new Date("2032-03-05T12:00:00+09:00"));
			const { cookie } = await signInWithProfile("teacher");
			await insertDay("2032-03-05");

			const { day } = await fetchDay("2032-03-05", cookie);

			expect(day.isEventCreatable).toBe(true);
		});

		test("student は、自分の予定がある日でも isEventCreatable が false", async () => {
			const { cookie, userId } = await signInWithProfile("student");
			await insertDay("2032-03-05");
			await insertDayEvent({
				date: "2032-03-05",
				authorId: userId,
				startTime: "13:30",
				endTime: "15:00",
			});

			const { day } = await fetchDay("2032-03-05", cookie);

			expect(day.isEventCreatable).toBe(false);
		});

		test("今日より前の日は、teacher でも isEventCreatable が false", async () => {
			const { cookie } = await signInWithProfile("teacher");
			await insertDay(PAST_DAY);

			const { day } = await fetchDay(PAST_DAY, cookie);

			expect(day.isEventCreatable).toBe(false);
		});

		test("プロフィール未登録の teacher は isEventCreatable が false", async () => {
			const { cookie, userId } = await signInWithProfile("teacher");
			await testUsers
				.db()
				.update(users)
				.set({ displayName: null })
				.where(eq(users.id, userId));
			await insertDay("2032-03-05");

			const { day } = await fetchDay("2032-03-05", cookie);

			expect(day.isEventCreatable).toBe(false);
		});
	});
});

// GET /api/days/next は「今日以降で一番近い開催日」を返すため、ほかのテストファイルが開催日を作る年（2030〜2047 年）より後の
// 2048 年を使う。後の年に開催日があっても、それより近い日をこの範囲に作れば結果は変わらない
const NEXT_TEST_RANGE = ["2048-03-01", "2048-03-31"] as const;
const NEXT_TODAY = "2048-03-06";
const NEXT_NOW = new Date(`${NEXT_TODAY}T12:00:00+09:00`);

describe("GET /api/days/next（テスト用 DB）", () => {
	const testUsers = useTestUsers();
	const {
		insertDay,
		insertDayWithSlots,
		insertUser,
		insertReservation,
		insertGuestReservation,
		insertDayEvent,
		signInWithProfile,
	} = testData(testUsers);
	let currentTimeSpy: Mock<typeof clock.currentTime>;

	beforeEach(async () => {
		currentTimeSpy = spyOn(clock, "currentTime").mockReturnValue(NEXT_NOW);
		await deleteSeminarDaysBetween(testUsers.db(), NEXT_TEST_RANGE);
	});

	afterEach(() => {
		currentTimeSpy.mockRestore();
	});

	async function signIn() {
		const { cookie } = await signInWithProfile();
		return cookie;
	}

	type NextDayBody = {
		day: {
			date: string;
			status: string;
			closedReason: string | null;
			isEventCreatable: boolean;
		} | null;
		slots: { id: string; isReservable: boolean }[];
	};

	async function fetchNextDay(cookie: string) {
		const res = await request("/api/days/next", cookie);
		expect(res.status).toBe(200);
		return (await res.json()) as NextDayBody;
	}

	test("未ログインなら 401 を返す", async () => {
		await insertDay(NEXT_TODAY);

		const res = await request("/api/days/next");

		expect(res.status).toBe(401);
		expect(await res.json()).toMatchObject({
			error: { code: "UNAUTHORIZED" },
		});
	});

	// 日別の表と同じ部品・同じ型で画面が扱えるよう、返す形をそろえる
	test("今日が開催日なら、今日の開催日と枠を GET /api/days/:date と同じ形で返す", async () => {
		const cookie = await signIn();
		const slotIds = await insertDayWithSlots(NEXT_TODAY, [
			{
				period: 3,
				startTime: "13:30",
				endTime: "13:50",
				kind: "presentation",
			},
			{
				period: 3,
				startTime: "13:50",
				endTime: "14:10",
				kind: "presentation",
			},
			{ period: 3, startTime: "14:10", endTime: "14:20", kind: "break" },
		]);
		await insertDay("2048-03-13", { kinds: ["presentation"] });
		const userId = await insertUser("Shibata", "B3");
		await insertReservation(idAt(slotIds, 0), userId);

		const nextRes = await request("/api/days/next", cookie);
		const dateRes = await request(`/api/days/${NEXT_TODAY}`, cookie);

		expect(nextRes.status).toBe(200);
		const nextBody = (await nextRes.json()) as NextDayBody;
		// 3つの枠が返っていることを確かめてから、/:date と比べる（両方とも空で一致して通らないように）
		expect(nextBody.day?.date).toBe(NEXT_TODAY);
		expect(nextBody.slots).toHaveLength(3);
		expect(nextBody).toEqual((await dateRes.json()) as NextDayBody);
	});

	test("今日が開催日でなければ、今日より後で一番近い開催日の枠だけを返す", async () => {
		const cookie = await signIn();
		// 入れた順で選ばれているだけで通らないよう、遠い日から入れる
		await insertDay("2048-03-20", { kinds: ["presentation"] });
		const nearSlotIds = await insertDay("2048-03-13", {
			kinds: ["presentation"],
		});

		const body = await fetchNextDay(cookie);

		expect(body.day).toEqual({
			date: "2048-03-13",
			status: "open",
			closedReason: null,
			isEventCreatable: false,
		});
		expect(body.slots.map((slot) => slot.id)).toEqual([idAt(nearSlotIds, 0)]);
	});

	test("今日より前の開催日は、昨日でも返さない", async () => {
		const cookie = await signIn();
		await insertDay("2048-03-05", { kinds: ["presentation"] });
		await insertDay("2048-03-13", { kinds: ["presentation"] });

		const body = await fetchNextDay(cookie);

		expect(body.day?.date).toBe("2048-03-13");
	});

	// 休止日を飛ばさないのは、今日（または次の開催日）が休講だと分かるようにするため（2026-11-14, Issue #28 で決定）
	test("一番近い開催日が休止日なら、飛ばさずに休止日を休止理由と一緒に返す", async () => {
		const cookie = await signIn();
		await insertDay("2048-03-13", {
			kinds: ["presentation"],
			status: "closed",
			closedReason: "学会のため",
		});
		await insertDay("2048-03-20", { kinds: ["presentation"] });

		const body = await fetchNextDay(cookie);

		expect(body.day).toEqual({
			date: "2048-03-13",
			status: "closed",
			closedReason: "学会のため",
			isEventCreatable: false,
		});
	});

	test("今日は日本時間で決める。UTC ではまだ前日でも、日本時間の今日の開催日を返す", async () => {
		// UTC では 2048-03-05 の 15:30
		currentTimeSpy.mockReturnValue(new Date(`${NEXT_TODAY}T00:30:00+09:00`));
		const cookie = await signIn();
		await insertDay("2048-03-05", { kinds: ["presentation"] });
		await insertDay(NEXT_TODAY, { kinds: ["presentation"] });

		const body = await fetchNextDay(cookie);

		expect(body.day?.date).toBe(NEXT_TODAY);
	});

	// 日付が変わるまでは今日を返す（2026-11-14, Issue #28 で決定）
	test("今日の枠がすべて終わった夜でも、今日の開催日を返す", async () => {
		currentTimeSpy.mockReturnValue(new Date(`${NEXT_TODAY}T23:59:00+09:00`));
		const cookie = await signIn();
		await insertDay(NEXT_TODAY, { kinds: ["presentation"] });
		await insertDay("2048-03-13", { kinds: ["presentation"] });

		const body = await fetchNextDay(cookie);

		expect(body.day?.date).toBe(NEXT_TODAY);
		// 開始時刻を過ぎた枠は、/:date と同じく予約できない
		expect(body.slots.map((slot) => slot.isReservable)).toEqual([false]);
	});

	test("teacher には、空いている枠も isReservable を false で返す", async () => {
		const { cookie } = await signInWithProfile("teacher");
		await insertDay(NEXT_TODAY, { kinds: ["presentation"] });

		const body = await fetchNextDay(cookie);

		expect(body.slots.map((slot) => slot.isReservable)).toEqual([false]);
	});

	// teacher・admin のマイページの「今日の予約者」にゲストも出す
	test("ゲストの予約も、名前を付けて予約者として返す", async () => {
		const { cookie } = await signInWithProfile("teacher");
		const slotIds = await insertDay(NEXT_TODAY, { kinds: ["presentation"] });
		const creatorId = await insertUser("森谷", null, "teacher");
		await insertGuestReservation(idAt(slotIds, 0), "山田", creatorId);

		const body = await fetchNextDay(cookie);

		expect(body).toMatchObject({
			day: { date: NEXT_TODAY },
			slots: [
				{
					reservation: { guestName: "山田", displayName: null, grade: null },
				},
			],
		});
	});

	// 予定も /:date と同じ形で返す（/next は応答を自分で組み立てているため、予定を返し忘れないよう確かめる）
	test("今日の開催日に予定があれば、予定も含めて GET /api/days/:date と同じ形で返す", async () => {
		const { cookie } = await signInWithProfile("teacher");
		await insertDayWithSlots(NEXT_TODAY, [
			{
				period: 3,
				startTime: "13:30",
				endTime: "13:50",
				kind: "presentation",
			},
		]);
		const authorId = await insertUser("森谷", null, "teacher");
		await insertDayEvent({
			date: NEXT_TODAY,
			authorId,
			startTime: "13:30",
			endTime: "15:00",
		});
		await insertDayEvent({
			date: NEXT_TODAY,
			authorId,
			startTime: "16:00",
			endTime: "17:00",
		});

		const nextRes = await request("/api/days/next", cookie);
		const dateRes = await request(`/api/days/${NEXT_TODAY}`, cookie);

		expect(nextRes.status).toBe(200);
		const nextBody = (await nextRes.json()) as { events: unknown[] };
		// 2件の予定が返っていることを確かめてから、/:date と比べる（両方とも空で一致して通らないように）
		expect(nextBody.events).toHaveLength(2);
		expect(nextBody).toEqual((await dateRes.json()) as typeof nextBody);
	});
});
