import { describe, expect, test } from "bun:test";
import { earliestDefaultDisplayStart } from "../../src/shared/announcement";

describe("earliestDefaultDisplayStart", () => {
	test("連絡の日付の7日前（前の週の金曜）を返す", () => {
		expect(earliestDefaultDisplayStart("2032-03-12")).toBe("2032-03-05");
	});

	test("月をまたぐ", () => {
		expect(earliestDefaultDisplayStart("2032-04-02")).toBe("2032-03-26");
	});
});
