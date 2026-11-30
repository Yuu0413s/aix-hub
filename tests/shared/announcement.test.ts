import { describe, expect, test } from "bun:test";
import {
	announcementFormDate,
	announcementInitialMonth,
	announcementInputProblem,
	announcementSelectableMonths,
	clampAnnouncementMonth,
	earliestDefaultDisplayStart,
	isSelectableAnnouncementDate,
} from "../../src/shared/announcement";

describe("earliestDefaultDisplayStart", () => {
	test("連絡の日付の7日前（前の週の金曜）を返す", () => {
		expect(earliestDefaultDisplayStart("2032-03-12")).toBe("2032-03-05");
	});

	test("月をまたぐ", () => {
		expect(earliestDefaultDisplayStart("2032-04-02")).toBe("2032-03-26");
	});
});

describe("announcementInputProblem", () => {
	// 今日は木曜。連絡の日付（金曜）の7日前は 3/14 で、今日の翌日
	const TODAY = "2036-03-13";
	const DATE = "2036-03-21";

	function problemOf(overrides: {
		date?: string;
		body?: string;
		displayFrom?: string;
		displayUntil?: string;
	}) {
		return announcementInputProblem({
			date: DATE,
			body: "連絡",
			displayFrom: "",
			displayUntil: "",
			today: TODAY,
			...overrides,
		});
	}

	test("開始日・終了日が空なら止めない", () => {
		expect(problemOf({})).toBeNull();
	});

	test("日付が空なら止める", () => {
		expect(problemOf({ date: "" })).toBe("日付を選んでください");
	});

	test("本文が空白だけなら止める", () => {
		expect(problemOf({ body: " \n " })).toBe("本文を入力してください");
	});

	test("本文が 1001 文字なら止め、1000 文字なら止めない", () => {
		expect(problemOf({ body: "あ".repeat(1001) })).toBe(
			"本文は1000文字以内で入力してください",
		);
		expect(problemOf({ body: "あ".repeat(1000) })).toBeNull();
	});

	test("開始日が終了日より後なら止める", () => {
		expect(
			problemOf({ displayFrom: "2036-03-16", displayUntil: "2036-03-15" }),
		).toBe(
			"表示開始日は、表示終了日（空なら連絡の日付）と同じ日かそれより前にしてください",
		);
	});

	describe("開始日が空のとき（API は作成日と7日前の遅いほうから表示する）", () => {
		test("終了日が7日前（3/14）より前なら、今日以降でも止める", () => {
			expect(problemOf({ displayUntil: TODAY })).toBe(
				"表示終了日を連絡の日付の7日前以降にするか、表示開始日を入れてください",
			);
		});

		test("終了日が7日前の当日なら止めない", () => {
			expect(problemOf({ displayUntil: "2036-03-14" })).toBeNull();
		});

		test("終了日が7日前以降でも、今日より前なら止める", () => {
			// 7日前は 3/7。終了日 3/12 はそれ以降だが、今日（3/13）より前
			expect(
				problemOf({
					date: "2036-03-14",
					displayUntil: "2036-03-12",
				}),
			).toBe(
				"この期間では、これから表示される日がありません。表示終了日（空なら連絡の日付）を今日以降にしてください",
			);
		});
	});

	test("開始日を入れたときは、7日前の条件を当てない", () => {
		expect(
			problemOf({ displayFrom: "2036-03-10", displayUntil: TODAY }),
		).toBeNull();
	});

	test("開始日を入れても、終了日が今日より前なら止める", () => {
		expect(
			problemOf({ displayFrom: "2036-03-10", displayUntil: "2036-03-12" }),
		).toBe(
			"この期間では、これから表示される日がありません。表示終了日（空なら連絡の日付）を今日以降にしてください",
		);
	});

	test("終了日が空なら連絡の日付まで表示するため、過去の日付なら止める", () => {
		expect(problemOf({ date: "2036-03-07" })).toBe(
			"この期間では、これから表示される日がありません。表示終了日（空なら連絡の日付）を今日以降にしてください",
		);
	});
});

describe("isSelectableAnnouncementDate", () => {
	const TODAY = "2036-03-13"; // 木曜

	test("今日以降の金曜は押せる", () => {
		expect(isSelectableAnnouncementDate("2036-03-14", TODAY)).toBe(true);
		expect(isSelectableAnnouncementDate("2037-03-27", TODAY)).toBe(true);
	});

	test("今日が金曜なら今日も押せる", () => {
		expect(isSelectableAnnouncementDate("2036-03-14", "2036-03-14")).toBe(true);
	});

	test("過去の金曜と、金曜以外は押せない", () => {
		expect(isSelectableAnnouncementDate("2036-03-07", TODAY)).toBe(false);
		expect(isSelectableAnnouncementDate("2036-03-15", TODAY)).toBe(false);
	});

	test("API が受け付けない 2100 年の金曜は押せない", () => {
		expect(isSelectableAnnouncementDate("2100-01-01", "2099-12-26")).toBe(
			false,
		);
	});
});

describe("announcementSelectableMonths", () => {
	test("今月に押せる金曜が残っていれば、今月から13か月目まで", () => {
		// 2036-03-13（木）。翌日が金曜
		expect(announcementSelectableMonths("2036-03-13")).toEqual({
			first: "2036-03",
			last: "2037-03",
		});
	});

	test("今日が月の最後の金曜なら、今月から始める", () => {
		// 2026-11-27 は11月最後の金曜
		expect(announcementSelectableMonths("2026-11-27")).toEqual({
			first: "2026-11",
			last: "2027-11",
		});
	});

	test("月の最後の金曜の翌日からは、来月から始める（最後の月は今月から数える）", () => {
		expect(announcementSelectableMonths("2026-11-28")).toEqual({
			first: "2026-12",
			last: "2027-11",
		});
		expect(announcementSelectableMonths("2026-11-30")).toEqual({
			first: "2026-12",
			last: "2027-11",
		});
	});

	test("年をまたぐ", () => {
		// 2026-12-26（土）。12月最後の金曜（12/25）の翌日
		expect(announcementSelectableMonths("2026-12-26")).toEqual({
			first: "2027-01",
			last: "2027-12",
		});
	});

	test("最後の月は 2099年12月で止める", () => {
		expect(announcementSelectableMonths("2099-03-02")).toEqual({
			first: "2099-03",
			last: "2099-12",
		});
	});

	test("2099年12月の最後の金曜（12/25）を過ぎると、押せる日が無いため null", () => {
		expect(announcementSelectableMonths("2099-12-25")).toEqual({
			first: "2099-12",
			last: "2099-12",
		});
		expect(announcementSelectableMonths("2099-12-26")).toBeNull();
	});
});

describe("announcementInitialMonth と clampAnnouncementMonth", () => {
	const months = { first: "2026-12", last: "2027-11" };

	test("選んでいる日が範囲の月なら、その月", () => {
		expect(announcementInitialMonth("2027-01-29", months)).toBe("2027-01");
	});

	test("未選択や、範囲の外（編集中の過去の日など）なら最初の月", () => {
		expect(announcementInitialMonth("", months)).toBe("2026-12");
		expect(announcementInitialMonth("2026-10-02", months)).toBe("2026-12");
		expect(announcementInitialMonth("2027-12-03", months)).toBe("2026-12");
	});

	test("開いたまま日をまたいで範囲が変わったら、範囲に収める", () => {
		// 2026-11-27（金）に11月を開いたまま、11/28 になった
		expect(clampAnnouncementMonth("2026-11", months)).toBe("2026-12");
		expect(clampAnnouncementMonth("2027-12", months)).toBe("2027-11");
		expect(clampAnnouncementMonth("2027-03", months)).toBe("2027-03");
	});
});

describe("announcementFormDate", () => {
	const TODAY = "2036-03-13"; // 木曜

	test("未選択なら空", () => {
		expect(
			announcementFormDate({
				selectedDate: "",
				originalDate: null,
				today: TODAY,
			}),
		).toBe("");
	});

	test("新しく書くとき、押せる日ならその日", () => {
		expect(
			announcementFormDate({
				selectedDate: "2036-03-14",
				originalDate: null,
				today: TODAY,
			}),
		).toBe("2036-03-14");
	});

	test("新しく書くとき、選んだあとに日をまたいで過ぎた日は、選んでいないことにする", () => {
		expect(
			announcementFormDate({
				selectedDate: "2036-03-14",
				originalDate: null,
				today: "2036-03-15",
			}),
		).toBe("");
	});

	test("編集中の連絡の元の日付は、過去でもそのまま", () => {
		expect(
			announcementFormDate({
				selectedDate: "2036-02-01",
				originalDate: "2036-02-01",
				today: TODAY,
			}),
		).toBe("2036-02-01");
	});

	test("編集中に別の日を選んだら、その日が押せる日かで決める", () => {
		expect(
			announcementFormDate({
				selectedDate: "2036-03-21",
				originalDate: "2036-02-01",
				today: TODAY,
			}),
		).toBe("2036-03-21");
		expect(
			announcementFormDate({
				selectedDate: "2036-03-21",
				originalDate: "2036-02-01",
				today: "2036-03-22",
			}),
		).toBe("");
	});
});
