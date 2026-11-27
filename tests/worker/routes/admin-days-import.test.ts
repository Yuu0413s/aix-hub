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
import { seminarDays } from "../../../src/worker/db/schema";
import type { Bindings } from "../../../src/worker/env";
import * as gemini from "../../../src/worker/gemini";
import { GeminiError } from "../../../src/worker/gemini";
import { app } from "../../../src/worker/index";
import { testEnv, useTestUsers } from "../../helpers/sign-in";
import { idAt, testData } from "../../helpers/test-data";
import { deleteSeminarDaysBetween } from "../../helpers/test-db";

// 2050年度（2050-04-01〜2051-03-31）を使う。ほかのテストファイルが使っていない年度にする（testing.md）。
// API の現在時刻は 2050-11-16（水曜）に固定する。2050-11-11・18・25、12-02・09 は金曜、11-17 は木曜
const TEST_RANGE = ["2050-04-01", "2051-03-31"] as const;
const NOW = new Date("2050-11-16T12:00:00+09:00");
const PAST_DAY = "2050-11-11";
// app.request はパスだけを渡すと http://localhost に送る。ブラウザが同じオリジンから送るときと同じく、Origin を付ける
// （hono/csrf はフォームの POST の Origin を確かめる）
const SAME_ORIGIN = "http://localhost";
const MAX_BYTES = 10 * 1024 * 1024;

const PNG_HEADER = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const JPEG_HEADER = [0xff, 0xd8, 0xff, 0xe0];
const PDF_HEADER = [...new TextEncoder().encode("%PDF-1.7\n")];
const GIF_HEADER = [...new TextEncoder().encode("GIF89a")];

// 先頭が header で、全体が size バイトのファイル
function fileOf(header: number[], type: string, name: string, size = 64) {
	const bytes = new Uint8Array(size);
	bytes.set(header);
	return new File([bytes], name, { type });
}

const pngFile = () => fileOf(PNG_HEADER, "image/png", "calendar.png");

// GEMINI_API_KEY を入れた環境。testEnv() はキーを持たない（本物の Gemini に送らないため）
function envWithApiKey(): Bindings {
	return { ...testEnv(), GEMINI_API_KEY: "test-key" };
}

function postImport({
	cookie,
	form,
	env = envWithApiKey(),
}: {
	cookie?: string;
	form?: FormData;
	env?: Bindings;
}) {
	const body =
		form ??
		(() => {
			const defaultForm = new FormData();
			defaultForm.append("file", pngFile());
			return defaultForm;
		})();
	return app.request(
		"/api/admin/days/import",
		{
			method: "POST",
			headers: { origin: SAME_ORIGIN, ...(cookie ? { cookie } : {}) },
			body,
		},
		env,
	);
}

function formWith(...values: (File | string)[]) {
	const form = new FormData();
	for (const value of values) {
		form.append("file", value);
	}
	return form;
}

function postClose({ cookie, body }: { cookie?: string; body: unknown }) {
	return app.request(
		"/api/admin/days/close",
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

describe("POST /api/admin/days/import（テスト用 DB）", () => {
	const testUsers = useTestUsers();
	const { insertDay, insertUser, insertReservation, signInWithProfile } =
		testData(testUsers);
	let currentTimeSpy: Mock<typeof clock.currentTime>;
	let createGeminiClientSpy: Mock<typeof gemini.createGeminiClient>;
	// 偽物の Gemini が受け取ったもの
	let clientOptions: Parameters<typeof gemini.createGeminiClient>[0][];
	let readInputs: Parameters<gemini.GeminiClient["generateJsonFromFile"]>[0][];
	// 偽物の Gemini の答え。GeminiError なら投げる
	let answer: unknown;

	beforeEach(async () => {
		currentTimeSpy = spyOn(clock, "currentTime").mockReturnValue(NOW);
		clientOptions = [];
		readInputs = [];
		answer = { fiscalYear: 2050, fridays: [] };
		createGeminiClientSpy = spyOn(
			gemini,
			"createGeminiClient",
		).mockImplementation((options) => {
			clientOptions.push(options);
			return {
				async generateJsonFromFile(input) {
					readInputs.push(input);
					if (answer instanceof GeminiError) {
						throw answer;
					}
					return answer;
				},
			};
		});
		await deleteSeminarDaysBetween(testUsers.db(), TEST_RANGE);
	});

	afterEach(() => {
		currentTimeSpy.mockRestore();
		createGeminiClientSpy.mockRestore();
	});

	describe("権限", () => {
		test("未ログインなら 401 を返し、Gemini に送らない", async () => {
			const res = await postImport({});

			expect(res.status).toBe(401);
			expect(readInputs).toEqual([]);
		});

		test.each(["student", "teacher"] as const)(
			"%s なら 403 を返し、Gemini に送らない",
			async (role) => {
				const { cookie } = await signInWithProfile(role);

				const res = await postImport({ cookie });

				expect(res.status).toBe(403);
				expect(await res.json()).toMatchObject({
					error: { code: "FORBIDDEN" },
				});
				expect(readInputs).toEqual([]);
			},
		);
	});

	describe("ファイルの検証", () => {
		test.each([
			["ファイルが無い", formWith()],
			["file が文字", formWith("calendar")],
			["ファイルが2つ", formWith(pngFile(), pngFile())],
			[
				"10MB を1バイト超える",
				formWith(
					fileOf(PNG_HEADER, "image/png", "calendar.png", MAX_BYTES + 1),
				),
			],
			[
				"本文がフォームの上限（10MB + 64KB）を超える",
				formWith(
					fileOf(
						PNG_HEADER,
						"image/png",
						"calendar.png",
						MAX_BYTES + 128 * 1024,
					),
				),
			],
			["GIF", formWith(fileOf(GIF_HEADER, "image/gif", "calendar.gif"))],
			[
				"形式は PDF だが、中身が PDF でない",
				formWith(fileOf(PNG_HEADER, "application/pdf", "calendar.pdf")),
			],
			[
				"形式は PNG だが、中身が JPEG",
				formWith(fileOf(JPEG_HEADER, "image/png", "calendar.png")),
			],
		])("%s なら 400 を返し、Gemini に送らない", async (_, form) => {
			const { cookie } = await signInWithProfile("admin");

			const res = await postImport({ cookie, form });

			expect(res.status).toBe(400);
			expect(await res.json()).toMatchObject({
				error: { code: "VALIDATION_ERROR" },
			});
			expect(readInputs).toEqual([]);
		});

		test.each([
			["PDF", PDF_HEADER, "application/pdf", "calendar.pdf"],
			["JPEG", JPEG_HEADER, "image/jpeg", "calendar.jpg"],
			["PNG", PNG_HEADER, "image/png", "calendar.png"],
		])(
			"%s は受け付け、その形式で Gemini に渡す",
			async (_, header, type, name) => {
				const { cookie } = await signInWithProfile("admin");

				const res = await postImport({
					cookie,
					form: formWith(fileOf(header, type, name)),
				});

				expect(res.status).toBe(200);
				expect(readInputs.map((input) => input.mimeType)).toEqual([type]);
			},
		);

		test("ちょうど 10MB のファイルは受け付ける", async () => {
			const { cookie } = await signInWithProfile("admin");

			const res = await postImport({
				cookie,
				form: formWith(
					fileOf(PNG_HEADER, "image/png", "calendar.png", MAX_BYTES),
				),
			});

			expect(res.status).toBe(200);
			expect(readInputs[0]?.bytes.byteLength).toBe(MAX_BYTES);
		});
	});

	describe("Gemini の設定と失敗", () => {
		test.each([
			["無い", testEnv()],
			["空の文字", { ...testEnv(), GEMINI_API_KEY: "" }],
		])(
			"GEMINI_API_KEY が%sなら 503 ACADEMIC_CALENDAR_NOT_CONFIGURED を返し、Gemini に送らない",
			async (_, env) => {
				const { cookie } = await signInWithProfile("admin");

				const res = await postImport({ cookie, env });

				expect(res.status).toBe(503);
				expect(await res.json()).toMatchObject({
					error: { code: "ACADEMIC_CALENDAR_NOT_CONFIGURED" },
				});
				expect(readInputs).toEqual([]);
			},
		);

		test("Gemini には GEMINI_API_KEY と GEMINI_MODEL を渡す", async () => {
			const { cookie } = await signInWithProfile("admin");

			await postImport({ cookie });

			expect(clientOptions).toMatchObject([
				{ apiKey: "test-key", model: testEnv().GEMINI_MODEL },
			]);
		});

		test.each([
			["notConfigured", 503, "ACADEMIC_CALENDAR_NOT_CONFIGURED"],
			["rateLimited", 429, "ACADEMIC_CALENDAR_RATE_LIMITED"],
			["unreadable", 400, "ACADEMIC_CALENDAR_UNREADABLE"],
			["failed", 502, "ACADEMIC_CALENDAR_READ_FAILED"],
		] as const)(
			"Gemini の失敗が %s なら %d %s を返す",
			async (kind, status, code) => {
				const { cookie } = await signInWithProfile("admin");
				answer = new GeminiError(kind, 0);

				const res = await postImport({ cookie });

				expect(res.status).toBe(status);
				expect(await res.json()).toMatchObject({ error: { code } });
			},
		);

		test("答えの形が崩れていたら 400 ACADEMIC_CALENDAR_UNREADABLE を返す", async () => {
			const { cookie } = await signInWithProfile("admin");
			answer = { fiscalYear: 2050 };

			const res = await postImport({ cookie });

			expect(res.status).toBe(400);
			expect(await res.json()).toMatchObject({
				error: { code: "ACADEMIC_CALENDAR_UNREADABLE" },
			});
		});

		test("年度が読めなければ 400 ACADEMIC_CALENDAR_FISCAL_YEAR_UNREADABLE を返す", async () => {
			const { cookie } = await signInWithProfile("admin");
			answer = { fiscalYear: null, fridays: [] };

			const res = await postImport({ cookie });

			expect(res.status).toBe(400);
			expect(await res.json()).toMatchObject({
				error: { code: "ACADEMIC_CALENDAR_FISCAL_YEAR_UNREADABLE" },
			});
		});
	});

	describe("候補", () => {
		test("読み取った年度と、候補（日付・理由・種類・今の理由・予約の件数）を返し、開催日は変えない", async () => {
			const { cookie } = await signInWithProfile("admin");
			await insertDay("2050-11-18", {
				status: "closed",
				closedReason: "黎明祭準備",
			});
			await insertDay("2050-11-25", {
				status: "closed",
				closedReason: "大学祭",
			});
			const openSlotIds = await insertDay("2050-12-02", {
				kinds: ["presentation"],
			});
			const userId = await insertUser("Shibata", "B3");
			await insertReservation(idAt(openSlotIds, 0), userId);
			answer = {
				fiscalYear: 2050,
				fridays: [
					{ date: PAST_DAY, hasClassWeekMark: false, events: ["補講日"] },
					{
						date: "2050-11-18",
						hasClassWeekMark: false,
						events: ["黎明祭準備"],
					},
					{
						date: "2050-11-25",
						hasClassWeekMark: false,
						events: ["黎明祭準備"],
					},
					{ date: "2050-12-02", hasClassWeekMark: false, events: [] },
					{ date: "2050-12-09", hasClassWeekMark: true, events: [] },
				],
			};

			const res = await postImport({ cookie });

			expect(res.status).toBe(200);
			expect(await res.json()).toEqual({
				fiscalYear: 2050,
				candidates: [
					{
						date: "2050-11-18",
						reason: "黎明祭準備",
						kind: "closedSameReason",
						currentReason: "黎明祭準備",
						reservationCount: 0,
					},
					{
						date: "2050-11-25",
						reason: "黎明祭準備",
						kind: "closedDifferentReason",
						currentReason: "大学祭",
						reservationCount: 0,
					},
					{
						date: "2050-12-02",
						reason: "授業期間外",
						kind: "notClosed",
						currentReason: null,
						reservationCount: 1,
					},
				],
			});
			const [openDay] = await testUsers
				.db()
				.select({ status: seminarDays.status })
				.from(seminarDays)
				.where(eq(seminarDays.date, "2050-12-02"));
			expect(openDay).toEqual({ status: "open" });
		});

		test("候補が0件なら 200 で空の配列を返す", async () => {
			const { cookie } = await signInWithProfile("admin");
			answer = {
				fiscalYear: 2050,
				fridays: [{ date: "2050-12-09", hasClassWeekMark: true, events: [] }],
			};

			const res = await postImport({ cookie });

			expect(res.status).toBe(200);
			expect(await res.json()).toEqual({ fiscalYear: 2050, candidates: [] });
		});
	});
});

describe("POST /api/admin/days/close（テスト用 DB）", () => {
	const testUsers = useTestUsers();
	const { insertDay, insertUser, insertReservation, signInWithProfile } =
		testData(testUsers);
	let currentTimeSpy: Mock<typeof clock.currentTime>;

	beforeEach(async () => {
		currentTimeSpy = spyOn(clock, "currentTime").mockReturnValue(NOW);
		await deleteSeminarDaysBetween(testUsers.db(), TEST_RANGE);
	});

	afterEach(() => {
		currentTimeSpy.mockRestore();
	});

	async function findDay(date: string) {
		const [day] = await testUsers
			.db()
			.select({
				status: seminarDays.status,
				closedReason: seminarDays.closedReason,
			})
			.from(seminarDays)
			.where(eq(seminarDays.date, date));
		return day;
	}

	const ONE_DAY = { days: [{ date: "2050-11-18", closedReason: null }] };

	describe("権限", () => {
		test("未ログインなら 401 を返す", async () => {
			const res = await postClose({ body: ONE_DAY });

			expect(res.status).toBe(401);
		});

		test.each(["student", "teacher"] as const)(
			"%s なら 403 を返し、開催日を作らない",
			async (role) => {
				const { cookie } = await signInWithProfile(role);

				const res = await postClose({ cookie, body: ONE_DAY });

				expect(res.status).toBe(403);
				expect(await findDay("2050-11-18")).toBeUndefined();
			},
		);
	});

	describe("入力の検証", () => {
		// 2050-11-18 から毎週の金曜を count 日分
		function fridays(count: number) {
			return Array.from({ length: count }, (_, week) => ({
				date: new Date(Date.UTC(2050, 10, 18 + week * 7))
					.toISOString()
					.slice(0, 10),
				closedReason: null,
			}));
		}

		test.each([
			["0日", { days: [] }],
			["61日", { days: fridays(61) }],
			[
				"同じ日付が2回",
				{
					days: [
						{ date: "2050-11-18", closedReason: "補講日" },
						{ date: "2050-11-18", closedReason: null },
					],
				},
			],
			["金曜以外", { days: [{ date: "2050-11-17", closedReason: null }] }],
			["実在しない日", { days: [{ date: "2050-02-30", closedReason: null }] }],
			[
				"理由が101文字",
				{ days: [{ date: "2050-11-18", closedReason: "あ".repeat(101) }] },
			],
			[
				"理由に改行がある",
				{ days: [{ date: "2050-11-18", closedReason: "黎明祭\n準備" }] },
			],
			["closedReason のキーが無い", { days: [{ date: "2050-11-18" }] }],
			["days の外に余計なキーがある", { ...ONE_DAY, force: true }],
			[
				"日の中に余計なキーがある",
				{
					days: [{ date: "2050-11-18", closedReason: null, status: "closed" }],
				},
			],
		])("%s なら 400 を返し、開催日を作らない", async (_, body) => {
			const { cookie } = await signInWithProfile("admin");

			const res = await postClose({ cookie, body });

			expect(res.status).toBe(400);
			expect(await res.json()).toMatchObject({
				error: { code: "VALIDATION_ERROR" },
			});
			expect(await findDay("2050-11-18")).toBeUndefined();
		});
	});

	test("今日より前の日が含まれると 409 SEMINAR_DAY_PAST で error.dates に今日より前の日を返し、どの日も変えない", async () => {
		const { cookie } = await signInWithProfile("admin");

		const res = await postClose({
			cookie,
			body: {
				days: [
					{ date: "2050-11-18", closedReason: "補講日" },
					{ date: PAST_DAY, closedReason: null },
				],
			},
		});

		expect(res.status).toBe(409);
		expect(await res.json()).toEqual({
			error: {
				code: "SEMINAR_DAY_PAST",
				message: expect.any(String),
				dates: [PAST_DAY],
			},
		});
		expect(await findDay("2050-11-18")).toBeUndefined();
	});

	test("休止にすると 200 で、休止にした日数・理由を変えた日数・消した予約の件数を返す", async () => {
		const { cookie } = await signInWithProfile("admin");
		const openSlotIds = await insertDay("2050-11-18", {
			kinds: ["presentation"],
		});
		await insertDay("2050-11-25", { status: "closed", closedReason: "大学祭" });
		const userId = await insertUser("Shibata", "B3");
		await insertReservation(idAt(openSlotIds, 0), userId);

		const res = await postClose({
			cookie,
			body: {
				days: [
					{ date: "2050-11-18", closedReason: "補講日" },
					{ date: "2050-11-25", closedReason: "黎明祭準備" },
					{ date: "2050-12-02", closedReason: null },
				],
			},
		});

		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({
			closedDayCount: 2,
			reasonChangedDayCount: 1,
			deletedReservationCount: 1,
		});
		expect(await findDay("2050-11-18")).toEqual({
			status: "closed",
			closedReason: "補講日",
		});
		expect(await findDay("2050-11-25")).toEqual({
			status: "closed",
			closedReason: "黎明祭準備",
		});
		expect(await findDay("2050-12-02")).toEqual({
			status: "closed",
			closedReason: null,
		});
	});
});
