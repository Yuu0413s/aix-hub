import type { InferResponseType } from "hono/client";
import type { EventCell } from "../../shared/day-event";
import { formatDisplayName } from "../../shared/grade";
import { formatPeriod, SLOT_KIND_LABELS } from "../../shared/schedule-template";
import type { api } from "../lib/api";
import { TEXT_LINK_CLASS } from "./class-names";
import {
	type DayEvent,
	type DayEventHandlers,
	DayEventItem,
} from "./day-event-item";

// 1枠分の形は、GET /api/days/:date の成功時のレスポンスの型から作る（手で書くと、API を変えたときに食い違うため）
export type DaySlot = InferResponseType<
	(typeof api.api.days)[":date"]["$get"],
	200
>["slots"][number];

export type Reservation = NonNullable<DaySlot["reservation"]>;

// 続けて並ぶ同じ時限の枠の数を、先頭の枠の位置に入れて返す（先頭でない枠は 0）。
// スプシのセル結合のように、時限のセルを rowSpan でまとめるため。
// 管理者の編集で時限が飛び飛びになっても崩れないよう、時限ごとの合計ではなく「続けて並ぶ数」で数える
function periodRowSpans(slots: DaySlot[]): number[] {
	const spans = slots.map(() => 0);
	let start = 0;
	for (const [index, slot] of slots.entries()) {
		if (slot.period !== slots[start]?.period) {
			start = index;
		}
		spans[start] = (spans[start] ?? 0) + 1;
	}
	return spans;
}

// 予約者の表示名。日別の表・確認ダイアログ・今日の予約者・枠の編集・枠を閉じる予定の確認の一覧で、同じ出し方にするためここにまとめる。
// ゲスト（ログインできない人）は学年が無いため、学年の位置に「ゲスト」と出して学生と見分けられるようにする。
// 引数は名前に使う3項目だけにする（予定の確認の一覧は 409 の本文から作り、isCancelable などを持たないため）
export function reserverName(
	reservation: Pick<Reservation, "guestName" | "displayName" | "grade">,
) {
	if (reservation.guestName !== null) {
		return `${reservation.guestName}(ゲスト)`;
	}
	// 予約にはプロフィールの登録が要るため通常は起きないが、DB の列は NULL を許すため、空欄にせず分かるようにする
	return formatDisplayName(
		reservation.displayName ?? "名前未登録",
		reservation.grade,
	);
}

// closingEvents は、枠に重なる、枠を閉じる予定（shared/day-event.ts の closingEventsOfSlot）
function reserverLabel(
	slot: DaySlot,
	isClosed: boolean,
	closingEvents: readonly DayEvent[],
) {
	// 休憩・先生からの共有・なし は、もともと予約できないため、閉じる予定と重なっても種類の名前のまま出す（2026-12-15, Issue #60 で決定）
	if (slot.kind !== "presentation") {
		return SLOT_KIND_LABELS[slot.kind];
	}
	// 閉じる前からあった予約（管理者の枠の編集で閉じる時間帯に入った場合など）は消さないため、いつもどおり予約者名を出す
	if (slot.reservation) {
		return reserverName(slot.reservation);
	}
	// 休講日は予約できないため、「空き」とは出さない
	if (isClosed) {
		return "—";
	}
	// どの予定で予約できないのかを、予定のタイトルで示す
	if (closingEvents.length > 0) {
		return `予約不可（${closingEvents.map((event) => event.title).join("・")}）`;
	}
	// isReservable が false かどうかでは決めない（teacher はいつも false で、これからの空き枠まで「受付終了」になるため）
	if (slot.isStarted) {
		return "受付終了";
	}
	return "空き";
}

// 空き枠のボタンの読み上げの文。押したあとに何が起きるかを、できる操作に合わせて伝える
function reserveButtonAriaLabel(slot: DaySlot) {
	const time = `${slot.startTime}〜${slot.endTime}`;
	if (slot.isReservable && slot.isGuestReservable) {
		return `${time} の予約を選ぶ`;
	}
	return slot.isGuestReservable
		? `${time} にゲストを入れる`
		: `${time} を予約する`;
}

const CELL_BUTTON_CLASS = `w-full text-left ${TEXT_LINK_CLASS}`;

function eventCellBackground(events: readonly DayEvent[]) {
	if (events.length === 0) {
		return "";
	}
	return events.some((event) => event.isClosingSlots)
		? "bg-surface-muted"
		: "bg-accent-muted";
}

// 予約者のセルの中身。押せるかどうかは API が返す isReservable / isGuestReservable / isCancelable で決める
// （予約できる条件を画面でも書くと、API と食い違ったときに「押せるのに 409 になる」ため）
function ReserverCell({
	slot,
	isClosed,
	closingEvents,
	onReserve,
	onCancel,
}: {
	slot: DaySlot;
	isClosed: boolean;
	closingEvents: readonly DayEvent[];
	onReserve: (slot: DaySlot) => void;
	onCancel: (slot: DaySlot, reservation: Reservation) => void;
}) {
	const { reservation } = slot;
	const label = reserverLabel(slot, isClosed, closingEvents);
	// 自分の予約とゲストのどちらができるかは呼び出し側（routes/day.tsx）が分ける。ここでは押せるかと読み上げの文だけを決める
	if (slot.isReservable || slot.isGuestReservable) {
		return (
			<button
				type="button"
				onClick={() => onReserve(slot)}
				aria-label={reserveButtonAriaLabel(slot)}
				className={CELL_BUTTON_CLASS}
			>
				{label}
			</button>
		);
	}
	if (reservation?.isCancelable) {
		return (
			<button
				type="button"
				onClick={() => onCancel(slot, reservation)}
				aria-label={`${label} の ${slot.startTime}〜${slot.endTime} の予約を取り消す`}
				className={CELL_BUTTON_CLASS}
			>
				{label}
			</button>
		);
	}
	return label;
}

// スプシ風の枠の表。発表枠・休憩・先生からの共有・なし をすべて行として並べる。
// 右端の「予定」の列は、予定の時間帯に重なる枠をまとめた1つのセル（rowSpan）に予定を出す（時限のセルと同じ見せ方。Issue #59）。
// どの枠にも重ならない予定は、この表には出さず、呼び出し側（routes/day.tsx）が表の上に出す
export function DaySlotTable({
	slots,
	eventCells,
	closingEventsBySlot,
	isClosed,
	onReserve,
	onCancel,
	eventHandlers,
}: {
	slots: DaySlot[];
	// slots と同じ並び・同じ長さの、予定のセル（buildEventCells の cells）。
	// 「枠の外の予定」と同じ1回の計算の結果を渡し、表にも枠の外にも出ない予定ができないようにする
	eventCells: (EventCell<DayEvent> | null)[];
	// slots と同じ並び・同じ長さの、枠ごとの閉じる予定（closingEventsOfSlot）。予定のセルと同じく呼び出し側で1回計算する
	closingEventsBySlot: DayEvent[][];
	isClosed: boolean;
	onReserve: (slot: DaySlot) => void;
	onCancel: (slot: DaySlot, reservation: Reservation) => void;
	eventHandlers: DayEventHandlers;
}) {
	const rowSpans = periodRowSpans(slots);

	return (
		<table
			className={`w-full table-fixed border-collapse text-sm ${isClosed ? "text-fg-muted" : ""}`}
		>
			<colgroup>
				<col className="w-12" />
				<col className="w-14" />
				<col className="w-14" />
				<col />
				<col />
			</colgroup>
			<thead>
				<tr className="bg-surface-muted text-xs text-fg-muted">
					<th scope="col" className="border border-line px-1 py-1">
						時限
					</th>
					<th scope="col" className="border border-line px-1 py-1">
						開始
					</th>
					<th scope="col" className="border border-line px-1 py-1">
						終了
					</th>
					<th scope="col" className="border border-line px-2 py-1">
						予約者
					</th>
					<th scope="col" className="border border-line px-2 py-1">
						予定
					</th>
				</tr>
			</thead>
			<tbody>
				{slots.map((slot, index) => {
					const rowSpan = rowSpans[index] ?? 0;
					const isPresentation = slot.kind === "presentation";
					const isFree = isPresentation && slot.reservation === null;
					const closingEvents = closingEventsBySlot[index] ?? [];
					// 閉じた空き枠と、開始時刻を過ぎた空き枠は、休憩などと同じく予約できない枠の見た目にする
					const isFreeUnreservable =
						isFree && !isClosed && (closingEvents.length > 0 || slot.isStarted);
					const timeCellClass = `border border-line px-1 py-1 text-center tabular-nums ${isPresentation ? "" : "bg-surface-muted"}`;
					// 上の行のセルにまとめられた行は null（その行には予定のセルを置かない）
					const eventCell = eventCells[index];
					return (
						<tr key={slot.id}>
							{rowSpan > 0 && (
								<th
									scope="rowgroup"
									rowSpan={rowSpan}
									className="border border-line px-1 py-1 align-top font-normal"
								>
									{formatPeriod(slot.period)}
								</th>
							)}
							<td className={timeCellClass}>{slot.startTime}</td>
							<td className={timeCellClass}>{slot.endTime}</td>
							<td
								className={`border border-line px-2 py-1 break-words ${isPresentation && !isFreeUnreservable ? "" : "bg-surface-muted text-fg-muted"} ${isFree ? "text-fg-muted" : ""}`}
							>
								<ReserverCell
									slot={slot}
									isClosed={isClosed}
									closingEvents={closingEvents}
									onReserve={onReserve}
									onCancel={onCancel}
								/>
							</td>
							{eventCell && (
								<td
									rowSpan={eventCell.rowSpan}
									// 予定のあるセルだけ色を付け、どの枠からどの枠までの予定かをひと目で分かるようにする。
									// 枠を閉じる予定を含むセルは、休憩などの予約できない枠と同じ薄いグレーにし、閉じない予定だけのセルは薄い青にする
									className={`border border-line px-2 py-1 align-top ${eventCellBackground(eventCell.events)}`}
								>
									<div className="divide-y divide-line">
										{eventCell.events.map((event) => (
											<DayEventItem
												key={event.id}
												event={event}
												{...eventHandlers}
											/>
										))}
									</div>
								</td>
							)}
						</tr>
					);
				})}
			</tbody>
		</table>
	);
}
