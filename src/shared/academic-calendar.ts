// 学年暦の読み込みと、まとめての休止で使う値。API の検証（schemas.ts）と画面の入力チェックで同じ値を使うため、zod を使わないここに置く
// （schemas.ts に置くと、画面のコードに zod まで取り込まれるため。seminar-day.ts と同じ理由）

// 読み込める学年暦のファイルの大きさの上限（10MB）
export const ACADEMIC_CALENDAR_MAX_BYTES = 10 * 1024 * 1024;

// 読み込める学年暦のファイルの形式（Gemini が読める PDF と画像）
export const ACADEMIC_CALENDAR_MIME_TYPES = [
	"application/pdf",
	"image/jpeg",
	"image/png",
] as const;

export type AcademicCalendarMimeType =
	(typeof ACADEMIC_CALENDAR_MIME_TYPES)[number];

// 一度にまとめて休止にできる日数。1年度の金曜（52〜53日）がすべて候補になっても1回で確定できる数にする
export const CLOSE_DAYS_MAX = 60;

// 休止の候補の種類
// - notClosed: 行の無い日・open の日（確定すると休止になる）
// - closedSameReason: すでに休止で、理由が学年暦と同じ日（選べない）
// - closedDifferentReason: すでに休止で、理由が学年暦と違う日（理由なしを含む。今の理由と学年暦の理由のどちらを使うか選ぶ）
export type ClosureCandidateKind =
	| "notClosed"
	| "closedSameReason"
	| "closedDifferentReason";
