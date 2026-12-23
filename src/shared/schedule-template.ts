// 枠の種類の一覧。DB の enum（worker/db/schema.ts）もここから作る。
// 画面でも使うため、DB のスキーマ側ではなくこちらに置く（画面のコードに Drizzle を取り込まないため）
// - unavailable（なし）は時間割には使わず、管理者が日ごとに枠を編集するときに使う
export const SLOT_KINDS = [
	"presentation",
	"break",
	"teacher_share",
	"unavailable",
] as const;

export type SlotKind = (typeof SLOT_KINDS)[number];

// 日別の表で、予約者の欄に出す種類の名前。presentation は予約者名（予約が無ければ「空き」「受付終了」など）を出すため持たない
export const SLOT_KIND_LABELS = {
	break: "休憩",
	teacher_share: "先生からの共有",
	unavailable: "なし",
} as const satisfies Record<Exclude<SlotKind, "presentation">, string>;

export type ScheduleTemplateSlot = {
	// 3〜5。表示時に 3rd などへ変換する
	period: number;
	startTime: string;
	endTime: string;
	kind: SlotKind;
};

// 毎週金曜の時間割。開催日の枠を作るとき（Cron・行の無い日への予定の作成・枠の無い日の再開）に、この枠をそのまま作る。
// GAS の SCHEDULE（config.js）を移植し、時限を全枠に持たせた。
// GAS から変えているのは次の2つ。
// - 16:30〜17:00：先生からの共有を 16:40 までにし、発表を 16:40 からにした
// - 18:30 以降：最後の休憩と6限を外した（Issue #65）。それより前に作った開催日には、6限の枠が残っている
export const SCHEDULE_TEMPLATE: readonly ScheduleTemplateSlot[] = [
	{ period: 3, startTime: "13:10", endTime: "13:30", kind: "teacher_share" },
	{ period: 3, startTime: "13:30", endTime: "13:50", kind: "presentation" },
	{ period: 3, startTime: "13:50", endTime: "14:00", kind: "break" },
	{ period: 3, startTime: "14:00", endTime: "14:20", kind: "presentation" },
	{ period: 3, startTime: "14:20", endTime: "14:30", kind: "break" },
	{ period: 3, startTime: "14:30", endTime: "14:50", kind: "presentation" },
	{ period: 3, startTime: "14:50", endTime: "15:00", kind: "break" },
	{ period: 4, startTime: "15:00", endTime: "15:20", kind: "presentation" },
	{ period: 4, startTime: "15:20", endTime: "15:30", kind: "break" },
	{ period: 4, startTime: "15:30", endTime: "15:50", kind: "presentation" },
	{ period: 4, startTime: "15:50", endTime: "16:00", kind: "break" },
	{ period: 4, startTime: "16:00", endTime: "16:20", kind: "presentation" },
	{ period: 4, startTime: "16:20", endTime: "16:30", kind: "break" },
	{ period: 4, startTime: "16:30", endTime: "16:40", kind: "teacher_share" },
	{ period: 5, startTime: "16:40", endTime: "17:00", kind: "presentation" },
	{ period: 5, startTime: "17:00", endTime: "17:10", kind: "break" },
	{ period: 5, startTime: "17:10", endTime: "17:30", kind: "presentation" },
	{ period: 5, startTime: "17:30", endTime: "17:40", kind: "break" },
	{ period: 5, startTime: "17:40", endTime: "18:00", kind: "presentation" },
	{ period: 5, startTime: "18:00", endTime: "18:10", kind: "break" },
	{ period: 5, startTime: "18:10", endTime: "18:30", kind: "presentation" },
];

// 時限の表示（3 → 3rd）。今の時間割に無い時限（前に作った開催日に残る6限など）でも崩れないよう、英語の序数の規則どおりに付ける
export function formatPeriod(period: number): string {
	const lastTwoDigits = period % 100;
	// 11〜13 は 1・2・3 で終わっても th になる
	if (lastTwoDigits >= 11 && lastTwoDigits <= 13) {
		return `${period}th`;
	}
	const suffixes: Record<number, string> = { 1: "st", 2: "nd", 3: "rd" };
	return `${period}${suffixes[period % 10] ?? "th"}`;
}
