import { and, count, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import type { ClosureCandidateKind } from "../../shared/academic-calendar";
import {
	DATE_MAX,
	DATE_MIN,
	isDate,
	isFriday,
	tokyoDate,
} from "../../shared/date";
import { CLOSED_REASON_MAX_LENGTH } from "../../shared/seminar-day";
import { NOT_PRINTABLE_SINGLE_LINE_CHARACTER } from "../../shared/text";
import type { Db } from "../db/client";
import { reservations, seminarDays, slots } from "../db/schema";
import { type GeminiClient, GeminiError } from "../gemini";
import { isNotStarted } from "./reservation";

// Gemini に送る指示文。送るのはファイルとこの固定の文だけにし、利用者の名前・メール・今日の日付など、リクエストごとに変わる値を入れない
// （無料枠では送った内容が Google の改善に使われうるため。Issue #52）。今日の日付を送らないため、「今日以降」はサーバーで絞る（buildClosureCandidates）。
// 授業の無い金曜を Gemini に選ばせず、年度内のすべての金曜を印の有無と行事名つきで答えさせるのは、絞り込みと理由のルールをサーバーのテストで確かめるため
export const ACADEMIC_CALENDAR_PROMPT = `このファイルは日本の大学の学年暦（年間の行事予定表）です。年度は4月1日から翌年の3月31日までです。
次のとおりに読み取り、指定した JSON の形で答えてください。

- fiscalYear: 表の見出しなどに書かれた年度を、西暦の整数で入れてください（例: 「2026年度」なら 2026）。読み取れなければ null にしてください。
- fridays: 年度内（4月1日〜翌年3月31日）のすべての金曜を、日付の順に1つずつ入れてください。表に載っていない金曜も入れてください。
  - date: その金曜の日付を YYYY-MM-DD の形で入れてください。
  - hasClassWeekMark: その金曜のマスに、授業週の印（「Ⅰ-①」「Ⅲ-⑤」のような、ローマ数字と丸数字の組）があれば true、無ければ false にしてください。
  - events: その金曜のマスに書かれた行事名・祝日名（「黎明祭準備」「元日」など）と、そのマスに掛かる帯に書かれた名前（「冬期一斉休業」など）を、書かれたとおりに入れてください。
    授業週の印、日付の数字、凡例で色だけで示す期間の名前（「1学期」「春期集中授業期間」など）は入れないでください。
    名前に括弧書きで付いた日付や期間（「冬期一斉休業 (12/29～1/5)」の「(12/29～1/5)」など）は除き、名前だけを入れてください。行事名が無ければ空の配列にしてください。`;

// Gemini に答えさせる形（https://aistudio.google.com/docs/structured-output ）。答えは下の readingSchema でも確かめる
export const ACADEMIC_CALENDAR_RESPONSE_JSON_SCHEMA = {
	type: "object",
	properties: {
		fiscalYear: { type: ["integer", "null"] },
		fridays: {
			type: "array",
			items: {
				type: "object",
				properties: {
					date: { type: "string" },
					hasClassWeekMark: { type: "boolean" },
					events: { type: "array", items: { type: "string" } },
				},
				required: ["date", "hasClassWeekMark", "events"],
			},
		},
	},
	required: ["fiscalYear", "fridays"],
};

// 答えの形だけを確かめる。日付が実在する金曜か・年度内かは buildClosureCandidates で確かめる（形の崩れと、範囲外の日を分けて扱うため）
const readingSchema = z.object({
	fiscalYear: z.int().nullable(),
	fridays: z.array(
		z.object({
			date: z.string(),
			hasClassWeekMark: z.boolean(),
			events: z.array(z.string()),
		}),
	),
});

export type AcademicCalendarReading = z.infer<typeof readingSchema>;

export type ReadAcademicCalendarResult =
	| { ok: true; reading: AcademicCalendarReading }
	| {
			ok: false;
			reason: "NOT_CONFIGURED" | "RATE_LIMITED" | "UNREADABLE" | "READ_FAILED";
	  };

const GEMINI_ERROR_REASONS = {
	notConfigured: "NOT_CONFIGURED",
	rateLimited: "RATE_LIMITED",
	unreadable: "UNREADABLE",
	failed: "READ_FAILED",
} as const;

// Gemini で学年暦を読み、答えの形を確かめる。Gemini の答えはそのまま信用しない（Issue #52）
export async function readAcademicCalendar(
	gemini: GeminiClient,
	file: { bytes: ArrayBuffer; mimeType: string },
): Promise<ReadAcademicCalendarResult> {
	let answer: unknown;
	try {
		answer = await gemini.generateJsonFromFile({
			bytes: file.bytes,
			mimeType: file.mimeType,
			prompt: ACADEMIC_CALENDAR_PROMPT,
			responseJsonSchema: ACADEMIC_CALENDAR_RESPONSE_JSON_SCHEMA,
		});
	} catch (error) {
		if (error instanceof GeminiError) {
			return { ok: false, reason: GEMINI_ERROR_REASONS[error.kind] };
		}
		throw error;
	}

	const parsed = readingSchema.safeParse(answer);
	if (!parsed.success) {
		return { ok: false, reason: "UNREADABLE" };
	}
	return { ok: true, reading: parsed.data };
}

// 読める年度。年度の全日（4/1〜翌年の 3/31）が isDate の範囲（DATE_MIN〜DATE_MAX）に入る年度にする
const FISCAL_YEAR_MIN = Number(DATE_MIN.slice(0, 4));
const FISCAL_YEAR_MAX = Number(DATE_MAX.slice(0, 4)) - 1;

// 学年暦に行事名の無い日の休止理由
const NO_EVENT_REASON = "授業期間外";

export type ClosureCandidate = { date: string; reason: string };

export type BuildClosureCandidatesResult =
	| { ok: true; fiscalYear: number; candidates: ClosureCandidate[] }
	| { ok: false; reason: "FISCAL_YEAR_UNREADABLE" };

// 読み取った金曜から、休止の候補（授業週の印が無い、今日以降の年度内の金曜）と理由を組み立てる。DB は使わない
export function buildClosureCandidates(
	reading: AcademicCalendarReading,
	now: Date,
): BuildClosureCandidatesResult {
	const { fiscalYear } = reading;
	if (
		fiscalYear === null ||
		!Number.isInteger(fiscalYear) ||
		fiscalYear < FISCAL_YEAR_MIN ||
		fiscalYear > FISCAL_YEAR_MAX
	) {
		return { ok: false, reason: "FISCAL_YEAR_UNREADABLE" };
	}

	const firstDate = `${fiscalYear}-04-01`;
	const lastDate = `${fiscalYear + 1}-03-31`;
	const today = tokyoDate(now);

	// Gemini の答えの日付は一意とは限らないため、同じ日付をまとめる。
	// 1つでも授業週の印があれば候補にしない（授業のある日を休止にすると予約が消えるため、迷ったら候補にしない側に倒す。
	// 漏れた日は1日ずつの画面で休止にできる）
	const fridaysByDate = new Map<
		string,
		{ hasClassWeekMark: boolean; events: string[] }
	>();
	for (const friday of reading.fridays) {
		const { date } = friday;
		// YYYY-MM-DD は文字列のままで日付の順に比べられる
		if (
			!isDate(date) ||
			!isFriday(date) ||
			date < firstDate ||
			date > lastDate ||
			date < today
		) {
			continue;
		}
		const merged = fridaysByDate.get(date);
		if (merged) {
			merged.hasClassWeekMark ||= friday.hasClassWeekMark;
			merged.events.push(...friday.events);
		} else {
			fridaysByDate.set(date, {
				hasClassWeekMark: friday.hasClassWeekMark,
				events: [...friday.events],
			});
		}
	}

	const candidates = [...fridaysByDate]
		.filter(([, friday]) => !friday.hasClassWeekMark)
		.map(([date, friday]) => ({
			date,
			reason: buildClosedReason(friday.events),
		}))
		.sort((a, b) => (a.date < b.date ? -1 : 1));
	return { ok: true, fiscalYear, candidates };
}

// 行事名から休止理由を作る。確定の API は理由を1日ずつの休止と同じ検証にかける（shared/schemas.ts）ため、
// 改行や見えない文字が残ったまま候補にすると、admin が直さない限り確定で 400 になる。そこで拒否せず空白に置き換える
function buildClosedReason(events: string[]): string {
	const names = [
		...new Set(
			events
				.map((event) =>
					event
						.replace(NOT_PRINTABLE_SINGLE_LINE_CHARACTER, " ")
						.replace(/\s+/g, " ")
						.trim(),
				)
				.filter((name) => name !== ""),
		),
	];
	const reason = names.length > 0 ? names.join("・") : NO_EVENT_REASON;
	// 文字数は countCharacters（shared/profile.ts）と同じくコードポイントで数え、絵文字の途中で切らない
	return Array.from(reason)
		.slice(0, CLOSED_REASON_MAX_LENGTH)
		.join("")
		.trimEnd();
}

export type ListedClosureCandidate = ClosureCandidate & {
	kind: ClosureCandidateKind;
	// 今の休止理由（休止でない日・理由の無い日は null）
	currentReason: string | null;
	// 確定すると消える予約（その日の開始前の枠の予約）の件数。確認ダイアログの「予約が消えます」と数を合わせる
	reservationCount: number;
};

// 候補を DB の今の状態と突き合わせ、種類・今の理由・予約の件数を足す。候補の順番は変えない
export async function listClosureCandidates(
	db: Db,
	candidates: ClosureCandidate[],
	now: Date,
): Promise<ListedClosureCandidate[]> {
	if (candidates.length === 0) {
		return [];
	}
	const rows = await db
		.select({
			date: seminarDays.date,
			status: seminarDays.status,
			closedReason: seminarDays.closedReason,
			reservationCount: count(reservations.id),
		})
		.from(seminarDays)
		// 休止で消す予約（services/seminar-day.ts）と同じく、開始前の枠の予約だけを数える
		.leftJoin(
			slots,
			and(eq(slots.seminarDayId, seminarDays.id), isNotStarted(now)),
		)
		.leftJoin(reservations, eq(reservations.slotId, slots.id))
		.where(
			inArray(
				seminarDays.date,
				candidates.map((candidate) => candidate.date),
			),
		)
		.groupBy(seminarDays.id);
	const rowsByDate = new Map(rows.map((row) => [row.date, row]));

	return candidates.map((candidate) => {
		const row = rowsByDate.get(candidate.date);
		const reservationCount = row?.reservationCount ?? 0;
		if (!row || row.status === "open") {
			return {
				...candidate,
				kind: "notClosed",
				currentReason: null,
				reservationCount,
			};
		}
		return {
			...candidate,
			kind:
				row.closedReason === candidate.reason
					? "closedSameReason"
					: "closedDifferentReason",
			currentReason: row.closedReason,
			reservationCount,
		};
	});
}
