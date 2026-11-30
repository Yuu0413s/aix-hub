import { describe, expect, test } from "bun:test";
import {
	announcementInputProblem,
	earliestDefaultDisplayStart,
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
