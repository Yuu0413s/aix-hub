import { addDays } from "./date";
import { countCharacters } from "./profile";

// 画面でも使う値。zod を使う schemas.ts に置くと、画面のコードに zod まで取り込まれるため分けている（profile.ts と同じ理由）
export const ANNOUNCEMENT_BODY_MAX_LENGTH = 1000;

// 開始日が空のとき、連絡の日付の何日前から表示するか（前の週の金曜）。
// 何か月も先の連絡を書いたときに、その間ずっとトップに出続けないようにするため（2026-11-30, Issue #53 で決定）。
// API の SQL（services/announcement.ts）と、画面の送る前の確かめ（下の announcementInputProblem）・表示期間の表示で同じ値を使う
export const ANNOUNCEMENT_DEFAULT_DISPLAY_LEAD_DAYS = 7;

// 開始日が空のとき、表示を始めるいちばん早い日（連絡の日付の7日前）。
// 実際に表示を始めるのは、この日と作成日の遅いほう
export function earliestDefaultDisplayStart(date: string): string {
	return addDays(date, -ANNOUNCEMENT_DEFAULT_DISPLAY_LEAD_DAYS);
}

// サーバーと同じく、前後の空白を除いてから数える
export function announcementBodyLength(value: string) {
	return countCharacters(value.trim());
}

// 入力欄で、送る前に止める理由。無ければ null。サーバーでも確かめるが、送る前に分かるものはここで知らせる。
// 表示期間の確かめは API の表示の決まり（services/announcement.ts）と合わせる必要があり、API では確かめない条件も含むため、
// 画面の部品から切り出してここに置き、テストする（tests/shared/announcement.test.ts）
export function announcementInputProblem({
	date,
	body,
	displayFrom,
	displayUntil,
	today,
}: {
	date: string;
	body: string;
	displayFrom: string;
	displayUntil: string;
	today: string;
}) {
	if (date === "") {
		return "日付を選んでください";
	}
	if (body.trim() === "") {
		return "本文を入力してください";
	}
	if (announcementBodyLength(body) > ANNOUNCEMENT_BODY_MAX_LENGTH) {
		return `本文は${ANNOUNCEMENT_BODY_MAX_LENGTH}文字以内で入力してください`;
	}
	// API は両方入っているときしか前後を確かめないため、空を補ったあとの期間でも確かめる。
	// これから表示される日が無い連絡は、表示中にも表示前にも出ず、書いた人も見つけられなくなるため、送らせない。
	// 文言は、直す場所が利用者に分かるよう、止めた理由ごとに分ける
	const end = displayUntil === "" ? date : displayUntil;
	// 開始日が終了日より後（終了日が空なら、連絡の日付より後）。終了日を今日以降にしても直らないため、開始日の直し方を伝える
	if (displayFrom !== "" && displayFrom > end) {
		return "表示開始日は、表示終了日（空なら連絡の日付）と同じ日かそれより前にしてください";
	}
	// 開始日が空なら、API は「作成日」と「連絡の日付の7日前」の遅いほうから表示する（services/announcement.ts）。
	// 終了日が7日前より前だと、作成日がいつでも表示される日が無い
	if (displayFrom === "" && end < earliestDefaultDisplayStart(date)) {
		return "表示終了日を連絡の日付の7日前以降にするか、表示開始日を入れてください";
	}
	// ここまで来れば、表示を始める日は end 以前（開始日は end 以前。空なら作成日か7日前で、7日前は end 以前）。
	// 作成日は、新しく書くなら今日、編集なら今日以前のため、
	// これから表示される日があるかは、表示される最後の日（end）が今日より前かだけで決まる
	if (end < today) {
		return "この期間では、これから表示される日がありません。表示終了日（空なら連絡の日付）を今日以降にしてください";
	}
	return null;
}
