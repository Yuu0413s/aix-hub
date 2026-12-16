import { countCharacters } from "./profile";

// 日別の表の予定（Issue #59）の決まりのうち、画面でも使うもの。
// zod を使う schemas.ts に置くと、画面のコードに zod まで取り込まれるため分けている（announcement.ts と同じ理由）。
// 枠と予定の重なり・表のセルへのまとめ方は API では計算せず、画面がここの関数で決める。画面の部品にはテストが無いため、
// ここに切り出してテストする（tests/shared/day-event.test.ts）

// 表のセルに出すため、学会名・全体連絡（100・1000 文字）より短くする
export const DAY_EVENT_TITLE_MAX_LENGTH = 50;
export const DAY_EVENT_MEMO_MAX_LENGTH = 500;

// 時刻は HH:MM。文字列のままで時刻の順に比べられる。
// 型は時刻の2つの項目だけを求める（shared から画面の型 DaySlot・DayEvent を参照しないため）
type TimeRange = { startTime: string; endTime: string };

// 予定の列の1つのセル。rowSpan 行分の枠をまとめ、そこに重なる予定を並べる
export type EventCell<E> = { rowSpan: number; events: E[] };

// 境目が接しているだけ（13:30〜13:50 の予定と 13:50〜14:00 の枠）は重ならない。<= で比べると、接するだけの枠にも予定が出てしまう
export function isSlotOverlappingEvent(
	slot: TimeRange,
	event: TimeRange,
): boolean {
	return slot.startTime < event.endTime && slot.endTime > event.startTime;
}

function compareByTime(a: TimeRange, b: TimeRange) {
	if (a.startTime !== b.startTime) {
		return a.startTime < b.startTime ? -1 : 1;
	}
	if (a.endTime !== b.endTime) {
		return a.endTime < b.endTime ? -1 : 1;
	}
	return 0;
}

// 枠に重なる、枠を閉じる予定（Issue #60）を開始時刻の順で返す。日別の表で、閉じた枠にどの予定で閉じたかを出すために使う。
// 重なりの判定は API の SQL（services/reservation.ts の isSlotClosedByEvent）と同じ不等号の isSlotOverlappingEvent を使う
export function closingEventsOfSlot<
	E extends TimeRange & { isClosingSlots: boolean },
>(slot: TimeRange, events: readonly E[]): E[] {
	return events
		.filter(
			(event) => event.isClosingSlots && isSlotOverlappingEvent(slot, event),
		)
		.sort(compareByTime);
}

// 日別の表の「予定」の列のセルを、slots（表の行の順）と同じ長さで作る。
// セルを置く行には { rowSpan, events }、上のセルにまとめられた行には null を入れる。どの枠にも重ならない予定は outsideEvents に分ける。
// 範囲（重なる枠の添字の最初〜最後）が重なる予定どうしは1つのセルにまとめる。
// 予定ごとに rowSpan を付けると、同じ行に2つのセルが入り表が崩れるため。
// 範囲は重なる枠の添字の最小〜最大で取る。管理者の編集で枠どうしが重なっていても、範囲が途切れないようにするため
export function buildEventCells<E extends TimeRange>(
	slots: readonly TimeRange[],
	events: readonly E[],
): { cells: (EventCell<E> | null)[]; outsideEvents: E[] } {
	const ranges: { first: number; last: number; event: E }[] = [];
	const outsideEvents: E[] = [];
	for (const event of events) {
		const indexes = slots.flatMap((slot, index) =>
			isSlotOverlappingEvent(slot, event) ? [index] : [],
		);
		if (indexes.length === 0) {
			outsideEvents.push(event);
			continue;
		}
		ranges.push({
			first: Math.min(...indexes),
			last: Math.max(...indexes),
			event,
		});
	}

	const cells: (EventCell<E> | null)[] = slots.map(() => ({
		rowSpan: 1,
		events: [],
	}));
	// 範囲の最初の行の順に並べ、今のまとまりの最後の行までに始まる範囲を、同じまとまりに足していく
	const groups: { first: number; last: number; events: E[] }[] = [];
	for (const range of [...ranges].sort((a, b) => a.first - b.first)) {
		const group = groups.at(-1);
		if (group && range.first <= group.last) {
			group.last = Math.max(group.last, range.last);
			group.events.push(range.event);
		} else {
			groups.push({
				first: range.first,
				last: range.last,
				events: [range.event],
			});
		}
	}
	for (const { first, last, events: groupEvents } of groups) {
		cells[first] = {
			rowSpan: last - first + 1,
			events: groupEvents.sort(compareByTime),
		};
		for (let row = first + 1; row <= last; row++) {
			cells[row] = null;
		}
	}
	return { cells, outsideEvents };
}

function sortedUnique(times: string[]) {
	return [...new Set(times)].sort();
}

// 入力欄の開始・終了の選択肢。開始は枠の開始時刻、終了は枠の終了時刻から選ぶ（2026-12-14, Issue #59 で決定）。
// current は編集中の予定の時刻（新しく入れるときは null）。枠の時刻があとで変わって一覧に無くなっていても足す。
// 足さないと <select> が先頭の時刻を出し、触っていない時刻が黙って変わるため。
// 終了の選択肢を開始より後に絞らないのは、開始を変えるたびに終了の選択が消えるため（前後は dayEventInputProblem で止める）
export function dayEventTimeOptions(
	slots: readonly TimeRange[],
	current: TimeRange | null,
): { startTimes: string[]; endTimes: string[] } {
	const startTimes = slots.map((slot) => slot.startTime);
	const endTimes = slots.map((slot) => slot.endTime);
	if (current) {
		startTimes.push(current.startTime);
		endTimes.push(current.endTime);
	}
	return {
		startTimes: sortedUnique(startTimes),
		endTimes: sortedUnique(endTimes),
	};
}

// 入力欄で、送る前に止める理由。無ければ null。サーバーでも確かめるが、送る前に分かるものはここで知らせる。
// 長さはサーバーと同じく、前後の空白を除いてから数える（shared/schemas.ts の dayEventValues）
export function dayEventInputProblem({
	startTime,
	endTime,
	title,
	memo,
}: {
	startTime: string;
	endTime: string;
	title: string;
	memo: string;
}): string | null {
	if (startTime === "") {
		return "開始時刻を選んでください";
	}
	if (endTime === "") {
		return "終了時刻を選んでください";
	}
	if (startTime >= endTime) {
		return "終了時刻は開始時刻より後にしてください";
	}
	const trimmedTitle = title.trim();
	if (trimmedTitle === "") {
		return "タイトルを入力してください";
	}
	if (countCharacters(trimmedTitle) > DAY_EVENT_TITLE_MAX_LENGTH) {
		return `タイトルは${DAY_EVENT_TITLE_MAX_LENGTH}文字以内で入力してください`;
	}
	if (countCharacters(memo.trim()) > DAY_EVENT_MEMO_MAX_LENGTH) {
		return `メモは${DAY_EVENT_MEMO_MAX_LENGTH}文字以内で入力してください`;
	}
	return null;
}
