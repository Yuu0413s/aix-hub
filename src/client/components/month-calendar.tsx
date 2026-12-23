import type { InferResponseType } from "hono/client";
import { useState } from "react";
import { Link } from "react-router";
import { daysInMonth, utcMidnight } from "../../shared/date";
import { isDayEventDateCreatable } from "../../shared/day-event";
import type { api } from "../lib/api";
import { formatDate, WEEKDAY_LABELS } from "../lib/format-date";
import type { WeekStart } from "../lib/week-start";
import { TEXT_LINK_CLASS } from "./class-names";

// 1日分の形は、GET /api/days の成功時のレスポンスの型から作る（手で書くと、API を変えたときに食い違うため）
type CalendarDay = InferResponseType<
	typeof api.api.days.$get,
	200
>["days"][number];

// days が undefined のとき（読み込み中・失敗時）は日付だけを表示し、どの日もクリックできないようにする。
// 前の月の開催日の印を残したまま、別の月を表示しないため
export function MonthCalendar({
	month,
	today,
	days,
	weekStart,
	isEventCreationAllowed,
}: {
	month: string;
	// 今日の日付（日本時間、YYYY-MM-DD）
	today: string;
	days: CalendarDay[] | undefined;
	weekStart: WeekStart;
	// 予定を入れる入口（空の金曜の「＋予定」と、休講日の「予定を入れる」）を出してよいか。日付ごとに入れられるかは、ここで決める
	isEventCreationAllowed: boolean;
}) {
	// 日付だけを持ち、表示のたびに最新の days から引き直す。
	// 日のデータを丸ごと持つと、取り直しで休講が取り消されても、古い理由が出たままになるため
	const [selectedDate, setSelectedDate] = useState<string | null>(null);

	// 週の最初の曜日を、getUTCDay() の曜日の番号（日曜=0、月曜=1）で表す。WEEKDAY_LABELS の位置とも同じ
	const weekStartIndex = weekStart === "sunday" ? 0 : 1;
	// 1日の前に空けるマスの数
	const leadingBlankCount =
		(utcMidnight(`${month}-01`).getUTCDay() - weekStartIndex + 7) % 7;
	const weekdayLabels = [
		...WEEKDAY_LABELS.slice(weekStartIndex),
		...WEEKDAY_LABELS.slice(0, weekStartIndex),
	];
	const dates = Array.from(
		{ length: daysInMonth(month) },
		(_, index) => `${month}-${String(index + 1).padStart(2, "0")}`,
	);
	const daysByDate = new Map(days?.map((day) => [day.date, day]));
	const selectedDay = selectedDate ? daysByDate.get(selectedDate) : undefined;

	return (
		<div>
			<div className="grid grid-cols-7 text-center text-xs text-fg-muted">
				{weekdayLabels.map((label) => (
					<div key={label} className="py-1">
						{label}
					</div>
				))}
			</div>
			<div className="grid grid-cols-7 gap-1">
				{Array.from({ length: leadingBlankCount }, (_, index) => (
					// biome-ignore lint/suspicious/noArrayIndexKey: 中身の無いマスで並び替わらないため、位置を key にしてよい
					<div key={`blank-${index}`} />
				))}
				{dates.map((date) => {
					const dayNumber = Number(date.slice(8));
					const day = daysByDate.get(date);

					// 今日は、枠がすべて始まっていても過ぎた日にしない（日付が変わるまで、下のこれからの開催日の見た目のまま）
					if (day?.status === "open" && date < today) {
						return (
							<Link
								key={date}
								to={`/days/${date}`}
								aria-label={`${formatDate(date)} 終了した開催日`}
								className="flex h-14 flex-col items-center justify-center rounded border border-line text-sm text-fg-muted hover:border-fg-muted"
							>
								<span>{dayNumber}</span>
								{/* 休講日のマスと、色だけに頼らず見分けられるようにする */}
								<span className="text-xs">終了</span>
							</Link>
						);
					}

					if (day?.status === "open") {
						return (
							<Link
								key={date}
								to={`/days/${date}`}
								aria-label={`${formatDate(date)} 空き ${day.availableSlotCount} 枠`}
								className="flex h-14 flex-col items-center justify-center rounded border border-accent/40 bg-accent-muted text-sm hover:border-accent"
							>
								<span className="font-bold">{dayNumber}</span>
								<span className="text-xs text-accent">
									<span className="hidden sm:inline">空き </span>
									{day.availableSlotCount}
								</span>
							</Link>
						);
					}

					if (day?.status === "closed") {
						return (
							<button
								key={date}
								type="button"
								onClick={() => setSelectedDate(date)}
								aria-label={`${formatDate(date)} 休講日`}
								className="group relative flex h-14 flex-col items-center justify-center rounded bg-surface-muted text-sm text-fg-muted"
							>
								<span>{dayNumber}</span>
								{/* hover: はマウスのある端末にだけ効く（Tailwind 4）。スマホでタップしたあとに出たままにならない */}
								{/* 背景と文字の色を入れ替えて、ライトでもダークでも周りから浮いて見えるようにする */}
								<span className="pointer-events-none absolute -top-7 hidden rounded bg-fg px-2 py-1 text-xs whitespace-nowrap text-surface group-hover:block">
									休講日
								</span>
							</button>
						);
					}

					// 開催日の行が無い日。予定を入れられる人だけが、入れるために押せる（ほかの人には開いても見るものが無い）。
					// days が無い間は、開催日の行があるか分からないため出さない
					if (
						days &&
						isEventCreationAllowed &&
						isDayEventDateCreatable(date, today)
					) {
						return (
							<Link
								key={date}
								to={`/days/${date}`}
								aria-label={`${formatDate(date)} 予定を入れる`}
								className="flex h-14 flex-col items-center justify-center rounded border border-transparent text-sm text-fg-muted hover:border-fg-muted"
							>
								<span>{dayNumber}</span>
								<span className="text-xs">＋予定</span>
							</Link>
						);
					}

					return (
						<div
							key={date}
							className="flex h-14 items-center justify-center text-sm text-fg-muted"
						>
							{dayNumber}
						</div>
					);
				})}
			</div>
			{/* 取り直した結果、休講でなくなった日（または読み込み中・失敗で days が無いとき）は出さない */}
			{selectedDay?.status === "closed" && (
				<p role="status" className="mt-3 rounded bg-surface-muted p-3 text-sm">
					{formatDate(selectedDay.date)} 休講日
					{selectedDay.closedReason
						? `：${selectedDay.closedReason}`
						: "（理由は登録されていません）"}
					{(selectedDay.isEventExisting ||
						(isEventCreationAllowed &&
							isDayEventDateCreatable(selectedDay.date, today))) && (
						<Link
							to={`/days/${selectedDay.date}`}
							className={`mt-1 block ${TEXT_LINK_CLASS}`}
						>
							{selectedDay.isEventExisting
								? "この日の予定を見る"
								: "予定を入れる"}
						</Link>
					)}
				</p>
			)}
		</div>
	);
}
