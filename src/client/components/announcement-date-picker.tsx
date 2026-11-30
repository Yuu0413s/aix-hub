import { useQuery } from "@tanstack/react-query";
import { type KeyboardEvent, useEffect, useRef, useState } from "react";
import {
	announcementInitialMonth,
	announcementSelectableMonths,
	clampAnnouncementMonth,
	isSelectableAnnouncementDate,
} from "../../shared/announcement";
import {
	addMonths,
	daysInMonth,
	isMonth,
	utcMidnight,
} from "../../shared/date";
import { formatDate, formatMonth, WEEKDAY_LABELS } from "../lib/format-date";
import { monthDaysQueryOptions } from "../lib/month-days-query";
import { useWeekStart } from "../lib/week-start";
import { INPUT_CLASS, TEXT_LINK_CLASS } from "./class-names";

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
	// 押せる日が1日も無い（2099年12月の最後の金曜を過ぎた）なら null
	const months = announcementSelectableMonths(today);
	const [isOpen, setIsOpen] = useState(false);
	// 開いたときに選んだ月。表示する月は、範囲に収めてから使う（開いたまま日をまたぐと範囲が変わるため。shownMonth）
	const [month, setMonth] = useState(() =>
		months ? announcementInitialMonth(value, months) : "",
	);
	const shownMonth = months ? clampAnnouncementMonth(month, months) : null;
	const triggerRef = useRef<HTMLButtonElement>(null);
	const panelRef = useRef<HTMLFieldSetElement>(null);

	// 選んでいる日が休講かを、欄の文字にも添える（カレンダーを閉じていても分かるように）。
	// 開いている月と同じなら、同じキャッシュを使う
	const valueMonth = value.slice(0, 7);
	const valueMonthQuery = useQuery({
		...monthDaysQueryOptions(valueMonth),
		enabled: isMonth(valueMonth),
	});
	// 再取得に失敗しても TanStack Query は前回の data を残すため、失敗中は添えない（カレンダーの印と同じ条件にする）
	const isValueClosed =
		!valueMonthQuery.isError &&
		(valueMonthQuery.data?.days.some(
			(day) => day.date === value && day.status === "closed",
		) ??
			false);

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
		if (months) {
			setMonth(announcementInitialMonth(value, months));
		}
		setIsOpen(true);
	}

	// 閉じたら日付の欄のボタンにフォーカスを戻す（フォーカスが消えた要素に残り、どこにいるか分からなくならないように）
	function close() {
		setIsOpen(false);
		triggerRef.current?.focus();
	}

	function select(date: string) {
		// 保存中は fieldset ごと押せなくしているが、念のためここでも受け付けない（送った日付と画面の日付が食い違わないように）
		if (disabled) {
			return;
		}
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
				// 保存中（disabled）は、中のボタン（日・月の移動・閉じる）をすべて押せなくする。
				// 押せると、送った日付と画面の日付が食い違い、保存のあとに最後に選んだ日が失われるため
				<fieldset
					ref={panelRef}
					id={panelId}
					disabled={disabled}
					onKeyDown={handleKeyDown}
					className="mt-2 rounded border border-line p-2"
				>
					<legend className="sr-only">日付を選ぶカレンダー</legend>
					{months && shownMonth ? (
						<CalendarMonth
							month={shownMonth}
							months={months}
							onMonthChange={setMonth}
							value={value}
							today={today}
							weekStartIndex={weekStart === "sunday" ? 0 : 1}
							onSelect={select}
						/>
					) : (
						<p className="text-sm text-fg-muted">選べる日付がありません</p>
					)}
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
	months,
	onMonthChange,
	value,
	today,
	weekStartIndex,
	onSelect,
}: {
	month: string;
	// 移れる月の範囲（両端を含む）
	months: { first: string; last: string };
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
					disabled={month <= months.first}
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
					disabled={month >= months.last}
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
					if (!isSelectableAnnouncementDate(date, today)) {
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
