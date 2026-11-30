import { useQuery } from "@tanstack/react-query";
import { type KeyboardEvent, useEffect, useRef, useState } from "react";
import {
	addDays,
	addMonths,
	daysInMonth,
	FRIDAY,
	isFriday,
	isMonth,
	utcMidnight,
} from "../../shared/date";
import { formatDate, formatMonth, WEEKDAY_LABELS } from "../lib/format-date";
import { monthDaysQueryOptions } from "../lib/month-days-query";
import { useWeekStart } from "../lib/week-start";
import { INPUT_CLASS, TEXT_LINK_CLASS } from "./class-names";

// 今月を含めて何か月分を選べるようにするか（11月なら翌年の11月まで）。
// 開催日の行は Cron が4週分しか作らないが、連絡は開催日の行が無い先の金曜にも書ける（2026-11-30, Issue #53 で決定）
const SELECTABLE_MONTH_COUNT = 13;

// 選べる最後の月（今月から数える）。2099年12月より先は API が受け付けない（shared/date.ts の MONTH_PATTERN）ため、そこで止める
function lastSelectableMonth(today: string) {
	const month = addMonths(today.slice(0, 7), SELECTABLE_MONTH_COUNT - 1);
	return isMonth(month) ? month : "2099-12";
}

// 選べる最初の月。今日以降で一番近い金曜（今日が金曜なら今日）の月。
// 月末の金曜を過ぎると今月には押せる日が無いため、今月から始めると、開いたときに押せる日の無い月が出てしまう
function firstSelectableMonth(today: string) {
	const daysUntilFriday = (FRIDAY - utcMidnight(today).getUTCDay() + 7) % 7;
	return addDays(today, daysUntilFriday).slice(0, 7);
}

// カレンダーを開いたときに出す月。選んでいる日が選べる範囲の月ならその月、範囲の外（編集中の過去の日など）や未選択なら最初の月
function initialMonth(value: string, firstMonth: string, lastMonth: string) {
	const month = value.slice(0, 7);
	return value !== "" && month >= firstMonth && month <= lastMonth
		? month
		: firstMonth;
}

// 全体連絡の日付を選ぶ欄。押すと下にカレンダーが開き、今日（日本時間）以降の金曜だけを押せる。
// 浮かせて重ねる形にしないのは、幅 375px の画面でもはみ出さず、フォームの流れのまま読めるようにするため
export function AnnouncementDatePicker({
	id,
	value,
	today,
	onChange,
	disabled,
}: {
	// 日付の欄のボタンの id（label の htmlFor で結ぶ）
	id: string;
	// 選んでいる日（YYYY-MM-DD）。未選択なら ""。編集中は、選べる範囲の外（過去など）の日のこともある
	value: string;
	today: string;
	onChange: (date: string) => void;
	disabled: boolean;
}) {
	const [weekStart] = useWeekStart();
	const firstMonth = firstSelectableMonth(today);
	const lastMonth = lastSelectableMonth(today);
	const [isOpen, setIsOpen] = useState(false);
	const [month, setMonth] = useState(() =>
		initialMonth(value, firstMonth, lastMonth),
	);
	const triggerRef = useRef<HTMLButtonElement>(null);
	const panelRef = useRef<HTMLFieldSetElement>(null);

	// 選んでいる日が休講かを、欄の文字にも添える（カレンダーを閉じていても分かるように）。
	// 開いている月と同じなら、同じキャッシュを使う
	const valueMonth = value.slice(0, 7);
	const valueMonthQuery = useQuery({
		...monthDaysQueryOptions(valueMonth),
		enabled: isMonth(valueMonth),
	});
	const isValueClosed =
		valueMonthQuery.data?.days.some(
			(day) => day.date === value && day.status === "closed",
		) ?? false;

	// 開いたら、カレンダーの中にフォーカスを移す（キーボードだけで、すぐに日を選べるように）。
	// 選んでいる日のボタンがあればそこ、無ければ最初に押せる日、それも無ければ月を移るボタン
	useEffect(() => {
		if (!isOpen) {
			return;
		}
		const panel = panelRef.current;
		const target =
			panel?.querySelector<HTMLButtonElement>("[aria-pressed='true']") ??
			panel?.querySelector<HTMLButtonElement>("[data-day]") ??
			panel?.querySelector<HTMLButtonElement>("button:not(:disabled)");
		target?.focus();
	}, [isOpen]);

	function open() {
		setMonth(initialMonth(value, firstMonth, lastMonth));
		setIsOpen(true);
	}

	// 閉じたら日付の欄のボタンにフォーカスを戻す（フォーカスが消えた要素に残り、どこにいるか分からなくならないように）
	function close() {
		setIsOpen(false);
		triggerRef.current?.focus();
	}

	function select(date: string) {
		onChange(date);
		close();
	}

	function handleKeyDown(event: KeyboardEvent<HTMLFieldSetElement>) {
		if (event.key === "Escape") {
			// フォームの外側に Esc が伝わり、ほかの操作（ダイアログなど）まで閉じないようにする
			event.stopPropagation();
			close();
		}
	}

	const panelId = `${id}-calendar`;

	return (
		<div>
			<button
				ref={triggerRef}
				id={id}
				type="button"
				onClick={() => (isOpen ? close() : open())}
				disabled={disabled}
				aria-expanded={isOpen}
				aria-controls={panelId}
				className={`mt-1 flex w-full items-center justify-between px-3 py-2 text-left ${INPUT_CLASS}`}
			>
				<span className={value === "" ? "text-fg-muted" : undefined}>
					{value === ""
						? "日付を選んでください"
						: `${formatDate(value)}${isValueClosed ? "（休講）" : ""}`}
				</span>
				<span aria-hidden="true" className="text-fg-muted">
					{isOpen ? "▲" : "▼"}
				</span>
			</button>

			{isOpen && (
				// fieldset と legend で、カレンダーのまとまりだと読み上げで分かるようにする。
				// モーダルにしない（背景の入力欄を止めない）ため、<dialog> は使わない
				<fieldset
					ref={panelRef}
					id={panelId}
					onKeyDown={handleKeyDown}
					className="mt-2 rounded border border-line p-2"
				>
					<legend className="sr-only">日付を選ぶカレンダー</legend>
					<CalendarMonth
						month={month}
						firstMonth={firstMonth}
						lastMonth={lastMonth}
						onMonthChange={setMonth}
						value={value}
						today={today}
						weekStartIndex={weekStart === "sunday" ? 0 : 1}
						onSelect={select}
					/>
					<div className="mt-2 flex justify-end">
						<button
							type="button"
							onClick={close}
							className={`text-sm ${TEXT_LINK_CLASS}`}
						>
							閉じる
						</button>
					</div>
				</fieldset>
			)}
		</div>
	);
}

// カレンダーの1か月分。開いている間だけ描き、その月の開催日（休講の印に使う）を取る
function CalendarMonth({
	month,
	firstMonth,
	lastMonth,
	onMonthChange,
	value,
	today,
	weekStartIndex,
	onSelect,
}: {
	month: string;
	firstMonth: string;
	lastMonth: string;
	onMonthChange: (month: string) => void;
	value: string;
	today: string;
	// 週の最初の曜日を、getUTCDay() の曜日の番号（日曜=0、月曜=1）で表す（month-calendar.tsx と同じ）
	weekStartIndex: number;
	onSelect: (date: string) => void;
}) {
	const daysQuery = useQuery(monthDaysQueryOptions(month));
	// 休講の情報を読み込めなくても、日は選べるようにする。休講の日も選べる決まりのため、印が無くても書けない日に書くことはない。
	// 再取得に失敗しても TanStack Query は前回の data を残すため、失敗中は印を付けない（day.tsx と同じ理由）
	const closedDates = new Set(
		daysQuery.isError
			? []
			: (daysQuery.data?.days ?? [])
					.filter((day) => day.status === "closed")
					.map((day) => day.date),
	);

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
	const previousMonth = addMonths(month, -1);
	const nextMonth = addMonths(month, 1);

	return (
		<div>
			<div className="flex items-center justify-between">
				<button
					type="button"
					onClick={() => onMonthChange(previousMonth)}
					disabled={month <= firstMonth}
					aria-label={`前の月（${formatMonth(previousMonth)}）`}
					className="rounded px-3 py-1 text-sm hover:bg-surface-muted disabled:opacity-40"
				>
					←
				</button>
				{/* 月を移ったことが、読み上げでも分かるようにする */}
				<p aria-live="polite" className="text-sm font-bold">
					{formatMonth(month)}
				</p>
				<button
					type="button"
					onClick={() => onMonthChange(nextMonth)}
					disabled={month >= lastMonth}
					aria-label={`次の月（${formatMonth(nextMonth)}）`}
					className="rounded px-3 py-1 text-sm hover:bg-surface-muted disabled:opacity-40"
				>
					→
				</button>
			</div>

			{daysQuery.isError && (
				<div role="alert" className="mt-1 text-xs text-danger">
					休講の情報を読み込めませんでした
					<button
						type="button"
						onClick={() => daysQuery.refetch()}
						className={`ml-2 ${TEXT_LINK_CLASS}`}
					>
						再読み込み
					</button>
				</div>
			)}

			<div
				aria-hidden="true"
				className="mt-1 grid grid-cols-7 text-center text-xs text-fg-muted"
			>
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
					// 押せるのは今日（日本時間）以降の金曜だけ。開催日の行が無い先の金曜も押せる
					if (!isFriday(date) || date < today) {
						return (
							<div
								key={date}
								className="flex h-11 items-center justify-center text-sm text-fg-muted"
							>
								{dayNumber}
							</div>
						);
					}

					const isSelected = date === value;
					const isClosed = closedDates.has(date);
					// 印は色だけでなく、枠の太さ（選んでいる日）と文字（休講）でも見分けられるようにする
					const stateClass = isSelected
						? "border-2 border-accent bg-accent font-bold text-on-accent"
						: isClosed
							? "border border-line bg-surface-muted text-fg-muted hover:border-accent"
							: "border border-accent/40 bg-accent-muted hover:border-accent";
					return (
						<button
							key={date}
							type="button"
							data-day={date}
							onClick={() => onSelect(date)}
							aria-pressed={isSelected}
							aria-label={`${formatDate(date)}${isClosed ? " 休講" : ""}`}
							className={`flex h-11 flex-col items-center justify-center rounded text-sm ${stateClass}`}
						>
							<span>{dayNumber}</span>
							{isClosed && (
								<span className="text-[10px] leading-none">休講</span>
							)}
						</button>
					);
				})}
			</div>
		</div>
	);
}
