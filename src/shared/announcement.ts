import { addDays } from "./date";

// 画面でも使う値。zod を使う schemas.ts に置くと、画面のコードに zod まで取り込まれるため分けている（profile.ts と同じ理由）
export const ANNOUNCEMENT_BODY_MAX_LENGTH = 1000;

// 開始日が空のとき、連絡の日付の何日前から表示するか（前の週の金曜）。
// 何か月も先の連絡を書いたときに、その間ずっとトップに出続けないようにするため（2026-11-30, Issue #53 で決定）。
// API の SQL（services/announcement.ts）と、画面の送る前の確かめ（announcement-form.tsx）で同じ値を使う
export const ANNOUNCEMENT_DEFAULT_DISPLAY_LEAD_DAYS = 7;

// 開始日が空のとき、表示を始めるいちばん早い日（連絡の日付の7日前）。
// 実際に表示を始めるのは、この日と作成日の遅いほう
export function earliestDefaultDisplayStart(date: string): string {
	return addDays(date, -ANNOUNCEMENT_DEFAULT_DISPLAY_LEAD_DAYS);
}
