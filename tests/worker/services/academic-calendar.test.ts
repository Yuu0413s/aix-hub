import { beforeEach, describe, expect, test } from "bun:test";
import {
	type GeminiClient,
	GeminiError,
	type GeminiErrorKind,
} from "../../../src/worker/gemini";
import {
	ACADEMIC_CALENDAR_PROMPT,
	ACADEMIC_CALENDAR_RESPONSE_JSON_SCHEMA,
	type AcademicCalendarReading,
	buildClosureCandidates,
	listClosureCandidates,
	readAcademicCalendar,
} from "../../../src/worker/services/academic-calendar";
import { useTestUsers } from "../../helpers/sign-in";
import { idAt, testData } from "../../helpers/test-data";
import { deleteSeminarDaysBetween } from "../../helpers/test-db";

// 2049年度（2049-04-01〜2050-03-31）を使う。ほかのテストファイルが使っていない年度にする（testing.md）。
// 2049-04-01 は木曜で、年度の最初の金曜は 04-02、最後の金曜は 2050-03-25。
// 2049-03-26 と 2050-04-01 は年度の外の金曜
const FISCAL_YEAR = 2049;
const FISCAL_YEAR_RANGE = ["2049-04-01", "2050-03-31"] as const;
// 年度の初日（木曜）の 0:00。年度内のどの金曜も今日以降になる
const FISCAL_YEAR_START = new Date("2049-04-01T00:00:00+09:00");

function friday(
	date: string,
	events: string[] = [],
	hasClassWeekMark = false,
): AcademicCalendarReading["fridays"][number] {
	return { date, hasClassWeekMark, events };
}

function reading(
	fridays: AcademicCalendarReading["fridays"],
	fiscalYear: number | null = FISCAL_YEAR,
): AcademicCalendarReading {
	return { fiscalYear, fridays };
}

describe("readAcademicCalendar", () => {
	const file = {
		bytes: new Uint8Array([1, 2, 3]).buffer,
		mimeType: "image/png",
	};

	// 受け取った値を残し、answer を答えとして返す（answer が GeminiError なら投げる）偽物
	function fakeClient(answer: unknown) {
		const inputs: Parameters<GeminiClient["generateJsonFromFile"]>[0][] = [];
		const client: GeminiClient = {
			async generateJsonFromFile(input) {
				inputs.push(input);
				if (answer instanceof GeminiError) {
					throw answer;
				}
				return answer;
			},
		};
		return { client, inputs };
	}

	test("答えの形が正しければ、読み取った年度と金曜を返す", async () => {
		const answer = {
			fiscalYear: 2049,
			fridays: [friday("2049-04-02", ["入学式"], false)],
		};
		const { client } = fakeClient(answer);

		expect(await readAcademicCalendar(client, file)).toEqual({
			ok: true,
			reading: answer,
		});
	});

	test("年度が null の答えも、形としては受け付ける", async () => {
		const { client } = fakeClient({ fiscalYear: null, fridays: [] });

		expect(await readAcademicCalendar(client, file)).toEqual({
			ok: true,
			reading: { fiscalYear: null, fridays: [] },
		});
	});

	test("Gemini には、ファイルのバイト列・形式・固定の指示文・答えの形だけを渡す", async () => {
		const { client, inputs } = fakeClient({ fiscalYear: 2049, fridays: [] });

		await readAcademicCalendar(client, file);

		expect(inputs).toEqual([
			{
				bytes: file.bytes,
				mimeType: file.mimeType,
				prompt: ACADEMIC_CALENDAR_PROMPT,
				responseJsonSchema: ACADEMIC_CALENDAR_RESPONSE_JSON_SCHEMA,
			},
		]);
	});

	test.each([
		["fridays が無い", { fiscalYear: 2049 }],
		["fiscalYear が無い", { fridays: [] }],
		["fiscalYear が小数", { fiscalYear: 2049.5, fridays: [] }],
		["fiscalYear が文字", { fiscalYear: "2049", fridays: [] }],
		[
			"events が文字の配列でない",
			{
				fiscalYear: 2049,
				fridays: [
					{ date: "2049-04-02", hasClassWeekMark: false, events: "入学式" },
				],
			},
		],
		[
			"hasClassWeekMark が真偽値でない",
			{
				fiscalYear: 2049,
				fridays: [
					{ date: "2049-04-02", hasClassWeekMark: "false", events: [] },
				],
			},
		],
		[
			"date が文字でない",
			{
				fiscalYear: 2049,
				fridays: [{ date: 20490402, hasClassWeekMark: false, events: [] }],
			},
		],
		["答えが配列", []],
	])("答えの形が違う（%s）なら UNREADABLE", async (_, answer) => {
		const { client } = fakeClient(answer);

		expect(await readAcademicCalendar(client, file)).toEqual({
			ok: false,
			reason: "UNREADABLE",
		});
	});

	test.each([
		["notConfigured", "NOT_CONFIGURED"],
		["rateLimited", "RATE_LIMITED"],
		["unreadable", "UNREADABLE"],
		["failed", "READ_FAILED"],
	] as const)(
		"Gemini の失敗が %s なら %s を返す",
		async (kind: GeminiErrorKind, reason) => {
			const { client } = fakeClient(new GeminiError(kind, 0));

			expect(await readAcademicCalendar(client, file)).toEqual({
				ok: false,
				reason,
			});
		},
	);
});

describe("buildClosureCandidates", () => {
	function build(
		fridays: AcademicCalendarReading["fridays"],
		now = FISCAL_YEAR_START,
	) {
		return buildClosureCandidates(reading(fridays), now);
	}

	describe("年度", () => {
		test.each([null, 1999, 2099])(
			"年度が %p なら FISCAL_YEAR_UNREADABLE",
			(fiscalYear) => {
				expect(
					buildClosureCandidates(
						reading([friday("2049-04-02")], fiscalYear),
						FISCAL_YEAR_START,
					),
				).toEqual({ ok: false, reason: "FISCAL_YEAR_UNREADABLE" });
			},
		);

		test.each([2000, 2098])("年度が %d なら読める", (fiscalYear) => {
			expect(
				buildClosureCandidates(reading([], fiscalYear), FISCAL_YEAR_START),
			).toEqual({ ok: true, fiscalYear, candidates: [] });
		});

		test("読み取った年度を返す", () => {
			expect(build([])).toMatchObject({ ok: true, fiscalYear: FISCAL_YEAR });
		});
	});

	describe("候補の絞り込み", () => {
		test("授業週の印が無い金曜だけを候補にする", () => {
			expect(
				build([
					friday("2049-04-02", ["入学式"], false),
					friday("2049-04-09", [], true),
					friday("2049-04-16", ["補講日"], false),
				]),
			).toEqual({
				ok: true,
				fiscalYear: FISCAL_YEAR,
				candidates: [
					{ date: "2049-04-02", reason: "入学式" },
					{ date: "2049-04-16", reason: "補講日" },
				],
			});
		});

		test("年度の外（4/1 より前・3/31 より後）の金曜を除き、年度の最初と最後の金曜は残す", () => {
			expect(
				build([
					friday("2049-03-26"),
					friday("2049-04-02"),
					friday("2050-03-25"),
					friday("2050-04-01"),
				]),
			).toMatchObject({
				candidates: [{ date: "2049-04-02" }, { date: "2050-03-25" }],
			});
		});

		test("日本時間の金曜 23:59 なら、その金曜を含み、前の金曜を除く", () => {
			expect(
				build(
					[friday("2049-04-09"), friday("2049-04-16"), friday("2049-04-23")],
					new Date("2049-04-16T23:59:00+09:00"),
				),
			).toMatchObject({
				candidates: [{ date: "2049-04-16" }, { date: "2049-04-23" }],
			});
		});

		test("日本時間の土曜 0:00 を過ぎたら（UTC ではまだ金曜でも）、その金曜を除く", () => {
			expect(
				build(
					[friday("2049-04-16"), friday("2049-04-23")],
					new Date("2049-04-17T00:00:30+09:00"),
				),
			).toMatchObject({ candidates: [{ date: "2049-04-23" }] });
		});

		test("実在しない日・金曜でない日・日付の形でない文字を除く", () => {
			expect(
				build([
					// 2050-02-30 は実在しない日。2049-04-03 は土曜
					friday("2050-02-30"),
					friday("2049-04-03"),
					friday("4月9日"),
					friday("2049-04-16 "),
					friday("2049-04-23"),
				]),
			).toMatchObject({ candidates: [{ date: "2049-04-23" }] });
		});

		test("同じ日付が2回あり、片方に授業週の印があれば候補にしない", () => {
			expect(
				build([
					friday("2049-04-02", ["入学式"], false),
					friday("2049-04-02", [], true),
					friday("2049-04-09", [], true),
					friday("2049-04-09", ["補講日"], false),
				]),
			).toEqual({ ok: true, fiscalYear: FISCAL_YEAR, candidates: [] });
		});

		test("同じ日付が2回あり、どちらにも印が無ければ1つにまとめ、行事名を出てきた順に重複を除いて合わせる", () => {
			expect(
				build([
					friday("2050-01-07", ["元日"]),
					friday("2050-01-07", ["元日", "冬期一斉休業"]),
				]),
			).toEqual({
				ok: true,
				fiscalYear: FISCAL_YEAR,
				candidates: [{ date: "2050-01-07", reason: "元日・冬期一斉休業" }],
			});
		});

		test("候補を日付の順に並べる", () => {
			expect(
				build([
					friday("2049-05-07"),
					friday("2049-04-02"),
					friday("2049-04-23"),
				]),
			).toMatchObject({
				candidates: [
					{ date: "2049-04-02" },
					{ date: "2049-04-23" },
					{ date: "2049-05-07" },
				],
			});
		});

		test("候補が0件でも失敗にせず、空の配列を返す", () => {
			expect(build([friday("2049-04-02", [], true)])).toEqual({
				ok: true,
				fiscalYear: FISCAL_YEAR,
				candidates: [],
			});
		});
	});

	describe("理由", () => {
		function reasonOf(events: string[]) {
			const built = build([friday("2049-04-02", events)]);
			if (!built.ok) {
				throw new Error("候補を組み立てられませんでした");
			}
			return built.candidates[0]?.reason;
		}

		test("行事名が1つなら、そのまま理由にする", () => {
			expect(reasonOf(["黎明祭準備"])).toBe("黎明祭準備");
		});

		test("行事名が2つなら「・」でつなぐ", () => {
			expect(reasonOf(["元日", "冬期一斉休業"])).toBe("元日・冬期一斉休業");
		});

		test("行事名が無ければ「授業期間外」にする", () => {
			expect(reasonOf([])).toBe("授業期間外");
		});

		test("同じ金曜の中で重なった行事名は1つにする", () => {
			expect(reasonOf(["元日", "元日"])).toBe("元日");
		});

		test("改行・ゼロ幅スペースは空白にし、続く空白を1つにまとめ、前後の空白を取る", () => {
			expect(reasonOf([" 冬期\n\n一斉休業 ", "元日​"])).toBe(
				"冬期 一斉休業・元日",
			);
		});

		test("空白だけの行事名は捨て、残りが無ければ「授業期間外」にする", () => {
			expect(reasonOf(["  ", "　", "\n"])).toBe("授業期間外");
		});

		test("100文字を超えた分を切る（絵文字は1文字として数える）", () => {
			const reason = reasonOf([`${"あ".repeat(99)}😀い`]);

			expect(reason).toBe(`${"あ".repeat(99)}😀`);
		});

		test("つないだ結果が100文字を超えたら、つないだあとで切る", () => {
			const reason = reasonOf(["あ".repeat(60), "い".repeat(60)]);

			expect(reason).toBe(`${"あ".repeat(60)}・${"い".repeat(39)}`);
		});

		test("切ったあとの末尾の空白を取る", () => {
			const reason = reasonOf([`${"あ".repeat(99)} い`]);

			expect(reason).toBe("あ".repeat(99));
		});
	});
});

describe("listClosureCandidates（テスト用 DB）", () => {
	const testUsers = useTestUsers();
	const { insertDay, insertUser, insertReservation } = testData(testUsers);

	// TODAY の 13:05。13:00 の枠は開始済み、13:10 の枠は開始前
	const TODAY = "2049-04-16";
	const NOW = new Date("2049-04-16T13:05:00+09:00");

	beforeEach(async () => {
		await deleteSeminarDaysBetween(testUsers.db(), FISCAL_YEAR_RANGE);
	});

	test("行の無い日と open の日は notClosed で、今の理由は null", async () => {
		await insertDay("2049-04-30");

		expect(
			await listClosureCandidates(
				testUsers.db(),
				[
					{ date: "2049-04-23", reason: "授業期間外" },
					{ date: "2049-04-30", reason: "補講日" },
				],
				NOW,
			),
		).toEqual([
			{
				date: "2049-04-23",
				reason: "授業期間外",
				kind: "notClosed",
				currentReason: null,
				reservationCount: 0,
			},
			{
				date: "2049-04-30",
				reason: "補講日",
				kind: "notClosed",
				currentReason: null,
				reservationCount: 0,
			},
		]);
	});

	test("closed で理由が学年暦と同じ日は closedSameReason", async () => {
		await insertDay("2049-04-23", {
			status: "closed",
			closedReason: "黎明祭準備",
		});

		expect(
			await listClosureCandidates(
				testUsers.db(),
				[{ date: "2049-04-23", reason: "黎明祭準備" }],
				NOW,
			),
		).toEqual([
			{
				date: "2049-04-23",
				reason: "黎明祭準備",
				kind: "closedSameReason",
				currentReason: "黎明祭準備",
				reservationCount: 0,
			},
		]);
	});

	test.each([
		["違う理由", "先生出張のため休講"],
		["理由なし（null）", null],
	])(
		"closed で%sの日は closedDifferentReason で、今の理由を返す",
		async (_, closedReason) => {
			await insertDay("2049-04-23", { status: "closed", closedReason });

			expect(
				await listClosureCandidates(
					testUsers.db(),
					[{ date: "2049-04-23", reason: "黎明祭準備" }],
					NOW,
				),
			).toEqual([
				{
					date: "2049-04-23",
					reason: "黎明祭準備",
					kind: "closedDifferentReason",
					currentReason: closedReason,
					reservationCount: 0,
				},
			]);
		},
	);

	test("予約の件数は、その日の開始前の枠の予約だけを数え、開始後の枠の予約とほかの日の予約は数えない", async () => {
		const todaySlotIds = await insertDay(TODAY, {
			kinds: ["presentation", "presentation", "presentation"],
		});
		const otherSlotIds = await insertDay("2049-04-23", {
			kinds: ["presentation"],
		});
		const userId = await insertUser("Shibata", "B3");
		// 13:00（開始済み）・13:10（開始前）・13:20（開始前）の枠と、ほかの日の枠
		await insertReservation(idAt(todaySlotIds, 0), userId);
		await insertReservation(idAt(todaySlotIds, 1), userId);
		await insertReservation(idAt(todaySlotIds, 2), userId);
		await insertReservation(idAt(otherSlotIds, 0), userId);

		const candidates = await listClosureCandidates(
			testUsers.db(),
			[{ date: TODAY, reason: "補講日" }],
			NOW,
		);

		expect(candidates).toMatchObject([{ date: TODAY, reservationCount: 2 }]);
	});
});
