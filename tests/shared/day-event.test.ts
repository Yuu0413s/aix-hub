import { describe, expect, test } from "bun:test";
import {
	buildEventCells,
	closingEventsOfSlot,
	dayEventInputProblem,
	dayEventTimeOptions,
	isSlotOverlappingEvent,
} from "../../src/shared/day-event";

function slot(startTime: string, endTime: string) {
	return { startTime, endTime };
}

// 予定の時間帯だけを比べるテストで使う。枠用の slot と取り違えないよう、予定の側はこれで作る
function eventTime(startTime: string, endTime: string) {
	return { startTime, endTime };
}

// 予定は、どれがどのセルに入ったかを見分けられるよう名前を付ける
function event(name: string, startTime: string, endTime: string) {
	return { name, startTime, endTime };
}

describe("isSlotOverlappingEvent", () => {
	test("予定の時間帯が枠の途中から始まると重なる", () => {
		expect(
			isSlotOverlappingEvent(
				slot("13:30", "13:50"),
				eventTime("13:40", "14:10"),
			),
		).toBe(true);
	});

	test("予定の終了と枠の開始が接しているだけなら重ならない", () => {
		expect(
			isSlotOverlappingEvent(
				slot("13:50", "14:00"),
				eventTime("13:30", "13:50"),
			),
		).toBe(false);
	});

	test("枠の終了と予定の開始が接しているだけなら重ならない", () => {
		expect(
			isSlotOverlappingEvent(
				slot("13:10", "13:30"),
				eventTime("13:30", "13:50"),
			),
		).toBe(false);
	});

	test("予定が枠より前に終わると重ならない", () => {
		expect(
			isSlotOverlappingEvent(
				slot("14:00", "14:20"),
				eventTime("13:30", "13:50"),
			),
		).toBe(false);
	});

	test("予定が枠をすっぽり含むと重なる", () => {
		expect(
			isSlotOverlappingEvent(
				slot("13:30", "13:50"),
				eventTime("13:00", "15:00"),
			),
		).toBe(true);
	});
});

// 枠を閉じるかを持つ予定。どれが返ったかを見分けられるよう名前を付ける
function closingEvent(
	name: string,
	startTime: string,
	endTime: string,
	isClosingSlots = true,
) {
	return { name, startTime, endTime, isClosingSlots };
}

describe("closingEventsOfSlot", () => {
	test("枠に重なる閉じる予定だけを返し、重なっていても閉じない予定は返さない", () => {
		const closingEvents = closingEventsOfSlot(slot("13:30", "13:50"), [
			closingEvent("閉じる", "13:30", "14:00"),
			closingEvent("閉じない", "13:30", "14:00", false),
		]);

		expect(closingEvents.map(({ name }) => name)).toEqual(["閉じる"]);
	});

	test("境目が接しているだけの閉じる予定は返さない", () => {
		const closingEvents = closingEventsOfSlot(slot("13:30", "13:50"), [
			closingEvent("前", "13:00", "13:30"),
			closingEvent("後ろ", "13:50", "14:10"),
		]);

		expect(closingEvents).toEqual([]);
	});

	test("重なる閉じる予定が2つあれば、開始時刻の順に両方返す", () => {
		// 並び順を確かめるため、開始時刻の順ではなく渡す
		const closingEvents = closingEventsOfSlot(slot("13:30", "13:50"), [
			closingEvent("遅い", "13:40", "14:00"),
			closingEvent("早い", "13:00", "13:40"),
		]);

		expect(closingEvents.map(({ name }) => name)).toEqual(["早い", "遅い"]);
	});
});

describe("buildEventCells", () => {
	// 開始時刻の順に並んだ5つの枠（日別の表の行と同じ順）
	const SLOTS = [
		slot("13:10", "13:30"),
		slot("13:30", "13:50"),
		slot("13:50", "14:00"),
		slot("14:00", "14:20"),
		slot("14:20", "14:40"),
	];

	test("予定が無いと、すべての行が予定の無い1行のセルになり、枠の外の予定も無い", () => {
		expect(buildEventCells(SLOTS, [])).toEqual({
			cells: SLOTS.map(() => ({ rowSpan: 1, events: [] })),
			outsideEvents: [],
		});
	});

	test("3つの枠に重なる予定は、最初の枠の行に3行分のセルで入り、残り2行はまとめられる", () => {
		const meeting = event("会議", "13:30", "14:20");

		expect(buildEventCells(SLOTS, [meeting])).toEqual({
			cells: [
				{ rowSpan: 1, events: [] },
				{ rowSpan: 3, events: [meeting] },
				null,
				null,
				{ rowSpan: 1, events: [] },
			],
			outsideEvents: [],
		});
	});

	test("範囲が重なる2つの予定は、2つの範囲を合わせた行数の1つのセルに、開始時刻の順で入る", () => {
		// 並び順を確かめるため、開始時刻の遅いほうを先に渡す
		const later = event("後", "13:50", "14:20");
		const earlier = event("先", "13:30", "14:00");

		expect(buildEventCells(SLOTS, [later, earlier])).toEqual({
			cells: [
				{ rowSpan: 1, events: [] },
				{ rowSpan: 3, events: [earlier, later] },
				null,
				null,
				{ rowSpan: 1, events: [] },
			],
			outsideEvents: [],
		});
	});

	test("時刻は重ならなくても同じ枠にかかる2つの予定は、1つのセルにまとまる", () => {
		// どちらも 13:30〜13:50 の枠に重なる
		const first = event("前半", "13:30", "13:40");
		const second = event("後半", "13:40", "14:10");

		expect(buildEventCells(SLOTS, [first, second])).toEqual({
			cells: [
				{ rowSpan: 1, events: [] },
				{ rowSpan: 3, events: [first, second] },
				null,
				null,
				{ rowSpan: 1, events: [] },
			],
			outsideEvents: [],
		});
	});

	test("範囲が重ならない2つの予定は、別々のセルになる", () => {
		const first = event("前", "13:10", "13:30");
		const second = event("後", "14:00", "14:40");

		expect(buildEventCells(SLOTS, [first, second])).toEqual({
			cells: [
				{ rowSpan: 1, events: [first] },
				{ rowSpan: 1, events: [] },
				{ rowSpan: 1, events: [] },
				{ rowSpan: 2, events: [second] },
				null,
			],
			outsideEvents: [],
		});
	});

	test("どの枠にも重ならない予定は、枠の外の予定に入り、セルには入らない", () => {
		const inside = event("中", "13:30", "13:50");
		const outside = event("外", "16:00", "17:00");

		expect(buildEventCells(SLOTS, [inside, outside])).toEqual({
			cells: [
				{ rowSpan: 1, events: [] },
				{ rowSpan: 1, events: [inside] },
				{ rowSpan: 1, events: [] },
				{ rowSpan: 1, events: [] },
				{ rowSpan: 1, events: [] },
			],
			outsideEvents: [outside],
		});
	});

	test("枠が1つも無ければ、予定はすべて枠の外の予定に入る", () => {
		const first = event("前", "13:30", "13:50");
		const second = event("後", "14:00", "15:00");

		expect(buildEventCells([], [first, second])).toEqual({
			cells: [],
			outsideEvents: [first, second],
		});
	});
});

describe("dayEventTimeOptions", () => {
	test("枠の開始時刻と終了時刻を、それぞれ重複を除いて昇順に返す", () => {
		// 並び順と重複の除き方を確かめるため、順不同で、同じ時刻を2回含めて渡す
		const slots = [
			slot("13:50", "14:00"),
			slot("13:30", "13:50"),
			slot("13:30", "13:40"),
		];

		expect(dayEventTimeOptions(slots, null)).toEqual({
			startTimes: ["13:30", "13:50"],
			endTimes: ["13:40", "13:50", "14:00"],
		});
	});

	test("編集中の予定の時刻が枠の時刻に無ければ、選択肢に足して昇順に並べる", () => {
		const slots = [slot("13:30", "13:50"), slot("13:50", "14:10")];

		expect(dayEventTimeOptions(slots, eventTime("13:40", "14:00"))).toEqual({
			startTimes: ["13:30", "13:40", "13:50"],
			endTimes: ["13:50", "14:00", "14:10"],
		});
	});

	test("編集中の予定の時刻が枠の時刻にあれば、二重に足さない", () => {
		const slots = [slot("13:30", "13:50"), slot("13:50", "14:10")];

		expect(dayEventTimeOptions(slots, eventTime("13:30", "14:10"))).toEqual({
			startTimes: ["13:30", "13:50"],
			endTimes: ["13:50", "14:10"],
		});
	});
});

describe("dayEventInputProblem", () => {
	function problemOf(
		overrides: Partial<{
			startTime: string;
			endTime: string;
			title: string;
			memo: string;
		}> = {},
	) {
		return dayEventInputProblem({
			startTime: "13:30",
			endTime: "15:00",
			title: "研究室会議",
			memo: "",
			...overrides,
		});
	}

	test("開始・終了・タイトルが入っていて上限以内なら止めない", () => {
		expect(problemOf()).toBeNull();
	});

	test("開始時刻が選ばれていなければ止める", () => {
		expect(problemOf({ startTime: "" })).toBe("開始時刻を選んでください");
	});

	test("終了時刻が選ばれていなければ止める", () => {
		expect(problemOf({ endTime: "" })).toBe("終了時刻を選んでください");
	});

	test.each([
		["同じ", "13:30"],
		["前", "13:10"],
	])("終了時刻が開始時刻と%sなら止める", (_, endTime) => {
		expect(problemOf({ endTime })).toBe(
			"終了時刻は開始時刻より後にしてください",
		);
	});

	test("タイトルが空白だけなら止める", () => {
		expect(problemOf({ title: "  　" })).toBe("タイトルを入力してください");
	});

	test("タイトルが絵文字を含めて51文字なら止める", () => {
		expect(problemOf({ title: `😀${"あ".repeat(50)}` })).toBe(
			"タイトルは50文字以内で入力してください",
		);
	});

	test("タイトルが絵文字を含めて50文字なら、前後の空白は数えずに止めない", () => {
		expect(problemOf({ title: ` 😀${"あ".repeat(49)} ` })).toBeNull();
	});

	test("メモが501文字なら止める", () => {
		expect(problemOf({ memo: "あ".repeat(501) })).toBe(
			"メモは500文字以内で入力してください",
		);
	});

	test("メモが500文字なら止めない", () => {
		expect(problemOf({ memo: "あ".repeat(500) })).toBeNull();
	});
});
